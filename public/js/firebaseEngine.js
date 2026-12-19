// firebaseEngine.js - Persistent client-side Firebase Firestore engine for DARK CHAT
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  writeBatch,
  serverTimestamp,
  increment,
  Timestamp
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import {
  initFirebase,
  getFirebase,
  OperationType,
  handleFirestoreError,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
  testConnection
} from './firebaseClient.js';
import { state, emit, saveCachedMe, saveCachedConversations } from './state.js';

const AVATAR_COLORS = ['#0A84FF', '#30D158', '#FF9F0A', '#FF453A', '#BF5AF2', '#FF375F', '#5E5CE6', '#64D2FF'];
const ADMIN_EMAIL = 'mrdarkhexsupport@gmail.com';
const ID_SAFE_RE = /^[a-zA-Z0-9_-]+$/;

const activeUnsubs = new Set();
const convMessageUnsubs = new Map();
const userProfileCache = new Map();
let activeAuthUid = null;
let authReadyPromise = null;

function makeId(prefix = 'id') {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

function makeNovaId() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const num = ((bytes[0] << 16) | (bytes[1] << 8) | bytes[2]) % 900000 + 100000;
  return `DC-${num}`;
}

function pickColor(seed = '') {
  let h = 0;
  const s = String(seed || 'dc');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function toIso(val) {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof val?.toDate === 'function') {
    try { return val.toDate().toISOString(); } catch { return new Date().toISOString(); }
  }
  if (typeof val?.seconds === 'number') {
    return new Date(val.seconds * 1000).toISOString();
  }
  try { return new Date(val).toISOString(); } catch { return new Date().toISOString(); }
}

function clampStr(val, maxLen, fallback = '') {
  if (val === null || val === undefined) return fallback;
  return String(val).slice(0, maxLen);
}

function sanitizeSafeUrl(val) {
  if (!val) return '';
  const s = String(val).trim();
  if (/^data:/i.test(s)) return ''; // Never store base64 data URLs inside Firestore docs
  if (s.startsWith('/') || /^https?:\/\//i.test(s)) return s.slice(0, 1000);
  return '';
}

function isSafeDocId(id) {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && ID_SAFE_RE.test(id);
}

function requireFb() {
  const fb = getFirebase();
  if (!fb.ready || !fb.db || !fb.auth) {
    throw new Error('Firebase is not initialized yet');
  }
  return fb;
}

function requireUid() {
  const { auth } = requireFb();
  const uid = auth.currentUser?.uid || null;
  if (!uid) throw new Error('Please sign in to continue');
  return uid;
}

function formatUserSummary(u, priv = null) {
  if (!u) return null;
  const uid = u.uid || u.id;
  const authEmail = priv?.email || null;
  const currentEmail = getFirebase().auth?.currentUser?.uid === uid ? (getFirebase().auth?.currentUser?.email || authEmail) : authEmail;
  const isVerifiedAdmin = Boolean(
    getFirebase().auth?.currentUser?.uid === uid &&
    getFirebase().auth?.currentUser?.emailVerified &&
    String(currentEmail || '').toLowerCase() === ADMIN_EMAIL
  );
  return {
    id: uid,
    uid,
    novaId: u.novaId || 'DC-000000',
    nova_id: u.novaId || 'DC-000000',
    displayName: u.displayName || 'User',
    display_name: u.displayName || 'User',
    email: currentEmail || null,
    avatarColor: u.avatarColor || pickColor(uid),
    avatar_color: u.avatarColor || pickColor(uid),
    avatarUrl: u.avatarUrl || null,
    avatar_url: u.avatarUrl || null,
    avatarData: u.avatarUrl || null,
    bio: u.bio || '',
    isVerified: Boolean(u.isVerified),
    is_verified: Boolean(u.isVerified),
    isBanned: Boolean(u.isBanned),
    is_banned: Boolean(u.isBanned),
    isAdmin: isVerifiedAdmin,
    hideOnline: Boolean(u.hideOnline),
    hide_online: Boolean(u.hideOnline),
    hideLastSeen: Boolean(u.hideLastSeen),
    hide_last_seen: Boolean(u.hideLastSeen),
    createdAt: toIso(u.createdAt),
    created_at: toIso(u.createdAt),
    lastSeen: toIso(u.lastSeen),
    last_seen: toIso(u.lastSeen)
  };
}

export function stopRealtimeListeners() {
  for (const unsub of activeUnsubs) {
    try { unsub(); } catch { /* ignore */ }
  }
  activeUnsubs.clear();
  for (const unsub of convMessageUnsubs.values()) {
    try { unsub(); } catch { /* ignore */ }
  }
  convMessageUnsubs.clear();
}

async function fetchUserProfile(uid) {
  if (!uid || !isSafeDocId(uid)) return null;
  if (userProfileCache.has(uid)) {
    const cached = userProfileCache.get(uid);
    if (Date.now() - cached.ts < 60000) return cached.data;
  }
  const { db } = requireFb();
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (!snap.exists()) return null;
    const data = snap.data();
    userProfileCache.set(uid, { ts: Date.now(), data });
    return data;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

async function fetchUserPrivate(uid) {
  const { db } = requireFb();
  const path = `users/${uid}/private/info`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'private', 'info'));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

async function ensureUserProfile(fbUser, { displayNameOverride = '' } = {}) {
  const { db } = requireFb();
  const uid = fbUser.uid;
  const userRef = doc(db, 'users', uid);
  const privRef = doc(db, 'users', uid, 'private', 'info');

  let userSnap;
  try {
    userSnap = await getDoc(userRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }

  let publicData;
  if (!userSnap.exists()) {
    const displayName = clampStr((displayNameOverride || fbUser.displayName || fbUser.email?.split('@')[0] || 'DARK CHAT User').trim(), 60, 'DARK CHAT User');
    const avatarUrl = sanitizeSafeUrl(fbUser.photoURL);
    publicData = {
      uid,
      novaId: makeNovaId(),
      displayName,
      avatarColor: pickColor(uid),
      ...(avatarUrl ? { avatarUrl } : {}),
      bio: '',
      isVerified: false,
      isBanned: false,
      hideOnline: false,
      hideLastSeen: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      lastSeen: serverTimestamp()
    };
    const privData = {
      uid,
      email: clampStr(fbUser.email || '', 254),
      blockedUserIds: [],
      privacySettings: {},
      updatedAt: serverTimestamp()
    };
    try {
      const batch = writeBatch(db);
      batch.set(userRef, publicData);
      batch.set(privRef, privData);
      await batch.commit();
      userSnap = await getDoc(userRef);
      publicData = userSnap.data();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `users/${uid}`);
    }
  } else {
    publicData = userSnap.data();
    try {
      await updateDoc(userRef, {
        lastSeen: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    } catch { /* non-fatal lastSeen refresh */ }
  }

  let privData = null;
  try {
    privData = await fetchUserPrivate(uid);
    if (!privData) {
      privData = {
        uid,
        email: clampStr(fbUser.email || '', 254),
        blockedUserIds: [],
        privacySettings: {},
        updatedAt: serverTimestamp()
      };
      await setDoc(privRef, privData);
    }
  } catch { /* handled safely */ }

  userProfileCache.set(uid, { ts: Date.now(), data: publicData });
  const friendSnap = await getDocs(query(collection(db, 'users', uid, 'friends'), limit(100))).catch(() => null);
  const formatted = formatUserSummary(publicData, privData);
  formatted.friendsCount = friendSnap ? friendSnap.size : 0;
  return formatted;
}

export async function signInWithGoogle() {
  const { auth, googleProvider } = await initFirebase();
  const result = await signInWithPopup(auth, googleProvider);
  void testConnection();
  const me = await ensureUserProfile(result.user);
  activeAuthUid = me.uid;
  state.me = me;
  saveCachedMe(me);
  startRealtimeListeners(me.uid);
  return { user: me };
}

export async function signUpWithEmail(displayName, email, password) {
  const cleanName = clampStr(String(displayName || '').trim(), 60);
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanName) throw new Error('Enter a display name');
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('Enter a valid email address');
  }
  if (typeof password !== 'string' || password.length < 6) {
    throw new Error('Password must be at least 6 characters');
  }
  const { auth } = await initFirebase();
  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  await updateProfile(cred.user, { displayName: cleanName }).catch(() => {});
  void testConnection();
  const me = await ensureUserProfile(cred.user, { displayNameOverride: cleanName });
  activeAuthUid = me.uid;
  state.me = me;
  saveCachedMe(me);
  startRealtimeListeners(me.uid);
  return { user: me };
}

export async function signInWithEmail(email, password) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('Enter a valid email address');
  }
  if (!password) throw new Error('Enter your password');
  const { auth } = await initFirebase();
  const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
  void testConnection();
  const me = await ensureUserProfile(cred.user);
  activeAuthUid = me.uid;
  state.me = me;
  saveCachedMe(me);
  startRealtimeListeners(me.uid);
  return { user: me };
}

