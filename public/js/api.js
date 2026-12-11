// api.js - typed fetch wrapper over /api with the JWT and error normalisation
import { state, saveToken, saveCachedMe, emit } from './state.js';

const FETCH_CREDENTIALS = () => (/^https?:\/\//i.test(BASE) ? 'include' : 'same-origin');

const DEAD_HOST_RE = /vercel\.app|ais-dev-si4qe2vjzzkc5btvtulch6|ais-(?:pre|dev)-jx2b63wizd345iali63cad/i;

export function isNativeShell() {
  try {
    if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.()) return true;
    if (typeof location !== 'undefined') {
      if (location.protocol === 'file:' || location.protocol === 'capacitor:') return true;
      if (location.hostname.includes('appassets.androidplatform.net')) return true;
      if (location.hostname === 'localhost' && !location.port && typeof window !== 'undefined' && window.Capacitor) return true;
    }
  } catch { /* ignore */ }
  return false;
}

function resolveApiBase() {
  try {
    if (typeof window !== 'undefined' && window.__API_BASE__) return String(window.__API_BASE__).replace(/\/$/, '');
    const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="api-base"]') : null;
    const metaVal = meta?.content?.trim();
    if (metaVal && /^https?:\/\//i.test(metaVal) && !DEAD_HOST_RE.test(metaVal)) {
      return metaVal.replace(/\/$/, '');
    }
    if (isNativeShell()) {
      const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('apiBase')?.trim() : null;
      if (stored && /^https?:\/\//i.test(stored) && !DEAD_HOST_RE.test(stored)) {
        return stored.replace(/\/$/, '');
      }
      const apkMeta = typeof document !== 'undefined' ? document.querySelector('meta[name="apk-api-base"]') : null;
      const apkVal = apkMeta?.content?.trim();
      if (apkVal && /^https?:\/\//i.test(apkVal) && !DEAD_HOST_RE.test(apkVal)) {
        return apkVal.replace(/\/$/, '');
      }
    }
    if (metaVal && !DEAD_HOST_RE.test(metaVal)) return metaVal.replace(/\/$/, '');
    return '/api';
  } catch { /* ignore */ }
  return '/api';
}

let BASE = resolveApiBase();

export function setApiBaseOverride(url) {
  const clean = String(url || '').trim().replace(/\/$/, '');
  if (clean && /^https?:\/\//i.test(clean)) {
    const normalized = /\/api$/i.test(clean) ? clean : `${clean}/api`;
    try { localStorage.setItem('apiBase', normalized); } catch { /* ignore */ }
    BASE = normalized;
  } else {
    try { localStorage.removeItem('apiBase'); } catch { /* ignore */ }
    BASE = resolveApiBase();
  }
  return BASE;
}

/** Origin of the API host (no trailing slash) */
export function apiOrigin() {
  try {
    if (/^https?:\/\//i.test(BASE)) {
      return BASE.replace(/\/api\/?$/, '');
    }
  } catch { /* ignore */ }
  if (typeof location !== 'undefined' && /^https?:/.test(location.protocol)) {
    return location.origin;
  }
  return '';
}

