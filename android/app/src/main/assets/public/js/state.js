// state.js - single source of truth + tiny event bus
import { saveLocalConversations, clearLocalDb } from './localDb.js';

const TOKEN_KEY = 'darkchat_token';
const READ_KEY = 'darkchat_read_at';
const UNREAD_KEY = 'darkchat_unread';
const ME_KEY = 'darkchat_cached_me';
const CONVS_KEY = 'darkchat_cached_convs';

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

export const state = {
  token: null,
  sessionEpoch: 0,
  lastLoginAt: 0,
  me: readJson(ME_KEY, null),
  conversations: readJson(CONVS_KEY, []),
  activeConv: null,
  messages: {},          // conversationId -> array (oldest -> newest)
  hasMore: {},           // conversationId -> boolean (more history before first message)
  statuses: [],
  posts: [],
  notifications: [],
  unreadNotifications: 0,
  friendsData: { incoming: [], sent: [], friends: [], unreadCount: 0, friendsCount: 0 },
  messageRequests: { incoming: [], sent: [], unreadCount: 0 },
  presence: {},          // userId -> online boolean
  typing: {},            // conversationId -> { userId -> expiresAt }
  settings: { privacySettings: {}, blockedUserIds: [] },
  filter: 'all',
  folders: [],
  activeFolderId: 'all',
  reminders: [],
  viewOnceComposer: false,
  readAt: readJson(READ_KEY, {}),   // conversationId -> ISO timestamp
  unread: readJson(UNREAD_KEY, {}), // conversationId -> count
  searchOpen: false,
  aiChatOpen: false,
  aiSummary: null,
  socketReady: false,
  online: navigator.onLine !== false
};

export function isValidJwtFormat(token) {
  if (typeof token !== 'string') return false;
  const trimmed = token.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return false;
  const parts = trimmed.split('.');
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

export function saveCachedMe(me) {
  state.me = me;
  if (me) writeJson(ME_KEY, me);
  else {
    try { localStorage.removeItem(ME_KEY); } catch {}
  }
}

export function saveCachedConversations(convs) {
  if (Array.isArray(convs)) {
    writeJson(CONVS_KEY, convs.slice(0, 50));
    void saveLocalConversations(convs, state.me?.id || null);
  }
}

export function loadToken() {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (isValidJwtFormat(raw)) {
      state.token = raw.trim();
    } else {
      state.token = null;
      if (raw !== null) localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    state.token = null;
  }
  return state.token;
}

export function saveToken(token) {
  const valid = isValidJwtFormat(token) ? token.trim() : null;
  if (valid !== state.token) {
    state.sessionEpoch += 1;
  }
  state.token = valid;
  try {
    if (valid) localStorage.setItem(TOKEN_KEY, valid);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* ignore */ }
}

export function clearSession() {
  state.sessionEpoch += 1;
  state.lastLoginAt = 0;
  state.token = null;
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  saveCachedMe(null);
  saveCachedConversations([]);
  state.me = null;
  state.conversations = [];
  state.activeConv = null;
  state.messages = {};
  state.hasMore = {};
  state.statuses = [];
  state.posts = [];
  state.notifications = [];
  state.unreadNotifications = 0;
  state.friendsData = { incoming: [], sent: [], friends: [], unreadCount: 0, friendsCount: 0 };
  state.messageRequests = { incoming: [], sent: [], unreadCount: 0 };
  state.presence = {};
  state.typing = {};
  state.folders = [];
  state.activeFolderId = 'all';
  state.reminders = [];
  state.viewOnceComposer = false;
  state.settings = { privacySettings: {}, blockedUserIds: [] };
  state.readAt = {};
  state.unread = {};
  state.aiChatOpen = false;
  state.aiSummary = null;
  writeJson(READ_KEY, {});
  writeJson(UNREAD_KEY, {});
  try {
    localStorage.removeItem('darkchat_wallpaper_global');
    localStorage.removeItem('darkchat_wallpapers_by_conv');
  } catch { /* ignore */ }
  void clearLocalDb();
}

export function markRead(conversationId, timestamp) {
  if (!conversationId) return;
  const readTimestamp = timestamp || new Date().toISOString();
  state.readAt[conversationId] = readTimestamp;
  state.unread[conversationId] = 0;
  const conv = state.conversations.find((c) => c.id === conversationId);
  if (conv) {
    conv.unread_count = 0;
  }
  writeJson(READ_KEY, state.readAt);
  writeJson(UNREAD_KEY, state.unread);
  emit('unread:changed');
}

export function syncAllUnread(unreadMap) {
  if (unreadMap && typeof unreadMap === 'object') {
    state.unread = { ...unreadMap };
    writeJson(UNREAD_KEY, state.unread);
  }
}

export function bumpUnread(conversationId) {
  if (!conversationId) return;
  // Do not count messages we are currently looking at in active tab.
  if (state.activeConv && state.activeConv.id === conversationId && document.visibilityState === 'visible') return;
  const next = (state.unread[conversationId] || 0) + 1;
  state.unread[conversationId] = next;
  const conv = state.conversations.find((c) => c.id === conversationId);
  if (conv) {
    conv.unread_count = next;
  }
  writeJson(UNREAD_KEY, state.unread);
  emit('unread:changed');
}

export function isUnread(conv) {
  if (!conv) return false;
  if (conv.marked_unread) return true;
  // If the user sent the last message, the conversation cannot be unread for them unless manually marked unread.
  if (conv.last_sender_id && state.me?.id && String(conv.last_sender_id) === String(state.me.id)) {
    return false;
  }
  const count = (typeof state.unread[conv.id] === 'number')
    ? state.unread[conv.id]
    : (conv.unread_count || 0);
  return count > 0;
}

/** Sum of real unread message counts across non-archived conversations. */
export function totalUnreadCount() {
  let total = 0;
  for (const conv of state.conversations || []) {
    if (conv.archived || conv.type === 'channel') continue;
    if (conv.marked_unread) {
      const c = Math.max(1, Number((typeof state.unread[conv.id] === 'number') ? state.unread[conv.id] : (conv.unread_count || 1)));
      total += c;
      continue;
    }
    if (conv.last_sender_id && state.me?.id && String(conv.last_sender_id) === String(state.me.id)) {
      continue;
    }
    const count = (typeof state.unread[conv.id] === 'number')
      ? state.unread[conv.id]
      : (conv.unread_count || 0);
    if (count > 0) {
      total += count;
    }
  }
  return total;
}

// -------- event bus --------
const handlers = new Map();

export function on(event, handler) {
  if (!handlers.has(event)) handlers.set(event, new Set());
  handlers.get(event).add(handler);
  return () => off(event, handler);
}

export function off(event, handler) {
  const set = handlers.get(event);
  if (set) set.delete(handler);
}

export function emit(event, detail) {
  const set = handlers.get(event);
  if (!set) return;
  for (const handler of [...set]) {
    try { handler(detail); } catch (err) { console.error('handler error for', event, err); }
  }
}

// Auto-sync cached profile into localStorage whenever me is updated
on('me:updated', (user) => {
  if (user) {
    const merged = state.me && String(state.me.id) === String(user.id)
      ? { ...state.me, ...user }
      : user;
    saveCachedMe(merged);
  }
});