export async function resetPasswordWithEmail(email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('Enter your email address first');
  }
  const { auth } = await initFirebase();
  await sendPasswordResetEmail(auth, cleanEmail);
  return { ok: true };
}

export async function signOutFirebase() {
  stopRealtimeListeners();
  activeAuthUid = null;
  userProfileCache.clear();
  const fb = getFirebase();
  if (fb.auth) {
    await signOut(fb.auth).catch(() => {});
  }
}

export async function waitForInitialAuth() {
  if (authReadyPromise) return authReadyPromise;
  const { auth } = await initFirebase();
  authReadyPromise = new Promise((resolve) => {
    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      unsub();
      if (!fbUser) {
        activeAuthUid = null;
        stopRealtimeListeners();
        resolve(null);
        return;
      }
      try {
        void testConnection();
        const me = await ensureUserProfile(fbUser);
        activeAuthUid = me.uid;
        startRealtimeListeners(me.uid);
        resolve(me);
      } catch (err) {
        console.error('Failed to hydrate Firebase user profile:', err);
        resolve(null);
      }
    });
  });
  return authReadyPromise;
}

export function isFirebaseSessionActive() {
  const fb = getFirebase();
  return Boolean(fb.ready && fb.auth?.currentUser?.uid);
}

export function getFirebaseUser() {
  return getFirebase().auth?.currentUser || null;
}

