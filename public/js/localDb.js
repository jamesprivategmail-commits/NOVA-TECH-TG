// localDb.js - WhatsApp-style on-device IndexedDB persistence for instant offline chat history, media metadata, posts, and statuses

const DB_NAME = 'darkchat_local_db_v1';
const DB_VERSION = 1;

const STORES = {
  KV: 'kv',
  CONVERSATIONS: 'conversations',
  MESSAGES: 'messages',
  POSTS: 'posts',
  STATUSES: 'statuses'
};

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORES.KV)) {
          db.createObjectStore(STORES.KV, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORES.CONVERSATIONS)) {
          db.createObjectStore(STORES.CONVERSATIONS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.MESSAGES)) {
          const msgStore = db.createObjectStore(STORES.MESSAGES, { keyPath: 'id' });
          msgStore.createIndex('by_conv', 'conversation_id', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.POSTS)) {
          db.createObjectStore(STORES.POSTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.STATUSES)) {
          db.createObjectStore(STORES.STATUSES, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
}

function reqPromise(req, fallback = null) {
  return new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result ?? fallback);
    req.onerror = () => resolve(fallback);
  });
}

function sanitizeMessageForLocalCache(msg) {
  if (!msg || !msg.id || String(msg.id).startsWith('temp_')) return null;
  const copy = { ...msg };
  delete copy._attachment;
  delete copy._reply;
  delete copy._errorToastShown;
  // Never store already-consumed view-once payloads locally
  if (copy.view_once && (copy.view_once_consumed || copy.view_once_expired || copy.view_once_expired_global)) {
    copy.content = null;
    copy.media_url = null;
    copy.media_data = null;
    copy.code_snippet = null;
  }
  return copy;
}

export async function getLocalKv(key, fallback = null) {
  const db = await openDb();
  if (!db) return fallback;
  try {
    const tx = db.transaction(STORES.KV, 'readonly');
    const rec = await reqPromise(tx.objectStore(STORES.KV).get(String(key)), null);
    return rec ? rec.value : fallback;
  } catch {
    return fallback;
  }
}

export async function saveLocalKv(key, value) {
  const db = await openDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORES.KV, 'readwrite');
    tx.objectStore(STORES.KV).put({ key: String(key), value });
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function clearLocalDb() {
  const db = await openDb();
  if (!db) return false;
  try {
    const storeNames = [STORES.KV, STORES.CONVERSATIONS, STORES.MESSAGES, STORES.POSTS, STORES.STATUSES]
      .filter((name) => db.objectStoreNames.contains(name));
    if (!storeNames.length) return true;
    const tx = db.transaction(storeNames, 'readwrite');
    for (const name of storeNames) {
      tx.objectStore(name).clear();
    }
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function ensureLocalUserScope(userId) {
  if (!userId) return false;
  const uid = String(userId);
  const currentScope = await getLocalKv('activeUserId', null);
  if (currentScope && String(currentScope) !== uid) {
    await clearLocalDb();
  }
  if (!currentScope || String(currentScope) !== uid) {
    await saveLocalKv('activeUserId', uid);
  }
  return true;
}

export async function getLocalConversations() {
  const db = await openDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORES.CONVERSATIONS, 'readonly');
    const items = await reqPromise(tx.objectStore(STORES.CONVERSATIONS).getAll(), []);
    return (Array.isArray(items) ? items : []).sort((a, b) => {
      const ta = new Date(a.last_message_at || a.updated_at || a.created_at || 0).getTime();
      const tb = new Date(b.last_message_at || b.updated_at || b.created_at || 0).getTime();
      return tb - ta;
    });
  } catch {
    return [];
  }
}

