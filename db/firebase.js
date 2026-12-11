const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { managementDefaults } = require('./conversationPermissions');
const { initializeApp, getApps } = require('firebase/app');
const {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInAnonymously
} = require('firebase/auth');
const {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  Timestamp,
  arrayUnion,
  arrayRemove
} = require('firebase/firestore');
const {
  getStorage,
  ref: storageRef,
  uploadBytes,
  getBytes,
  deleteObject
} = require('firebase/storage');
const cacheStore = require('./cacheStore');

// Load config from firebase-applet-config.json
const configPath = path.join(__dirname, '..', 'firebase-applet-config.json');
let config = {};
if (fs.existsSync(configPath)) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    console.warn('Could not parse firebase-applet-config.json:', e.message);
  }
}

let firebaseApp = null;
let firestoreDb = null;
let firebaseAuth = null;
let firebaseStorage = null;
let isInitialized = false;
let initPromise = null;

const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
};

function stripUndefined(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)).filter((item) => item !== undefined);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    const cleaned = stripUndefined(v);
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}

function canUseFirestore() {
  return Boolean(firestoreDb && firebaseAuth?.currentUser);
}

function isFirestoreActive() {
  return canUseFirestore();
}

function handleFirestoreError(error, operationType, path = null) {
  const msg = error instanceof Error ? error.message : String(error);
  const isQuota = msg.includes('Quota exceeded') || error?.code === 'resource-exhausted';
  if (isQuota) {
    console.warn(`[Firestore Quota Notice] ${operationType} on ${path || 'unknown'} - using resilient local store.`);
    return;
  }
  const errInfo = {
    error: msg,
    operationType,
    path,
    authInfo: {
      userId: firebaseAuth?.currentUser?.uid || null,
      email: firebaseAuth?.currentUser?.email || null,
      emailVerified: firebaseAuth?.currentUser?.emailVerified ?? null,
      isAnonymous: firebaseAuth?.currentUser?.isAnonymous ?? null,
      tenantId: firebaseAuth?.currentUser?.tenantId || null
    }
  };
  console.warn(`Firestore Error [${operationType}]:`, JSON.stringify(errInfo));
}

async function ensureInit() {
  if (isInitialized && firestoreDb) return firestoreDb;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      if (!getApps().length) {
        firebaseApp = initializeApp(config);
      } else {
        firebaseApp = getApps()[0];
      }
      firebaseAuth = getAuth(firebaseApp);
      try {
        firebaseStorage = getStorage(firebaseApp);
      } catch (e) {
        console.warn('Firebase Storage init notice:', e.message);
      }

      const email = process.env.FIREBASE_SERVICE_EMAIL || '';
      const password = process.env.FIREBASE_SERVICE_PASSWORD || '';
      try {
        if (email && password) {
          await signInWithEmailAndPassword(firebaseAuth, email, password);
        } else {
          await signInAnonymously(firebaseAuth);
        }
      } catch (e) {
        if (email && password && (e.code === 'auth/user-not-found' || e.code === 'auth/invalid-credential')) {
          try {
            await createUserWithEmailAndPassword(firebaseAuth, email, password);
          } catch {
            // ignore
          }
        }
      }

      const dbId = config.firestoreDatabaseId || undefined;
      firestoreDb = getFirestore(firebaseApp, dbId);
      isInitialized = true;

      if (firebaseAuth?.currentUser) {
        console.log('✅ Firebase initialized successfully for DARK CHAT (database:', dbId, ')');
        await Promise.race([
          syncRecentFromFirestore(),
          new Promise((resolve) => setTimeout(resolve, 4000))
        ]);
      } else {
        console.log('ℹ️ DARK CHAT using local resilient store (database:', dbId, '- Firebase service auth not active).');
      }
    } catch (err) {
      console.warn('Firebase init fallback to local resilient store:', err.message);
      isInitialized = true;
    }
    return firestoreDb;
  })();

  return initPromise;
}

async function syncRecentFromFirestore() {
  if (!canUseFirestore()) return;
  try {
    const snap = await getDocs(query(collection(firestoreDb, 'users'), limit(300)));
    for (const d of snap.docs) {
      const u = d.data();
      if (u && u.id) {
        // Do not overwrite local user profile with missing remote fields or older data
        const existing = cacheStore.getUserById(u.id);
        if (existing) {
          const isExistingNewer = new Date(existing.updated_at || 0) >= new Date(u.updated_at || 0);
          const base = isExistingNewer ? { ...u, ...existing } : { ...existing, ...u };
          const merged = { ...base };
          if (existing.display_name && (isExistingNewer || !u.display_name)) merged.display_name = existing.display_name;
          if (existing.email && (isExistingNewer || !u.email)) merged.email = existing.email;
          if (existing.password_hash && (isExistingNewer || !u.password_hash)) merged.password_hash = existing.password_hash;
          if (existing.is_admin === true && (isExistingNewer || u.is_admin === undefined)) merged.is_admin = true;
          if (existing.bio !== undefined && (isExistingNewer || u.bio === undefined)) merged.bio = existing.bio;
          if (existing.avatar_url && (isExistingNewer || !u.avatar_url)) merged.avatar_url = existing.avatar_url;
          cacheStore.setUser(merged);
        } else {
          cacheStore.setUser(u);
        }
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'users');
  }

  try {
    const cSnap = await getDocs(query(collection(firestoreDb, 'conversations'), limit(300)));
    for (const d of cSnap.docs) {
      const c = d.data();
      if (c && c.id) {
        const existing = cacheStore.getConversationById(c.id);
        const existingTs = new Date(existing?.last_message_at || existing?.updated_at || existing?.created_at || 0).getTime();
        const remoteTs = new Date(c.last_message_at || c.updated_at || c.created_at || 0).getTime();
        if (!existing || remoteTs > existingTs) {
          cacheStore.setConversation(c);
        }
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'conversations');
  }

  try {
    const pSnap = await getDocs(query(collection(firestoreDb, 'posts'), orderBy('created_at', 'desc'), limit(100)));
    for (const d of pSnap.docs) {
      const p = d.data();
      if (p && p.id && !cacheStore.getPostById(p.id)) {
        cacheStore.addPost(p);
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'posts');
  }

  try {
    const sSnap = await getDocs(query(collection(firestoreDb, 'statuses'), orderBy('created_at', 'desc'), limit(100)));
    const nowMs = Date.now();
    for (const d of sSnap.docs) {
      const s = d.data();
      if (s && s.id) {
        const createdMs = new Date(s.created_at || 0).getTime();
        const expiresMs = s.expires_at ? new Date(s.expires_at).getTime() : (createdMs + 24 * 60 * 60 * 1000);
        if (expiresMs <= nowMs || (nowMs - createdMs >= 24 * 60 * 60 * 1000)) {
          // Status has expired (>24 hours) - permanently delete from Firestore and cache
          cacheStore.deleteStatus(s.id);
          deleteDoc(doc(firestoreDb, 'statuses', String(s.id))).catch(err => {
            handleFirestoreError(err, OperationType.DELETE, `statuses/${s.id}`);
          });
        } else {
          cacheStore.addStatus(s);
        }
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'statuses');
  }

  try {
    const frSnap = await getDocs(query(collection(firestoreDb, 'friend_requests'), limit(300)));
    for (const d of frSnap.docs) {
      const fr = d.data();
      if (fr && fr.id && !cacheStore.getFriendRequestById(fr.id)) {
        cacheStore.setFriendRequest(fr);
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'friend_requests');
  }

  try {
    const mrSnap = await getDocs(query(collection(firestoreDb, 'message_requests'), limit(300)));
    for (const d of mrSnap.docs) {
      const mr = d.data();
      if (mr && mr.id && !cacheStore.getMessageRequestById(mr.id)) {
        cacheStore.setMessageRequest(mr);
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'message_requests');
  }

  try {
    const stSnap = await getDocs(query(collection(firestoreDb, 'support_tickets'), limit(200)));
    for (const d of stSnap.docs) {
      const t = d.data();
      if (t && t.id && !cacheStore.getSupportTicketById(t.id)) {
        cacheStore.setSupportTicket(t);
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'support_tickets');
  }

  try {
    const remSnap = await getDocs(query(collection(firestoreDb, 'message_reminders'), limit(200)));
    for (const d of remSnap.docs) {
      const r = d.data();
      if (r && r.id && !cacheStore.getMessageReminderById(r.id)) {
        cacheStore.setMessageReminder(r);
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'message_reminders');
  }

  // Run immediate cleanup of any other expired statuses in cache
  cleanupExpiredStatuses();
  cleanupExpiredViewOnceMedia();
}

// ---------------- STORAGE SERVICE ----------------
async function uploadToStorage({ data, mimeType = 'image/jpeg', filename = 'upload.bin', userId = null, visibility = 'public', resourceType = null, viewOnce = false, conversationId = null }) {
  await ensureInit();
  const fileId = 'file_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');

  let base64Data = data;
  let detectedMime = mimeType;
  if (typeof data === 'string' && data.startsWith('data:')) {
    const commaIndex = data.indexOf(',');
    if (commaIndex !== -1) {
      const header = data.slice(0, commaIndex);
      const mimeMatch = header.match(/^data:([^;]+)/);
      if (mimeMatch) detectedMime = mimeMatch[1];
      base64Data = data.slice(commaIndex + 1);
    }
  }
  if (typeof base64Data === 'string') {
    base64Data = base64Data.replace(/\s+/g, '');
  }

  const byteLength = Buffer.from(base64Data || '', 'base64').length;

  const metadata = {
    id: fileId,
    filename,
    mimeType: detectedMime,
    size: byteLength,
    userId: userId ? String(userId) : null,
    visibility,
    resourceType,
    viewOnce: Boolean(viewOnce),
    conversationId: conversationId ? String(conversationId) : null,
    createdAt: new Date().toISOString(),
    data: base64Data
  };

  // Always store in local cache immediately
  cacheStore.setStorageFile(fileId, metadata);

  // Attempt cloud sync if accessible
  if (canUseFirestore() && byteLength <= 700 * 1024) {
    setDoc(doc(firestoreDb, 'storage_files', fileId), stripUndefined(metadata)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `storage_files/${fileId}`);
    });
  }

  const downloadUrl = `/api/storage/files/${fileId}`;
  return { fileId, url: downloadUrl, mimeType: detectedMime, size: byteLength, filename };
}

async function getStorageFile(fileId) {
  const cached = cacheStore.getStorageFile(fileId);
  if (cached && cached.data) {
    return {
      ...cached,
      buffer: Buffer.from(cached.data, 'base64')
    };
  }

  await ensureInit();
  if (!canUseFirestore()) return null;

  try {
    const snap = await getDoc(doc(firestoreDb, 'storage_files', fileId));
    if (snap.exists()) {
      const file = snap.data();
      if (file.data) {
        cacheStore.setStorageFile(fileId, file);
        return { ...file, buffer: Buffer.from(file.data, 'base64') };
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `storage_files/${fileId}`);
  }
  return null;
}

async function deleteStorageFile(fileId) {
  cacheStore.deleteStorageFile(fileId);
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'storage_files', fileId)).catch(err => {
      handleFirestoreError(err, OperationType.DELETE, `storage_files/${fileId}`);
    });
  }
}

async function markStorageFileViewOnce(fileId, convId) {
  if (!fileId) return;
  const cached = cacheStore.getStorageFile(fileId);
  if (cached) {
    const updated = {
      ...cached,
      visibility: 'view_once',
      viewOnce: true,
      conversationId: convId ? String(convId) : cached.conversationId || null
    };
    cacheStore.setStorageFile(fileId, updated);
  }
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'storage_files', fileId), stripUndefined({
      visibility: 'view_once',
      viewOnce: true,
      conversationId: convId ? String(convId) : null
    }), { merge: true }).catch(() => {});
  }
}

// ---------------- USERS ----------------
async function createUser(userData) {
  const id = userData.id || 'u_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const now = new Date().toISOString();
  const user = {
    id,
    nova_id: (userData.novaId || userData.nova_id).trim().toUpperCase(),
    display_name: (userData.displayName || userData.display_name).trim(),
    email: userData.email ? String(userData.email).trim() : null,
    password_hash: userData.passwordHash || userData.password_hash,
    avatar_color: userData.avatarColor || userData.avatar_color || '#0A84FF',
    avatar_url: userData.avatarUrl || userData.avatar_url || null,
    avatar_data: userData.avatarData || userData.avatar_data || null,
    avatar_mime: userData.avatarMime || userData.avatar_mime || null,
    bio: userData.bio || '',
    friends: Array.isArray(userData.friends) ? userData.friends.map(String) : [],
    following: Array.isArray(userData.following) ? userData.following.map(String) : [],
    blocked_user_ids: Array.isArray(userData.blockedUserIds || userData.blocked_user_ids) ? (userData.blockedUserIds || userData.blocked_user_ids).map(String) : [],
    privacy_settings: userData.privacySettings || userData.privacy_settings || {},
    is_verified: !!userData.isVerified || !!userData.is_verified,
    is_admin: !!userData.isAdmin || !!userData.is_admin,
    number_locked: !!userData.numberLocked || !!userData.number_locked,
    is_banned: !!userData.isBanned || !!userData.is_banned,
    ban_reason: userData.banReason || userData.ban_reason || null,
    created_at: userData.createdAt || now,
    updated_at: userData.updatedAt || now,
    last_seen: userData.lastSeen || now
  };

  clearNegativeUserCache(id);

  // 1. Immediately store in local cache
  cacheStore.setUser(user);

  // 2. Attempt Firestore sync
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'users', id), stripUndefined(user)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `users/${id}`);
    });
  }

  return user;
}

const NEGATIVE_USER_TTL_MS = 10 * 1000;
const negativeUserCache = new Map();

function isNegativeUserCached(id) {
  const ts = negativeUserCache.get(String(id));
  if (!ts) return false;
  if (Date.now() - ts > NEGATIVE_USER_TTL_MS) {
    negativeUserCache.delete(String(id));
    return false;
  }
  return true;
}

function setNegativeUserCache(id) {
  if (id) negativeUserCache.set(String(id), Date.now());
}

function clearNegativeUserCache(id) {
  if (id) negativeUserCache.delete(String(id));
}