function formatMessageDoc(d) {
  const data = typeof d.data === 'function' ? d.data() : d;
  const id = d.id || data.id;
  return {
    id,
    conversation_id: data.conversationId,
    conversationId: data.conversationId,
    sender_id: data.senderId,
    senderId: data.senderId,
    display_name: data.senderName || 'User',
    content: data.deletedForEveryone ? '' : (data.content || ''),
    media_type: data.mediaType === 'text' ? null : (data.mediaType || null),
    media_url: data.deletedForEveryone ? null : (data.mediaUrl || null),
    media_mime: data.mediaMime || null,
    file_name: data.fileName || null,
    file_size: data.fileSize || null,
    media_duration: data.mediaDuration || null,
    reply_to_id: data.replyToId || null,
    view_once: Boolean(data.viewOnce),
    deleted_for_everyone: Boolean(data.deletedForEveryone),
    pinned_at: toIso(data.pinnedAt),
    pinned_by: data.pinnedBy || null,
    edited_at: toIso(data.editedAt),
    created_at: toIso(data.createdAt) || new Date().toISOString(),
    updated_at: toIso(data.updatedAt) || toIso(data.createdAt) || new Date().toISOString(),
    reactions: []
  };
}

async function formatConversationDoc(id, data, myUid) {
  const memberIds = Array.isArray(data.memberIds) ? data.memberIds : [];
  let displayName = data.name || 'Chat';
  let avatarColor = data.avatarColor || pickColor(id);
  let avatarUrl = data.avatarUrl || null;
  let otherUser = null;

  if (data.type === 'dm') {
    const otherUid = memberIds.find((m) => m !== myUid) || myUid;
    if (otherUid) {
      const otherRaw = await fetchUserProfile(otherUid).catch(() => null);
      if (otherRaw) {
        otherUser = formatUserSummary(otherRaw);
        displayName = otherRaw.displayName || displayName;
        avatarColor = otherRaw.avatarColor || avatarColor;
        avatarUrl = otherRaw.avatarUrl || null;
      }
    }
  }

  return {
    id,
    type: data.type || 'dm',
    name: displayName,
    description: data.description || '',
    avatar_color: avatarColor,
    avatar_url: avatarUrl,
    owner_id: data.ownerId,
    invite_code: data.inviteCode || null,
    member_ids: memberIds,
    is_verified: Boolean(data.isVerified),
    last_message: data.lastMessage || '',
    last_message_at: toIso(data.lastMessageAt) || toIso(data.createdAt),
    last_sender_id: data.lastSenderId || null,
    created_at: toIso(data.createdAt),
    unread_count: 0,
    archived: false,
    marked_unread: false,
    other_user: otherUser
  };
}

export function startRealtimeListeners(uid) {
  stopRealtimeListeners();
  if (!uid) return;
  const { db } = requireFb();

  // Live conversations listener (bounded)
  const convQuery = query(
    collection(db, 'conversations'),
    where('memberIds', 'array-contains', uid),
    limit(50)
  );
  const unsubConvs = onSnapshot(
    convQuery,
    async (snap) => {
      const items = await Promise.all(
        snap.docs.map((d) => formatConversationDoc(d.id, d.data(), uid))
      );
      items.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
      state.conversations = items;
      saveCachedConversations(items);
      emit('conversations:changed');
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, 'conversations'); } catch { /* logged */ }
    }
  );
  activeUnsubs.add(unsubConvs);

  // Live notifications listener (bounded)
  const notifQuery = query(
    collection(db, 'notifications'),
    where('userId', '==', uid),
    limit(50)
  );
  const unsubNotifs = onSnapshot(
    notifQuery,
    (snap) => {
      const list = snap.docs
        .map((d) => ({ id: d.id, ...d.data(), created_at: toIso(d.data().createdAt) }))
        .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      state.notifications = list;
      state.unreadNotifications = list.filter((n) => !n.read).length;
      emit('notifications:changed');
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, 'notifications'); } catch { /* logged */ }
    }
  );
  activeUnsubs.add(unsubNotifs);
}

export function subscribeConversationMessages(convId) {
  if (!convId || !isSafeDocId(convId) || convMessageUnsubs.has(convId)) return;
  const { db } = requireFb();
  const path = `conversations/${convId}/messages`;
  const q = query(collection(db, 'conversations', convId, 'messages'), orderBy('createdAt', 'asc'), limit(100));
  const unsub = onSnapshot(
    q,
    (snap) => {
      const msgs = snap.docs.map((d) => formatMessageDoc(d));
      state.messages[convId] = msgs;
      if (state.activeConv?.id === convId) {
        emit('messages:synced', { conversationId: convId, messages: msgs });
      }
      if (msgs.length) {
        emit('message:new', msgs[msgs.length - 1]);
      }
    },
    (err) => {
      try { handleFirestoreError(err, OperationType.LIST, path); } catch { /* logged */ }
    }
  );
  convMessageUnsubs.set(convId, unsub);
}