export async function saveLocalConversations(convs, userId = null) {
  const db = await openDb();
  if (!db || !Array.isArray(convs)) return false;
  try {
    if (userId) await ensureLocalUserScope(userId);
    const tx = db.transaction(STORES.CONVERSATIONS, 'readwrite');
    const store = tx.objectStore(STORES.CONVERSATIONS);
    store.clear();
    for (const c of convs) {
      if (c && c.id) store.put({ ...c, id: String(c.id) });
    }
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function getLocalMessages(conversationId, limit = 250) {
  if (!conversationId) return [];
  const db = await openDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORES.MESSAGES, 'readonly');
    const index = tx.objectStore(STORES.MESSAGES).index('by_conv');
    const items = await reqPromise(index.getAll(IDBKeyRange.only(String(conversationId))), []);
    const sorted = (Array.isArray(items) ? items : []).sort(
      (a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime()
    );
    return sorted.length > limit ? sorted.slice(sorted.length - limit) : sorted;
  } catch {
    return [];
  }
}

export async function saveLocalMessages(conversationId, messages, { replace = false } = {}) {
  if (!conversationId || !Array.isArray(messages)) return false;
  const db = await openDb();
  if (!db) return false;
  const cid = String(conversationId);
  try {
    const tx = db.transaction(STORES.MESSAGES, 'readwrite');
    const store = tx.objectStore(STORES.MESSAGES);
    if (replace) {
      const index = store.index('by_conv');
      const existingKeys = await reqPromise(index.getAllKeys(IDBKeyRange.only(cid)), []);
      for (const key of existingKeys) {
        store.delete(key);
      }
    }
    const cleanList = messages.map(sanitizeMessageForLocalCache).filter(Boolean);
    // Keep up to the most recent 400 messages per conversation on device
    const trimmed = cleanList.length > 400 ? cleanList.slice(cleanList.length - 400) : cleanList;
    for (const m of trimmed) {
      store.put({ ...m, id: String(m.id), conversation_id: cid });
    }
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function upsertLocalMessage(msg) {
  const clean = sanitizeMessageForLocalCache(msg);
  if (!clean || !clean.conversation_id) return false;
  const db = await openDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORES.MESSAGES, 'readwrite');
    tx.objectStore(STORES.MESSAGES).put({
      ...clean,
      id: String(clean.id),
      conversation_id: String(clean.conversation_id)
    });
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function deleteLocalMessage(messageId) {
  if (!messageId) return false;
  const db = await openDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORES.MESSAGES, 'readwrite');
    tx.objectStore(STORES.MESSAGES).delete(String(messageId));
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function getLocalPosts() {
  const db = await openDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORES.POSTS, 'readonly');
    const items = await reqPromise(tx.objectStore(STORES.POSTS).getAll(), []);
    return (Array.isArray(items) ? items : []).sort(
      (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
    );
  } catch {
    return [];
  }
}

export async function saveLocalPosts(posts) {
  const db = await openDb();
  if (!db || !Array.isArray(posts)) return false;
  try {
    const tx = db.transaction(STORES.POSTS, 'readwrite');
    const store = tx.objectStore(STORES.POSTS);
    store.clear();
    for (const p of posts.slice(0, 150)) {
      if (p && p.id) store.put({ ...p, id: String(p.id) });
    }
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function getLocalStatuses() {
  const db = await openDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORES.STATUSES, 'readonly');
    const items = await reqPromise(tx.objectStore(STORES.STATUSES).getAll(), []);
    const now = Date.now();
    return (Array.isArray(items) ? items : [])
      .filter((s) => !s.expires_at || new Date(s.expires_at).getTime() > now)
      .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
  } catch {
    return [];
  }
}

export async function saveLocalStatuses(statuses) {
  const db = await openDb();
  if (!db || !Array.isArray(statuses)) return false;
  try {
    const tx = db.transaction(STORES.STATUSES, 'readwrite');
    const store = tx.objectStore(STORES.STATUSES);
    store.clear();
    for (const s of statuses.slice(0, 150)) {
      if (s && s.id) store.put({ ...s, id: String(s.id) });
    }
    return await txDone(tx);
  } catch {
    return false;
  }
}

export async function hydrateFromLocalDb(userId = null) {
  if (userId) await ensureLocalUserScope(userId);
  const [conversations, folders, posts, statuses] = await Promise.all([
    getLocalConversations(),
    getLocalKv('folders', []),
    getLocalPosts(),
    getLocalStatuses()
  ]);
  return {
    conversations: Array.isArray(conversations) ? conversations : [],
    folders: Array.isArray(folders) ? folders : [],
    posts: Array.isArray(posts) ? posts : [],
    statuses: Array.isArray(statuses) ? statuses : []
  };
}