async function getUserById(id) {
  if (!id) return null;
  const strId = String(id);
  const cached = cacheStore.getUserById(strId);
  if (cached) {
    clearNegativeUserCache(strId);
    return cached;
  }
  if (isNegativeUserCached(strId)) return null;

  await ensureInit();
  if (!canUseFirestore()) return null;
  try {
    const snap = await getDoc(doc(firestoreDb, 'users', strId));
    if (snap.exists()) {
      const u = snap.data();
      clearNegativeUserCache(strId);
      cacheStore.setUser(u);
      return u;
    } else {
      setNegativeUserCache(strId);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${id}`);
  }
  return null;
}

async function getUsersByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return new Map();
  const uniqueIds = Array.from(new Set(ids.filter(Boolean).map(String)));
  const map = new Map();
  const missing = [];

  for (const id of uniqueIds) {
    const cached = cacheStore.getUserById(id);
    if (cached) {
      map.set(id, cached);
    } else if (!isNegativeUserCached(id)) {
      missing.push(id);
    }
  }

  if (missing.length > 0) {
    await Promise.all(missing.map(async (id) => {
      const u = await getUserById(id);
      if (u) map.set(id, u);
    }));
  }

  return map;
}

async function getUserByNovaId(novaId) {
  if (!novaId) return null;
  const cached = cacheStore.getUserByNovaId(novaId);
  if (cached) return cached;

  await ensureInit();
  if (!canUseFirestore()) return null;
  const clean = String(novaId).replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toUpperCase();
  const compact = clean.replace(/[\s()-]/g, '');
  const candidates = Array.from(new Set([
    clean,
    compact,
    compact.startsWith('+') ? compact : `+${compact}`
  ].filter(Boolean)));
  for (const cand of candidates) {
    try {
      const q = query(
        collection(firestoreDb, 'users'),
        where('nova_id', '==', cand),
        limit(1)
      );
      const snap = await getDocs(q);
      if (!snap.empty) {
        const u = snap.docs[0].data();
        if (u?.id) clearNegativeUserCache(u.id);
        cacheStore.setUser(u);
        return u;
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'users');
    }
  }
  return null;
}

async function getUserByEmail(email) {
  if (!email) return null;
  const cached = cacheStore.getUserByEmail(email);
  if (cached) return cached;

  await ensureInit();
  if (!canUseFirestore()) return null;
  const clean = String(email).trim();
  const candidates = Array.from(new Set([clean, clean.toLowerCase()]));
  for (const val of candidates) {
    try {
      const q = query(
        collection(firestoreDb, 'users'),
        where('email', '==', val),
        limit(1)
      );
      const snap = await getDocs(q);
      if (!snap.empty) {
        const u = snap.docs[0].data();
        if (u?.id) clearNegativeUserCache(u.id);
        cacheStore.setUser(u);
        return u;
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'users');
    }
  }
  return null;
}

async function findLoginCandidates(identifier) {
  await ensureInit();
  const list = cacheStore.findLoginCandidates(identifier);
  if (list.length) return list;

  const raw = String(identifier || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!raw) return [];
  const byEmail = raw.includes('@') ? await getUserByEmail(raw) : null;
  if (byEmail) return [byEmail];
  const byNova = await getUserByNovaId(raw);
  return byNova ? [byNova] : [];
}

async function updateUser(id, updates) {
  const mapped = {};
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined) mapped[k] = v;
  }
  mapped.updated_at = new Date().toISOString();

  if (id) clearNegativeUserCache(id);
  let updated = cacheStore.updateUser(id, mapped);
  if (!updated) {
    const fetched = await getUserById(id);
    if (fetched) {
      updated = cacheStore.updateUser(id, mapped);
    }
  }

  await ensureInit();
  if (canUseFirestore() && updated) {
    setDoc(doc(firestoreDb, 'users', String(id)), stripUndefined(updated), { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `users/${id}`);
    });
  }

  return updated;
}

async function getAllUsers(search = '', limitCount = 100) {
  return cacheStore.getAllUsers(search, limitCount);
}

async function getUserCount() {
  return cacheStore.getUserCount();
}

function getDarkPairMenu() {
  return [
    '╔══════════════════╗',
    '║  DARK BOT',
    '╠══════════════════╣',
    '║ 👑 𝗢𝗪𝗡𝗘𝗥',
    '║ ┠ .ping',
    '║ ┠ .uptime',
    '║ ┠ .self',
    '║ ┠ .block <user>',
    '║ ┠ .unblock <user>',
    '║ ┠ .channeljid',
    '║ ┖ .getchanneljid <code>',
    '╠══════════════════╣',
    '║ 🔎 𝗨𝗧𝗜𝗟𝗜𝗧𝗬',
    '║ ┖ .chatjid',
    '╠══════════════════╣',
    '║ 🛡️ 𝗚𝗥𝗢𝗨𝗣 𝗠𝗔𝗡𝗔𝗚𝗘𝗠𝗘𝗡𝗧',
    '║ ┠ .promote <user>',
    '║ ┠ .demote <user>',
    '║ ┠ .kick <user>',
    '║ ┖ .groupinfo',
    '╠══════════════════╣',
    '║ 🛠️ 𝗧𝗢𝗢𝗟𝗦',
    '║ ┖ .owner',
    '╠══════════════════╣',
    '║  📲',
    '╚══════════════════╝'
  ].join('\n');
}

async function getDarkBotCommandReply(content, userId, conversationId) {
  const text = String(content || '').trim();
  const parts = text.split(/\s+/);
  const command = (parts[0] || '').toLowerCase();
  const user = await getUserById(userId);
  const conv = conversationId ? await getConversationById(conversationId) : null;
  const role = conv?.members?.[userId]?.role || (conv?.owner_id === userId ? 'owner' : null);
  const isGroup = conv?.type === 'group';
  const isChannel = conv?.type === 'channel';
  const target = parts[1] ? await getUserByNovaId(parts[1].replace(/[<>@]/g, '').toUpperCase()) : null;
  const requireGroupAdmin = () => {
    if (!isGroup) return 'This command only works in a group.';
    if (!['owner', 'admin'].includes(role)) return 'Only the group owner or an admin can use this command.';
    return null;
  };

  if (command === '.ping') return null;
  if (command === '.menu') return getDarkPairMenu();
  if (command === '.uptime') return `DARK BOT uptime: ${Math.floor(process.uptime())} seconds`;
  if (command === '.self') return `DARK BOT is paired to ${user?.display_name || 'your account'} (${user?.nova_id || 'unknown ID'})`;
  if (command === '.owner') {
    const admins = (process.env.ADMIN_NOVA_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
    return admins.length ? `DARK BOT admin: ${admins[0]}` : 'DARK BOT is configured by the server administrator.';
  }
  if (command === '.chatjid') return conv ? `Chat JID: ${conv.id}` : 'Chat context unavailable.';
  if (command === '.channeljid') return isChannel ? `Channel JID: ${conv.id}` : 'This command only works in a channel.';
  if (command === '.getchanneljid') {
    if (!parts[1]) return 'Use .getchanneljid <invite-code>';
    return conv?.invite_code === parts[1].toUpperCase() ? `Channel JID: ${conv.id}` : 'That channel code does not match this channel.';
  }
  if (command === '.block') {
    if (!target) return 'Use .block <DARK-CHAT-ID>';
    if (target.id === userId) return 'You cannot block yourself.';
    await updateUser(userId, { blocked_user_ids: Array.from(new Set([...(user.blocked_user_ids || []), target.id])) });
    return `${target.display_name} has been blocked.`;
  }
  if (command === '.unblock') {
    if (!target) return 'Use .unblock <DARK-CHAT-ID>';
    await updateUser(userId, { blocked_user_ids: (user.blocked_user_ids || []).filter(id => String(id) !== String(target.id)) });
    return `${target.display_name} has been unblocked.`;
  }
  if (['.promote', '.demote', '.kick'].includes(command)) {
    const denied = requireGroupAdmin();
    if (denied) return denied;
    if (!target) return `Use ${command} <DARK-CHAT-ID>`;
    if (!(conv.member_ids || []).includes(target.id)) return 'That user is not in this group.';
    if (command === '.promote') {
      if (role !== 'owner') return 'Only the owner can promote admins.';
      await updateConversation(conv.id, { [`members.${target.id}`]: { role: 'admin', joined_at: conv.members?.[target.id]?.joined_at || new Date().toISOString() } });
      return `${target.display_name} is now an admin.`;
    }
    if (command === '.demote') {
      if (role !== 'owner') return 'Only the owner can demote admins.';
      if (conv.members?.[target.id]?.role === 'owner') return 'The owner cannot be demoted.';
      await updateConversation(conv.id, { [`members.${target.id}`]: { role: 'member', joined_at: conv.members?.[target.id]?.joined_at || new Date().toISOString() } });
      return `${target.display_name} is now a member.`;
    }
    if (command === '.kick') {
      if (conv.members?.[target.id]?.role === 'owner') return 'The owner cannot be removed.';
      await removeConversationMember(conv.id, target.id);
      return `${target.display_name} was removed from the group.`;
    }
  }
  if (command === '.groupinfo') {
    if (!isGroup) return 'This command only works in a group.';
    return `Group: ${conv.name || 'Unnamed'}\nMembers: ${(conv.member_ids || []).length}\nOwner: ${conv.owner_id || 'unknown'}${conv.invite_code ? `\nInvite: ${conv.invite_code}` : ''}`;
  }
  return null;
}

async function getDarkPairReply(content, userId) {
  const text = String(content || '').trim();
  const parts = text.split(/\s+/);
  const command = (parts[0] || '').toLowerCase();
  if (/^\d{6}$/.test(text)) {
    const currentUser = await getUserById(userId);
    if (!currentUser?.dark_pair_code) return 'No active Dark code found. Send /pair YOUR-DARK-CHAT-ID first.';
    if (currentUser.dark_pair_code_consumed || currentUser.dark_pair_code !== text) return 'That Dark code is invalid. Send /pair YOUR-DARK-CHAT-ID to generate a new one.';
    if (new Date(currentUser.dark_pair_code_expires_at).getTime() < Date.now()) return 'That Dark code has expired. Send /pair YOUR-DARK-CHAT-ID to generate a new one.';
    const linkedAt = new Date().toISOString();
    await updateUser(userId, { dark_pair_code_consumed: true, dark_pair_code_consumed_at: linkedAt, dark_pair_linked: true, dark_pair_linked_at: linkedAt });
    return 'DARK PAIR is now paired with your account. Send /menu to see available commands.';
  }
  if (command === '/start' || command === '/menu') {
    return getDarkPairMenu();
  }
  if (command === '/pair') {
    const novaId = (parts[1] || '').toUpperCase();
    const currentUser = await getUserById(userId);
    if (!novaId) return `Use this format with your own ID: /pair ${currentUser?.nova_id || 'DARK-CHAT-ID'}`;
    const target = await getUserByNovaId(novaId);
    if (!target || target.is_banned || String(target.id) !== String(userId)) {
      return [
        'That DARK CHAT ID does not match the account currently signed in.',
        `Use your own ID: /pair ${currentUser?.nova_id || 'DARK-CHAT-ID'}`
      ].join('\n');
    }
    const code = String(crypto.randomInt(100000, 1000000));
    await updateUser(userId, {
      dark_pair_code: code,
      dark_pair_code_created_at: new Date().toISOString(),
      dark_pair_code_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      dark_pair_code_consumed: false,
      dark_pair_linked: false
    });
    return [`Your Dark code is: ${code}`, '', 'Reply with the six-digit code in this chat to confirm pairing.'].join('\n');
  }
  return 'Send /start to see the DARK PAIR menu.';
}

async function deleteUser(id) {
  negativeUserCache.add(String(id));
  cacheStore.deleteUser(id);
  await ensureInit();
  if (firestoreDb && firebaseAuth?.currentUser) {
    deleteDoc(doc(firestoreDb, 'users', String(id))).catch(err => {
      handleFirestoreError(err, OperationType.DELETE, `users/${id}`);
    });
  }
  return true;
}

// ---------------- CONVERSATIONS ----------------
async function createConversation(data) {
  const id = data.id || 'c_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const now = new Date().toISOString();
  const conv = {
    id,
    type: data.type, // 'dm' | 'group' | 'channel' | 'notes'
    name: data.name || null,
    avatar_color: data.avatarColor || data.avatar_color || '#8E8E93',
    avatar_url: data.avatarUrl || data.avatar_url || null,
    owner_id: data.ownerId || data.owner_id || null,
    is_verified: Boolean(data.isVerified || data.is_verified),
    invite_code: data.inviteCode || data.invite_code || null,
    member_ids: data.memberIds || data.member_ids || [],
    members: data.members || {},
    ...managementDefaults(data),
    last_message: null,
    last_message_at: null,
    last_sender_id: null,
    pinned: Boolean(data.pinned),
    archived: Boolean(data.archived),
    muted: Boolean(data.muted),
    wallpaper: data.wallpaper || null,
    created_at: now
  };

  if (conv.owner_id && !conv.member_ids.includes(conv.owner_id)) {
    conv.member_ids.push(conv.owner_id);
    conv.members[conv.owner_id] = { role: 'owner', joined_at: now };
  }

  cacheStore.setConversation(conv);

  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'conversations', id), stripUndefined(conv)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `conversations/${id}`);
    });
  }

  return conv;
}

async function getConversationById(id) {
  if (!id) return null;
  const cached = cacheStore.getConversationById(id);
  if (cached) return cached;

  await ensureInit();
  if (!canUseFirestore()) return null;
  try {
    const snap = await getDoc(doc(firestoreDb, 'conversations', String(id)));
    if (snap.exists()) {
      const c = snap.data();
      cacheStore.setConversation(c);
      return c;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `conversations/${id}`);
  }
  return null;
}

async function getAllChannels(search = '') {
  const term = String(search || '').trim().toLowerCase();
  const all = cacheStore.getAllConversations();
  return all
    .filter(c => c.type === 'channel')
    .filter(channel => !term || `${channel.name || ''} ${channel.invite_code || ''}`.toLowerCase().includes(term));
}

async function getConversationsForUser(userId) {
  await ensureDarkPairConversation(userId);

  await ensureInit();
  if (firestoreDb && firebaseAuth?.currentUser && userId) {
    try {
      const q = query(
        collection(firestoreDb, 'conversations'),
        where('member_ids', 'array-contains', String(userId))
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const c = d.data();
        if (c && c.id) {
          const existing = cacheStore.getConversationById(c.id);
          const existingTs = new Date(existing?.last_message_at || existing?.updated_at || existing?.created_at || 0).getTime();
          const remoteTs = new Date(c.last_message_at || c.updated_at || c.created_at || 0).getTime();
          if (!existing || remoteTs > existingTs) {
            cacheStore.setConversation(c);
          }
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'conversations');
    }
  }

  let list = cacheStore.getAllConversations().filter(c =>
    (c.member_ids || []).includes(String(userId))
  );

  const currentUser = await getUserById(userId);

  const otherDmIds = [];
  for (const conv of list) {
    if (conv.type === 'dm') {
      const otherId = (conv.member_ids || []).find(mid => String(mid) !== String(userId));
      if (otherId) otherDmIds.push(otherId);
    }
  }
  const dmUsersMap = await getUsersByIds(otherDmIds);

  for (const conv of list) {
    conv.role = conv.owner_id === userId ? 'owner' : (conv.members?.[userId]?.role || 'member');
    const memberMeta = conv.members?.[userId] || {};
    const isLastSenderMe = conv.last_sender_id && String(conv.last_sender_id) === String(userId);
    conv.marked_unread = Boolean(memberMeta.marked_unread);
    conv.last_read_at = memberMeta.last_read_at || null;

    if (memberMeta.marked_unread) {
      conv.unread_count = Math.max(1, typeof memberMeta.unread_count === 'number' ? memberMeta.unread_count : 1);
    } else if (isLastSenderMe || !conv.last_message_at) {
      conv.unread_count = 0;
    } else if (memberMeta.last_read_at && new Date(memberMeta.last_read_at).getTime() >= new Date(conv.last_message_at).getTime()) {
      conv.unread_count = 0;
    } else if (typeof memberMeta.unread_count === 'number' && memberMeta.unread_count > 0) {
      conv.unread_count = memberMeta.unread_count;
    } else {
      if (memberMeta.joined_at && new Date(memberMeta.joined_at).getTime() > new Date(conv.last_message_at).getTime()) {
        conv.unread_count = 0;
      } else {
        conv.unread_count = Math.max(1, typeof memberMeta.unread_count === 'number' ? memberMeta.unread_count : 1);
      }
    }

    if (conv.type === 'dm') {
      const otherId = (conv.member_ids || []).find(mid => String(mid) !== String(userId));
      if (otherId) {
        const other = dmUsersMap.get(String(otherId));
        if (other) {
          const hideLastSeen = other.privacy_settings?.lastSeen === false;
          const hideOnline = other.privacy_settings?.online === false;
          conv.name = other.display_name;
          conv.avatar_color = other.avatar_color;
          conv.other_user = {
            id: other.id,
            nova_id: other.nova_id,
            display_name: other.display_name,
            avatar_color: other.avatar_color,
            avatar_url: other.avatar_url,
            is_verified: other.is_verified,
            last_seen: hideLastSeen ? null : (other.last_seen || null),
            hide_last_seen: hideLastSeen,
            hide_online: hideOnline
          };
          conv.blocked_by_me = (currentUser?.blocked_user_ids || []).includes(String(other.id));
          conv.blocked_me = (other.blocked_user_ids || []).includes(String(userId));
        }
      }
    }
  }

  list.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
    const timeA = new Date(a.last_message_at || a.created_at || 0).getTime();
    const timeB = new Date(b.last_message_at || b.created_at || 0).getTime();
    return timeB - timeA;
  });

  return list;
}

async function ensureDarkPairConversation(userId) {
  if (!userId || String(userId) === 'u_dark_pair') return null;
  const existing = await findDmBetween(userId, 'u_dark_pair');
  if (existing) return existing;
  const now = new Date().toISOString();
  return createConversation({
    id: `dm_dark_pair_${String(userId)}`,
    type: 'dm',
    ownerId: 'u_dark_pair',
    memberIds: [String(userId), 'u_dark_pair'],
    members: {
      [String(userId)]: { role: 'member', joined_at: now },
      u_dark_pair: { role: 'owner', joined_at: now }
    }
  });
}

async function getConversationByInviteCode(inviteCode) {
  const normalizedCode = String(inviteCode || '').trim().toUpperCase();
  if (!normalizedCode) return null;

  const cached = cacheStore.getAllConversations().find(
    (c) => String(c.invite_code || '').toUpperCase() === normalizedCode
  );
  if (cached) return cached;

  await ensureInit();
  if (!canUseFirestore()) return null;

  try {
    const q = query(
      collection(firestoreDb, 'conversations'),
      where('invite_code', '==', normalizedCode),
      limit(1)
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      const conv = snap.docs[0].data();
      if (conv && conv.id) cacheStore.setConversation(conv);
      return conv;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'conversations');
  }
  return null;
}

async function findDmBetween(user1Id, user2Id) {
  const u1 = String(user1Id);
  const u2 = String(user2Id);
  const all = cacheStore.getAllConversations();
  for (const c of all) {
    if (c.type === 'dm' && c.member_ids && c.member_ids.includes(u1) && c.member_ids.includes(u2)) {
      return c;
    }
  }

  await ensureInit();
  if (canUseFirestore()) {
    try {
      const q = query(
        collection(firestoreDb, 'conversations'),
        where('member_ids', 'array-contains', u1)
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const c = d.data();
        if (c && c.id) {
          cacheStore.setConversation(c);
          if (c.type === 'dm' && Array.isArray(c.member_ids) && c.member_ids.includes(u2)) {
            return c;
          }
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'conversations');
    }
  }
  return null;
}

async function findNotesForUser(userId) {
  const uid = String(userId);
  const all = cacheStore.getAllConversations();
  for (const c of all) {
    if (c.type === 'notes') {
      const members = c.member_ids || Object.keys(c.members || {});
      if (members.map(String).includes(uid)) return c;
    }
  }

  await ensureInit();
  if (canUseFirestore()) {
    try {
      const q = query(
        collection(firestoreDb, 'conversations'),
        where('member_ids', 'array-contains', uid)
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const c = d.data();
        if (c && c.id) {
          cacheStore.setConversation(c);
          if (c.type === 'notes') return c;
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'conversations');
    }
  }
  return null;
}

async function updateConversation(id, updates) {
  const updated = cacheStore.updateConversation(id, updates);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'conversations', String(id)), stripUndefined(updated || updates), { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `conversations/${id}`);
    });
  }
  return updated;
}

async function deleteConversation(id) {
  cacheStore.deleteConversation(id);
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'conversations', String(id))).catch(err => {
      handleFirestoreError(err, OperationType.DELETE, `conversations/${id}`);
    });
  }
  return true;
}

async function addConversationMember(convId, userId, role = 'member') {
  const conv = await getConversationById(convId);
  if (!conv) return null;
  const memberIds = conv.member_ids || [];
  if (!memberIds.includes(String(userId))) memberIds.push(String(userId));
  const members = conv.members || {};
  members[String(userId)] = { role, joined_at: new Date().toISOString() };
  await updateConversation(convId, { member_ids: memberIds, members });
  return true;
}

async function removeConversationMember(convId, userId) {
  const conv = await getConversationById(convId);
  if (!conv) return false;
  const memberIds = (conv.member_ids || []).filter(id => id !== String(userId));
  const members = { ...(conv.members || {}) };
  delete members[String(userId)];
  await updateConversation(convId, { member_ids: memberIds, members });
  return true;
}

async function getConversationMembers(convId) {
  const conv = await getConversationById(convId);
  if (!conv) return [];
  const memberIds = conv.member_ids || [];
  const usersMap = await getUsersByIds(memberIds);
  const result = [];
  for (const uid of memberIds) {
    const user = usersMap.get(String(uid));
    if (user) {
      result.push({
        id: user.id,
        nova_id: user.nova_id,
        display_name: user.display_name,
        avatar_color: user.avatar_color,
        avatar_url: user.avatar_url,
        avatar_data: user.avatar_data,
        is_verified: user.is_verified,
        role: conv.members?.[uid]?.role || (conv.owner_id === uid ? 'owner' : 'member'),
        muted_until: conv.members?.[uid]?.muted_until || null
      });
    }
  }
  return result;
}

// ---------------- MESSAGES ----------------
const viewOnceMediaTokens = new Map(); // token -> { fileId, userId, convId, messageId, expiresAt, kind }
const viewOnceInflight = new Set();

function issueViewOnceMediaToken({ fileId, userId, convId, messageId, kind }) {
  const token = crypto.randomBytes(24).toString('hex');
  const ttlMs = (kind === 'video' || kind === 'audio' || kind === 'voice') ? 2 * 60 * 1000 : 45 * 1000;
  viewOnceMediaTokens.set(token, {
    fileId: String(fileId),
    userId: String(userId),
    convId: String(convId),
    messageId: String(messageId),
    kind: kind || 'file',
    used: false,
    expiresAt: Date.now() + ttlMs
  });
  return token;
}

function verifyViewOnceMediaToken(token, fileId, userId) {
  if (!token) return { ok: false, status: 403, error: 'View Once access token required' };
  const entry = viewOnceMediaTokens.get(String(token));
  if (!entry) return { ok: false, status: 410, error: 'This View Once media has expired' };
  if (Date.now() > entry.expiresAt) {
    viewOnceMediaTokens.delete(String(token));
    return { ok: false, status: 410, error: 'This View Once media has expired' };
  }
  if (String(entry.fileId) !== String(fileId)) {
    return { ok: false, status: 403, error: 'Invalid View Once media token' };
  }
  if (userId && String(entry.userId) !== String(userId)) {
    return { ok: false, status: 403, error: 'Not authorized for this View Once media' };
  }
  // Single fetch for images/files; range streaming allowed during short window for audio/video
  const isStreamable = entry.kind === 'video' || entry.kind === 'audio' || entry.kind === 'voice';
  if (!isStreamable && entry.used) {
    return { ok: false, status: 410, error: 'This View Once media has already been viewed' };
  }
  entry.used = true;
  return { ok: true, entry };
}

function extractStorageFileId(url) {
  if (!url || typeof url !== 'string') return null;
  if (!url.includes('/api/storage/files/')) return null;
  return url.split('/api/storage/files/')[1]?.split('?')[0] || null;
}

function sanitizeMessageForViewer(msg, viewerUserId) {
  if (!msg) return msg;
  const copy = { ...msg };
  if (!copy.view_once) {
    if (!copy.media_data && copy.media_url) copy.media_data = copy.media_url;
    return copy;
  }

  const uid = viewerUserId ? String(viewerUserId) : '';
  const isSender = uid && String(copy.sender_id) === uid;
  const consumedMap = copy.view_once_consumed_by || {};
  const consumedCount = Object.keys(consumedMap).length;
  const expiredByTime = Boolean(copy.view_once_expires_at && new Date(copy.view_once_expires_at).getTime() <= Date.now());
  const consumedByMe = Boolean(uid && consumedMap[uid]);
  const consumed = isSender ? (consumedCount > 0 || Boolean(copy.view_once_expired_global)) : (consumedByMe || Boolean(copy.view_once_expired_global) || expiredByTime);

  copy.view_once_kind = copy.media_type || (copy.code_snippet ? 'code' : 'text');
  copy.view_once_consumed = consumed;
  copy.view_once_consumed_count = consumedCount;
  copy.view_once_expired = Boolean(copy.view_once_expired_global || expiredByTime);
  // Never expose unconsumed or consumed secret View Once payloads in list/sync responses
  copy.content = null;
  copy.media_url = null;
  copy.media_data = null;
  copy.code_snippet = null;
  copy.location = null;
  copy.shared_contact = null;
  return copy;
}

async function createMessage(convId, msgData) {
  const id = (msgData.id && !String(msgData.id).startsWith('temp_'))
    ? String(msgData.id)
    : ('m_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'));
  const now = new Date().toISOString();
  const isViewOnce = Boolean(msgData.viewOnce ?? msgData.view_once);
  const codeSnippet = msgData.codeSnippet || msgData.code_snippet || null;
  const normalizedCode = codeSnippet && typeof codeSnippet === 'object' && codeSnippet.code
    ? {
        language: String(codeSnippet.language || 'javascript').slice(0, 32),
        code: String(codeSnippet.code).slice(0, 30000),
        filename: codeSnippet.filename ? String(codeSnippet.filename).slice(0, 120) : null
      }
    : null;

  const rawLocation = msgData.location || null;
  const normalizedLocation = rawLocation && typeof rawLocation === 'object' && Number.isFinite(Number(rawLocation.lat)) && Number.isFinite(Number(rawLocation.lng))
    ? {
        lat: Number(rawLocation.lat),
        lng: Number(rawLocation.lng),
        label: rawLocation.label ? String(rawLocation.label).slice(0, 160) : null,
        address: rawLocation.address ? String(rawLocation.address).slice(0, 240) : null,
        accuracy: Number.isFinite(Number(rawLocation.accuracy)) ? Math.round(Number(rawLocation.accuracy)) : null
      }
    : null;

  const rawContact = msgData.sharedContact || msgData.shared_contact || null;
  const normalizedContact = rawContact && typeof rawContact === 'object' && (rawContact.novaId || rawContact.displayName || rawContact.id)
    ? {
        id: rawContact.id ? String(rawContact.id) : null,
        displayName: String(rawContact.displayName || rawContact.display_name || 'DARK CHAT User').slice(0, 80),
        novaId: String(rawContact.novaId || rawContact.nova_id || '').slice(0, 60),
        avatarUrl: rawContact.avatarUrl || rawContact.avatar_url || null,
        avatarColor: rawContact.avatarColor || rawContact.avatar_color || '#1a73e8',
        isVerified: Boolean(rawContact.isVerified ?? rawContact.is_verified)
      }
    : null;

  const derivedMediaType = msgData.mediaType || msgData.media_type
    || (normalizedCode ? 'code' : (normalizedLocation ? 'location' : (normalizedContact ? 'contact' : null)));

  const isSystemCall = Boolean(msgData.systemGenerated === true && derivedMediaType === 'call' && msgData.callLog && typeof msgData.callLog === 'object');
  const normalizedCallLog = isSystemCall
    ? {
        call_id: msgData.callLog.call_id ? String(msgData.callLog.call_id) : null,
        kind: msgData.callLog.kind === 'video' ? 'video' : 'voice',
        state: String(msgData.callLog.state || 'ended'),
        initiator_id: msgData.callLog.initiator_id ? String(msgData.callLog.initiator_id) : null,
        target_user_id: msgData.callLog.target_user_id ? String(msgData.callLog.target_user_id) : null,
        is_group: Boolean(msgData.callLog.is_group),
        started_at: msgData.callLog.started_at || null,
        answered_at: msgData.callLog.answered_at || null,
        ended_at: msgData.callLog.ended_at || null,
        duration_seconds: (msgData.callLog.answered && msgData.callLog.duration_seconds != null && Number.isFinite(Number(msgData.callLog.duration_seconds)) && Number(msgData.callLog.duration_seconds) >= 0)
          ? Math.round(Number(msgData.callLog.duration_seconds))
          : null,
        answered: Boolean(msgData.callLog.answered),
        system_generated: true
      }
    : null;

  const message = {
    id,
    conversation_id: String(convId),
    sender_id: String(msgData.senderId || msgData.sender_id),
    content: msgData.content || null,
    media_type: derivedMediaType,
    media_url: msgData.mediaUrl || msgData.media_url || null,
    media_data: msgData.mediaData || msgData.media_data || null,
    media_mime: msgData.mediaMime || msgData.media_mime || null,
    media_duration: msgData.mediaDuration || msgData.media_duration || null,
    file_name: msgData.fileName || msgData.file_name || null,
    file_size: msgData.fileSize || msgData.file_size || null,
    code_snippet: normalizedCode,
    location: normalizedLocation,
    shared_contact: normalizedContact,
    call_log: normalizedCallLog,
    system_generated: isSystemCall,
    waveform: Array.isArray(msgData.waveform) ? msgData.waveform.slice(0, 40) : null,
    reply_to_id: msgData.replyToId || msgData.reply_to_id || null,
    status_reply: msgData.statusReply || msgData.status_reply || null,
    forwarded_from_id: msgData.forwardedFromId || msgData.forwarded_from_id || null,
    forwarded_from_meta: msgData.forwardedFromMeta || msgData.forwarded_from_meta || null,
    view_once: isViewOnce,
    view_once_consumed_by: {},
    view_once_expired_global: false,
    view_once_expires_at: isViewOnce ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString() : null,
    deleted_for_everyone: false,
    deleted_at: null,
    edited_at: null,
    pinned_at: null,
    pinned_by: null,
    read_at: null,
    reactions: [],
    saved_by: [],
    hidden_by: [],
    created_at: now
  };

  cacheStore.addMessage(convId, message);

  if (isViewOnce && message.media_url) {
    const voFileId = extractStorageFileId(message.media_url);
    if (voFileId) {
      markStorageFileViewOnce(voFileId, convId).catch(() => {});
    }
  }

  let preview = message.content;
  if (message.view_once) {
    preview = '👁️ View once message';
  } else if (message.media_type === 'call' && normalizedCallLog) {
    const mode = normalizedCallLog.kind === 'video' ? 'Video call' : 'Voice call';
    if (normalizedCallLog.state === 'missed') preview = `Missed ${mode.toLowerCase()}`;
    else if (normalizedCallLog.state === 'declined') preview = `Declined ${mode.toLowerCase()}`;
    else if (normalizedCallLog.state === 'cancelled') preview = `Cancelled ${mode.toLowerCase()}`;
    else if (normalizedCallLog.state === 'busy') preview = `Busy · ${mode}`;
    else if (normalizedCallLog.answered && normalizedCallLog.duration_seconds != null) {
      const secs = normalizedCallLog.duration_seconds;
      const mins = Math.floor(secs / 60);
      const rem = secs % 60;
      preview = `${mode} · ${mins}:${String(rem).padStart(2, '0')}`;
    } else {
      preview = mode;
    }
  } else if (!preview) {
    if (message.media_type === 'sticker') preview = 'Sticker';
    else if (message.media_type === 'image') preview = '📷 Photo';
    else if (message.media_type === 'voice' || message.media_type === 'audio') preview = 'Voice note';
    else if (message.media_type === 'video') preview = '🎥 Video';
    else if (message.media_type === 'location') preview = `📍 ${normalizedLocation?.label || 'Shared location'}`;
    else if (message.media_type === 'contact') preview = `👤 Contact: ${normalizedContact?.displayName || 'Contact'}`;
    else if (message.media_type === 'code') preview = `💻 ${normalizedCode?.language || 'Code'} snippet`;
    else if (message.media_type === 'zip' || message.media_type === 'file') preview = `📎 ${message.file_name || 'File'}`;
    else preview = 'Attachment';
  }

  const conv = cacheStore.getConversationById(convId);
  let members = {};
  if (conv) {
    members = { ...(conv.members || {}) };
    const memberIds = Array.from(new Set([...(conv.member_ids || []), ...Object.keys(members)]));
    for (const mid of memberIds) {
      const current = members[mid] || {};
      if (String(mid) === String(message.sender_id)) {
        members[mid] = { ...current, last_read_at: now, unread_count: 0, marked_unread: false };
      } else {
        members[mid] = { ...current, unread_count: (current.unread_count || 0) + 1 };
      }
    }
  }

  cacheStore.updateConversation(convId, {
    last_message: preview,
    last_message_at: now,
    last_sender_id: message.sender_id,
    members
  });

  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'conversations', String(convId), 'messages', id), stripUndefined(message)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `conversations/${convId}/messages/${id}`);
    });
    setDoc(doc(firestoreDb, 'conversations', String(convId)), stripUndefined({
      last_message: preview,
      last_message_at: now,
      last_sender_id: message.sender_id,
      members
    }), { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}`);
    });
  }

  return message;
}