// ---------------- AUTH / PROFILE ----------------
export const firebaseApi = {
  async session() {
    const fbUser = getFirebaseUser();
    if (!fbUser) return { authenticated: false, user: null };
    const me = await ensureUserProfile(fbUser);
    return { authenticated: true, user: me };
  },

  async me() {
    const fbUser = getFirebaseUser();
    if (!fbUser) throw new Error('Not authenticated');
    const me = await ensureUserProfile(fbUser);
    return { user: me };
  },

  async updateMe(payload = {}) {
    const uid = requireUid();
    const { db } = requireFb();
    const pubPatch = { updatedAt: serverTimestamp() };
    const privPatch = { updatedAt: serverTimestamp() };
    let touchPriv = false;

    if (payload.displayName !== undefined) {
      const clean = clampStr(String(payload.displayName).trim(), 60);
      if (!clean) throw new Error('Display name cannot be empty');
      pubPatch.displayName = clean;
    }
    if (payload.bio !== undefined) pubPatch.bio = clampStr(String(payload.bio || ''), 160);
    if (payload.avatarColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(payload.avatarColor))) {
      pubPatch.avatarColor = String(payload.avatarColor);
    }
    if (payload.avatarUrl !== undefined) {
      const safe = sanitizeSafeUrl(payload.avatarUrl);
      if (safe) pubPatch.avatarUrl = safe;
    }
    if (payload.removeAvatar) pubPatch.avatarUrl = '';
    if (payload.novaId !== undefined) {
      const cleanId = String(payload.novaId).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (cleanId.length >= 3 && cleanId.length <= 32) pubPatch.novaId = cleanId;
    }
    if (payload.email !== undefined) {
      privPatch.email = clampStr(String(payload.email || '').trim(), 254);
      touchPriv = true;
    }

    try {
      await updateDoc(doc(db, 'users', uid), pubPatch);
      if (touchPriv) await updateDoc(doc(db, 'users', uid, 'private', 'info'), privPatch);
      userProfileCache.delete(uid);
      const updated = await ensureUserProfile(getFirebaseUser());
      state.me = updated;
      saveCachedMe(updated);
      emit('me:updated', updated);
      return { user: updated };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
    }
  },

  async lookup(novaId) {
    requireUid();
    const { db } = requireFb();
    const clean = String(novaId || '').trim().toUpperCase();
    try {
      const q = query(collection(db, 'users'), where('novaId', '==', clean), limit(1));
      const snap = await getDocs(q);
      if (snap.empty) throw new Error('User not found');
      return { user: formatUserSummary(snap.docs[0].data()) };
    } catch (err) {
      if (err.message === 'User not found') throw err;
      handleFirestoreError(err, OperationType.LIST, 'users');
    }
  },

  async userProfile(id) {
    requireUid();
    const raw = await fetchUserProfile(id);
    if (!raw) throw new Error('User not found');
    return { user: formatUserSummary(raw) };
  },

  async profileSettings() {
    const uid = requireUid();
    const priv = await fetchUserPrivate(uid);
    return {
      privacySettings: priv?.privacySettings || {},
      blockedUserIds: Array.isArray(priv?.blockedUserIds) ? priv.blockedUserIds : []
    };
  },

  async updateProfileSettings(patch = {}) {
    const uid = requireUid();
    const { db } = requireFb();
    const priv = await fetchUserPrivate(uid);
    const nextPrivacy = { ...(priv?.privacySettings || {}), ...(patch.privacySettings || patch) };
    try {
      await updateDoc(doc(db, 'users', uid, 'private', 'info'), {
        privacySettings: nextPrivacy,
        updatedAt: serverTimestamp()
      });
      return { privacySettings: nextPrivacy };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}/private/info`);
    }
  },

  // ---------------- DISCOVER ----------------
  async discover(search = '') {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'users'), where('isBanned', '==', false), limit(50));
      const snap = await getDocs(q);
      const s = String(search || '').trim().toLowerCase();
      const users = snap.docs
        .map((d) => formatUserSummary(d.data()))
        .filter((u) => u && u.uid !== uid)
        .filter((u) => !s || u.displayName.toLowerCase().includes(s) || u.novaId.toLowerCase().includes(s));
      return { users };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'users');
    }
  },

  async discoverChannels(search = '') {
    requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'conversations'), where('type', '==', 'channel'), limit(30));
      const snap = await getDocs(q);
      const s = String(search || '').trim().toLowerCase();
      const channels = snap.docs
        .map((d) => ({ id: d.id, ...d.data(), invite_code: d.data().inviteCode || null, avatar_color: d.data().avatarColor || pickColor(d.id) }))
        .filter((c) => !s || (c.name || '').toLowerCase().includes(s));
      return { channels };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'conversations');
    }
  },

  // ---------------- CONVERSATIONS ----------------
  async conversations() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'conversations'), where('memberIds', 'array-contains', uid), limit(50));
      const snap = await getDocs(q);
      const conversations = await Promise.all(snap.docs.map((d) => formatConversationDoc(d.id, d.data(), uid)));
      conversations.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
      return { conversations };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'conversations');
    }
  },

  async createDm(targetIdentifier) {
    const uid = requireUid();
    const { db } = requireFb();
    let targetUid = targetIdentifier;
    if (!isSafeDocId(targetUid) || targetUid.startsWith('DC-') || targetUid.startsWith('NOVA-')) {
      const found = await this.lookup(targetIdentifier);
      targetUid = found.user.uid;
    }
    if (targetUid === uid) throw new Error('Cannot start a DM with yourself');

    // Reuse existing DM if present
    const existingQ = query(collection(db, 'conversations'), where('memberIds', 'array-contains', uid), limit(50));
    const existingSnap = await getDocs(existingQ);
    const existingDm = existingSnap.docs.find((d) => d.data().type === 'dm' && Array.isArray(d.data().memberIds) && d.data().memberIds.includes(targetUid));
    if (existingDm) {
      return { conversationId: existingDm.id, conversation: await formatConversationDoc(existingDm.id, existingDm.data(), uid) };
    }

    const convId = makeId('dm');
    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'conversations', convId), {
        id: convId,
        type: 'dm',
        name: 'Direct Chat',
        description: '',
        avatarColor: pickColor(convId),
        ownerId: uid,
        memberIds: [uid, targetUid],
        isVerified: false,
        lastMessage: '',
        lastMessageAt: serverTimestamp(),
        lastSenderId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      batch.set(doc(db, 'conversations', convId, 'members', uid), { uid, role: 'owner', archived: false, markedUnread: false, joinedAt: serverTimestamp() });
      batch.set(doc(db, 'conversations', convId, 'members', targetUid), { uid: targetUid, role: 'member', archived: false, markedUnread: false, joinedAt: serverTimestamp() });
      await batch.commit();
      return { conversationId: convId };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `conversations/${convId}`);
    }
  },

  async createGroup(nameOrPayload, memberNovaIds = []) {
    const uid = requireUid();
    const { db } = requireFb();
    const name = clampStr(typeof nameOrPayload === 'object' ? nameOrPayload.name : nameOrPayload, 100, 'Group');
    const rawMembers = typeof nameOrPayload === 'object' ? (nameOrPayload.memberNovaIds || []) : memberNovaIds;
    const memberSet = new Set([uid]);
    for (const m of rawMembers) {
      if (!m) continue;
      if (m.startsWith('DC-') || m.startsWith('NOVA-')) {
        try { const found = await this.lookup(m); memberSet.add(found.user.uid); } catch { /* skip */ }
      } else if (isSafeDocId(m)) {
        memberSet.add(m);
      }
    }
    const memberIds = Array.from(memberSet).slice(0, 100);
    const convId = makeId('grp');
    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'conversations', convId), {
        id: convId,
        type: 'group',
        name,
        description: '',
        avatarColor: pickColor(convId),
        ownerId: uid,
        inviteCode: makeId('inv').slice(0, 16).toUpperCase(),
        memberIds,
        isVerified: false,
        lastMessage: '',
        lastMessageAt: serverTimestamp(),
        lastSenderId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      for (const mUid of memberIds) {
        batch.set(doc(db, 'conversations', convId, 'members', mUid), {
          uid: mUid,
          role: mUid === uid ? 'owner' : 'member',
          archived: false,
          markedUnread: false,
          joinedAt: serverTimestamp()
        });
      }
      await batch.commit();
      return { conversation: { id: convId, type: 'group', name, owner_id: uid, member_ids: memberIds } };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `conversations/${convId}`);
    }
  },

  async createChannel(name) {
    const uid = requireUid();
    const { db } = requireFb();
    const convId = makeId('ch');
    const cleanName = clampStr(name || 'Channel', 100);
    const inviteCode = makeId('CH').slice(0, 14).toUpperCase();
    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'conversations', convId), {
        id: convId,
        type: 'channel',
        name: cleanName,
        description: '',
        avatarColor: pickColor(convId),
        ownerId: uid,
        inviteCode,
        memberIds: [uid],
        isVerified: false,
        lastMessage: '',
        lastMessageAt: serverTimestamp(),
        lastSenderId: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      batch.set(doc(db, 'conversations', convId, 'members', uid), { uid, role: 'owner', archived: false, markedUnread: false, joinedAt: serverTimestamp() });
      await batch.commit();
      return { conversation: { id: convId, type: 'channel', name: cleanName, invite_code: inviteCode, owner_id: uid } };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `conversations/${convId}`);
    }
  },

  async members(convId) {
    requireUid();
    const { db } = requireFb();
    try {
      const snap = await getDocs(query(collection(db, 'conversations', convId, 'members'), limit(100)));
      const members = await Promise.all(snap.docs.map(async (d) => {
        const m = d.data();
        const u = await fetchUserProfile(m.uid).catch(() => null);
        return {
          id: m.uid,
          uid: m.uid,
          role: m.role || 'member',
          display_name: u?.displayName || 'User',
          nova_id: u?.novaId || '',
          avatar_color: u?.avatarColor || pickColor(m.uid),
          avatar_url: u?.avatarUrl || null
        };
      }));
      return { members };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `conversations/${convId}/members`);
    }
  },

  async messages(convId) {
    requireUid();
    const { db } = requireFb();
    subscribeConversationMessages(convId);
    try {
      const q = query(collection(db, 'conversations', convId, 'messages'), orderBy('createdAt', 'asc'), limit(100));
      const snap = await getDocs(q);
      return { messages: snap.docs.map((d) => formatMessageDoc(d)), hasMore: false };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `conversations/${convId}/messages`);
    }
  },

  async sendMessage(convId, payload = {}) {
    const uid = requireUid();
    const { db } = requireFb();
    const msgId = makeId('msg');
    const content = clampStr(payload.content || '', 4000);
    const mediaType = payload.media?.type || payload.mediaType || 'text';
    const mediaUrl = sanitizeSafeUrl(payload.media?.url || payload.mediaUrl);
    const msgDoc = {
      id: msgId,
      conversationId: convId,
      senderId: uid,
      senderName: clampStr(state.me?.displayName || 'User', 60),
      content,
      mediaType: ['text', 'image', 'voice', 'video', 'audio', 'sticker', 'file', 'code', 'location', 'contact'].includes(mediaType) ? mediaType : 'text',
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(payload.replyToId ? { replyToId: clampStr(payload.replyToId, 128) } : {}),
      viewOnce: Boolean(payload.viewOnce),
      deletedForEveryone: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    };
    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'conversations', convId, 'messages', msgId), msgDoc);
      batch.update(doc(db, 'conversations', convId), {
        lastMessage: clampStr(content || `[${mediaType}]`, 300),
        lastMessageAt: serverTimestamp(),
        lastSenderId: uid,
        updatedAt: serverTimestamp()
      });
      await batch.commit();
      const formatted = formatMessageDoc({ id: msgId, ...msgDoc, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      return { message: formatted };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `conversations/${convId}/messages/${msgId}`);
    }
  },

  async editMessage(convId, messageId, content) {
    requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
        content: clampStr(content, 4000),
        editedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}/messages/${messageId}`);
    }
  },

  async deleteMessage(convId, messageId) {
    requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
        content: '',
        deletedForEveryone: true,
        updatedAt: serverTimestamp()
      });
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}/messages/${messageId}`);
    }
  },

  async markConversationRead(convId) {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'conversations', convId, 'members', uid), {
        lastReadAt: serverTimestamp(),
        markedUnread: false
      });
      return { ok: true };
    } catch { return { ok: false }; }
  },

  async markConversationUnread(convId) {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'conversations', convId, 'members', uid), { markedUnread: true });
      return { ok: true };
    } catch { return { ok: false }; }
  },

  // ---------------- STATUSES ----------------
  async statusFeed() {
    requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'statuses'), where('expiresAt', '>', Timestamp.now()), limit(50));
      const snap = await getDocs(q);
      const statuses = snap.docs
        .map((d) => ({
          id: d.id,
          user_id: d.data().userId,
          display_name: d.data().displayName || 'User',
          avatar_color: d.data().avatarColor || pickColor(d.data().userId),
          avatar_url: d.data().avatarUrl || null,
          content: d.data().content,
          bg_color: d.data().bgColor || '#0A84FF',
          media_url: d.data().mediaUrl || null,
          created_at: toIso(d.data().createdAt),
          expires_at: toIso(d.data().expiresAt)
        }))
        .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      return { statuses };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'statuses');
    }
  },

  async createStatus(payload = {}) {
    const uid = requireUid();
    const { db } = requireFb();
    const id = makeId('st');
    const content = clampStr(String(payload.content || '').trim(), 500);
    if (!content) throw new Error('Write something first');
    const bgColor = /^#[0-9a-fA-F]{6}$/.test(payload.bgColor || '') ? payload.bgColor : '#0A84FF';
    const mediaUrl = sanitizeSafeUrl(payload.mediaUrl || payload.media?.url);
    try {
      await setDoc(doc(db, 'statuses', id), {
        id,
        userId: uid,
        displayName: clampStr(state.me?.displayName || 'User', 60),
        avatarColor: state.me?.avatarColor || pickColor(uid),
        ...(state.me?.avatarUrl ? { avatarUrl: sanitizeSafeUrl(state.me.avatarUrl) } : {}),
        content,
        bgColor,
        ...(mediaUrl ? { mediaUrl } : {}),
        createdAt: serverTimestamp(),
        expiresAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000)
      });
      return { ok: true, id };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `statuses/${id}`);
    }
  },

  async deleteStatus(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await deleteDoc(doc(db, 'statuses', id));
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `statuses/${id}`);
    }
  },

  // ---------------- POSTS / UPDATES ----------------
  async posts() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'posts'), orderBy('createdAt', 'desc'), limit(40));
      const snap = await getDocs(q);
      const posts = await Promise.all(snap.docs.map(async (d) => {
        const p = d.data();
        const likeDoc = await getDoc(doc(db, 'posts', d.id, 'likes', uid)).catch(() => null);
        return {
          id: d.id,
          user_id: p.userId,
          display_name: p.displayName || 'User',
          avatar_color: p.avatarColor || pickColor(p.userId),
          avatar_url: p.avatarUrl || null,
          is_verified: Boolean(p.isVerified),
          caption: p.caption || '',
          image_url: p.imageUrl || null,
          like_count: p.likeCount || 0,
          likes_count: p.likeCount || 0,
          liked: Boolean(likeDoc?.exists()),
          comment_count: p.commentCount || 0,
          comments_count: p.commentCount || 0,
          created_at: toIso(p.createdAt)
        };
      }));
      return { posts };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'posts');
    }
  },

  async createPost(payload = {}) {
    const uid = requireUid();
    const { db } = requireFb();
    const id = makeId('post');
    const caption = clampStr(payload.caption || payload.content || '', 2000);
    const imageUrl = sanitizeSafeUrl(payload.imageUrl);
    try {
      await setDoc(doc(db, 'posts', id), {
        id,
        userId: uid,
        displayName: clampStr(state.me?.displayName || 'User', 60),
        avatarColor: state.me?.avatarColor || pickColor(uid),
        ...(state.me?.avatarUrl ? { avatarUrl: sanitizeSafeUrl(state.me.avatarUrl) } : {}),
        isVerified: Boolean(state.me?.isVerified),
        caption,
        ...(imageUrl ? { imageUrl } : {}),
        likeCount: 0,
        commentCount: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      return { ok: true, id };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `posts/${id}`);
    }
  },

  async likePost(postId) {
    const uid = requireUid();
    const { db } = requireFb();
    const likeRef = doc(db, 'posts', postId, 'likes', uid);
    const postRef = doc(db, 'posts', postId);
    try {
      const existing = await getDoc(likeRef);
      const batch = writeBatch(db);
      if (existing.exists()) {
        batch.delete(likeRef);
        batch.update(postRef, { likeCount: increment(-1), updatedAt: serverTimestamp() });
        await batch.commit();
        return { liked: false };
      } else {
        batch.set(likeRef, { userId: uid, createdAt: serverTimestamp() });
        batch.update(postRef, { likeCount: increment(1), updatedAt: serverTimestamp() });
        await batch.commit();
        return { liked: true };
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `posts/${postId}/likes/${uid}`);
    }
  },

  async deletePost(postId) {
    requireUid();
    const { db } = requireFb();
    try {
      await deleteDoc(doc(db, 'posts', postId));
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `posts/${postId}`);
    }
  },

  async comments(postId) {
    requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'posts', postId, 'comments'), orderBy('createdAt', 'asc'), limit(100));
      const snap = await getDocs(q);
      return {
        comments: snap.docs.map((d) => ({
          id: d.id,
          post_id: d.data().postId,
          user_id: d.data().userId,
          display_name: d.data().displayName || 'User',
          avatar_color: d.data().avatarColor || pickColor(d.data().userId),
          content: d.data().content,
          created_at: toIso(d.data().createdAt)
        }))
      };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `posts/${postId}/comments`);
    }
  },

  async addComment(postId, content) {
    const uid = requireUid();
    const { db } = requireFb();
    const id = makeId('cmt');
    const clean = clampStr(String(content || '').trim(), 500);
    if (!clean) throw new Error('Comment cannot be empty');
    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'posts', postId, 'comments', id), {
        id,
        postId,
        userId: uid,
        displayName: clampStr(state.me?.displayName || 'User', 60),
        avatarColor: state.me?.avatarColor || pickColor(uid),
        content: clean,
        createdAt: serverTimestamp()
      });
      batch.update(doc(db, 'posts', postId), { commentCount: increment(1), updatedAt: serverTimestamp() });
      await batch.commit();
      return { ok: true, id };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `posts/${postId}/comments/${id}`);
    }
  },

  // ---------------- NOTIFICATIONS ----------------
  async notifications() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'notifications'), where('userId', '==', uid), limit(50));
      const snap = await getDocs(q);
      const notifications = snap.docs
        .map((d) => ({ id: d.id, ...d.data(), created_at: toIso(d.data().createdAt) }))
        .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      return { notifications };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'notifications');
    }
  },

  async unreadCount() {
    const res = await this.notifications();
    return { count: res.notifications.filter((n) => !n.read).length };
  },

  async markRead(id) {
    requireUid();
    const { db } = requireFb();
    try {
      if (id) {
        await updateDoc(doc(db, 'notifications', id), { read: true });
      } else {
        const res = await this.notifications();
        const batch = writeBatch(db);
        res.notifications.filter((n) => !n.read).slice(0, 50).forEach((n) => {
          batch.update(doc(db, 'notifications', n.id), { read: true });
        });
        await batch.commit();
      }
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'notifications');
    }
  },

  // ---------------- FRIENDS & REQUESTS ----------------
  async friends() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const [inSnap, sentSnap, friendSnap] = await Promise.all([
        getDocs(query(collection(db, 'friend_requests'), where('recipientId', '==', uid), limit(50))),
        getDocs(query(collection(db, 'friend_requests'), where('senderId', '==', uid), limit(50))),
        getDocs(query(collection(db, 'users', uid, 'friends'), limit(100)))
      ]);
      const incoming = inSnap.docs.filter((d) => d.data().status === 'pending').map((d) => ({ id: d.id, ...d.data(), sender_id: d.data().senderId, recipient_id: d.data().recipientId, created_at: toIso(d.data().createdAt) }));
      const sent = sentSnap.docs.filter((d) => d.data().status === 'pending').map((d) => ({ id: d.id, ...d.data(), sender_id: d.data().senderId, recipient_id: d.data().recipientId, created_at: toIso(d.data().createdAt) }));
      const friends = await Promise.all(friendSnap.docs.map(async (d) => formatUserSummary(await fetchUserProfile(d.id).catch(() => null))));
      return { incoming, sent, friends: friends.filter(Boolean), unreadCount: incoming.length, friendsCount: friends.filter(Boolean).length };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'friend_requests');
    }
  },

  async sendFriendRequest(payload) {
    const uid = requireUid();
    const { db } = requireFb();
    let targetUid = typeof payload === 'string' ? payload : (payload?.targetUserId || payload?.userId);
    if (!targetUid && payload?.novaId) {
      targetUid = (await this.lookup(payload.novaId)).user.uid;
    }
    if (!targetUid || targetUid === uid) throw new Error('Invalid recipient');
    const id = makeId('fr');
    const targetUser = await fetchUserProfile(targetUid).catch(() => null);
    try {
      await setDoc(doc(db, 'friend_requests', id), {
        id,
        senderId: uid,
        recipientId: targetUid,
        senderName: clampStr(state.me?.displayName || 'User', 60),
        recipientName: clampStr(targetUser?.displayName || 'User', 60),
        status: 'pending',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      return { ok: true, id };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `friend_requests/${id}`);
    }
  },

  async acceptFriendRequest(id) {
    const uid = requireUid();
    const { db } = requireFb();
    const ref = doc(db, 'friend_requests', id);
    try {
      const snap = await getDoc(ref);
      if (!snap.exists()) throw new Error('Request not found');
      const req = snap.data();
      const batch = writeBatch(db);
      batch.update(ref, { status: 'accepted', updatedAt: serverTimestamp() });
      batch.set(doc(db, 'users', uid, 'friends', req.senderId), { friendUid: req.senderId, createdAt: serverTimestamp() });
      batch.set(doc(db, 'users', req.senderId, 'friends', uid), { friendUid: uid, createdAt: serverTimestamp() });
      await batch.commit();
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `friend_requests/${id}`);
    }
  },

  async declineFriendRequest(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'friend_requests', id), { status: 'declined', updatedAt: serverTimestamp() });
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `friend_requests/${id}`);
    }
  },

  async deleteFriendRequest(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await deleteDoc(doc(db, 'friend_requests', id));
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `friend_requests/${id}`);
    }
  },

  // ---------------- MESSAGE REQUESTS ----------------
  async messageRequests() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const [inSnap, sentSnap] = await Promise.all([
        getDocs(query(collection(db, 'message_requests'), where('recipientId', '==', uid), limit(50))),
        getDocs(query(collection(db, 'message_requests'), where('senderId', '==', uid), limit(50)))
      ]);
      const incoming = inSnap.docs.filter((d) => d.data().status === 'pending').map((d) => ({ id: d.id, ...d.data(), sender_id: d.data().senderId, recipient_id: d.data().recipientId, created_at: toIso(d.data().createdAt) }));
      const sent = sentSnap.docs.filter((d) => d.data().status === 'pending').map((d) => ({ id: d.id, ...d.data(), sender_id: d.data().senderId, recipient_id: d.data().recipientId, created_at: toIso(d.data().createdAt) }));
      return { incoming, sent, unreadCount: incoming.length };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'message_requests');
    }
  },

  // ---------------- FOLDERS ----------------
  async folders() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'chat_folders'), where('userId', '==', uid), limit(30));
      const snap = await getDocs(q);
      const folders = snap.docs
        .map((d) => ({ id: d.id, name: d.data().name, conversation_ids: d.data().conversationIds || [], order: d.data().sortOrder || 0 }))
        .sort((a, b) => a.order - b.order);
      return { folders };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'chat_folders');
    }
  },

  async createFolder(name, conversationIds = []) {
    const uid = requireUid();
    const { db } = requireFb();
    const id = makeId('fld');
    try {
      await setDoc(doc(db, 'chat_folders', id), {
        id,
        userId: uid,
        name: clampStr(name || 'Folder', 40),
        conversationIds: Array.isArray(conversationIds) ? conversationIds.slice(0, 100) : [],
        sortOrder: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      return { folder: { id, name, conversation_ids: conversationIds } };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `chat_folders/${id}`);
    }
  },

  async deleteFolder(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await deleteDoc(doc(db, 'chat_folders', id));
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `chat_folders/${id}`);
    }
  },

  // ---------------- REMINDERS ----------------
  async reminders() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'message_reminders'), where('userId', '==', uid), limit(50));
      const snap = await getDocs(q);
      return { reminders: snap.docs.map((d) => ({ id: d.id, ...d.data(), remind_at: toIso(d.data().remindAt) })) };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'message_reminders');
    }
  },

  // ---------------- SUPPORT ----------------
  async submitSupport(payload = {}) {
    const uid = requireUid();
    const { db } = requireFb();
    const id = makeId('tkt');
    try {
      await setDoc(doc(db, 'support_tickets', id), {
        id,
        reporterId: uid,
        category: ['contact_support', 'report_user', 'report_message', 'report_bug', 'account_security'].includes(payload.category) ? payload.category : 'contact_support',
        reason: clampStr(payload.reason || '', 100),
        subject: clampStr(payload.subject || '', 150),
        description: clampStr(payload.description || 'Support request', 2000),
        status: 'open',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      return { ok: true, id };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `support_tickets/${id}`);
    }
  },

  async mySupportTickets() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'support_tickets'), where('reporterId', '==', uid), limit(50));
      const snap = await getDocs(q);
      return { tickets: snap.docs.map((d) => ({ id: d.id, ...d.data(), created_at: toIso(d.data().createdAt) })) };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'support_tickets');
    }
  },

  // ---------------- CALL HISTORY ----------------
  async allCallHistory() {
    const uid = requireUid();
    const { db } = requireFb();
    try {
      const q = query(collection(db, 'call_sessions'), where('participantIds', 'array-contains', uid), limit(50));
      const snap = await getDocs(q);
      return { calls: snap.docs.map((d) => ({ id: d.id, ...d.data(), started_at: toIso(d.data().startedAt), ended_at: toIso(d.data().endedAt) })) };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'call_sessions');
    }
  },

  // ---------------- ADMIN ----------------
  async adminUsers(search = '') {
    requireUid();
    const { db } = requireFb();
    try {
      const snap = await getDocs(query(collection(db, 'users'), limit(100)));
      const s = String(search || '').toLowerCase();
      const users = snap.docs
        .map((d) => formatUserSummary(d.data()))
        .filter((u) => !s || u.displayName.toLowerCase().includes(s) || u.novaId.toLowerCase().includes(s));
      return { users };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'users');
    }
  },

  async adminBan(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'users', id), { isBanned: true, updatedAt: serverTimestamp() });
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${id}`);
    }
  },

  async adminUnban(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'users', id), { isBanned: false, updatedAt: serverTimestamp() });
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${id}`);
    }
  },

  async adminVerify(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'users', id), { isVerified: true, updatedAt: serverTimestamp() });
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${id}`);
    }
  },

  async adminUnverify(id) {
    requireUid();
    const { db } = requireFb();
    try {
      await updateDoc(doc(db, 'users', id), { isVerified: false, updatedAt: serverTimestamp() });
      return { ok: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${id}`);
    }
  }
};
