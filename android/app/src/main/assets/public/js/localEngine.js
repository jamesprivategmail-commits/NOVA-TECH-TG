// localEngine.js - genuine on-device IndexedDB persistence engine for Android APK
// Activates automatically for native shell when remote server is unavailable/not published yet.

const DB_NAME = 'darkchat_device_store_v1';
const DB_VERSION = 1;

const STORES = {
  ACCOUNTS: 'accounts',
  KV: 'kv',
  CONVERSATIONS: 'conversations',
  MESSAGES: 'messages',
  POSTS: 'posts',
  STATUSES: 'statuses'
};

const AVATAR_COLORS = ['#0A84FF', '#30D158', '#FF9F0A', '#FF453A', '#BF5AF2', '#5E5CE6', '#64D2FF', '#FF375F'];

let dbPromise = null;

function openDeviceDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORES.ACCOUNTS)) {
          db.createObjectStore(STORES.ACCOUNTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.KV)) {
          db.createObjectStore(STORES.KV, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORES.CONVERSATIONS)) {
          const convStore = db.createObjectStore(STORES.CONVERSATIONS, { keyPath: 'id' });
          convStore.createIndex('by_owner', 'owner_id', { unique: false });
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

function reqPromise(req, fallback = null) {
  return new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result ?? fallback);
    req.onerror = () => resolve(fallback);
  });
}

function txDone(tx) {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
}