async function consumeViewOnceMessage(convId, messageId, userId) {
  const uid = String(userId);
  const lockKey = `${messageId}:${uid}`;
  if (viewOnceInflight.has(lockKey)) {
    throw createHttpError('View Once request already in progress', 409);
  }
  viewOnceInflight.add(lockKey);

  try {
    const conv = await getConversationById(convId);
    if (!conv || !(conv.member_ids || []).map(String).includes(uid)) {
      throw createHttpError('Not a member of this conversation', 403);
    }

    const msg = await getMessageById(convId, messageId);
    if (!msg || String(msg.conversation_id) !== String(convId)) {
      throw createHttpError('Message not found', 404);
    }
    if (!msg.view_once) {
      throw createHttpError('This is not a View Once message', 400);
    }
    if (msg.deleted_for_everyone) {
      throw createHttpError('This message has been deleted', 410);
    }
    if (String(msg.sender_id) === uid) {
      throw createHttpError('The sender cannot open their own View Once message', 403);
    }
    if (msg.view_once_expired_global || (msg.view_once_expires_at && new Date(msg.view_once_expires_at).getTime() <= Date.now())) {
      throw createHttpError('This message has expired', 410);
    }
    const existingMap = msg.view_once_consumed_by || {};
    if (existingMap[uid]) {
      throw createHttpError('This message has expired', 410);
    }

    const now = new Date().toISOString();
    const nextConsumedBy = { ...existingMap, [uid]: now };
    const kind = msg.media_type || (msg.code_snippet ? 'code' : 'text');

    let viewOnceUrl = null;
    const rawMediaUrl = msg.media_url || msg.media_data || null;
    const fileId = extractStorageFileId(rawMediaUrl);
    if (fileId) {
      const token = issueViewOnceMediaToken({
        fileId,
        userId: uid,
        convId,
        messageId: msg.id,
        kind
      });
      viewOnceUrl = `/api/storage/files/${fileId}?vot=${encodeURIComponent(token)}`;
    } else if (rawMediaUrl) {
      viewOnceUrl = rawMediaUrl;
    }

    const revealed = {
      id: msg.id,
      conversation_id: String(convId),
      sender_id: msg.sender_id,
      content: msg.content || null,
      media_type: msg.media_type || null,
      media_mime: msg.media_mime || null,
      media_duration: msg.media_duration || null,
      waveform: msg.waveform || null,
      code_snippet: msg.code_snippet || null,
      file_name: msg.file_name || null,
      file_size: msg.file_size || null,
      view_once_kind: kind,
      view_once_url: viewOnceUrl,
      consumed_at: now
    };

    const nonSenderMembers = (conv.member_ids || []).map(String).filter((mid) => mid !== String(msg.sender_id));
    const allConsumed = nonSenderMembers.length === 0 || nonSenderMembers.every((mid) => Boolean(nextConsumedBy[mid]));

    const updates = {
      view_once_consumed_by: nextConsumedBy,
      read_at: msg.read_at || now
    };

    if (allConsumed) {
      updates.view_once_expired_global = true;
      updates.content = null;
      updates.code_snippet = null;
      updates.media_url = null;
      updates.media_data = null;
      if (fileId) {
        const deleteDelayMs = (kind === 'video' || kind === 'audio' || kind === 'voice') ? 125 * 1000 : 48 * 1000;
        setTimeout(() => {
          deleteStorageFile(fileId).catch(() => {});
        }, deleteDelayMs);
      }
    }

    await updateMessage(convId, msg.id, updates);

    return {
      revealed,
      allConsumed,
      consumedBy: nextConsumedBy,
      consumedAt: now
    };
  } finally {
    viewOnceInflight.delete(lockKey);
  }
}

async function cleanupExpiredViewOnceMedia() {
  const nowMs = Date.now();
  const allConvs = cacheStore.getAllConversations();
  for (const conv of allConvs) {
    const msgs = cacheStore.getMessages(conv.id);
    for (const m of msgs) {
      if (!m.view_once) continue;
      const expired = m.view_once_expires_at && new Date(m.view_once_expires_at).getTime() <= nowMs;
      if (expired && !m.view_once_expired_global) {
        const fid = extractStorageFileId(m.media_url || m.media_data);
        if (fid) deleteStorageFile(fid).catch(() => {});
        await updateMessage(conv.id, m.id, {
          view_once_expired_global: true,
          content: null,
          code_snippet: null,
          media_url: null,
          media_data: null
        });
      }
    }
  }
}

setInterval(() => {
  cleanupExpiredViewOnceMedia().catch(() => {});
}, 5 * 60 * 1000).unref();

async function getMessages(convId, { limitCount = 50, beforeTime = null, userId = null } = {}) {
  await ensureInit();
  if (firestoreDb && firebaseAuth?.currentUser && convId) {
    try {
      let q;
      if (beforeTime) {
        q = query(
          collection(firestoreDb, 'conversations', String(convId), 'messages'),
          where('created_at', '<', String(beforeTime)),
          orderBy('created_at', 'desc'),
          limit(limitCount)
        );
      } else {
        q = query(
          collection(firestoreDb, 'conversations', String(convId), 'messages'),
          orderBy('created_at', 'desc'),
          limit(limitCount)
        );
      }
      const snap = await getDocs(q);
      if (!snap.empty) {
        for (const d of snap.docs) {
          const data = d.data();
          if (data && data.id && !cacheStore.getMessageById(convId, data.id)) {
            cacheStore.addMessage(convId, data);
          }
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `conversations/${convId}/messages`);
    }
  }

  let msgs = cacheStore.getMessages(convId);

  if (userId) {
    msgs = msgs.filter(m => !(m.hidden_by || []).includes(String(userId)));
  }

  if (beforeTime) {
    const beforeMs = new Date(beforeTime).getTime();
    msgs = msgs.filter(m => new Date(m.created_at).getTime() < beforeMs);
  }

  msgs.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  msgs = msgs.slice(0, limitCount);

  const senderIds = msgs.map(m => m.sender_id).filter(Boolean);
  const sendersMap = await getUsersByIds(senderIds);

  const sanitized = [];
  for (const m of msgs) {
    const sender = sendersMap.get(String(m.sender_id));
    const enriched = sanitizeMessageForViewer(m, userId);
    enriched.display_name = sender?.display_name || 'Unknown';
    enriched.avatar_color = sender?.avatar_color || '#0A84FF';
    enriched.avatar_url = sender?.avatar_url || null;
    enriched.is_verified = sender?.is_verified || false;
    enriched.saved_by_me = userId ? (m.saved_by || []).includes(String(userId)) : false;
    sanitized.push(enriched);
  }

  return sanitized.reverse();
}

async function getMessageById(convId, messageId) {
  if (!messageId) return null;
  let msg = cacheStore.getMessageById(convId, messageId);
  if (msg) return msg;
  await ensureInit();
  if (canUseFirestore() && convId) {
    try {
      const snap = await getDoc(doc(firestoreDb, 'conversations', String(convId), 'messages', String(messageId)));
      if (snap.exists()) {
        const data = snap.data();
        cacheStore.addMessage(convId, data);
        return data;
      }
    } catch (err) {
      try {
        const q = query(
          collection(firestoreDb, 'conversations', String(convId), 'messages'),
          where('id', '==', String(messageId)),
          limit(1)
        );
        const qSnap = await getDocs(q);
        if (!qSnap.empty) {
          const data = qSnap.docs[0].data();
          cacheStore.addMessage(convId, data);
          return data;
        }
      } catch (e2) {}
    }
  }
  return null;
}

async function updateMessage(convId, messageId, updates) {
  const updated = cacheStore.updateMessage(convId, messageId, updates);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'conversations', String(convId), 'messages', String(messageId)), stripUndefined(updated || updates), { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}/messages/${messageId}`);
    });
  }
  return updated;
}

async function markConversationRead(convId, readerUserId) {
  const readAt = new Date().toISOString();
  const uid = String(readerUserId);
  const conv = cacheStore.getConversationById(convId);
  if (conv) {
    const members = { ...(conv.members || {}) };
    members[uid] = {
      ...(members[uid] || {}),
      last_read_at: readAt,
      unread_count: 0,
      marked_unread: false
    };
    cacheStore.updateConversation(convId, { members });
  }

  const msgs = cacheStore.getMessages(convId);
  const messageIds = msgs
    .filter(m => String(m.sender_id) !== uid && !m.read_at)
    .map(m => m.id);

  for (const id of messageIds) {
    cacheStore.updateMessage(convId, id, { read_at: readAt });
  }

  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'conversations', String(convId)), {
      members: {
        [uid]: {
          last_read_at: readAt,
          unread_count: 0,
          marked_unread: false
        }
      }
    }, { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}`);
    });
  }

  return { messageIds, readAt };
}