/** Make media/storage URLs absolute and fix dead domains so APK WebView and web load properly */
export function mediaSrc(url) {
  if (!url) return '';
  let u = String(url);
  // Normalize old vercel, run.app, or obsolete host URLs pointing to storage
  if (/vercel\.app|darkchat.*\.app|ais-(?:pre|dev)-.*\.run\.app/i.test(u)) {
    const storageIdx = u.indexOf('/api/storage/files/');
    if (storageIdx !== -1) {
      u = u.slice(storageIdx);
    } else {
      const assetIdx = u.indexOf('/assets/');
      if (assetIdx !== -1) u = u.slice(assetIdx);
    }
  }
  if (u.startsWith('data:') || u.startsWith('blob:')) return u;
  if (u.startsWith('/')) return apiOrigin() + u;
  if (/^https?:\/\//i.test(u)) return u;
  return apiOrigin() + '/' + u;
}

export function apiBase() { return BASE; }


export class ApiError extends Error {
  constructor(message, status = 0, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

let sessionRecoveryPromise = null;

async function verifyOrRecoverSession(failedEpoch) {
  if (sessionRecoveryPromise) return sessionRecoveryPromise;
  sessionRecoveryPromise = (async () => {
    try {
      // Brief grace wait if the user literally just signed in milliseconds ago
      if (state.lastLoginAt && Date.now() - state.lastLoginAt < 4000) {
        await new Promise((r) => setTimeout(r, 250));
      }
      const res = await request('/auth/session', { method: 'GET', auth: true, timeout: 5000, retries: 1, suppressExpired: true });
      if (res?.authenticated && res?.token && res?.user) {
        if (state.sessionEpoch === failedEpoch || state.token === res.token) {
          saveToken(res.token);
          state.me = res.user;
          saveCachedMe(res.user);
        }
        return true;
      }
      return false;
    } catch {
      return null; // network/transient error - do not force logout
    } finally {
      sessionRecoveryPromise = null;
    }
  })();
  return sessionRecoveryPromise;
}

async function request(path, { method = 'GET', body, auth = true, timeout = 12000, retries = 1, suppressExpired = false, _recovered = false } = {}) {
  const requestToken = auth ? state.token : null;
  const requestEpoch = state.sessionEpoch;
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && requestToken) headers.Authorization = `Bearer ${requestToken}`;

  let lastError = null;
  const attempts = method === 'GET' ? retries + 1 : 1;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const res = await fetch(BASE + path, {
        method,
        headers,
        credentials: FETCH_CREDENTIALS(),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      clearTimeout(timer);

      let data = null;
      const text = await res.text();
      if (text) {
        try { data = JSON.parse(text); } catch { data = null; }
      }

      if (!res.ok) {
        const message = (data && data.error) || `Request failed (${res.status})`;
        const isCurrentEpoch = requestEpoch === state.sessionEpoch;
        const outsideLoginGrace = !state.lastLoginAt || (Date.now() - state.lastLoginAt > 8000);
        const isAuthError = res.status === 401 && auth && isCurrentEpoch && outsideLoginGrace;

        if (isAuthError && !suppressExpired && path !== '/auth/session') {
          if (!_recovered) {
            const recovered = await verifyOrRecoverSession(requestEpoch);
            if (recovered === true) {
              return request(path, { method, body, auth, timeout, retries, suppressExpired, _recovered: true });
            }
            if (recovered === false && requestEpoch === state.sessionEpoch) {
              emit('auth:expired', {});
            }
          } else {
            emit('auth:expired', {});
          }
        }
        throw new ApiError(message, res.status, data);
      }
      return data;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof ApiError) throw err;
      if (err.name === 'AbortError') {
        lastError = new ApiError('Request timed out - check your connection', 0, null);
      } else {
        lastError = new ApiError(err.message || 'Network error - check your connection', 0, null);
      }
      if (attempt < attempts - 1) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }

  throw lastError;
}

export const api = {
  health: () => request('/health', { auth: false }),

  // auth
  signup: (displayName, password) => request('/auth/signup', { method: 'POST', body: { displayName, password }, auth: false, timeout: 20000 }),
  login: (novaId, password, twoFactorPin = null) => request('/auth/login', { method: 'POST', body: { novaId, password, twoFactorPin }, auth: false, timeout: 20000 }),
  logout: () => request('/auth/logout', { method: 'POST', body: {}, suppressExpired: true }),
  session: (opts = {}) => request('/auth/session', { auth: true, suppressExpired: true, ...opts }),
  me: (opts = {}) => request('/auth/me', opts),
  updateMe: (payload) => request('/auth/me', { method: 'PUT', body: payload }),
  lookup: (novaId) => request(`/auth/lookup/${encodeURIComponent(novaId)}`),

  // conversations
  conversations: () => request('/conversations'),
  createDm: (novaId) => request('/conversations/dm', { method: 'POST', body: { novaId } }),
  createGroup: (nameOrPayload, memberNovaIds) => {
    const body = typeof nameOrPayload === 'object' && nameOrPayload !== null
      ? nameOrPayload
      : { name: nameOrPayload, memberNovaIds };
    return request('/conversations/group', { method: 'POST', body });
  },
  createChannel: (name) => request('/conversations/channel', { method: 'POST', body: { name } }),
  createCommunity: (name, description) => request('/conversations/community', { method: 'POST', body: { name, description } }),
  exportConversation: (id) => `${apiOrigin()}/api/conversations/${encodeURIComponent(id)}/export`,
  setDisappearing: (id, seconds) => request(`/conversations/${encodeURIComponent(id)}/disappearing`, { method: 'POST', body: { seconds } }),
  joinConversation: (inviteCode) => request('/conversations/join', { method: 'POST', body: { inviteCode } }),
  members: (id) => request(`/conversations/${encodeURIComponent(id)}/members`),
  addMember: (id, novaId) => request(`/conversations/${encodeURIComponent(id)}/members`, { method: 'POST', body: { novaId } }),
  addMembers: (id, novaIds) => request(`/conversations/${encodeURIComponent(id)}/members`, { method: 'POST', body: { novaIds } }),
  updateMemberRole: (id, userId, role) => request(`/conversations/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}/role`, { method: 'PATCH', body: { role } }),
  moderateMember: (id, userId, action, durationSeconds = 0) => request(`/conversations/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}/moderation`, { method: 'PATCH', body: { action, durationSeconds } }),
  removeMember: (id, userId) => request(`/conversations/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
  transferOwnership: (id, userId) => request(`/conversations/${encodeURIComponent(id)}/ownership`, { method: 'POST', body: { userId } }),
  updateConversation: (id, patch) => request(`/conversations/${encodeURIComponent(id)}`, { method: 'PUT', body: patch }),
  deleteConversation: (id) => request(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  messages: (id, before) => request(`/conversations/${encodeURIComponent(id)}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`),
  sendMessage: (id, payload) => request(`/conversations/${encodeURIComponent(id)}/messages`, { method: 'POST', body: payload }),
  consumeViewOnce: (id, messageId) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/consume-view-once`, { method: 'POST', body: {} }),
  forwardMessage: (id, messageId, targetConversationIds) => request(`/conversations/${encodeURIComponent(id)}/forward`, { method: 'POST', body: { messageId, targetConversationIds } }),
  markConversationRead: (id) => request(`/conversations/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} }),
  markConversationUnread: (id) => request(`/conversations/${encodeURIComponent(id)}/unread`, { method: 'POST', body: {} }),
  searchGlobal: (q, filter = 'all') => request(`/conversations/search?q=${encodeURIComponent(q || '')}&filter=${encodeURIComponent(filter || 'all')}`),
  searchMessages: (id, q, filter = 'all') => request(`/conversations/${encodeURIComponent(id)}/search?q=${encodeURIComponent(q || '')}&filter=${encodeURIComponent(filter || 'all')}`),
  editMessage: (id, messageId, content) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`, { method: 'PATCH', body: { content } }),
  deleteMessage: (id, messageId, scope) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE', body: { scope } }),
  react: (id, messageId, reaction) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/reactions`, { method: 'POST', body: { reaction } }),
  saveMessage: (id, messageId) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/save`, { method: 'POST', body: {} }),
  pinMessage: (id, messageId) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/pin`, { method: 'POST', body: {} }),

  // status
  createStatus: (payload) => request('/status', { method: 'POST', body: payload }),
  statusFeed: () => request('/status/feed'),
  viewStatus: (id) => request(`/status/${encodeURIComponent(id)}/view`, { method: 'POST', body: {} }),
  deleteStatus: (id) => request(`/status/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // posts
  posts: (feed) => request(`/posts${feed ? `?feed=${encodeURIComponent(feed)}` : ''}`),
  postDetails: (id) => request(`/posts/${encodeURIComponent(id)}`),
  createPost: (payload) => request('/posts', { method: 'POST', body: payload }),
  deletePost: (id) => request(`/posts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  likePost: (id) => request(`/posts/${encodeURIComponent(id)}/like`, { method: 'POST', body: {} }),
  repostPost: (id) => request(`/posts/${encodeURIComponent(id)}/repost`, { method: 'POST', body: {} }),
  bookmarkPost: (id) => request(`/posts/${encodeURIComponent(id)}/bookmark`, { method: 'POST', body: {} }),
  comments: (id) => request(`/posts/${encodeURIComponent(id)}/comments`),
  addComment: (id, content) => request(`/posts/${encodeURIComponent(id)}/comments`, { method: 'POST', body: { content } }),

  // notifications
  notifications: () => request('/notifications'),
  unreadCount: () => request('/notifications/unread-count'),
  markRead: (id) => request('/notifications/read', { method: 'POST', body: id ? { id } : {} }),

  reactStatus: (id, emoji) => request(`/status/${encodeURIComponent(id)}/react`, { method: 'POST', body: { emoji } }),

  // profile
  profileSettings: () => request('/profile/settings'),
  updateProfileSettings: (patch) => request('/profile/settings', { method: 'PUT', body: patch }),
  userProfile: (id) => request(`/profile/user/${encodeURIComponent(id)}`),
  followUser: (userId) => request(`/profile/follow/${encodeURIComponent(userId)}`, { method: 'POST', body: {} }),
  changePassword: (currentPassword, newPassword) => request('/profile/change-password', { method: 'POST', body: { currentPassword, newPassword } }),
  deleteAccount: (password) => request('/profile/delete-account', { method: 'POST', body: { password } }),
  toggleStar: (messageId) => request(`/profile/starred/${encodeURIComponent(messageId)}`, { method: 'POST' }),
  backupDataUrl: () => `${apiOrigin()}/api/profile/backup`,
  block: (novaIdOrPayload) => request('/profile/block', {
    method: 'POST',
    body: typeof novaIdOrPayload === 'object' && novaIdOrPayload !== null ? novaIdOrPayload : { novaId: novaIdOrPayload }
  }),
  stickerPacks: () => request('/profile/stickers'),
  addSticker: (payload) => request('/profile/stickers', { method: 'POST', body: payload }),
  unblock: (userId) => request('/profile/unblock', { method: 'POST', body: { userId } }),

  // friends & friend requests
  friends: () => request('/friends'),
  sendFriendRequest: (payload) => request('/friends/request', {
    method: 'POST',
    body: typeof payload === 'string' ? { targetUserId: payload } : payload
  }),
  acceptFriendRequest: (id) => request(`/friends/requests/${encodeURIComponent(id)}/accept`, { method: 'POST', body: {} }),
  declineFriendRequest: (id) => request(`/friends/requests/${encodeURIComponent(id)}/decline`, { method: 'POST', body: {} }),
  cancelFriendRequest: (id) => request(`/friends/requests/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  deleteFriendRequest: (id) => request(`/friends/requests/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  blockFriendRequest: (id) => request(`/friends/requests/${encodeURIComponent(id)}/block`, { method: 'POST', body: {} }),
  removeFriend: (userId) => request(`/friends/${encodeURIComponent(userId)}`, { method: 'DELETE' }),

  // message requests
  messageRequests: () => request('/message-requests'),
  sendMessageRequest: (payload) => request('/message-requests', { method: 'POST', body: payload }),
  acceptMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}/accept`, { method: 'POST', body: {} }),
  declineMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}/decline`, { method: 'POST', body: {} }),
  deleteMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  blockMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}/block`, { method: 'POST', body: {} }),

  // discover
  discover: (search) => request(`/discover/users${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  discoverChannels: (search) => request(`/discover/channels${search ? `?search=${encodeURIComponent(search)}` : ''}`),

  // admin
  adminUsers: (search) => request(`/admin/users${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  adminChannels: (search) => request(`/admin/channels${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  adminVerifyChannel: (id) => request(`/admin/channels/${encodeURIComponent(id)}/verify`, { method: 'POST', body: {} }),
  adminUnverifyChannel: (id) => request(`/admin/channels/${encodeURIComponent(id)}/unverify`, { method: 'POST', body: {} }),
  adminBan: (id, reason) => request(`/admin/users/${encodeURIComponent(id)}/ban`, { method: 'POST', body: { reason } }),
  adminUnban: (id) => request(`/admin/users/${encodeURIComponent(id)}/unban`, { method: 'POST', body: {} }),
  adminVerify: (id) => request(`/admin/users/${encodeURIComponent(id)}/verify`, { method: 'POST', body: {} }),
  adminUnverify: (id) => request(`/admin/users/${encodeURIComponent(id)}/unverify`, { method: 'POST', body: {} }),
  adminDelete: (id) => request(`/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // calls
  iceServers: () => request('/calls/ice-servers'),
  allCallHistory: () => request('/calls/history'),
  callHistory: (conversationId) => request(`/calls/history/${encodeURIComponent(conversationId)}`),
  activeCall: (conversationId) => request(`/calls/active/${encodeURIComponent(conversationId)}`),
  startCall: (conversationId, kind) => request('/calls', { method: 'POST', body: { conversationId, kind } }),
  updateCall: (id, stateName) => request(`/calls/${encodeURIComponent(id)}`, { method: 'PATCH', body: { state: stateName } }),
  joinCall: (id) => request(`/calls/${encodeURIComponent(id)}/join`, { method: 'POST' }),
  leaveCall: (id) => request(`/calls/${encodeURIComponent(id)}/leave`, { method: 'POST' }),

  // folders
  folders: () => request('/folders'),
  createFolder: (name, conversationIds = []) => request('/folders', { method: 'POST', body: { name, conversationIds } }),
  updateFolder: (id, patch) => request(`/folders/${encodeURIComponent(id)}`, { method: 'PUT', body: patch }),
  deleteFolder: (id) => request(`/folders/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  reorderFolders: (order) => request('/folders/reorder', { method: 'PATCH', body: { order } }),

  // reminders
  reminders: () => request('/reminders'),
  createReminder: (conversationId, remindAt, note = '', messageId = null) => request('/reminders', { method: 'POST', body: { conversationId, remindAt, note, messageId } }),
  deleteReminder: (id) => request(`/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // support & reporting
  submitSupport: (payload) => request('/support', { method: 'POST', body: payload, auth: Boolean(state.token), timeout: 20000 }),
  mySupportTickets: () => request('/support/mine'),
  adminSupportTickets: (status = 'all', search = '') => request(`/support/admin?status=${encodeURIComponent(status)}&search=${encodeURIComponent(search)}`),
  adminUpdateSupportTicket: (id, patch) => request(`/support/admin/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),

  // storage
  upload: (data, mimeType, filename, extra = {}) => request('/storage/upload', { method: 'POST', body: { data, mimeType, filename, ...extra }, timeout: 45000 }),

  // android apk / app package
  apkStatus: () => request('/app/apk-status', { auth: false }),
  apkDownloadUrl: () => `${BASE}/app/download-apk`,
  uploadApk: (data, filename = 'DARK-CHAT-arm64.apk') => request('/app/upload-apk', { method: 'POST', body: { data, filename }, timeout: 120000 }),
  deleteUploadedApk: () => request('/app/upload-apk', { method: 'DELETE' }),

  // ai assistant
  ai: {
    status: () => request('/ai/status'),
    models: (refresh = false) => request(`/ai/models${refresh ? '?refresh=1' : ''}`, { timeout: 20000 }),
    conversations: (q = '') => request(`/ai/conversations${q ? `?q=${encodeURIComponent(q)}` : ''}`),
    createConversation: (payload = {}) => request('/ai/conversations', { method: 'POST', body: payload }),
    updateConversation: (id, patch) => request(`/ai/conversations/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
    deleteConversation: (id) => request(`/ai/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    clearHistory: () => request('/ai/conversations', { method: 'DELETE' }),
    messages: (id) => request(`/ai/conversations/${encodeURIComponent(id)}/messages`),
    uploadAttachment: (data, mimeType, filename) => request('/ai/attachments', {
      method: 'POST',
      body: { data, mimeType, filename },
      timeout: 45000
    }),
    confirmAction: (actionId, payload) => request(`/ai/confirmations/${encodeURIComponent(actionId)}`, {
      method: 'POST',
      body: payload,
      timeout: 25000
    }),
    workspaces: () => request('/ai/workspaces'),
    createWorkspace: (name) => request('/ai/workspaces', { method: 'POST', body: { name } }),
    workspace: (id) => request(`/ai/workspaces/${encodeURIComponent(id)}`),
    saveWorkspaceFile: (id, path, content, language = null) => request(`/ai/workspaces/${encodeURIComponent(id)}/file`, {
      method: 'PUT',
      body: { path, content, language }
    }),
    deleteWorkspaceFile: (id, path) => request(`/ai/workspaces/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`, {
      method: 'DELETE'
    }),
    workspaceDownloadUrl: (id) => `${BASE}/ai/workspaces/${encodeURIComponent(id)}/download`,
    workspaceFileDownloadUrl: (id, path) => `${BASE}/ai/workspaces/${encodeURIComponent(id)}/file-download?path=${encodeURIComponent(path)}`,
    chatStream: (convId, body, opts) => streamSsePost(`/ai/conversations/${encodeURIComponent(convId)}/chat`, body, opts),
    regenerateStream: (convId, msgId, body, opts) => streamSsePost(`/ai/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}/regenerate`, body, opts),
    editMessageStream: (convId, msgId, body, opts) => streamSsePost(`/ai/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(msgId)}`, body, opts, 'PATCH')
  }
};

async function streamSsePost(path, body, { signal = null, onEvent = null } = {}, method = 'POST') {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream'
  };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  const res = await fetch(BASE + path, {
    method,
    headers,
    credentials: FETCH_CREDENTIALS(),
    body: JSON.stringify(body || {}),
    signal
  });

  if (!res.ok) {
    let errData = null;
    try { errData = await res.json(); } catch { /* ignore */ }
    const errMessage = (errData && errData.error) || `Request failed (${res.status})`;
    const outsideLoginGrace = !state.lastLoginAt || (Date.now() - state.lastLoginAt > 8000);
    if (res.status === 401 && outsideLoginGrace) {
      const epoch = state.sessionEpoch;
      const recovered = await verifyOrRecoverSession(epoch);
      if (recovered === false && epoch === state.sessionEpoch) {
        emit('auth:expired', {});
      }
    }
    throw new ApiError(errMessage, res.status, errData);
  }

  if (!res.body) {
    throw new ApiError('Streaming response unavailable in this browser', 500, null);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const dispatchBlock = (block) => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    const raw = dataLines.join('\n');
    let parsed = raw;
    try { parsed = JSON.parse(raw); } catch { /* keep string */ }
    if (typeof onEvent === 'function') onEvent(eventName, parsed);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() || '';
      for (const part of parts) {
        if (part.trim()) dispatchBlock(part);
      }
    }
    if (buffer.trim()) dispatchBlock(buffer);
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