function randHex(bytes = 6) {
  const arr = new Uint8Array(bytes);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < bytes; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeId(prefix = 'loc') {
  return `${prefix}_${Date.now().toString(36)}_${randHex(4)}`;
}

function generateLocalNovaId() {
  const digits = String(Math.floor(10000000 + Math.random() * 90000000));
  return `DC-${digits.slice(0, 4)}-${digits.slice(4)}`;
}

async function hashPassword(password, salt = randHex(8)) {
  const input = `${salt}:${String(password)}`;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    const hex = Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
    return `sha256$${salt}$${hex}`;
  }
  // Fallback deterministic mixing if WebCrypto unavailable
  let h1 = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h1 ^= input.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return `fnv1a$${salt}$${(h1 >>> 0).toString(16)}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const computed = await hashPassword(password, parts[1]);
  return computed === storedHash;
}

function makeLocalToken(userId) {
  return `local.${userId}.${randHex(8)}`;
}

export function isLocalSessionToken(token) {
  return typeof token === 'string' && token.startsWith('local.');
}

function parseUserIdFromToken(token) {
  if (!isLocalSessionToken(token)) return null;
  const parts = token.split('.');
  return parts.length === 3 && parts[1] ? parts[1] : null;
}

function normalizeId(val) {
  return String(val || '').trim().toUpperCase().replace(/[\s()-]/g, '');
}

function toPublicUser(acc, extras = {}) {
  const avatar = acc.avatar_url || acc.avatar_data || null;
  return {
    id: acc.id,
    novaId: acc.nova_id,
    displayName: acc.display_name,
    email: acc.email || null,
    avatarColor: acc.avatar_color,
    avatarUrl: avatar,
    avatarData: avatar,
    bio: acc.bio || '',
    isVerified: false,
    isAdmin: false,
    numberLocked: false,
    createdAt: acc.created_at,
    lastSeen: acc.last_seen,
    ...extras
  };
}

async function getAllFromStore(storeName) {
  const db = await openDeviceDb();
  if (!db) return [];
  try {
    const tx = db.transaction(storeName, 'readonly');
    const res = await reqPromise(tx.objectStore(storeName).getAll(), []);
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

async function getByKey(storeName, key) {
  const db = await openDeviceDb();
  if (!db || !key) return null;
  try {
    const tx = db.transaction(storeName, 'readonly');
    return await reqPromise(tx.objectStore(storeName).get(String(key)), null);
  } catch {
    return null;
  }
}

async function putRecord(storeName, record) {
  const db = await openDeviceDb();
  if (!db) return false;
  try {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(record);
    return await txDone(tx);
  } catch {
    return false;
  }
}

async function deleteRecord(storeName, key) {
  const db = await openDeviceDb();
  if (!db || !key) return false;
  try {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(String(key));
    return await txDone(tx);
  } catch {
    return false;
  }
}

async function getKv(key, fallback = null) {
  const rec = await getByKey(STORES.KV, key);
  return rec ? rec.value : fallback;
}

async function setKv(key, value) {
  return putRecord(STORES.KV, { key: String(key), value });
}

async function ensureSavedConversation(user) {
  const savedId = `saved_${user.id}`;
  let conv = await getByKey(STORES.CONVERSATIONS, savedId);
  if (!conv) {
    const now = new Date().toISOString();
    conv = {
      id: savedId,
      owner_id: user.id,
      type: 'notes',
      name: 'Saved Messages',
      description: 'Personal notes, media, and saved messages on this device',
      avatar_url: null,
      avatar_color: user.avatar_color,
      is_verified: false,
      archived: false,
      pinned: true,
      muted: false,
      marked_unread: false,
      disappearing_seconds: 0,
      unread_count: 0,
      last_message: null,
      last_message_at: now,
      created_at: now,
      updated_at: now,
      member_ids: [user.id]
    };
    await putRecord(STORES.CONVERSATIONS, conv);
  }
  return conv;
}

async function getMessagesForConv(conversationId) {
  const db = await openDeviceDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORES.MESSAGES, 'readonly');
    const idx = tx.objectStore(STORES.MESSAGES).index('by_conv');
    const items = await reqPromise(idx.getAll(IDBKeyRange.only(String(conversationId))), []);
    const now = Date.now();
    return (Array.isArray(items) ? items : [])
      .filter((m) => !m.expires_at || new Date(m.expires_at).getTime() > now)
      .sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
  } catch {
    return [];
  }
}

function defaultFolders() {
  return [
    { id: 'all', name: 'All', system: true, filter: 'all' },
    { id: 'personal', name: 'Personal', system: true, filter: 'personal' },
    { id: 'groups', name: 'Groups', system: true, filter: 'groups' },
    { id: 'unread', name: 'Unread', system: true, filter: 'unread' },
    { id: 'work', name: 'Work', system: false, conversation_ids: [] }
  ];
}

function buildError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  err.isLocalEngineError = true;
  return err;
}

async function resolveLocalUser(token) {
  const uid = parseUserIdFromToken(token);
  if (!uid) return null;
  return await getByKey(STORES.ACCOUNTS, uid);
}

export async function canHandleLocalLogin(identifier) {
  const clean = String(identifier || '').trim();
  if (!clean) return false;
  const norm = normalizeId(clean);
  const lower = clean.toLowerCase();
  const accounts = await getAllFromStore(STORES.ACCOUNTS);
  return accounts.some((a) =>
    normalizeId(a.nova_id) === norm ||
    (a.email && a.email.toLowerCase() === lower) ||
    (a.display_name && a.display_name.toLowerCase() === lower)
  );
}

export async function localEngineRequest(path, { method = 'GET', body = null, token = null } = {}) {
  const [pathname, queryStr] = String(path || '').split('?');
  const params = new URLSearchParams(queryStr || '');
  const m = String(method || 'GET').toUpperCase();

  // ---- AUTH ----
  if (pathname === '/auth/signup' && m === 'POST') {
    const displayName = String(body?.displayName || '').trim();
    const password = String(body?.password || '');
    if (!displayName) throw buildError('Display name is required', 400);
    if (password.length < 6) throw buildError('Password must be at least 6 characters', 400);

    const accounts = await getAllFromStore(STORES.ACCOUNTS);
    let novaId = generateLocalNovaId();
    while (accounts.some((a) => a.nova_id === novaId)) {
      novaId = generateLocalNovaId();
    }

    const now = new Date().toISOString();
    const user = {
      id: makeId('usr'),
      nova_id: novaId,
      display_name: displayName,
      email: null,
      password_hash: await hashPassword(password),
      avatar_color: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)],
      avatar_url: null,
      avatar_data: null,
      bio: '',
      privacy_settings: {},
      created_at: now,
      last_seen: now
    };
    await putRecord(STORES.ACCOUNTS, user);
    await ensureSavedConversation(user);
    const localToken = makeLocalToken(user.id);
    return { token: localToken, user: toPublicUser(user, { friendsCount: 0 }) };
  }

  if (pathname === '/auth/login' && m === 'POST') {
    const rawId = String(body?.novaId || '').trim();
    const password = String(body?.password || '');
    const twoFactorPin = body?.twoFactorPin ? String(body.twoFactorPin).trim() : null;
    if (!rawId || !password) throw buildError('DARK CHAT ID, name, or email and password are required', 400);

    const norm = normalizeId(rawId);
    const lower = rawId.toLowerCase();
    const accounts = await getAllFromStore(STORES.ACCOUNTS);
    const candidates = accounts.filter((a) =>
      normalizeId(a.nova_id) === norm ||
      (a.email && a.email.toLowerCase() === lower) ||
      (a.display_name && a.display_name.toLowerCase() === lower)
    );

    let matched = null;
    for (const cand of candidates) {
      if (await verifyPassword(password, cand.password_hash)) {
        matched = cand;
        break;
      }
    }
    if (!matched) throw buildError('Account not found or wrong password', 401);

    const privacy = matched.privacy_settings || {};
    if (privacy.twoFactorEnabled && privacy.twoFactorPin) {
      if (!twoFactorPin) {
        return { requireTwoFactor: true, message: 'Two-step verification is enabled. Enter your 6-digit security PIN.' };
      }
      if (twoFactorPin !== String(privacy.twoFactorPin).trim()) {
        throw buildError('Incorrect 6-digit PIN. Please try again.', 401);
      }
    }

    matched.last_seen = new Date().toISOString();
    await putRecord(STORES.ACCOUNTS, matched);
    await ensureSavedConversation(matched);
    const localToken = makeLocalToken(matched.id);
    return { token: localToken, user: toPublicUser(matched, { friendsCount: 0 }) };
  }

  if (pathname === '/auth/logout' && m === 'POST') {
    return { ok: true };
  }

  if (pathname === '/auth/session' && m === 'GET') {
    const user = await resolveLocalUser(token);
    if (!user) return { authenticated: false, user: null };
    await ensureSavedConversation(user);
    return { authenticated: true, token, user: toPublicUser(user, { friendsCount: 0 }) };
  }

  const user = await resolveLocalUser(token);
  if (!user) throw buildError('Not authenticated', 401);

  if (pathname === '/auth/me' && m === 'GET') {
    return { user: toPublicUser(user, { friendsCount: 0 }) };
  }

  if (pathname === '/auth/me' && m === 'PUT') {
    if (body?.displayName !== undefined) {
      const dn = String(body.displayName || '').trim();
      if (!dn) throw buildError('Display name cannot be empty', 400);
      user.display_name = dn;
    }
    if (body?.email !== undefined) user.email = body.email ? String(body.email).trim() : null;
    if (body?.bio !== undefined) user.bio = String(body.bio || '').slice(0, 240);
    if (body?.avatarColor !== undefined) user.avatar_color = body.avatarColor;
    if (body?.avatarData !== undefined) {
      user.avatar_data = body.avatarData;
      user.avatar_url = body.avatarData;
    }
    if (body?.avatarUrl !== undefined) {
      user.avatar_url = body.avatarUrl;
      user.avatar_data = body.avatarUrl;
    }
    await putRecord(STORES.ACCOUNTS, user);
    return { user: toPublicUser(user, { friendsCount: 0 }) };
  }

  if (pathname.startsWith('/auth/lookup/') && m === 'GET') {
    const queryId = decodeURIComponent(pathname.slice('/auth/lookup/'.length));
    const norm = normalizeId(queryId);
    const accounts = await getAllFromStore(STORES.ACCOUNTS);
    const found = accounts.find((a) => normalizeId(a.nova_id) === norm);
    if (!found) throw buildError('Account not found on this device', 404);
    return { user: toPublicUser(found) };
  }

  // ---- STORAGE UPLOAD ----
  if (pathname === '/storage/upload' && m === 'POST') {
    const raw = String(body?.data || '');
    const mimeType = String(body?.mimeType || 'application/octet-stream');
    const url = raw.startsWith('data:') ? raw : `data:${mimeType};base64,${raw}`;
    return { ok: true, url, mimeType };
  }

  // ---- CONVERSATIONS ----
  if (pathname === '/conversations' && m === 'GET') {
    await ensureSavedConversation(user);
    const all = await getAllFromStore(STORES.CONVERSATIONS);
    const mine = all
      .filter((c) => c.owner_id === user.id || (Array.isArray(c.member_ids) && c.member_ids.includes(user.id)))
      .sort((a, b) => new Date(b.last_message_at || b.updated_at || b.created_at).getTime() - new Date(a.last_message_at || a.updated_at || a.created_at).getTime());
    return { conversations: mine };
  }

  if (pathname === '/conversations/dm' && m === 'POST') {
    const target = normalizeId(body?.novaId);
    if (!target || target === normalizeId(user.nova_id) || target === 'SAVED') {
      const saved = await ensureSavedConversation(user);
      return { conversationId: saved.id, conversation: saved };
    }
    throw buildError('Device is running in local database mode. Publish or connect to a live server to chat with remote users.', 400);
  }

  if ((pathname === '/conversations/group' || pathname === '/conversations/channel' || pathname === '/conversations/community') && m === 'POST') {
    const type = pathname.endsWith('/group') ? 'group' : (pathname.endsWith('/channel') ? 'channel' : 'community');
    const name = String(body?.name || '').trim() || `New ${type}`;
    const now = new Date().toISOString();
    const conv = {
      id: makeId('conv'),
      owner_id: user.id,
      type,
      name,
      description: String(body?.description || ''),
      avatar_url: null,
      avatar_color: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)],
      is_verified: false,
      archived: false,
      pinned: false,
      muted: false,
      marked_unread: false,
      disappearing_seconds: 0,
      unread_count: 0,
      last_message: null,
      last_message_at: now,
      created_at: now,
      updated_at: now,
      member_ids: [user.id],
      invite_code: randHex(4).toUpperCase()
    };
    await putRecord(STORES.CONVERSATIONS, conv);
    return { conversationId: conv.id, conversation: conv };
  }

  if (pathname === '/conversations/search' && m === 'GET') {
    const q = String(params.get('q') || '').trim().toLowerCase();
    const convs = (await getAllFromStore(STORES.CONVERSATIONS)).filter((c) => c.owner_id === user.id);
    const msgs = await getAllFromStore(STORES.MESSAGES);
    const convIds = new Set(convs.map((c) => c.id));
    const results = msgs
      .filter((msg) => convIds.has(msg.conversation_id) && (!q || String(msg.content || '').toLowerCase().includes(q)))
      .slice(-50)
      .reverse();
    return { results, messages: results };
  }

  const convMatch = pathname.match(/^\/conversations\/([^/]+)(?:\/(.*))?$/);
  if (convMatch) {
    const convId = decodeURIComponent(convMatch[1]);
    const sub = convMatch[2] || '';
    const conv = await getByKey(STORES.CONVERSATIONS, convId);

    if (!sub && m === 'PUT') {
      if (!conv) throw buildError('Conversation not found', 404);
      Object.assign(conv, body || {}, { updated_at: new Date().toISOString() });
      await putRecord(STORES.CONVERSATIONS, conv);
      return { conversation: conv };
    }
    if (!sub && m === 'DELETE') {
      if (conv) await deleteRecord(STORES.CONVERSATIONS, convId);
      const msgs = await getMessagesForConv(convId);
      for (const msg of msgs) await deleteRecord(STORES.MESSAGES, msg.id);
      return { ok: true };
    }
    if (sub === 'members' && m === 'GET') {
      return { members: [{ ...toPublicUser(user), id: user.id, nova_id: user.nova_id, display_name: user.display_name, role: 'owner' }] };
    }
    if (sub === 'read' && m === 'POST') {
      if (conv) {
        conv.unread_count = 0;
        conv.marked_unread = false;
        await putRecord(STORES.CONVERSATIONS, conv);
      }
      return { ok: true };
    }
    if (sub === 'unread' && m === 'POST') {
      if (conv) {
        conv.marked_unread = true;
        await putRecord(STORES.CONVERSATIONS, conv);
      }
      return { ok: true };
    }
    if (sub === 'disappearing' && m === 'POST') {
      if (conv) {
        conv.disappearing_seconds = Number(body?.seconds || 0);
        await putRecord(STORES.CONVERSATIONS, conv);
      }
      return { ok: true, disappearing_seconds: Number(body?.seconds || 0) };
    }
    if (sub === 'search' && m === 'GET') {
      const q = String(params.get('q') || '').trim().toLowerCase();
      const msgs = await getMessagesForConv(convId);
      const filtered = msgs.filter((msg) => !q || String(msg.content || '').toLowerCase().includes(q));
      return { messages: filtered, results: filtered };
    }
    if (sub === 'messages' && m === 'GET') {
      const msgs = await getMessagesForConv(convId);
      return { messages: msgs, hasMore: false };
    }
    if (sub === 'messages' && m === 'POST') {
      if (!conv) throw buildError('Conversation not found', 404);
      const now = new Date().toISOString();
      const ttl = Number(conv.disappearing_seconds || 0);
      const mediaObj = body?.media || null;
      const mediaUrl = body?.mediaUrl || mediaObj?.url || (mediaObj?.data ? mediaObj.data : null);
      const msg = {
        id: makeId('msg'),
        client_message_id: body?.clientMessageId || null,
        conversation_id: convId,
        sender_id: user.id,
        display_name: user.display_name,
        nova_id: user.nova_id,
        avatar_url: user.avatar_url,
        avatar_color: user.avatar_color,
        is_verified: false,
        content: body?.content ?? null,
        media_url: mediaUrl,
        media_mime: body?.mediaMime || mediaObj?.mime || null,
        media_type: body?.mediaType || mediaObj?.type || null,
        media_duration: body?.mediaDuration || mediaObj?.duration || null,
        file_name: body?.fileName || null,
        file_size: body?.fileSize || null,
        code_snippet: body?.codeSnippet || null,
        location: body?.location || null,
        shared_contact: body?.sharedContact || null,
        reply_to_id: body?.replyToId || null,
        status_reply: body?.statusReply || null,
        view_once: Boolean(body?.viewOnce),
        reactions: {},
        pinned: false,
        saved: false,
        created_at: now,
        expires_at: ttl > 0 ? new Date(Date.now() + ttl * 1000).toISOString() : null
      };
      await putRecord(STORES.MESSAGES, msg);
      conv.last_message = msg.content || (msg.media_type ? `[${msg.media_type}]` : 'Attachment');
      conv.last_message_at = now;
      conv.last_sender_id = user.id;
      conv.updated_at = now;
      await putRecord(STORES.CONVERSATIONS, conv);
      return { message: msg };
    }

    const msgActionMatch = sub.match(/^messages\/([^/]+)(?:\/(.*))?$/);
    if (msgActionMatch) {
      const msgId = decodeURIComponent(msgActionMatch[1]);
      const act = msgActionMatch[2] || '';
      const msg = await getByKey(STORES.MESSAGES, msgId);
      if (!act && m === 'PATCH') {
        if (!msg) throw buildError('Message not found', 404);
        msg.content = body?.content ?? msg.content;
        msg.edited_at = new Date().toISOString();
        await putRecord(STORES.MESSAGES, msg);
        return { message: msg };
      }
      if (!act && m === 'DELETE') {
        await deleteRecord(STORES.MESSAGES, msgId);
        return { ok: true };
      }
      if (act === 'reactions' && m === 'POST') {
        if (!msg) throw buildError('Message not found', 404);
        const emoji = String(body?.reaction || '');
        const reactions = { ...(msg.reactions || {}) };
        const users = new Set(Array.isArray(reactions[emoji]) ? reactions[emoji] : []);
        if (users.has(user.id)) users.delete(user.id);
        else users.add(user.id);
        if (users.size) reactions[emoji] = [...users];
        else delete reactions[emoji];
        msg.reactions = reactions;
        await putRecord(STORES.MESSAGES, msg);
        return { message: msg };
      }
      if (act === 'save' && m === 'POST') {
        if (!msg) throw buildError('Message not found', 404);
        msg.saved = !msg.saved;
        await putRecord(STORES.MESSAGES, msg);
        return { message: msg };
      }
      if (act === 'pin' && m === 'POST') {
        if (!msg) throw buildError('Message not found', 404);
        msg.pinned = !msg.pinned;
        await putRecord(STORES.MESSAGES, msg);
        return { message: msg };
      }
      if (act === 'consume-view-once' && m === 'POST') {
        if (msg) {
          msg.view_once_consumed = true;
          msg.content = null;
          msg.media_url = null;
          await putRecord(STORES.MESSAGES, msg);
        }
        return { ok: true };
      }
    }
  }

  // ---- STATUS ----
  if (pathname === '/status/feed' && m === 'GET') {
    const now = Date.now();
    const statuses = (await getAllFromStore(STORES.STATUSES))
      .filter((s) => s.user_id === user.id && (!s.expires_at || new Date(s.expires_at).getTime() > now))
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    return { statuses };
  }

  if (pathname === '/status' && m === 'POST') {
    const now = new Date().toISOString();
    const status = {
      id: makeId('sts'),
      user_id: user.id,
      display_name: user.display_name,
      nova_id: user.nova_id,
      avatar_url: user.avatar_url,
      avatar_color: user.avatar_color,
      is_verified: false,
      text: body?.text || null,
      caption: body?.caption || null,
      bg_color: body?.bgColor || '#0A84FF',
      media_url: body?.mediaUrl || body?.media?.data || body?.media?.url || null,
      media_mime: body?.mediaMime || body?.media?.mime || null,
      media_type: body?.mediaType || body?.media?.type || (body?.mediaUrl ? 'image' : 'text'),
      views: [],
      reactions: [],
      created_at: now,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    };
    await putRecord(STORES.STATUSES, status);
    return { status };
  }

  const statusMatch = pathname.match(/^\/status\/([^/]+)(?:\/(.*))?$/);
  if (statusMatch) {
    const sid = decodeURIComponent(statusMatch[1]);
    const act = statusMatch[2] || '';
    if (!act && m === 'DELETE') {
      await deleteRecord(STORES.STATUSES, sid);
      return { ok: true };
    }
    const status = await getByKey(STORES.STATUSES, sid);
    if (act === 'view' && m === 'POST') return { ok: true };
    if (act === 'react' && m === 'POST' && status) {
      status.reactions = [...(status.reactions || []), { user_id: user.id, emoji: body?.emoji }];
      await putRecord(STORES.STATUSES, status);
      return { ok: true, status };
    }
  }

  // ---- POSTS ----
  if (pathname === '/posts' && m === 'GET') {
    const posts = (await getAllFromStore(STORES.POSTS))
      .filter((p) => p.user_id === user.id)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    return { posts };
  }

  if (pathname === '/posts' && m === 'POST') {
    const now = new Date().toISOString();
    const post = {
      id: makeId('pst'),
      user_id: user.id,
      display_name: user.display_name,
      nova_id: user.nova_id,
      avatar_url: user.avatar_url,
      avatar_color: user.avatar_color,
      is_verified: false,
      content: body?.content || '',
      media: Array.isArray(body?.media) ? body.media : [],
      quote_post_id: body?.quotePostId || null,
      likes_count: 0,
      liked_by_me: false,
      reposts_count: 0,
      reposted_by_me: false,
      bookmarked_by_me: false,
      comments_count: 0,
      comments: [],
      created_at: now
    };
    await putRecord(STORES.POSTS, post);
    return { post };
  }

  const postMatch = pathname.match(/^\/posts\/([^/]+)(?:\/(.*))?$/);
  if (postMatch) {
    const pid = decodeURIComponent(postMatch[1]);
    const act = postMatch[2] || '';
    const post = await getByKey(STORES.POSTS, pid);
    if (!act && m === 'GET') {
      if (!post) throw buildError('Post not found', 404);
      return { post, comments: post.comments || [] };
    }
    if (!act && m === 'DELETE') {
      await deleteRecord(STORES.POSTS, pid);
      return { ok: true };
    }
    if (!post) throw buildError('Post not found', 404);
    if (act === 'like' && m === 'POST') {
      post.liked_by_me = !post.liked_by_me;
      post.likes_count = Math.max(0, (post.likes_count || 0) + (post.liked_by_me ? 1 : -1));
      await putRecord(STORES.POSTS, post);
      return { post };
    }
    if (act === 'repost' && m === 'POST') {
      post.reposted_by_me = !post.reposted_by_me;
      post.reposts_count = Math.max(0, (post.reposts_count || 0) + (post.reposted_by_me ? 1 : -1));
      await putRecord(STORES.POSTS, post);
      return { post };
    }
    if (act === 'bookmark' && m === 'POST') {
      post.bookmarked_by_me = !post.bookmarked_by_me;
      await putRecord(STORES.POSTS, post);
      return { post };
    }
    if (act === 'comments' && m === 'GET') {
      return { comments: post.comments || [] };
    }
    if (act === 'comments' && m === 'POST') {
      const comment = {
        id: makeId('cmt'),
        post_id: pid,
        user_id: user.id,
        display_name: user.display_name,
        nova_id: user.nova_id,
        avatar_url: user.avatar_url,
        avatar_color: user.avatar_color,
        content: String(body?.content || ''),
        created_at: new Date().toISOString()
      };
      post.comments = [...(post.comments || []), comment];
      post.comments_count = post.comments.length;
      await putRecord(STORES.POSTS, post);
      return { comment };
    }
  }

  // ---- FOLDERS ----
  if (pathname === '/folders' && m === 'GET') {
    const folders = await getKv(`folders_${user.id}`, defaultFolders());
    return { folders };
  }
  if (pathname === '/folders' && m === 'POST') {
    const folders = await getKv(`folders_${user.id}`, defaultFolders());
    const folder = { id: makeId('fld'), name: String(body?.name || 'Folder').trim(), system: false, conversation_ids: body?.conversationIds || [] };
    folders.push(folder);
    await setKv(`folders_${user.id}`, folders);
    return { folder, folders };
  }
  if (pathname === '/folders/reorder' && m === 'PATCH') {
    const folders = await getKv(`folders_${user.id}`, defaultFolders());
    const order = Array.isArray(body?.order) ? body.order.map(String) : [];
    const byId = new Map(folders.map((f) => [String(f.id), f]));
    const reordered = order.map((id) => byId.get(id)).filter(Boolean);
    for (const f of folders) if (!order.includes(String(f.id))) reordered.push(f);
    await setKv(`folders_${user.id}`, reordered);
    return { folders: reordered };
  }
  const folderMatch = pathname.match(/^\/folders\/([^/]+)$/);
  if (folderMatch) {
    const fid = decodeURIComponent(folderMatch[1]);
    let folders = await getKv(`folders_${user.id}`, defaultFolders());
    if (m === 'PUT') {
      folders = folders.map((f) => String(f.id) === fid ? { ...f, ...(body || {}) } : f);
      await setKv(`folders_${user.id}`, folders);
      return { folders };
    }
    if (m === 'DELETE') {
      folders = folders.filter((f) => String(f.id) !== fid || f.system);
      await setKv(`folders_${user.id}`, folders);
      return { folders };
    }
  }

  // ---- REMINDERS ----
  if (pathname === '/reminders' && m === 'GET') {
    const reminders = await getKv(`reminders_${user.id}`, []);
    return { reminders };
  }
  if (pathname === '/reminders' && m === 'POST') {
    const reminders = await getKv(`reminders_${user.id}`, []);
    const reminder = {
      id: makeId('rem'),
      conversation_id: body?.conversationId || null,
      message_id: body?.messageId || null,
      remind_at: body?.remindAt,
      note: body?.note || '',
      created_at: new Date().toISOString()
    };
    reminders.push(reminder);
    await setKv(`reminders_${user.id}`, reminders);
    return { reminder };
  }
  if (pathname.startsWith('/reminders/') && m === 'DELETE') {
    const rid = decodeURIComponent(pathname.slice('/reminders/'.length));
    const reminders = (await getKv(`reminders_${user.id}`, [])).filter((r) => String(r.id) !== rid);
    await setKv(`reminders_${user.id}`, reminders);
    return { ok: true };
  }

  // ---- PROFILE SETTINGS / SECURITY ----
  if (pathname === '/profile/settings' && m === 'GET') {
    return { privacySettings: user.privacy_settings || {}, blockedUserIds: [] };
  }
  if (pathname === '/profile/settings' && m === 'PUT') {
    user.privacy_settings = { ...(user.privacy_settings || {}), ...(body || {}) };
    await putRecord(STORES.ACCOUNTS, user);
    return { privacySettings: user.privacy_settings, blockedUserIds: [] };
  }
  if (pathname === '/profile/change-password' && m === 'POST') {
    const ok = await verifyPassword(body?.currentPassword || '', user.password_hash);
    if (!ok) throw buildError('Current password is incorrect', 400);
    if (!body?.newPassword || String(body.newPassword).length < 6) {
      throw buildError('New password must be at least 6 characters', 400);
    }
    user.password_hash = await hashPassword(body.newPassword);
    await putRecord(STORES.ACCOUNTS, user);
    return { ok: true };
  }
  if (pathname === '/profile/delete-account' && m === 'POST') {
    const ok = await verifyPassword(body?.password || '', user.password_hash);
    if (!ok) throw buildError('Incorrect password', 400);
    await deleteRecord(STORES.ACCOUNTS, user.id);
    return { ok: true };
  }
  if (pathname === '/profile/stickers' && m === 'GET') {
    const stickers = await getKv(`stickers_${user.id}`, []);
    return { stickers };
  }
  if (pathname === '/profile/stickers' && m === 'POST') {
    const stickers = await getKv(`stickers_${user.id}`, []);
    const sticker = { id: makeId('stk'), ...(body || {}), created_at: new Date().toISOString() };
    stickers.push(sticker);
    await setKv(`stickers_${user.id}`, stickers);
    return { sticker, stickers };
  }
  if (pathname.startsWith('/profile/user/') && m === 'GET') {
    return { user: toPublicUser(user) };
  }
  if (pathname.startsWith('/profile/starred/') && m === 'POST') {
    return { ok: true };
  }

  // ---- CLEAN LOCAL RESPONSES FOR SOCIAL / AI / SUPPORT ----
  if (pathname === '/notifications') return { notifications: [] };
  if (pathname === '/notifications/unread-count') return { count: 0 };
  if (pathname === '/notifications/read') return { ok: true };
  if (pathname === '/friends') return { friends: [], incoming: [], sent: [], unreadCount: 0, friendsCount: 0 };
  if (pathname === '/message-requests') return { incoming: [], sent: [], unreadCount: 0 };
  if (pathname.startsWith('/calls/active/')) return { call: null };
  if (pathname.startsWith('/calls')) return { calls: [] };
  if (pathname === '/discover/users') return { users: [] };
  if (pathname === '/discover/channels') {
    const channels = (await getAllFromStore(STORES.CONVERSATIONS)).filter((c) => c.owner_id === user.id && c.type === 'channel');
    return { channels };
  }
  if (pathname === '/ai/status') return { configured: false, enabled: false };
  if (pathname === '/ai/conversations') return { conversations: [] };
  if (pathname === '/support/mine') return { tickets: [] };
  if (pathname === '/support' && m === 'POST') return { ok: true, message: 'Saved locally on device' };

  return { ok: true };
}