async function markConversationUnread(convId, userId) {
  const conv = await getConversationById(convId);
  if (!conv) return null;
  const uid = String(userId);
  const members = { ...(conv.members || {}) };
  const current = members[uid] || {};
  const nextCount = Math.max(1, Number(current.unread_count || 0));
  members[uid] = {
    ...current,
    unread_count: nextCount,
    marked_unread: true
  };
  cacheStore.updateConversation(convId, { members });
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'conversations', String(convId)), {
      members: {
        [uid]: {
          unread_count: nextCount,
          marked_unread: true
        }
      }
    }, { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}`);
    });
  }
  return { unreadCount: nextCount, markedUnread: true };
}

function messageMatchesFilter(m, filter = 'all') {
  if (!filter || filter === 'all') return true;
  if (m.view_once) return false;
  if (filter === 'media') return ['image', 'video'].includes(m.media_type);
  if (filter === 'files') return ['file', 'zip'].includes(m.media_type) || Boolean(m.file_name);
  if (filter === 'voice') return ['voice', 'audio'].includes(m.media_type);
  if (filter === 'code') return m.media_type === 'code' || Boolean(m.code_snippet);
  if (filter === 'links') return /https?:\/\/[^\s]+/i.test(String(m.content || ''));
  return true;
}

function messageMatchesQuery(m, term) {
  if (!term) return true;
  if (m.view_once) return false;
  const t = term.toLowerCase();
  if (m.content && m.content.toLowerCase().includes(t)) return true;
  if (m.file_name && m.file_name.toLowerCase().includes(t)) return true;
  if (m.code_snippet) {
    if (String(m.code_snippet.language || '').toLowerCase().includes(t)) return true;
    if (String(m.code_snippet.filename || '').toLowerCase().includes(t)) return true;
    if (String(m.code_snippet.code || '').toLowerCase().includes(t)) return true;
  }
  return false;
}

async function searchMessagesFiltered({ userId, conversationId = null, q = '', filter = 'all', limitCount = 60 }) {
  const uid = String(userId);
  const term = String(q || '').trim().toLowerCase();
  const allowedFilters = new Set(['all', 'media', 'files', 'links', 'voice', 'code']);
  const activeFilter = allowedFilters.has(filter) ? filter : 'all';

  let convs = [];
  if (conversationId) {
    const c = await getConversationById(conversationId);
    if (c && (c.member_ids || []).map(String).includes(uid)) {
      convs = [c];
    }
  } else {
    convs = cacheStore.getAllConversations().filter((c) => (c.member_ids || []).map(String).includes(uid));
  }

  const hits = [];
  const neededUserIds = new Set();

  for (const conv of convs) {
    const msgs = cacheStore.getMessages(conv.id);
    for (const m of msgs) {
      if (m.deleted_for_everyone) continue;
      if ((m.hidden_by || []).map(String).includes(uid)) continue;
      if (m.view_once) continue;
      if (!messageMatchesFilter(m, activeFilter)) continue;
      if (!messageMatchesQuery(m, term)) continue;
      if (m.sender_id) neededUserIds.add(String(m.sender_id));
      if (conv.type === 'dm') {
        const otherId = (conv.member_ids || []).find((mid) => String(mid) !== uid);
        if (otherId) neededUserIds.add(String(otherId));
      }
      hits.push({ msg: m, conv });
    }
  }

  const usersMap = await getUsersByIds(Array.from(neededUserIds));
  const formatted = hits.map(({ msg, conv }) => {
    const sender = usersMap.get(String(msg.sender_id));
    let convName = conv.name || 'Chat';
    if (conv.type === 'dm') {
      const otherId = (conv.member_ids || []).find((mid) => String(mid) !== uid);
      const other = otherId ? usersMap.get(String(otherId)) : null;
      convName = other?.display_name || conv.name || 'Direct Message';
    }
    return {
      id: msg.id,
      conversation_id: conv.id,
      conversation_name: convName,
      conversation_type: conv.type,
      content: msg.content || (msg.code_snippet ? `${msg.code_snippet.language} snippet` : (msg.file_name || msg.media_type || '')),
      media_type: msg.media_type,
      media_url: msg.media_url,
      file_name: msg.file_name,
      file_size: msg.file_size,
      code_snippet: msg.code_snippet ? { language: msg.code_snippet.language, filename: msg.code_snippet.filename, code: msg.code_snippet.code.slice(0, 140) } : null,
      created_at: msg.created_at,
      sender_id: msg.sender_id,
      display_name: sender?.display_name || 'User'
    };
  });

  formatted.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return formatted.slice(0, limitCount);
}

async function searchMessages(convId, queryText) {
  const msgs = cacheStore.getMessages(convId);
  const term = String(queryText || '').toLowerCase();
  const results = [];
  for (const m of msgs) {
    if (!m.deleted_for_everyone && !m.view_once && messageMatchesQuery(m, term)) {
      const sender = await getUserById(m.sender_id);
      results.push({
        id: m.id,
        conversation_id: m.conversation_id,
        content: m.content || m.file_name || (m.code_snippet ? m.code_snippet.language : ''),
        created_at: m.created_at,
        sender_id: m.sender_id,
        display_name: sender?.display_name || 'User',
        media_type: m.media_type,
        reply_to_id: m.reply_to_id,
        edited_at: m.edited_at
      });
    }
  }
  results.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return results.slice(0, 50);
}

// ---------------- STATUSES ----------------
async function createStatus({ userId, content, bgColor, mediaUrl, mediaType, mediaMime }) {
  const id = 's_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const now = new Date();
  // Status expires automatically and permanently after exactly 24 hours
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const status = {
    id,
    user_id: String(userId),
    content: content ? content.trim().slice(0, 300) : '',
    bg_color: bgColor || '#0A84FF',
    media_url: mediaUrl || null,
    media_type: mediaType || null,
    media_mime: mediaMime || null,
    created_at: now.toISOString(),
    expires_at: expiresAt,
    viewers: [],
    reactions: {}
  };

  cacheStore.addStatus(status);

  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'statuses', id), stripUndefined(status)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `statuses/${id}`);
    });
  }

  return status;
}

async function getActiveStatuses(viewerUserId) {
  await ensureInit();
  const nowMs = Date.now();
  if (canUseFirestore()) {
    try {
      const snap = await getDocs(query(
        collection(firestoreDb, 'statuses'),
        orderBy('created_at', 'desc'),
        limit(100)
      ));
      if (!snap.empty) {
        for (const d of snap.docs) {
          const s = d.data();
          if (s && s.id) {
            const createdMs = new Date(s.created_at || 0).getTime();
            const expiresMs = s.expires_at ? new Date(s.expires_at).getTime() : (createdMs + 24 * 60 * 60 * 1000);
            if (expiresMs <= nowMs || (nowMs - createdMs >= 24 * 60 * 60 * 1000)) {
              // Permanently delete expired status (>24h) from Firestore and cache
              cacheStore.deleteStatus(s.id);
              deleteDoc(doc(firestoreDb, 'statuses', String(s.id))).catch(err => {
                handleFirestoreError(err, OperationType.DELETE, `statuses/${s.id}`);
              });
            } else {
              cacheStore.addStatus(s);
            }
          }
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'statuses');
    }
  }

  const all = cacheStore.getStatuses();
  const active = [];

  const statusUserIds = all.map(s => s.user_id).filter(Boolean);
  const statusAuthorsMap = await getUsersByIds(statusUserIds);

  for (const s of all) {
    const createdMs = new Date(s.created_at || 0).getTime();
    const expiresMs = s.expires_at ? new Date(s.expires_at).getTime() : (createdMs + 24 * 60 * 60 * 1000);
    if (expiresMs <= nowMs || (nowMs - createdMs >= 24 * 60 * 60 * 1000)) {
      // Auto-delete permanently after 24 hours
      cacheStore.deleteStatus(s.id);
      if (canUseFirestore()) {
        deleteDoc(doc(firestoreDb, 'statuses', String(s.id))).catch(err => {
          handleFirestoreError(err, OperationType.DELETE, `statuses/${s.id}`);
        });
      }
      continue;
    }

    // Strict Status Privacy: only accepted friends (and the author) can view status updates
    if (!(await canViewUserStatus(viewerUserId, s.user_id))) {
      continue;
    }

    const author = statusAuthorsMap.get(String(s.user_id));
    active.push({
      id: s.id,
      content: s.content,
      bg_color: s.bg_color,
      media_url: s.media_url,
      media_type: s.media_type || null,
      media_mime: s.media_mime || null,
      created_at: s.created_at,
      expires_at: s.expires_at || new Date(createdMs + 24 * 60 * 60 * 1000).toISOString(),
      user_id: s.user_id,
      nova_id: author?.nova_id || '',
      display_name: author?.display_name || 'User',
      avatar_color: author?.avatar_color || '#0A84FF',
      avatar_url: author?.avatar_url || null,
      is_verified: author?.is_verified || false,
      viewed: viewerUserId ? (s.viewers || []).includes(String(viewerUserId)) : false,
      reactions: s.reactions || {},
      reaction_count: Object.keys(s.reactions || {}).length,
      my_reaction: viewerUserId ? (s.reactions || {})[String(viewerUserId)] || null : null
    });
  }
  active.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return active;
}

async function markStatusViewed(statusId, viewerUserId) {
  const s = cacheStore.getStatusById(statusId);
  if (!s) return false;
  const viewers = s.viewers || [];
  if (!viewers.includes(String(viewerUserId))) {
    viewers.push(String(viewerUserId));
    cacheStore.updateStatus(statusId, { viewers });
    await ensureInit();
    if (canUseFirestore()) {
      setDoc(doc(firestoreDb, 'statuses', String(statusId)), {
        viewers
      }, { merge: true }).catch(err => {
        handleFirestoreError(err, OperationType.UPDATE, `statuses/${statusId}`);
      });
    }
  }
  return true;
}

async function deleteStatus(statusId, userId, isAdmin = false) {
  const s = cacheStore.getStatusById(statusId);
  if (!s) return false;
  if (!isAdmin && String(s.user_id) !== String(userId)) return false;
  cacheStore.deleteStatus(statusId);
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'statuses', String(statusId))).catch(err => {
      handleFirestoreError(err, OperationType.DELETE, `statuses/${statusId}`);
    });
  }
  // If attached media exists in storage, clean it up
  if (s.media_url && typeof s.media_url === 'string' && s.media_url.includes('/api/storage/files/')) {
    const fileId = s.media_url.split('/api/storage/files/')[1]?.split('?')[0];
    if (fileId) {
      deleteStorageFile(fileId).catch(() => {});
    }
  }
  return true;
}

async function cleanupExpiredStatuses() {
  const nowMs = Date.now();
  const all = cacheStore.getStatuses();
  let count = 0;
  for (const s of all) {
    const createdMs = new Date(s.created_at || 0).getTime();
    const expiresMs = s.expires_at ? new Date(s.expires_at).getTime() : (createdMs + 24 * 60 * 60 * 1000);
    if (expiresMs <= nowMs || (nowMs - createdMs >= 24 * 60 * 60 * 1000)) {
      cacheStore.deleteStatus(s.id);
      if (canUseFirestore()) {
        deleteDoc(doc(firestoreDb, 'statuses', String(s.id))).catch(err => {
          handleFirestoreError(err, OperationType.DELETE, `statuses/${s.id}`);
        });
      }
      count++;
    }
  }
  if (count > 0) {
    console.log(`🧹 Cleaned up and permanently deleted ${count} expired statuses (>24h).`);
  }
}

// Clean up expired statuses periodically every 60 seconds
setInterval(cleanupExpiredStatuses, 60 * 1000).unref();

async function reactToStatus(statusId, userId, emoji) {
  const s = cacheStore.getStatusById(statusId);
  if (!s) return null;
  const clean = String(emoji || '').trim().slice(0, 16);
  if (!clean) return null;
  const reactions = { ...(s.reactions || {}) };
  if (reactions[String(userId)] === clean) delete reactions[String(userId)];
  else reactions[String(userId)] = clean;
  cacheStore.updateStatus(statusId, { reactions });
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'statuses', String(statusId)), { reactions }, { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `statuses/${statusId}`);
    });
  }
  return {
    reactions,
    reaction_count: Object.keys(reactions).length,
    my_reaction: reactions[String(userId)] || null
  };
}

async function getUserStickerPacks(userId) {
  const user = await getUserById(userId);
  const packs = user?.sticker_packs || [];
  if (!packs.length) {
    return [{ id: 'default', name: 'My stickers', stickers: [] }];
  }
  return packs;
}

async function saveUserStickerPacks(userId, packs) {
  await updateUser(userId, { sticker_packs: packs });
  return packs;
}

async function addStickerToPack(userId, { packId, packName, sticker }) {
  const packs = await getUserStickerPacks(userId);
  let pack = packs.find((p) => p.id === packId || (packName && p.name === packName));
  if (!pack) {
    pack = {
      id: packId || ('pack_' + Date.now()),
      name: (packName || 'My stickers').slice(0, 40),
      stickers: []
    };
    packs.push(pack);
  }
  const entry = {
    id: sticker.id || ('stk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
    url: sticker.url,
    mime: sticker.mime || 'image/png',
    type: sticker.type || 'image',
    created_at: new Date().toISOString()
  };
  pack.stickers = [entry, ...(pack.stickers || []).filter((s) => s.url !== entry.url)].slice(0, 80);
  await saveUserStickerPacks(userId, packs);
  return { packs, sticker: entry, pack };
}

// ---------------- POSTS & COMMENTS ----------------
async function createPost({ userId, caption, imageUrl, imageMime, mediaItems = [], quotePostId = null }) {
  const id = 'p_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const now = new Date().toISOString();

  let quotePost = null;
  if (quotePostId) {
    const orig = cacheStore.getPostById(quotePostId);
    if (orig) {
      const origAuthor = await getUserById(orig.user_id);
      quotePost = {
        id: orig.id,
        user_id: orig.user_id,
        caption: orig.caption || '',
        image_url: orig.image_url || orig.image_data || null,
        media_items: orig.media_items || [],
        display_name: origAuthor?.display_name || 'User',
        nova_id: origAuthor?.nova_id || '',
        avatar_url: origAuthor?.avatar_url || null,
        avatar_color: origAuthor?.avatar_color || '#0A84FF',
        is_verified: Boolean(origAuthor?.is_verified),
        created_at: orig.created_at
      };
    }
  }

  const normalizedMedia = Array.isArray(mediaItems) && mediaItems.length > 0
    ? mediaItems
    : (imageUrl ? [{ url: imageUrl, mime: imageMime || 'image/jpeg', type: String(imageMime).startsWith('video/') ? 'video' : 'image' }] : []);

  const post = {
    id,
    user_id: String(userId),
    caption: caption ? caption.trim().slice(0, 500) : '',
    image_url: normalizedMedia[0]?.url || imageUrl || null,
    image_data: normalizedMedia[0]?.url || imageUrl || null,
    image_mime: normalizedMedia[0]?.mime || imageMime || null,
    media_items: normalizedMedia,
    quote_post_id: quotePostId || null,
    quote_post: quotePost,
    likes: [],
    reposts: [],
    bookmarks: [],
    comment_count: 0,
    created_at: now
  };

  cacheStore.addPost(post);

  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'posts', id), stripUndefined(post)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `posts/${id}`);
    });
  }

  const author = await getUserById(userId);
  return {
    ...post,
    nova_id: author?.nova_id || '',
    display_name: author?.display_name || 'User',
    avatar_color: author?.avatar_color || '#0A84FF',
    avatar_url: author?.avatar_url || null,
    is_verified: Boolean(author?.is_verified),
    like_count: 0,
    liked_by_me: false,
    repost_count: 0,
    reposted_by_me: false,
    bookmark_count: 0,
    bookmarked_by_me: false,
    comment_count: 0
  };
}

async function getPosts(currentUserId, limitCount = 50, feedType = 'for-you') {
  await ensureInit();
  if (firestoreDb && firebaseAuth?.currentUser) {
    try {
      const snap = await getDocs(query(
        collection(firestoreDb, 'posts'),
        orderBy('created_at', 'desc'),
        limit(limitCount)
      ));
      if (!snap.empty) {
        for (const d of snap.docs) {
          const p = d.data();
          if (p && p.id && !cacheStore.getPostById(p.id)) {
            cacheStore.addPost(p);
          }
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'posts');
    }
  }

  let followingSet = null;
  if (feedType === 'following' && currentUserId) {
    const me = await getUserById(currentUserId);
    const list = Array.isArray(me?.following) ? me.following.map(String) : [];
    followingSet = new Set(list);
    // User always sees their own posts in following feed as well
    followingSet.add(String(currentUserId));
  }

  const all = cacheStore.getPosts();
  const posts = [];

  const neededUserIds = [];
  for (const p of all) {
    if (followingSet && !followingSet.has(String(p.user_id))) {
      continue;
    }
    if (p.user_id) neededUserIds.push(p.user_id);
    if (p.quote_post_id) {
      const qp = cacheStore.getPostById(p.quote_post_id);
      if (qp && qp.user_id) neededUserIds.push(qp.user_id);
    } else if (p.quote_post?.user_id) {
      neededUserIds.push(p.quote_post.user_id);
    }
  }
  const postAuthorsMap = await getUsersByIds(neededUserIds);

  for (const p of all) {
    if (followingSet && !followingSet.has(String(p.user_id))) {
      continue;
    }
    const author = postAuthorsMap.get(String(p.user_id));
    let quotePost = p.quote_post || null;
    if (p.quote_post_id) {
      const qp = cacheStore.getPostById(p.quote_post_id);
      if (qp) {
        const qAuthor = postAuthorsMap.get(String(qp.user_id));
        quotePost = {
          id: qp.id,
          user_id: qp.user_id,
          caption: qp.caption || '',
          image_url: qp.image_url || qp.image_data || null,
          media_items: qp.media_items || [],
          display_name: qAuthor?.display_name || quotePost?.display_name || 'User',
          nova_id: qAuthor?.nova_id || quotePost?.nova_id || '',
          avatar_url: qAuthor ? (qAuthor.avatar_url || null) : (quotePost?.avatar_url || null),
          avatar_color: qAuthor?.avatar_color || quotePost?.avatar_color || '#0A84FF',
          is_verified: qAuthor ? Boolean(qAuthor.is_verified) : Boolean(quotePost?.is_verified),
          created_at: qp.created_at
        };
      } else if (quotePost && quotePost.user_id) {
        const qAuthor = postAuthorsMap.get(String(quotePost.user_id));
        if (qAuthor) {
          quotePost = {
            ...quotePost,
            display_name: qAuthor.display_name || quotePost.display_name,
            nova_id: qAuthor.nova_id || quotePost.nova_id,
            avatar_url: qAuthor.avatar_url || null,
            avatar_color: qAuthor.avatar_color || '#0A84FF',
            is_verified: Boolean(qAuthor.is_verified)
          };
        }
      }
    }

    const rawImage = p.image_url || p.image_data;
    const mediaItems = Array.isArray(p.media_items) && p.media_items.length > 0
      ? p.media_items
      : (rawImage ? [{ url: rawImage, mime: p.image_mime || 'image/jpeg', type: String(p.image_mime).startsWith('video/') ? 'video' : 'image' }] : []);

    posts.push({
      id: p.id,
      caption: p.caption,
      image_url: rawImage,
      image_data: rawImage,
      image_mime: p.image_mime,
      media_items: mediaItems,
      created_at: p.created_at,
      user_id: p.user_id,
      nova_id: author?.nova_id || '',
      display_name: author?.display_name || 'User',
      avatar_color: author?.avatar_color || '#0A84FF',
      avatar_url: author?.avatar_url || null,
      is_verified: Boolean(author?.is_verified),
      like_count: (p.likes || []).length,
      liked_by_me: currentUserId ? (p.likes || []).includes(String(currentUserId)) : false,
      repost_count: (p.reposts || []).length,
      reposted_by_me: currentUserId ? (p.reposts || []).includes(String(currentUserId)) : false,
      bookmark_count: (p.bookmarks || []).length,
      bookmarked_by_me: currentUserId ? (p.bookmarks || []).includes(String(currentUserId)) : false,
      quote_post: quotePost,
      quote_post_id: p.quote_post_id || null,
      comment_count: p.comment_count || 0
    });
  }
  posts.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return posts.slice(0, limitCount);
}

async function getPostDetails(postId, currentUserId) {
  await ensureInit();
  let p = cacheStore.getPostById(postId);
  if (!p && canUseFirestore()) {
    try {
      const snap = await getDoc(doc(firestoreDb, 'posts', String(postId)));
      if (snap.exists()) {
        p = snap.data();
        cacheStore.addPost(p);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `posts/${postId}`);
    }
  }
  if (!p) return null;
  const author = await getUserById(p.user_id);
  let quotePost = p.quote_post || null;
  if (p.quote_post_id) {
    const qp = cacheStore.getPostById(p.quote_post_id);
    if (qp) {
      const qAuthor = await getUserById(qp.user_id);
      quotePost = {
        id: qp.id,
        user_id: qp.user_id,
        caption: qp.caption || '',
        image_url: qp.image_url || qp.image_data || null,
        media_items: qp.media_items || [],
        display_name: qAuthor?.display_name || quotePost?.display_name || 'User',
        nova_id: qAuthor?.nova_id || quotePost?.nova_id || '',
        avatar_url: qAuthor ? (qAuthor.avatar_url || null) : (quotePost?.avatar_url || null),
        avatar_color: qAuthor?.avatar_color || quotePost?.avatar_color || '#0A84FF',
        is_verified: qAuthor ? Boolean(qAuthor.is_verified) : Boolean(quotePost?.is_verified),
        created_at: qp.created_at
      };
    } else if (quotePost && quotePost.user_id) {
      const qAuthor = await getUserById(quotePost.user_id);
      if (qAuthor) {
        quotePost = {
          ...quotePost,
          display_name: qAuthor.display_name || quotePost.display_name,
          nova_id: qAuthor.nova_id || quotePost.nova_id,
          avatar_url: qAuthor.avatar_url || null,
          avatar_color: qAuthor.avatar_color || '#0A84FF',
          is_verified: Boolean(qAuthor.is_verified)
        };
      }
    }
  }

  const rawImage = p.image_url || p.image_data;
  const mediaItems = Array.isArray(p.media_items) && p.media_items.length > 0
    ? p.media_items
    : (rawImage ? [{ url: rawImage, mime: p.image_mime || 'image/jpeg', type: String(p.image_mime).startsWith('video/') ? 'video' : 'image' }] : []);

  return {
    id: p.id,
    caption: p.caption,
    image_url: rawImage,
    image_data: rawImage,
    image_mime: p.image_mime,
    media_items: mediaItems,
    created_at: p.created_at,
    user_id: p.user_id,
    nova_id: author?.nova_id || '',
    display_name: author?.display_name || 'User',
    avatar_color: author?.avatar_color || '#0A84FF',
    avatar_url: author?.avatar_url || null,
    is_verified: Boolean(author?.is_verified),
    like_count: (p.likes || []).length,
    liked_by_me: currentUserId ? (p.likes || []).includes(String(currentUserId)) : false,
    repost_count: (p.reposts || []).length,
    reposted_by_me: currentUserId ? (p.reposts || []).includes(String(currentUserId)) : false,
    bookmark_count: (p.bookmarks || []).length,
    bookmarked_by_me: currentUserId ? (p.bookmarks || []).includes(String(currentUserId)) : false,
    quote_post: quotePost,
    quote_post_id: p.quote_post_id || null,
    comment_count: p.comment_count || 0
  };
}

async function deletePost(postId, userId, allowAdmin = false) {
  const p = cacheStore.getPostById(postId);
  if (!p) return false;
  if (!allowAdmin && p.user_id !== String(userId)) return false;
  cacheStore.deletePost(postId);
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'posts', String(postId))).catch(err => {
      handleFirestoreError(err, OperationType.DELETE, `posts/${postId}`);
    });
  }
  return true;
}

async function togglePostLike(postId, userId) {
  const p = cacheStore.getPostById(postId);
  if (!p) return null;
  const likes = p.likes || [];
  const uid = String(userId);
  const liked = likes.includes(uid);
  let nextLikes = [];
  if (liked) {
    nextLikes = likes.filter(id => id !== uid);
  } else {
    nextLikes = [...likes, uid];
  }
  cacheStore.updatePost(postId, { likes: nextLikes });
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'posts', String(postId)), { likes: nextLikes }, { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `posts/${postId}`);
    });
  }
  return { liked: !liked, likeCount: nextLikes.length };
}

async function togglePostRepost(postId, userId) {
  const p = cacheStore.getPostById(postId);
  if (!p) return null;
  const reposts = p.reposts || [];
  const uid = String(userId);
  const reposted = reposts.includes(uid);
  let nextReposts = [];
  if (reposted) {
    nextReposts = reposts.filter(id => id !== uid);
  } else {
    nextReposts = [...reposts, uid];
  }
  cacheStore.updatePost(postId, { reposts: nextReposts });
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'posts', String(postId)), { reposts: nextReposts }, { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `posts/${postId}`);
    });
  }
  return { reposted: !reposted, repostCount: nextReposts.length };
}

async function togglePostBookmark(postId, userId) {
  const p = cacheStore.getPostById(postId);
  if (!p) return null;
  const bookmarks = p.bookmarks || [];
  const uid = String(userId);
  const bookmarked = bookmarks.includes(uid);
  let nextBookmarks = [];
  if (bookmarked) {
    nextBookmarks = bookmarks.filter(id => id !== uid);
  } else {
    nextBookmarks = [...bookmarks, uid];
  }
  cacheStore.updatePost(postId, { bookmarks: nextBookmarks });
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'posts', String(postId)), { bookmarks: nextBookmarks }, { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `posts/${postId}`);
    });
  }
  return { bookmarked: !bookmarked, bookmarkCount: nextBookmarks.length };
}

async function toggleFollowUser(currentUserId, targetUserId) {
  const uid = String(currentUserId);
  const tid = String(targetUserId);
  if (uid === tid) return { following: false, error: 'Cannot follow yourself' };
  const user = await getUserById(uid);
  if (!user) return { following: false };
  const currentList = Array.isArray(user.following) ? user.following.map(String) : [];
  const isFollowing = currentList.includes(tid);
  let nextList;
  if (isFollowing) {
    nextList = currentList.filter(id => id !== tid);
  } else {
    nextList = [...currentList, tid];
  }
  await updateUser(uid, { following: nextList });
  return { following: !isFollowing, followingCount: nextList.length };
}

async function addPostComment(postId, { userId, content }) {
  const commentId = 'pcm_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const now = new Date().toISOString();
  const comment = {
    id: commentId,
    post_id: String(postId),
    user_id: String(userId),
    content: content.trim().slice(0, 500),
    created_at: now
  };

  cacheStore.addComment(postId, comment);

  const post = cacheStore.getPostById(postId);
  const newCommentCount = (post?.comment_count || 0) + 1;
  if (post) {
    cacheStore.updatePost(postId, { comment_count: newCommentCount });
  }

  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'posts', String(postId), 'comments', commentId), stripUndefined(comment)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `posts/${postId}/comments/${commentId}`);
    });
    setDoc(doc(firestoreDb, 'posts', String(postId)), { comment_count: newCommentCount }, { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `posts/${postId}`);
    });
  }

  const author = await getUserById(userId);
  return {
    ...comment,
    display_name: author?.display_name || 'User',
    avatar_color: author?.avatar_color || '#0A84FF',
    avatar_url: author?.avatar_url || null,
    is_verified: author?.is_verified || false
  };
}

async function getPostComments(postId) {
  await ensureInit();
  if (canUseFirestore()) {
    try {
      const snap = await getDocs(query(
        collection(firestoreDb, 'posts', String(postId), 'comments'),
        orderBy('created_at', 'asc'),
        limit(100)
      ));
      if (!snap.empty) {
        for (const d of snap.docs) {
          const c = d.data();
          if (c && c.id) cacheStore.addComment(postId, c);
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `posts/${postId}/comments`);
    }
  }

  const comments = cacheStore.getComments(postId);
  const result = [];
  const seenIds = new Set();
  const commentUserIds = comments.map(c => c.user_id).filter(Boolean);
  const commentAuthorsMap = await getUsersByIds(commentUserIds);

  for (const c of comments) {
    if (seenIds.has(c.id)) continue;
    seenIds.add(c.id);
    const author = commentAuthorsMap.get(String(c.user_id));
    result.push({
      id: c.id,
      content: c.content,
      created_at: c.created_at,
      display_name: author?.display_name || 'User',
      avatar_color: author?.avatar_color || '#0A84FF',
      avatar_url: author?.avatar_url || null,
      is_verified: author?.is_verified || false
    });
  }
  result.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  return result;
}

// ---------------- NOTIFICATIONS ----------------
async function createNotification({ userId, actorId, type, payload = {} }) {
  const id = 'n_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const notif = {
    id,
    user_id: String(userId),
    actor_id: actorId ? String(actorId) : null,
    type,
    payload,
    read_at: null,
    created_at: new Date().toISOString()
  };
  cacheStore.addNotification(notif);
  return notif;
}

async function getNotifications(userId, limitCount = 50) {
  const list = cacheStore.getNotifications(userId);
  const result = [];
  const actorIds = list.map(n => n.actor_id).filter(Boolean);
  const actorsMap = await getUsersByIds(actorIds);

  for (const n of list) {
    let actorName = 'Someone';
    if (n.actor_id) {
      const actor = actorsMap.get(String(n.actor_id));
      if (actor) actorName = actor.display_name;
    }
    result.push({
      ...n,
      actor_name: actorName
    });
  }
  result.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return result.slice(0, limitCount);
}

async function getUnreadNotificationCount(userId) {
  const notifs = await getNotifications(userId);
  return notifs.filter(n => !n.read_at).length;
}

async function markNotificationsRead(userId, notifId = null) {
  const now = new Date().toISOString();
  if (notifId) {
    cacheStore.updateNotification(userId, notifId, { read_at: now });
  } else {
    const notifs = cacheStore.getNotifications(userId);
    for (const n of notifs) {
      if (!n.read_at) {
        cacheStore.updateNotification(userId, n.id, { read_at: now });
      }
    }
  }
  return true;
}

// ---------------- CALL SESSIONS ----------------
async function createCallSession({ id, conversationId, initiatorId, targetUserId, kind, isGroup = false, participants = [] }) {
  const callId = id || crypto.randomUUID();
  const now = new Date().toISOString();
  const call = {
    id: callId,
    conversation_id: String(conversationId),
    initiator_id: String(initiatorId),
    target_user_id: targetUserId ? String(targetUserId) : null,
    kind,
    is_group: Boolean(isGroup),
    participants: Array.isArray(participants) && participants.length ? participants : [{ userId: String(initiatorId), joinedAt: now }],
    state: 'ringing',
    started_at: now,
    answered_at: null,
    ended_at: null,
    duration_seconds: null,
    logged_to_chat: false
  };
  cacheStore.addCallSession(call);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'call_sessions', callId), stripUndefined(call)).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `call_sessions/${callId}`);
    });
  }
  return call;
}

async function getCallSession(callId) {
  let call = cacheStore.getCallSession(callId);
  if (call) return call;
  await ensureInit();
  if (canUseFirestore()) {
    try {
      const snap = await getDoc(doc(firestoreDb, 'call_sessions', String(callId)));
      if (snap.exists()) {
        call = snap.data();
        cacheStore.addCallSession(call);
        return call;
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `call_sessions/${callId}`);
    }
  }
  return null;
}

async function updateCallSessionState(callId, state, extraUpdates = {}) {
  const existing = await getCallSession(callId);
  if (!existing) return null;

  const TERMINAL = ['declined', 'ended', 'missed', 'busy', 'cancelled'];
  if (existing.ended_at && TERMINAL.includes(existing.state) && TERMINAL.includes(state)) {
    return existing;
  }

  const now = new Date().toISOString();
  let finalState = state;
  if (state === 'ended' && !existing.is_group && !existing.answered_at) {
    finalState = 'cancelled';
  }

  const updates = { state: finalState, ...extraUpdates };
  if (['accepted', 'ongoing'].includes(finalState) && !existing.answered_at && !updates.answered_at) {
    if (!existing.is_group) {
      updates.answered_at = now;
    } else {
      const nextParticipants = Array.isArray(updates.participants) ? updates.participants : (existing.participants || []);
      if (nextParticipants.length > 1) {
        updates.answered_at = now;
      }
    }
  }

  const wasLoggedToChat = Boolean(existing.logged_to_chat);

  if (TERMINAL.includes(finalState)) {
    const endedAt = existing.ended_at || updates.ended_at || now;
    const answeredAt = updates.answered_at || existing.answered_at || null;
    updates.ended_at = endedAt;
    if (finalState === 'ended' && answeredAt) {
      updates.duration_seconds = Math.max(0, Math.round((new Date(endedAt).getTime() - new Date(answeredAt).getTime()) / 1000));
    } else {
      updates.duration_seconds = null;
    }
    if (!wasLoggedToChat) {
      updates.logged_to_chat = true;
    }
  }

  const updated = cacheStore.updateCallSession(callId, updates);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'call_sessions', String(callId)), stripUndefined(updated || updates), { merge: true }).catch(err => {
      handleFirestoreError(err, OperationType.UPDATE, `call_sessions/${callId}`);
    });
  }

  // If the call reached a terminal state, log a structured system call event in the conversation
  if (TERMINAL.includes(finalState) && updated && !wasLoggedToChat) {
    const isAnswered = Boolean(updated.answered_at && finalState === 'ended');
    try {
      const createdMsg = await createMessage(updated.conversation_id, {
        senderId: updated.initiator_id,
        content: null,
        mediaType: 'call',
        systemGenerated: true,
        callLog: {
          call_id: updated.id,
          kind: updated.kind === 'video' ? 'video' : 'voice',
          state: finalState,
          initiator_id: updated.initiator_id,
          target_user_id: updated.target_user_id || null,
          is_group: Boolean(updated.is_group),
          started_at: updated.started_at,
          answered_at: updated.answered_at || null,
          ended_at: updated.ended_at,
          duration_seconds: isAnswered ? (updated.duration_seconds ?? 0) : null,
          answered: isAnswered,
          system_generated: true
        }
      });
      const initiatorUser = await getUserById(updated.initiator_id).catch(() => null);
      const enrichedMsg = {
        ...createdMsg,
        display_name: initiatorUser?.display_name || 'System',
        avatar_color: initiatorUser?.avatar_color || '#0A84FF',
        avatar_url: initiatorUser?.avatar_url || null,
        is_verified: Boolean(initiatorUser?.is_verified)
      };
      Object.defineProperty(updated, '_callLogMessage', {
        value: enrichedMsg,
        enumerable: false,
        configurable: true
      });
    } catch {
      // ignore
    }
  }

  return updated;
}

async function joinCallParticipant(callId, participant) {
  const call = await getCallSession(callId);
  if (!call) return null;
  const participants = Array.isArray(call.participants) ? [...call.participants] : [];
  const idx = participants.findIndex(p => String(p.userId) === String(participant.userId));
  if (idx >= 0) {
    participants[idx] = { ...participants[idx], ...participant };
  } else {
    participants.push(participant);
  }
  return updateCallSessionState(callId, 'ongoing', { participants });
}

async function leaveCallParticipant(callId, userId) {
  const call = await getCallSession(callId);
  if (!call) return null;
  const participants = (Array.isArray(call.participants) ? call.participants : []).filter(
    p => String(p.userId) !== String(userId)
  );
  if (participants.length === 0) {
    return updateCallSessionState(callId, 'ended', { participants: [] });
  } else {
    return updateCallSessionState(callId, call.state || 'ongoing', { participants });
  }
}

async function getActiveCallForConversation(conversationId) {
  const history = cacheStore.getCallHistory(conversationId);
  const active = history.find(c =>
    ['ringing', 'accepted', 'ongoing', 'reconnecting'].includes(c.state) && !c.ended_at
  );
  if (active) return active;
  await ensureInit();
  if (canUseFirestore()) {
    try {
      const q = query(
        collection(firestoreDb, 'call_sessions'),
        where('conversation_id', '==', String(conversationId)),
        limit(5)
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const c = d.data();
        if (['ringing', 'accepted', 'ongoing', 'reconnecting'].includes(c.state) && !c.ended_at) {
          cacheStore.addCallSession(c);
          return c;
        }
      }
    } catch {}
  }
  return null;
}

async function getActiveGroupCall(conversationId) {
  const history = cacheStore.getCallHistory(conversationId);
  const active = history.find(c =>
    c.is_group && ['ringing', 'accepted', 'ongoing'].includes(c.state) && !c.ended_at
  );
  if (active) return active;
  await ensureInit();
  if (canUseFirestore()) {
    try {
      const q = query(
        collection(firestoreDb, 'call_sessions'),
        where('conversation_id', '==', String(conversationId)),
        where('is_group', '==', true),
        limit(5)
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const c = d.data();
        if (['ringing', 'accepted', 'ongoing'].includes(c.state) && !c.ended_at) {
          cacheStore.addCallSession(c);
          return c;
        }
      }
    } catch {}
  }
  return null;
}

async function getCallHistory(conversationId) {
  await ensureInit();
  if (canUseFirestore() && conversationId) {
    try {
      const q = query(
        collection(firestoreDb, 'call_sessions'),
        where('conversation_id', '==', String(conversationId)),
        orderBy('started_at', 'desc'),
        limit(30)
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const c = d.data();
        if (c && c.id) cacheStore.addCallSession(c);
      }
    } catch {}
  }
  const calls = cacheStore.getCallHistory(conversationId);
  calls.sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());
  return calls.slice(0, 50);
}

async function getAllCallsForUser(userId, limitCount = 150) {
  const uid = String(userId);
  const convs = await getConversationsForUser(uid);
  const convMap = new Map(convs.map(c => [String(c.id), c]));

  if (canUseFirestore()) {
    await Promise.allSettled(
      convs
        .filter(c => c.type === 'dm' || c.type === 'group')
        .slice(0, 30)
        .map(c => getCallHistory(c.id))
    );
  }

  const rawCalls = cacheStore.getAllCalls().filter(c => (
    String(c.initiator_id) === uid
    || String(c.target_user_id || '') === uid
    || convMap.has(String(c.conversation_id))
    || (Array.isArray(c.participants) && c.participants.some(p => String(p.userId) === uid))
  ));

  const seen = new Set();
  const deduped = [];
  for (const c of rawCalls) {
    if (!c?.id || seen.has(c.id)) continue;
    seen.add(c.id);
    deduped.push(c);
  }

  deduped.sort((a, b) => new Date(b.started_at || b.ended_at || 0).getTime() - new Date(a.started_at || a.ended_at || 0).getTime());
  const sliced = deduped.slice(0, limitCount);

  const missingUserIds = [];
  for (const c of sliced) {
    if (!convMap.has(String(c.conversation_id))) {
      const peerId = String(c.initiator_id) === uid ? c.target_user_id : c.initiator_id;
      if (peerId) missingUserIds.push(peerId);
    }
  }
  const extraUsers = await getUsersByIds(missingUserIds);

  return sliced.map((call) => {
    const conv = convMap.get(String(call.conversation_id));
    if (conv) {
      return {
        ...call,
        conversation: {
          id: conv.id,
          type: conv.type,
          name: conv.name || conv.other_user?.display_name || 'Conversation',
          avatar_url: conv.other_user?.avatar_url || conv.avatar_url || null,
          avatar_color: conv.other_user?.avatar_color || conv.avatar_color || '#0A84FF',
          is_verified: Boolean(conv.other_user?.is_verified || conv.is_verified),
          other_user: conv.other_user ? {
            id: conv.other_user.id,
            nova_id: conv.other_user.nova_id || null,
            display_name: conv.other_user.display_name,
            avatar_url: conv.other_user.avatar_url || null,
            avatar_color: conv.other_user.avatar_color || '#0A84FF',
            is_verified: Boolean(conv.other_user.is_verified)
          } : null
        }
      };
    }

    const peerId = String(call.initiator_id) === uid ? call.target_user_id : call.initiator_id;
    const peer = peerId ? extraUsers.get(String(peerId)) : null;
    return {
      ...call,
      conversation: {
        id: call.conversation_id,
        type: call.is_group ? 'group' : 'dm',
        name: peer?.display_name || 'Conversation',
        avatar_url: peer?.avatar_url || null,
        avatar_color: peer?.avatar_color || '#0A84FF',
        is_verified: Boolean(peer?.is_verified),
        other_user: peer ? {
          id: peer.id,
          nova_id: peer.nova_id || null,
          display_name: peer.display_name,
          avatar_url: peer.avatar_url || null,
          avatar_color: peer.avatar_color || '#0A84FF',
          is_verified: Boolean(peer.is_verified)
        } : null
      }
    };
  });
}

// ---------------- FRIENDS, REQUESTS, STATUS PRIVACY & MESSAGE REQUESTS ----------------
function createHttpError(message, statusCode = 400, code = null, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  Object.assign(err, extra);
  return err;
}

function isBlockedEitherWay(userA, userB) {
  if (!userA || !userB) return false;
  const aBlocked = (userA.blocked_user_ids || []).map(String);
  const bBlocked = (userB.blocked_user_ids || []).map(String);
  return aBlocked.includes(String(userB.id)) || bBlocked.includes(String(userA.id));
}

async function areFriends(userAId, userBId) {
  if (!userAId || !userBId || String(userAId) === String(userBId)) return false;
  const [userA, userB] = await Promise.all([getUserById(userAId), getUserById(userBId)]);
  if (!userA || !userB || userA.is_banned || userB.is_banned || userA.is_system || userB.is_system) return false;
  const aFriends = (userA.friends || []).map(String);
  const bFriends = (userB.friends || []).map(String);
  return aFriends.includes(String(userBId)) && bFriends.includes(String(userAId));
}

function formatCompactUser(u) {
  if (!u) return null;
  const avatar = u.avatar_url || (u.avatar_data ? (u.avatar_data.startsWith('data:') ? u.avatar_data : `data:${u.avatar_mime || 'image/jpeg'};base64,${u.avatar_data}`) : null);
  return {
    id: u.id,
    novaId: u.nova_id,
    displayName: u.display_name || 'DARK CHAT User',
    bio: u.bio || '',
    avatarColor: u.avatar_color || '#0A84FF',
    avatarUrl: avatar,
    isVerified: Boolean(u.is_verified),
    lastSeen: u.last_seen || null,
    accountType: u.privacy_settings?.accountType || 'personal'
  };
}

async function getFriendsList(userId) {
  const me = await getUserById(userId);
  if (!me) return [];
  const candidateIds = Array.from(new Set((me.friends || []).map(String))).filter(id => id !== String(userId));
  if (!candidateIds.length) return [];
  const map = await getUsersByIds(candidateIds);
  const friends = [];
  for (const fid of candidateIds) {
    const u = map.get(fid);
    if (!u || u.is_banned || u.is_system) continue;
    const theirFriends = (u.friends || []).map(String);
    if (!theirFriends.includes(String(userId))) continue;
    friends.push(formatCompactUser(u));
  }
  friends.sort((a, b) => String(a.displayName || '').localeCompare(String(b.displayName || '')));
  return friends;
}

async function getFriendsCount(userId) {
  const list = await getFriendsList(userId);
  return list.length;
}

async function canViewUserStatus(viewerUserId, authorUserId) {
  if (!viewerUserId || !authorUserId) return false;
  if (String(viewerUserId) === String(authorUserId)) return true;
  const [viewer, author] = await Promise.all([getUserById(viewerUserId), getUserById(authorUserId)]);
  if (!viewer || !author || viewer.is_banned || author.is_banned) return false;
  if (isBlockedEitherWay(viewer, author)) return false;
  if (author.privacy_settings && author.privacy_settings.status === false) return false;
  return areFriends(viewerUserId, authorUserId);
}

async function canViewStatus(statusId, viewerUserId) {
  const s = cacheStore.getStatusById(statusId);
  if (!s) return false;
  const createdMs = new Date(s.created_at || 0).getTime();
  const expiresMs = s.expires_at ? new Date(s.expires_at).getTime() : (createdMs + 24 * 60 * 60 * 1000);
  if (expiresMs <= Date.now() || (Date.now() - createdMs >= 24 * 60 * 60 * 1000)) return false;
  return canViewUserStatus(viewerUserId, s.user_id);
}

async function getFriendshipState(viewerId, targetId) {
  const uid = String(viewerId);
  const tid = String(targetId);
  const [viewer, target] = await Promise.all([getUserById(uid), getUserById(tid)]);
  const isFriend = await areFriends(uid, tid);
  const isBlockedByMe = (viewer?.blocked_user_ids || []).map(String).includes(tid);
  const hasBlockedMe = (target?.blocked_user_ids || []).map(String).includes(uid);
  const allReqs = cacheStore.getAllFriendRequests();
  const incoming = allReqs.find(r => r.status === 'pending' && String(r.sender_id) === tid && String(r.recipient_id) === uid) || null;
  const outgoing = allReqs.find(r => r.status === 'pending' && String(r.sender_id) === uid && String(r.recipient_id) === tid) || null;
  let friendshipStatus = 'none';
  if (isFriend) friendshipStatus = 'friends';
  else if (incoming) friendshipStatus = 'incoming_pending';
  else if (outgoing) friendshipStatus = 'outgoing_pending';
  return {
    isFriend,
    friendshipStatus,
    friendRequestId: incoming?.id || outgoing?.id || null,
    incomingRequestId: incoming?.id || null,
    outgoingRequestId: outgoing?.id || null,
    isBlockedByMe,
    hasBlockedMe,
    isBlocked: isBlockedByMe || hasBlockedMe
  };
}

async function syncFriendRequestDoc(reqObj) {
  await ensureInit();
  if (canUseFirestore() && reqObj) {
    setDoc(doc(firestoreDb, 'friend_requests', String(reqObj.id)), reqObj).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `friend_requests/${reqObj.id}`);
    });
  }
}

async function deleteFriendRequestDoc(id) {
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'friend_requests', String(id))).catch(err => {
      handleFirestoreError(err, OperationType.DELETE, `friend_requests/${id}`);
    });
  }
}

async function getFriendRequestsForUser(userId) {
  const uid = String(userId);
  const all = cacheStore.getAllFriendRequests();
  const incomingRaw = all.filter(r => String(r.recipient_id) === uid && r.status === 'pending');
  const sentRaw = all.filter(r => String(r.sender_id) === uid && r.status === 'pending');
  const neededIds = [
    ...incomingRaw.map(r => r.sender_id),
    ...sentRaw.map(r => r.recipient_id)
  ];
  const usersMap = await getUsersByIds(neededIds);

  const incoming = incomingRaw
    .map(r => {
      const sender = usersMap.get(String(r.sender_id));
      if (!sender || sender.is_banned) return null;
      return {
        id: r.id,
        senderId: r.sender_id,
        recipientId: r.recipient_id,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        user: formatCompactUser(sender)
      };
    })
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const sent = sentRaw
    .map(r => {
      const recipient = usersMap.get(String(r.recipient_id));
      if (!recipient || recipient.is_banned) return null;
      return {
        id: r.id,
        senderId: r.sender_id,
        recipientId: r.recipient_id,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        user: formatCompactUser(recipient)
      };
    })
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  const friends = await getFriendsList(uid);
  return {
    incoming,
    sent,
    friends,
    unreadCount: incoming.length,
    friendsCount: friends.length
  };
}

async function sendFriendRequest(senderId, recipientId) {
  const sid = String(senderId);
  const rid = String(recipientId);
  if (sid === rid) throw createHttpError('You cannot send a friend request to yourself', 400);
  const [sender, recipient] = await Promise.all([getUserById(sid), getUserById(rid)]);
  if (!sender || !recipient || recipient.is_banned || recipient.is_system) {
    throw createHttpError('User not found', 404);
  }
  if (isBlockedEitherWay(sender, recipient)) {
    throw createHttpError('You cannot send a friend request to this user', 403, 'BLOCKED');
  }
  if (await areFriends(sid, rid)) {
    throw createHttpError('You are already friends', 409, 'ALREADY_FRIENDS');
  }
  const all = cacheStore.getAllFriendRequests();
  const duplicate = all.find(r => r.status === 'pending' && String(r.sender_id) === sid && String(r.recipient_id) === rid);
  if (duplicate) {
    throw createHttpError('Friend request already sent', 409, 'DUPLICATE_REQUEST');
  }
  const reverse = all.find(r => r.status === 'pending' && String(r.sender_id) === rid && String(r.recipient_id) === sid);
  if (reverse) {
    throw createHttpError('This user has already sent you a friend request. Check your Friends Requests inbox to accept or decline it.', 409, 'REVERSE_PENDING', { reverseRequestId: reverse.id });
  }

  const now = new Date().toISOString();
  const reqObj = {
    id: 'fr_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
    sender_id: sid,
    recipient_id: rid,
    status: 'pending',
    created_at: now,
    updated_at: now
  };
  cacheStore.setFriendRequest(reqObj);
  await syncFriendRequestDoc(reqObj);

  const notification = await createNotification({
    userId: rid,
    actorId: sid,
    type: 'friend_request',
    payload: { requestId: reqObj.id, senderId: sid }
  });

  return {
    request: {
      id: reqObj.id,
      senderId: sid,
      recipientId: rid,
      status: reqObj.status,
      createdAt: reqObj.created_at,
      user: formatCompactUser(recipient)
    },
    sender,
    recipient,
    notification: { ...notification, actor_name: sender.display_name || 'Someone' }
  };
}

async function acceptFriendRequest(requestId, actorUserId) {
  const reqObj = cacheStore.getFriendRequestById(requestId);
  if (!reqObj) throw createHttpError('Friend request not found', 404);
  if (String(reqObj.recipient_id) !== String(actorUserId)) {
    throw createHttpError('You can only accept friend requests sent to your account', 403);
  }
  if (reqObj.status !== 'pending') {
    throw createHttpError('This friend request is no longer pending', 400);
  }
  const [sender, recipient] = await Promise.all([getUserById(reqObj.sender_id), getUserById(reqObj.recipient_id)]);
  if (!sender || !recipient || sender.is_banned || recipient.is_banned) {
    throw createHttpError('User account is unavailable', 404);
  }
  if (isBlockedEitherWay(sender, recipient)) {
    throw createHttpError('Cannot accept request because a user is blocked', 403);
  }

  const now = new Date().toISOString();
  const updatedReq = { ...reqObj, status: 'accepted', updated_at: now };
  cacheStore.setFriendRequest(updatedReq);
  await syncFriendRequestDoc(updatedReq);

  const senderFriends = Array.from(new Set([...(sender.friends || []).map(String), String(recipient.id)]));
  const recipientFriends = Array.from(new Set([...(recipient.friends || []).map(String), String(sender.id)]));
  await Promise.all([
    updateUser(sender.id, { friends: senderFriends }),
    updateUser(recipient.id, { friends: recipientFriends })
  ]);

  // Clean any stray reverse pending request
  const stray = cacheStore.getAllFriendRequests().filter(
    r => r.id !== reqObj.id && r.status === 'pending' &&
      ((String(r.sender_id) === String(sender.id) && String(r.recipient_id) === String(recipient.id)) ||
       (String(r.sender_id) === String(recipient.id) && String(r.recipient_id) === String(sender.id)))
  );
  for (const s of stray) {
    cacheStore.deleteFriendRequest(s.id);
    deleteFriendRequestDoc(s.id).catch(() => {});
  }

  const notification = await createNotification({
    userId: sender.id,
    actorId: recipient.id,
    type: 'friend_accepted',
    payload: { requestId: updatedReq.id, friendId: recipient.id }
  });

  const [senderFriendsCount, recipientFriendsCount] = await Promise.all([
    getFriendsCount(sender.id),
    getFriendsCount(recipient.id)
  ]);

  return {
    request: updatedReq,
    sender,
    recipient,
    senderFriendsCount,
    recipientFriendsCount,
    notification: { ...notification, actor_name: recipient.display_name || 'Someone' }
  };
}

async function declineFriendRequest(requestId, actorUserId) {
  const reqObj = cacheStore.getFriendRequestById(requestId);
  if (!reqObj) throw createHttpError('Friend request not found', 404);
  if (String(reqObj.recipient_id) !== String(actorUserId)) {
    throw createHttpError('You can only decline friend requests sent to your account', 403);
  }
  if (reqObj.status !== 'pending') {
    throw createHttpError('This friend request is no longer pending', 400);
  }
  const updatedReq = { ...reqObj, status: 'declined', updated_at: new Date().toISOString() };
  cacheStore.setFriendRequest(updatedReq);
  await syncFriendRequestDoc(updatedReq);
  return updatedReq;
}

async function cancelFriendRequest(requestId, actorUserId) {
  const reqObj = cacheStore.getFriendRequestById(requestId);
  if (!reqObj) throw createHttpError('Friend request not found', 404);
  if (String(reqObj.sender_id) !== String(actorUserId)) {
    throw createHttpError('You can only cancel friend requests you sent', 403);
  }
  if (reqObj.status !== 'pending') {
    throw createHttpError('Only pending friend requests can be cancelled', 400);
  }
  cacheStore.deleteFriendRequest(reqObj.id);
  await deleteFriendRequestDoc(reqObj.id);
  return reqObj;
}

async function deleteFriendRequest(requestId, actorUserId) {
  const reqObj = cacheStore.getFriendRequestById(requestId);
  if (!reqObj) throw createHttpError('Friend request not found', 404);
  const uid = String(actorUserId);
  const isRecipient = String(reqObj.recipient_id) === uid;
  const isSenderNonPending = String(reqObj.sender_id) === uid && reqObj.status !== 'pending';
  if (!isRecipient && !isSenderNonPending) {
    throw createHttpError('You are not authorized to delete this friend request', 403);
  }
  cacheStore.deleteFriendRequest(reqObj.id);
  await deleteFriendRequestDoc(reqObj.id);
  return reqObj;
}

async function removeFriend(actorUserId, friendUserId) {
  const uid = String(actorUserId);
  const fid = String(friendUserId);
  if (uid === fid) throw createHttpError('Invalid friend ID', 400);
  const [user, friend] = await Promise.all([getUserById(uid), getUserById(fid)]);
  if (!user) throw createHttpError('User not found', 404);

  const nextUserFriends = (user.friends || []).map(String).filter(id => id !== fid);
  await updateUser(uid, { friends: nextUserFriends });

  if (friend) {
    const nextFriendFriends = (friend.friends || []).map(String).filter(id => id !== uid);
    await updateUser(fid, { friends: nextFriendFriends });
  }

  // Clean accepted/declined request entries between them so future requests work cleanly
  const matchingReqs = cacheStore.getAllFriendRequests().filter(
    r => (String(r.sender_id) === uid && String(r.recipient_id) === fid) ||
         (String(r.sender_id) === fid && String(r.recipient_id) === uid)
  );
  for (const r of matchingReqs) {
    cacheStore.deleteFriendRequest(r.id);
    deleteFriendRequestDoc(r.id).catch(() => {});
  }

  const [userFriendsCount, friendFriendsCount] = await Promise.all([
    getFriendsCount(uid),
    friend ? getFriendsCount(fid) : Promise.resolve(0)
  ]);

  return { ok: true, userFriendsCount, friendFriendsCount };
}

async function cleanupRelationshipsOnBlock(blockerId, targetId) {
  const bid = String(blockerId);
  const tid = String(targetId);
  // Remove mutual friendship if present
  const [blocker, target] = await Promise.all([getUserById(bid), getUserById(tid)]);
  if (blocker) {
    const next = (blocker.friends || []).map(String).filter(id => id !== tid);
    if (next.length !== (blocker.friends || []).length) {
      await updateUser(bid, { friends: next });
    }
  }
  if (target) {
    const next = (target.friends || []).map(String).filter(id => id !== bid);
    if (next.length !== (target.friends || []).length) {
      await updateUser(tid, { friends: next });
    }
  }

  // Remove any friend requests between blocker and target
  const matchingFr = cacheStore.getAllFriendRequests().filter(
    r => (String(r.sender_id) === bid && String(r.recipient_id) === tid) ||
         (String(r.sender_id) === tid && String(r.recipient_id) === bid)
  );
  for (const r of matchingFr) {
    cacheStore.deleteFriendRequest(r.id);
    deleteFriendRequestDoc(r.id).catch(() => {});
  }

  // Remove pending incoming/outgoing message requests between blocker and target
  const matchingMr = cacheStore.getAllMessageRequests().filter(
    r => r.status === 'pending' && (
      (String(r.sender_id) === bid && String(r.recipient_id) === tid) ||
      (String(r.sender_id) === tid && String(r.recipient_id) === bid)
    )
  );
  for (const mr of matchingMr) {
    cacheStore.deleteMessageRequest(mr.id);
    deleteMessageRequestDoc(mr.id).catch(() => {});
  }
}

// ---------------- MESSAGE REQUESTS ----------------
async function syncMessageRequestDoc(mrObj) {
  await ensureInit();
  if (canUseFirestore() && mrObj) {
    setDoc(doc(firestoreDb, 'message_requests', String(mrObj.id)), mrObj).catch(err => {
      handleFirestoreError(err, OperationType.WRITE, `message_requests/${mrObj.id}`);
    });
  }
}

async function deleteMessageRequestDoc(id) {
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'message_requests', String(id))).catch(err => {
      handleFirestoreError(err, OperationType.DELETE, `message_requests/${id}`);
    });
  }
}

async function canUsersChatDirectly(senderId, recipientId) {
  const sid = String(senderId);
  const rid = String(recipientId);
  if (sid === rid || rid === 'u_dark_pair' || sid === 'u_dark_pair') {
    return { allowed: true, reason: 'system_or_self' };
  }
  const [sender, recipient] = await Promise.all([getUserById(sid), getUserById(rid)]);
  if (!sender || !recipient || recipient.is_banned) {
    return { allowed: false, reason: 'User not found', requiresMessageRequest: false, code: 'NOT_FOUND' };
  }
  if (isBlockedEitherWay(sender, recipient)) {
    return { allowed: false, reason: 'Messaging is unavailable because this user is blocked.', requiresMessageRequest: false, code: 'BLOCKED' };
  }
  if (await areFriends(sid, rid)) {
    return { allowed: true, reason: 'friends' };
  }
  const existingDm = await findDmBetween(sid, rid);
  if (existingDm) {
    return { allowed: true, reason: 'existing_dm', conversation: existingDm };
  }
  const whoCanMessage = recipient.privacy_settings?.whoCanMessage || 'everyone';
  if (whoCanMessage === 'nobody' || whoCanMessage === 'contacts') {
    return {
      allowed: false,
      reason: whoCanMessage === 'nobody'
        ? 'This user is not accepting messages right now.'
        : 'Only accepted friends can message this user.',
      requiresMessageRequest: false,
      code: 'PRIVACY_RESTRICTED'
    };
  }
  return {
    allowed: false,
    reason: 'You are not friends yet. Your message will be sent as a message request.',
    requiresMessageRequest: true,
    code: 'MESSAGE_REQUEST_REQUIRED'
  };
}

async function sendMessageRequest({ senderId, recipientId, content = '', media = null }) {
  const sid = String(senderId);
  const rid = String(recipientId);
  if (sid === rid) throw createHttpError('Cannot send a message request to yourself', 400);
  const [sender, recipient] = await Promise.all([getUserById(sid), getUserById(rid)]);
  if (!sender || !recipient || recipient.is_banned || recipient.is_system) {
    throw createHttpError('User not found', 404);
  }
  const cleanText = String(content || '').trim().slice(0, 4000);
  const hasMedia = media && (media.data || media.url);
  if (!cleanText && !hasMedia) {
    throw createHttpError('Please enter a message or attach media', 400);
  }

  const check = await canUsersChatDirectly(sid, rid);
  if (check.allowed) {
    throw createHttpError('You can already message this user directly.', 409, 'DIRECT_CHAT_ALLOWED', {
      conversationId: check.conversation?.id || null
    });
  }
  if (!check.requiresMessageRequest) {
    throw createHttpError(check.reason || 'Messaging is restricted by user privacy settings.', 403, check.code || 'PRIVACY_RESTRICTED');
  }

  const all = cacheStore.getAllMessageRequests();
  const duplicatePending = all.find(r => r.status === 'pending' && String(r.sender_id) === sid && String(r.recipient_id) === rid);
  if (duplicatePending) {
    throw createHttpError('You already have a pending message request to this user.', 409, 'DUPLICATE_MESSAGE_REQUEST');
  }
  const reversePending = all.find(r => r.status === 'pending' && String(r.sender_id) === rid && String(r.recipient_id) === sid);
  if (reversePending) {
    throw createHttpError('This user has already sent you a message request. Check your Message Requests inbox.', 409, 'REVERSE_MESSAGE_REQUEST', {
      reverseRequestId: reversePending.id
    });
  }

  let mediaUrl = null;
  let mediaMime = media?.mime || null;
  let mediaType = media?.type || null;
  if (hasMedia) {
    if (media.url) {
      mediaUrl = String(media.url);
    } else if (media.data) {
      const fallbackMime = mediaType === 'voice' ? 'audio/webm' : mediaType === 'video' ? 'video/mp4' : mediaType === 'audio' ? 'audio/mpeg' : 'image/jpeg';
      const ext = (mediaMime || fallbackMime).split('/')[1]?.split(';')[0] || 'bin';
      const uploaded = await uploadToStorage({
        data: media.data,
        mimeType: mediaMime || fallbackMime,
        filename: `msgreq_${Date.now()}.${ext}`,
        userId: sid,
        visibility: 'public',
        resourceType: 'message_request'
      });
      mediaUrl = uploaded.url;
      mediaMime = uploaded.mimeType;
    }
  }

  let preview = cleanText;
  if (!preview) {
    if (mediaType === 'image') preview = '📷 Photo';
    else if (mediaType === 'video') preview = '🎥 Video';
    else if (mediaType === 'voice' || mediaType === 'audio') preview = '🎤 Voice note';
    else preview = '📎 Attachment';
  }

  const now = new Date().toISOString();
  const msgEntry = {
    id: 'mrm_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
    sender_id: sid,
    content: cleanText || null,
    media_type: mediaType || null,
    media_url: mediaUrl || null,
    media_mime: mediaMime || null,
    created_at: now
  };

  const mrObj = {
    id: 'mr_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
    sender_id: sid,
    recipient_id: rid,
    status: 'pending',
    preview: preview.slice(0, 200),
    messages: [msgEntry],
    conversation_id: null,
    created_at: now,
    updated_at: now
  };

  cacheStore.setMessageRequest(mrObj);
  await syncMessageRequestDoc(mrObj);

  const notification = await createNotification({
    userId: rid,
    actorId: sid,
    type: 'message_request',
    payload: { requestId: mrObj.id, senderId: sid, preview: mrObj.preview }
  });

  return {
    request: {
      id: mrObj.id,
      senderId: sid,
      recipientId: rid,
      status: mrObj.status,
      preview: mrObj.preview,
      messages: mrObj.messages,
      createdAt: mrObj.created_at,
      updatedAt: mrObj.updated_at,
      user: formatCompactUser(recipient)
    },
    sender,
    recipient,
    notification: { ...notification, actor_name: sender.display_name || 'Someone' }
  };
}

async function getMessageRequestsForUser(userId) {
  const uid = String(userId);
  const all = cacheStore.getAllMessageRequests();
  const incomingRaw = all.filter(r => String(r.recipient_id) === uid && r.status === 'pending');
  const sentRaw = all.filter(r => String(r.sender_id) === uid && r.status === 'pending');
  const neededIds = [
    ...incomingRaw.map(r => r.sender_id),
    ...sentRaw.map(r => r.recipient_id)
  ];
  const usersMap = await getUsersByIds(neededIds);

  const incoming = incomingRaw
    .map(r => {
      const sender = usersMap.get(String(r.sender_id));
      if (!sender || sender.is_banned) return null;
      return {
        id: r.id,
        senderId: r.sender_id,
        recipientId: r.recipient_id,
        status: r.status,
        preview: r.preview || '',
        messages: r.messages || [],
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        user: formatCompactUser(sender)
      };
    })
    .filter(Boolean)
    .sort((a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime());

  const sent = sentRaw
    .map(r => {
      const recipient = usersMap.get(String(r.recipient_id));
      if (!recipient || recipient.is_banned) return null;
      return {
        id: r.id,
        senderId: r.sender_id,
        recipientId: r.recipient_id,
        status: r.status,
        preview: r.preview || '',
        messages: r.messages || [],
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        user: formatCompactUser(recipient)
      };
    })
    .filter(Boolean)
    .sort((a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime());

  return {
    incoming,
    sent,
    unreadCount: incoming.length
  };
}

async function acceptMessageRequest(requestId, actorUserId) {
  const mrObj = cacheStore.getMessageRequestById(requestId);
  if (!mrObj) throw createHttpError('Message request not found', 404);
  if (String(mrObj.recipient_id) !== String(actorUserId)) {
    throw createHttpError('You can only accept message requests sent to your account', 403);
  }
  if (mrObj.status !== 'pending') {
    throw createHttpError('This message request is no longer pending', 400);
  }
  const [sender, recipient] = await Promise.all([getUserById(mrObj.sender_id), getUserById(mrObj.recipient_id)]);
  if (!sender || !recipient || sender.is_banned || recipient.is_banned) {
    throw createHttpError('User account is unavailable', 404);
  }
  if (isBlockedEitherWay(sender, recipient)) {
    throw createHttpError('Cannot accept request because a user is blocked', 403);
  }

  let conv = await findDmBetween(sender.id, recipient.id);
  const now = new Date().toISOString();
  if (!conv) {
    conv = await createConversation({
      type: 'dm',
      ownerId: recipient.id,
      memberIds: [sender.id, recipient.id],
      members: {
        [sender.id]: { role: 'member', joined_at: now },
        [recipient.id]: { role: 'member', joined_at: now }
      }
    });
  }

  const createdMessages = [];
  for (const item of (mrObj.messages || [])) {
    const saved = await createMessage(conv.id, {
      senderId: item.sender_id || sender.id,
      content: item.content || null,
      mediaType: item.media_type || null,
      mediaUrl: item.media_url || null,
      mediaData: item.media_url || null,
      mediaMime: item.media_mime || null
    });
    createdMessages.push({
      ...saved,
      display_name: sender.display_name || 'User',
      avatar_color: sender.avatar_color || '#0A84FF',
      avatar_url: sender.avatar_url || null,
      is_verified: Boolean(sender.is_verified)
    });
  }

  const updatedMr = {
    ...mrObj,
    status: 'accepted',
    conversation_id: conv.id,
    updated_at: now
  };
  cacheStore.setMessageRequest(updatedMr);
  await syncMessageRequestDoc(updatedMr);

  const notification = await createNotification({
    userId: sender.id,
    actorId: recipient.id,
    type: 'message_accepted',
    payload: { requestId: updatedMr.id, conversationId: conv.id }
  });

  return {
    request: updatedMr,
    conversationId: conv.id,
    conversation: conv,
    messages: createdMessages,
    sender,
    recipient,
    notification: { ...notification, actor_name: recipient.display_name || 'Someone' }
  };
}

async function declineMessageRequest(requestId, actorUserId) {
  const mrObj = cacheStore.getMessageRequestById(requestId);
  if (!mrObj) throw createHttpError('Message request not found', 404);
  if (String(mrObj.recipient_id) !== String(actorUserId)) {
    throw createHttpError('You can only decline message requests sent to your account', 403);
  }
  if (mrObj.status !== 'pending') {
    throw createHttpError('This message request is no longer pending', 400);
  }
  const updatedMr = {
    ...mrObj,
    status: 'declined',
    updated_at: new Date().toISOString()
  };
  cacheStore.setMessageRequest(updatedMr);
  await syncMessageRequestDoc(updatedMr);
  return updatedMr;
}

async function deleteMessageRequest(requestId, actorUserId) {
  const mrObj = cacheStore.getMessageRequestById(requestId);
  if (!mrObj) throw createHttpError('Message request not found', 404);
  const uid = String(actorUserId);
  if (String(mrObj.recipient_id) !== uid && String(mrObj.sender_id) !== uid) {
    throw createHttpError('You are not authorized to delete this message request', 403);
  }
  cacheStore.deleteMessageRequest(mrObj.id);
  await deleteMessageRequestDoc(mrObj.id);
  return mrObj;
}

// ---------------- SUPPORT, HELP & REPORTING SYSTEM ----------------
async function createSupportTicket({
  type = 'contact_support',
  typeLabel = 'Contact Support',
  category = 'General Enquiry',
  subject = '',
  description = '',
  contactEmail = null,
  submitterUser = null,
  reportedUser = null,
  reportedMessage = null,
  evidence = [],
  priority = 'normal'
}) {
  const now = new Date().toISOString();
  const id = 'sup_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  const ticket = {
    id,
    type: String(type || 'contact_support'),
    type_label: String(typeLabel || 'Contact Support'),
    category: String(category || 'General Enquiry').slice(0, 80),
    subject: String(subject || `${typeLabel}: ${category}`).slice(0, 140),
    description: String(description || '').trim().slice(0, 4000),
    contact_email: contactEmail ? String(contactEmail).trim().slice(0, 160) : (submitterUser?.email || null),
    submitter_user_id: submitterUser?.id ? String(submitterUser.id) : null,
    submitter_nova_id: submitterUser?.nova_id || null,
    submitter_display_name: submitterUser?.display_name || null,
    reported_user_id: reportedUser?.id ? String(reportedUser.id) : null,
    reported_nova_id: reportedUser?.nova_id || null,
    reported_username: reportedUser?.display_name || null,
    reported_message_id: reportedMessage?.id ? String(reportedMessage.id) : null,
    reported_conversation_id: reportedMessage?.conversation_id ? String(reportedMessage.conversation_id) : null,
    reported_message_excerpt: reportedMessage?.excerpt ? String(reportedMessage.excerpt).slice(0, 400) : null,
    evidence: Array.isArray(evidence) ? evidence.slice(0, 5) : [],
    priority: ['low', 'normal', 'high', 'urgent'].includes(priority) ? priority : 'normal',
    status: 'open',
    admin_notes: '',
    assigned_admin_id: null,
    email_recipient: 'mrdarkhexsupport@gmail.com',
    email_delivery_status: 'pending',
    email_sent_at: null,
    created_at: now,
    updated_at: now
  };

  cacheStore.setSupportTicket(ticket);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'support_tickets', id), ticket).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `support_tickets/${id}`);
    });
  }
  return ticket;
}

async function updateSupportTicket(id, updates) {
  const existing = cacheStore.getSupportTicketById(id);
  if (!existing) return null;
  const updated = {
    ...existing,
    ...updates,
    updated_at: new Date().toISOString()
  };
  cacheStore.setSupportTicket(updated);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'support_tickets', String(id)), updated, { merge: true }).catch((err) => {
      handleFirestoreError(err, OperationType.UPDATE, `support_tickets/${id}`);
    });
  }
  return updated;
}

async function getSupportTicketsForUser(userId) {
  const uid = String(userId);
  return cacheStore.getAllSupportTickets()
    .filter((t) => String(t.submitter_user_id) === uid)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
}

async function getAllSupportTickets({ status = 'all', type = 'all' } = {}) {
  let list = cacheStore.getAllSupportTickets();
  if (status && status !== 'all') {
    list = list.filter((t) => t.status === status);
  }
  if (type && type !== 'all') {
    list = list.filter((t) => t.type === type);
  }
  list.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return list;
}

// ---------------- CHAT FOLDERS ----------------
const DEFAULT_CHAT_FOLDERS = [
  { id: 'all', name: 'All', kind: 'system', order: 0, conversationIds: [] },
  { id: 'personal', name: 'Personal', kind: 'system', order: 1, conversationIds: [] },
  { id: 'groups', name: 'Groups', kind: 'system', order: 2, conversationIds: [] },
  { id: 'unread', name: 'Unread', kind: 'system', order: 3, conversationIds: [] },
  { id: 'work', name: 'Work', kind: 'custom', order: 4, conversationIds: [] }
];

async function getChatFoldersForUser(userId) {
  const uid = String(userId);
  let folders = cacheStore.getChatFolders(uid);
  if (!folders) {
    await ensureInit();
    if (canUseFirestore()) {
      try {
        const snap = await getDoc(doc(firestoreDb, 'chat_folders', uid));
        if (snap.exists() && Array.isArray(snap.data()?.folders)) {
          folders = snap.data().folders;
          cacheStore.setChatFolders(uid, folders);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.GET, `chat_folders/${uid}`);
      }
    }
  }
  if (!folders || !folders.length) {
    folders = DEFAULT_CHAT_FOLDERS.map((f) => ({ ...f, conversationIds: [...f.conversationIds] }));
    cacheStore.setChatFolders(uid, folders);
  }
  folders.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return folders;
}

async function saveChatFoldersForUser(userId, folders) {
  const uid = String(userId);
  const normalized = (Array.isArray(folders) ? folders : []).map((f, idx) => ({
    id: String(f.id || ('fld_' + Date.now() + '_' + idx)),
    name: String(f.name || 'Folder').trim().slice(0, 32),
    kind: f.kind === 'system' ? 'system' : 'custom',
    order: idx,
    conversationIds: Array.isArray(f.conversationIds) ? Array.from(new Set(f.conversationIds.map(String))) : []
  }));
  cacheStore.setChatFolders(uid, normalized);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'chat_folders', uid), { user_id: uid, folders: normalized, updated_at: new Date().toISOString() }).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `chat_folders/${uid}`);
    });
  }
  return normalized;
}

// ---------------- MESSAGE REMINDERS ----------------
async function createMessageReminder({ userId, conversationId, remindAt, note = '' }) {
  const uid = String(userId);
  const conv = await getConversationById(conversationId);
  if (!conv || !(conv.member_ids || []).map(String).includes(uid)) {
    throw createHttpError('Conversation not found or access denied', 403);
  }
  const remindMs = new Date(remindAt).getTime();
  if (!Number.isFinite(remindMs) || remindMs <= Date.now() - 5000) {
    throw createHttpError('Reminder time must be in the future', 400);
  }

  let convName = conv.name || 'Conversation';
  if (conv.type === 'dm') {
    const otherId = (conv.member_ids || []).find((m) => String(m) !== uid);
    const other = otherId ? await getUserById(otherId) : null;
    convName = other?.display_name || convName;
  }

  const now = new Date().toISOString();
  const reminder = {
    id: 'rem_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'),
    user_id: uid,
    conversation_id: String(conversationId),
    conversation_name: convName,
    remind_at: new Date(remindMs).toISOString(),
    note: String(note || '').trim().slice(0, 160),
    triggered_at: null,
    created_at: now
  };
  cacheStore.setMessageReminder(reminder);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'message_reminders', reminder.id), reminder).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `message_reminders/${reminder.id}`);
    });
  }
  return reminder;
}

async function getRemindersForUser(userId) {
  const uid = String(userId);
  return cacheStore.getAllMessageReminders()
    .filter((r) => String(r.user_id) === uid && !r.triggered_at)
    .sort((a, b) => new Date(a.remind_at).getTime() - new Date(b.remind_at).getTime());
}

async function deleteMessageReminder(id, userId) {
  const rem = cacheStore.getMessageReminderById(id);
  if (!rem) throw createHttpError('Reminder not found', 404);
  if (String(rem.user_id) !== String(userId)) throw createHttpError('Not authorized', 403);
  cacheStore.deleteMessageReminder(id);
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'message_reminders', String(id))).catch((err) => {
      handleFirestoreError(err, OperationType.DELETE, `message_reminders/${id}`);
    });
  }
  return true;
}

async function processDueReminders(io) {
  const nowMs = Date.now();
  const all = cacheStore.getAllMessageReminders();
  for (const rem of all) {
    if (rem.triggered_at) continue;
    const dueMs = new Date(rem.remind_at).getTime();
    if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

    const triggeredAt = new Date().toISOString();
    cacheStore.setMessageReminder({ ...rem, triggered_at: triggeredAt });
    if (canUseFirestore()) {
      setDoc(doc(firestoreDb, 'message_reminders', String(rem.id)), { triggered_at: triggeredAt }, { merge: true }).catch(() => {});
    }

    const notif = await createNotification({
      userId: rem.user_id,
      actorId: null,
      type: 'reminder',
      payload: {
        reminderId: rem.id,
        conversationId: rem.conversation_id,
        conversationName: rem.conversation_name,
        note: rem.note || '',
        text: `Reminder: reply to ${rem.conversation_name}${rem.note ? ` — ${rem.note}` : ''}`
      }
    });

    if (io) {
      io.to(`user:${rem.user_id}`).emit('notification:new', {
        ...notif,
        actor_name: rem.conversation_name || 'Reminder'
      });
      io.to(`user:${rem.user_id}`).emit('reminder:due', {
        reminder: rem,
        notification: notif
      });
    }
  }
}

// ---------------- AI CONVERSATIONS, MESSAGES & WORKSPACES ----------------
async function createAiConversation(userId, { title = 'New AI Chat', model = 'gpt-6-sol', workspaceId = null } = {}) {
  const uid = String(userId);
  const now = new Date().toISOString();
  const id = 'aic_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  let wsId = workspaceId ? String(workspaceId) : null;
  if (!wsId) {
    const ws = await getOrCreateDefaultAiWorkspace(uid);
    wsId = ws.id;
  }
  const conv = {
    id,
    user_id: uid,
    title: String(title || 'New AI Chat').trim().slice(0, 120) || 'New AI Chat',
    model: String(model || 'gpt-6-sol').trim().slice(0, 120),
    workspace_id: wsId,
    last_message_preview: '',
    message_count: 0,
    created_at: now,
    updated_at: now
  };
  cacheStore.setAiConversation(conv);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'ai_conversations', id), conv).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `ai_conversations/${id}`);
    });
  }
  return conv;
}

async function getAiConversationsForUser(userId, search = '') {
  const uid = String(userId);
  await ensureInit();
  if (canUseFirestore()) {
    try {
      const q = query(
        collection(firestoreDb, 'ai_conversations'),
        where('user_id', '==', uid),
        limit(100)
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const c = d.data();
        if (c && c.id) {
          const existing = cacheStore.getAiConversationById(c.id);
          const remoteTs = new Date(c.updated_at || c.created_at || 0).getTime();
          const localTs = new Date(existing?.updated_at || existing?.created_at || 0).getTime();
          if (!existing || remoteTs > localTs) {
            cacheStore.setAiConversation(c);
          }
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'ai_conversations');
    }
  }
  let list = cacheStore.getAiConversationsByUser(uid);
  const qTerm = String(search || '').trim().toLowerCase();
  if (qTerm) {
    list = list.filter((c) => {
      if ((c.title || '').toLowerCase().includes(qTerm)) return true;
      if ((c.last_message_preview || '').toLowerCase().includes(qTerm)) return true;
      const msgs = cacheStore.getAiMessages(c.id);
      return msgs.some((m) => String(m.content || '').toLowerCase().includes(qTerm));
    });
  }
  return list;
}

async function getAiConversationById(id, userId = null) {
  if (!id) return null;
  let conv = cacheStore.getAiConversationById(id);
  if (!conv) {
    await ensureInit();
    if (canUseFirestore()) {
      try {
        const snap = await getDoc(doc(firestoreDb, 'ai_conversations', String(id)));
        if (snap.exists()) {
          conv = snap.data();
          cacheStore.setAiConversation(conv);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.GET, `ai_conversations/${id}`);
      }
    }
  }
  if (!conv) return null;
  if (userId !== null && String(conv.user_id) !== String(userId)) return null;
  return conv;
}

async function updateAiConversation(id, userId, updates = {}) {
  const conv = await getAiConversationById(id, userId);
  if (!conv) return null;
  const allowed = {};
  if (updates.title !== undefined) {
    const t = String(updates.title || '').trim().slice(0, 120);
    if (t) allowed.title = t;
  }
  if (updates.model !== undefined) {
    const m = String(updates.model || '').trim().slice(0, 120);
    if (m) allowed.model = m;
  }
  if (updates.workspace_id !== undefined) {
    allowed.workspace_id = updates.workspace_id ? String(updates.workspace_id) : null;
  }
  if (updates.last_message_preview !== undefined) {
    allowed.last_message_preview = String(updates.last_message_preview || '').slice(0, 240);
  }
  if (updates.message_count !== undefined) {
    allowed.message_count = Number(updates.message_count) || 0;
  }
  allowed.updated_at = new Date().toISOString();

  const updated = cacheStore.updateAiConversation(id, allowed);
  await ensureInit();
  if (canUseFirestore() && updated) {
    setDoc(doc(firestoreDb, 'ai_conversations', String(id)), updated, { merge: true }).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `ai_conversations/${id}`);
    });
  }
  return updated;
}

async function deleteAiConversation(id, userId) {
  const conv = await getAiConversationById(id, userId);
  if (!conv) return false;
  const msgs = cacheStore.getAiMessages(id);
  cacheStore.deleteAiConversation(id);
  await ensureInit();
  if (canUseFirestore()) {
    for (const m of msgs) {
      deleteDoc(doc(firestoreDb, 'ai_conversations', String(id), 'messages', String(m.id))).catch(() => {});
    }
    deleteDoc(doc(firestoreDb, 'ai_conversations', String(id))).catch((err) => {
      handleFirestoreError(err, OperationType.DELETE, `ai_conversations/${id}`);
    });
  }
  return true;
}

async function clearAiHistoryForUser(userId) {
  const uid = String(userId);
  const convs = await getAiConversationsForUser(uid);
  for (const c of convs) {
    await deleteAiConversation(c.id, uid);
  }
  return true;
}

async function getAiMessages(convId, userId) {
  const conv = await getAiConversationById(convId, userId);
  if (!conv) return null;
  let msgs = cacheStore.getAiMessages(convId);
  if (msgs.length === 0) {
    await ensureInit();
    if (canUseFirestore()) {
      try {
        const q = query(
          collection(firestoreDb, 'ai_conversations', String(convId), 'messages'),
          orderBy('created_at', 'asc'),
          limit(200)
        );
        const snap = await getDocs(q);
        const loaded = snap.docs.map((d) => d.data()).filter(Boolean);
        if (loaded.length > 0) {
          cacheStore.setAiMessages(convId, loaded);
          msgs = loaded;
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, `ai_conversations/${convId}/messages`);
      }
    }
  }
  return msgs;
}

async function addAiMessage(convId, userId, msgData) {
  const conv = await getAiConversationById(convId, userId);
  if (!conv) return null;
  const now = new Date().toISOString();
  const id = msgData.id ? String(msgData.id) : ('aim_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'));
  const message = {
    id,
    conversation_id: String(convId),
    user_id: String(userId),
    role: msgData.role === 'user' ? 'user' : 'assistant',
    content: String(msgData.content || ''),
    model: msgData.model ? String(msgData.model) : (conv.model || null),
    attachments: Array.isArray(msgData.attachments) ? msgData.attachments : [],
    tool_calls: Array.isArray(msgData.tool_calls) ? msgData.tool_calls : [],
    artifacts: Array.isArray(msgData.artifacts) ? msgData.artifacts : [],
    pending_confirmations: Array.isArray(msgData.pending_confirmations) ? msgData.pending_confirmations : [],
    error: msgData.error || null,
    created_at: msgData.created_at || now,
    updated_at: now
  };
  cacheStore.addAiMessage(convId, message);
  const allMsgs = cacheStore.getAiMessages(convId);
  const preview = (message.content || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  await updateAiConversation(convId, userId, {
    last_message_preview: preview || (message.attachments?.length ? `📎 ${message.attachments.length} attachment(s)` : ''),
    message_count: allMsgs.length
  });
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'ai_conversations', String(convId), 'messages', id), message).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `ai_conversations/${convId}/messages/${id}`);
    });
  }
  return message;
}

async function updateAiMessage(convId, userId, msgId, updates = {}) {
  const conv = await getAiConversationById(convId, userId);
  if (!conv) return null;
  const updated = cacheStore.updateAiMessage(convId, msgId, {
    ...updates,
    updated_at: new Date().toISOString()
  });
  if (!updated) return null;
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'ai_conversations', String(convId), 'messages', String(msgId)), updated, { merge: true }).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `ai_conversations/${convId}/messages/${msgId}`);
    });
  }
  return updated;
}

async function truncateAiMessagesFrom(convId, userId, fromMsgId) {
  const conv = await getAiConversationById(convId, userId);
  if (!conv) return false;
  const removed = cacheStore.deleteAiMessagesFrom(convId, fromMsgId);
  const remaining = cacheStore.getAiMessages(convId);
  const last = remaining[remaining.length - 1];
  await updateAiConversation(convId, userId, {
    last_message_preview: last ? String(last.content || '').slice(0, 140) : '',
    message_count: remaining.length
  });
  await ensureInit();
  if (canUseFirestore()) {
    for (const m of removed) {
      deleteDoc(doc(firestoreDb, 'ai_conversations', String(convId), 'messages', String(m.id))).catch(() => {});
    }
  }
  return true;
}

// AI Workspaces
async function getOrCreateDefaultAiWorkspace(userId) {
  const uid = String(userId);
  const existing = await getAiWorkspacesForUser(uid);
  if (existing.length > 0) return existing[0];
  return createAiWorkspace(uid, { name: 'Default Workspace' });
}

async function createAiWorkspace(userId, { name = 'Project Workspace' } = {}) {
  const uid = String(userId);
  const now = new Date().toISOString();
  const id = 'aiw_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  const ws = {
    id,
    user_id: uid,
    name: String(name || 'Project Workspace').trim().slice(0, 80) || 'Project Workspace',
    files: {},
    created_at: now,
    updated_at: now
  };
  cacheStore.setAiWorkspace(ws);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'ai_workspaces', id), ws).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `ai_workspaces/${id}`);
    });
  }
  return ws;
}

async function getAiWorkspacesForUser(userId) {
  const uid = String(userId);
  await ensureInit();
  if (canUseFirestore()) {
    try {
      const q = query(
        collection(firestoreDb, 'ai_workspaces'),
        where('user_id', '==', uid),
        limit(30)
      );
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        const w = d.data();
        if (w && w.id) {
          const existing = cacheStore.getAiWorkspaceById(w.id);
          const remoteTs = new Date(w.updated_at || w.created_at || 0).getTime();
          const localTs = new Date(existing?.updated_at || existing?.created_at || 0).getTime();
          if (!existing || remoteTs > localTs) {
            cacheStore.setAiWorkspace(w);
          }
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'ai_workspaces');
    }
  }
  return cacheStore.getAiWorkspacesByUser(uid);
}

async function getAiWorkspaceById(id, userId = null) {
  if (!id) return null;
  let ws = cacheStore.getAiWorkspaceById(id);
  if (!ws) {
    await ensureInit();
    if (canUseFirestore()) {
      try {
        const snap = await getDoc(doc(firestoreDb, 'ai_workspaces', String(id)));
        if (snap.exists()) {
          ws = snap.data();
          cacheStore.setAiWorkspace(ws);
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.GET, `ai_workspaces/${id}`);
      }
    }
  }
  if (!ws) return null;
  if (userId !== null && String(ws.user_id) !== String(userId)) return null;
  return ws;
}

async function saveAiWorkspace(ws) {
  if (!ws || !ws.id) return null;
  const updated = { ...ws, updated_at: new Date().toISOString() };
  cacheStore.setAiWorkspace(updated);
  await ensureInit();
  if (canUseFirestore()) {
    setDoc(doc(firestoreDb, 'ai_workspaces', String(updated.id)), updated, { merge: true }).catch((err) => {
      handleFirestoreError(err, OperationType.WRITE, `ai_workspaces/${updated.id}`);
    });
  }
  return updated;
}

async function deleteAiWorkspace(id, userId) {
  const ws = await getAiWorkspaceById(id, userId);
  if (!ws) return false;
  cacheStore.deleteAiWorkspace(id);
  await ensureInit();
  if (canUseFirestore()) {
    deleteDoc(doc(firestoreDb, 'ai_workspaces', String(id))).catch((err) => {
      handleFirestoreError(err, OperationType.DELETE, `ai_workspaces/${id}`);
    });
  }
  return true;
}

module.exports = {
  ensureInit,
  isFirestoreActive,
  handleFirestoreError,
  OperationType,
  // Storage
  uploadToStorage,
  getStorageFile,
  deleteStorageFile,
  // Users
  createUser,
  getUserById,
  getUsersByIds,
  getUserByNovaId,
  getUserByEmail,
  findLoginCandidates,
  updateUser,
  getAllUsers,
  getUserCount,
  ensureDarkPairConversation,
  getDarkPairMenu,
  getDarkBotCommandReply,
  getDarkPairReply,
  deleteUser,
  // Social / Friends / Message Requests / Privacy
  isBlockedEitherWay,
  areFriends,
  formatCompactUser,
  getFriendsList,
  getFriendsCount,
  canViewUserStatus,
  canViewStatus,
  getFriendshipState,
  getFriendRequestsForUser,
  sendFriendRequest,
  acceptFriendRequest,
  declineFriendRequest,
  cancelFriendRequest,
  deleteFriendRequest,
  removeFriend,
  cleanupRelationshipsOnBlock,
  canUsersChatDirectly,
  sendMessageRequest,
  getMessageRequestsForUser,
  acceptMessageRequest,
  declineMessageRequest,
  deleteMessageRequest,
  // Conversations
  createConversation,
  getConversationById,
  getConversationByInviteCode,
  getAllChannels,
  getConversationsForUser,
  findDmBetween,
  findNotesForUser,
  updateConversation,
  deleteConversation,
  addConversationMember,
  removeConversationMember,
  getConversationMembers,
  // Messages & View Once
  createMessage,
  getMessages,
  getMessageById,
  updateMessage,
  markConversationRead,
  markConversationUnread,
  searchMessages,
  searchMessagesFiltered,
  sanitizeMessageForViewer,
  consumeViewOnceMessage,
  verifyViewOnceMediaToken,
  cleanupExpiredViewOnceMedia,
  // Support System
  createSupportTicket,
  updateSupportTicket,
  getSupportTicketsForUser,
  getAllSupportTickets,
  // Chat Folders & Reminders
  getChatFoldersForUser,
  saveChatFoldersForUser,
  createMessageReminder,
  getRemindersForUser,
  deleteMessageReminder,
  processDueReminders,
  // AI Assistant
  createAiConversation,
  getAiConversationsForUser,
  getAiConversationById,
  updateAiConversation,
  deleteAiConversation,
  clearAiHistoryForUser,
  getAiMessages,
  addAiMessage,
  updateAiMessage,
  truncateAiMessagesFrom,
  getOrCreateDefaultAiWorkspace,
  createAiWorkspace,
  getAiWorkspacesForUser,
  getAiWorkspaceById,
  saveAiWorkspace,
  deleteAiWorkspace,
  // Statuses
  createStatus,
  getActiveStatuses,
  markStatusViewed,
  deleteStatus,
  cleanupExpiredStatuses,
  reactToStatus,
  getUserStickerPacks,
  addStickerToPack,
  // Posts & Comments
  createPost,
  getPosts,
  getPostDetails,
  deletePost,
  togglePostLike,
  togglePostRepost,
  togglePostBookmark,
  toggleFollowUser,
  addPostComment,
  getPostComments,
  // Notifications
  createNotification,
  getNotifications,
  getUnreadNotificationCount,
  markNotificationsRead,
  // Calls
  createCallSession,
  getCallSession,
  updateCallSessionState,
  joinCallParticipant,
  leaveCallParticipant,
  getActiveCallForConversation,
  getActiveGroupCall,
  getCallHistory,
  getAllCallsForUser
};
