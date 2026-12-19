// api.js - typed fetch wrapper over /api with JWT, local device DB fallback for APK, and error normalisation
import { state, saveToken, saveCachedMe, emit } from './state.js';
import { localEngineRequest, isLocalSessionToken, canHandleLocalLogin } from './localEngine.js';
import { firebaseApi, isFirebaseSessionActive } from './firebaseEngine.js';

const FETCH_CREDENTIALS = () => (isNativeShell() ? 'same-origin' : (/^https?:\/\//i.test(BASE) ? 'include' : 'same-origin'));

const DEAD_HOST_RE = /vercel\.app|ais-dev-si4qe2vjzzkc5btvtulch6|ais-(?:pre|dev)-jx2b63wizd345iali63cad|ais-pre-u6or3wln37lickpgx5ahmh/i;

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

export function normalizeServerInput(url) {
  let clean = String(url || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    const isLan = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(clean);
    clean = `${isLan ? 'http://' : 'https://'}${clean}`;
  }
  return /\/api$/i.test(clean) ? clean : `${clean}/api`;
}

export function setApiBaseOverride(url) {
  const normalized = normalizeServerInput(url);
  if (normalized && /^https?:\/\//i.test(normalized)) {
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
          emit('session:recovered', res);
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

function parseNativePayload(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try { return JSON.parse(trimmed); } catch { return null; }
  }
  return null;
}

function getCapacitorHttp() {
  try {
    return (typeof window !== 'undefined' && window.Capacitor?.Plugins?.CapacitorHttp) || null;
  } catch {
    return null;
  }
}

function buildUnreachableApiError(status = 0, rawUrl = '', rawBody = null, fallbackMsg = '') {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new ApiError('No internet connection on this device.', 0, { code: 'OFFLINE' });
  }
  const host = apiOrigin() || BASE;
  const finalUrl = String(rawUrl || '');
  const bodyStr = typeof rawBody === 'string' ? rawBody : '';
  if (/__cookie_check|accounts\.google\.com|ServiceLogin/i.test(finalUrl + bodyStr)) {
    return new ApiError(
      `Server (${host}) requires browser authentication.`,
      status || 403,
      { code: 'AUTH_GATE', host }
    );
  }
  if (status === 404) {
    return new ApiError(
      `API endpoint not found on ${host} (HTTP 404). Make sure the backend API is deployed.`,
      404,
      { code: 'SERVER_NOT_LIVE', host }
    );
  }
  if (fallbackMsg && !/failed to fetch|load failed|networkerror/i.test(fallbackMsg)) {
    return new ApiError(fallbackMsg, status, { code: 'NETWORK_UNREACHABLE', host });
  }
  return new ApiError(
    `Cannot reach DARK CHAT server (${host}). Check your internet connection.`,
    status,
    { code: 'NETWORK_UNREACHABLE', host }
  );
}

async function nativeJsonRequest(fullUrl, { method, headers, body, timeout }) {
  const capHttp = getCapacitorHttp();
  if (!capHttp || typeof capHttp.request !== 'function') return null;

  const opts = {
    url: fullUrl,
    method,
    headers,
    connectTimeout: timeout,
    readTimeout: timeout,
    responseType: 'json'
  };
  if (body !== undefined) {
    opts.data = body;
  }

  const res = await capHttp.request(opts);
  const status = Number(res?.status || 0);
  const data = parseNativePayload(res?.data);
  const finalUrl = String(res?.url || fullUrl);
  const rawText = typeof res?.data === 'string' ? res.data : '';

  if (/__cookie_check|accounts\.google\.com|ServiceLogin/i.test(finalUrl + rawText)) {
    throw buildUnreachableApiError(status || 403, finalUrl, rawText);
  }
  if (status >= 200 && status < 300) {
    if (data !== null) return { ok: true, status, data };
    if (/<!doctype|<html/i.test(rawText)) {
      throw buildUnreachableApiError(status, finalUrl, rawText);
    }
    return { ok: true, status, data: null };
  }
  if (status === 404 && !data?.error) {
    throw buildUnreachableApiError(404, finalUrl, rawText);
  }
  return { ok: false, status, data, rawText, finalUrl };
}

async function handleFailedResponse({ method = 'GET', status, data, path, auth, requestEpoch, body, timeout, retries, suppressExpired, _recovered, finalUrl, rawText }) {
  if (status === 404 && !data?.error && /<!doctype|<html/i.test(rawText || '')) {
    throw buildUnreachableApiError(404, finalUrl, rawText);
  }
  const message = (data && data.error) || `Request failed (${status})`;
  const isCurrentEpoch = requestEpoch === state.sessionEpoch;
  const outsideLoginGrace = !state.lastLoginAt || (Date.now() - state.lastLoginAt > 8000);
  const isAuthError = status === 401 && auth && isCurrentEpoch && outsideLoginGrace;

  if (isAuthError && !suppressExpired && path !== '/auth/session') {
    if (!_recovered) {
      const recovered = await verifyOrRecoverSession(requestEpoch);
      if (recovered === true) {
        return request(path, { method, body, auth, timeout, retries, suppressExpired, _recovered: true });
      }
      if (recovered === false && requestEpoch === state.sessionEpoch && (!state.lastLoginAt || Date.now() - state.lastLoginAt > 8000)) {
        emit('auth:expired', {});
      }
    } else if (requestEpoch === state.sessionEpoch && (!state.lastLoginAt || Date.now() - state.lastLoginAt > 8000)) {
      emit('auth:expired', {});
    }
  }
  throw new ApiError(message, status, data);
}

function isUnreachableError(err) {
  if (!err) return false;
  if (err.status === 0) return true;
  const code = err?.data?.code;
  return code === 'SERVER_NOT_LIVE' || code === 'AUTH_GATE' || code === 'NETWORK_UNREACHABLE' || code === 'TIMEOUT' || code === 'OFFLINE';
}

async function runLocalFallback(path, method, body, token) {
  try {
    return await localEngineRequest(path, { method, body, token });
  } catch (err) {
    throw new ApiError(err?.message || 'Local database error', err?.status || 400, { local: true });
  }
}

async function request(path, { method = 'GET', body, auth = true, timeout = 12000, retries = 1, suppressExpired = false, _recovered = false } = {}) {
  const native = isNativeShell();
  const requestToken = auth ? state.token : null;

  // Always serve active local-device APK sessions directly from the in-app database
  if (isLocalSessionToken(state.token) && path !== '/auth/signup' && path !== '/auth/login') {
    return await runLocalFallback(path, method, body, state.token);
  }

  // If signing into an account created on-device in the APK, authenticate against local DB directly
  if (native && path === '/auth/login' && await canHandleLocalLogin(body?.novaId)) {
    return await runLocalFallback(path, method, body, null);
  }

  const effectiveTimeout = (native && (path === '/auth/signup' || path === '/auth/login')) ? Math.min(timeout, 5000) : timeout;
  const requestEpoch = state.sessionEpoch;
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && requestToken) headers.Authorization = `Bearer ${requestToken}`;

  let lastError = null;
  const attempts = method === 'GET' ? retries + 1 : 1;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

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
        return await handleFailedResponse({
          method,
          status: res.status,
          data,
          path,
          auth,
          requestEpoch,
          body,
          timeout,
          retries,
          suppressExpired,
          _recovered,
          finalUrl: res.url,
          rawText: text
        });
      }
      if (text && data === null && /<!doctype|<html/i.test(text)) {
        throw buildUnreachableApiError(res.status, res.url, text);
      }
      return data;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof ApiError) {
        if (native && (path === '/auth/signup' || path === '/auth/login') && isUnreachableError(err)) {
          return await runLocalFallback(path, method, body, null);
        }
        throw err;
      }
      if (err?.name === 'AbortError') {
        lastError = new ApiError('Request timed out - check your connection', 0, { code: 'TIMEOUT', host: apiOrigin() });
      } else if (native && /^https?:\/\//i.test(BASE) && getCapacitorHttp()) {
        // Fallback through Android native HTTP layer to bypass WebView CORS/mixed-content blocks and diagnose 404/302
        try {
          const nativeRes = await nativeJsonRequest(BASE + path, { method, headers, body, timeout: effectiveTimeout });
          if (nativeRes?.ok) return nativeRes.data;
          if (nativeRes) {
            return await handleFailedResponse({
              method,
              status: nativeRes.status,
              data: nativeRes.data,
              path,
              auth,
              requestEpoch,
              body,
              timeout: effectiveTimeout,
              retries,
              suppressExpired,
              _recovered,
              finalUrl: nativeRes.finalUrl,
              rawText: nativeRes.rawText
            });
          }
        } catch (nativeErr) {
          if (nativeErr instanceof ApiError) {
            if (native && (path === '/auth/signup' || path === '/auth/login') && isUnreachableError(nativeErr)) {
              return await runLocalFallback(path, method, body, null);
            }
            throw nativeErr;
          }
          lastError = buildUnreachableApiError(0, BASE + path, null, nativeErr?.message);
        }
      } else {
        lastError = buildUnreachableApiError(0, BASE + path, null, err?.message);
      }
      if (attempt < attempts - 1) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }

  if (native && (path === '/auth/signup' || path === '/auth/login') && isUnreachableError(lastError)) {
    return await runLocalFallback(path, method, body, null);
  }

  throw lastError;
}

export async function probeServerHealth(targetUrl) {
  const normalized = normalizeServerInput(targetUrl);
  if (!normalized || !/^https?:\/\//i.test(normalized)) {
    return { ok: false, status: 0, origin: '', error: 'Enter a valid http:// or https:// server URL.' };
  }
  const healthUrl = `${normalized}/health`;
  const origin = normalized.replace(/\/api\/?$/, '');
  const headers = { Accept: 'application/json' };
  const capHttp = isNativeShell() ? getCapacitorHttp() : null;

  try {
    if (capHttp && typeof capHttp.request === 'function') {
      const res = await capHttp.request({ url: healthUrl, method: 'GET', headers, connectTimeout: 8000, readTimeout: 8000, responseType: 'json' });
      const data = parseNativePayload(res?.data);
      const rawText = typeof res?.data === 'string' ? res.data : '';
      const finalUrl = String(res?.url || healthUrl);
      if (/__cookie_check|accounts\.google\.com|ServiceLogin/i.test(finalUrl + rawText)) {
        return { ok: false, status: res?.status || 403, origin, error: 'URL requires Google browser login (not a public APK API).' };
      }
      if (res?.status >= 200 && res?.status < 300 && data?.ok) {
        return { ok: true, status: res.status, origin, data };
      }
      return {
        ok: false,
        status: Number(res?.status || 0),
        origin,
        error: res?.status === 404
          ? 'Server returned HTTP 404 (not published yet).'
          : `Unexpected server response (HTTP ${res?.status || 0}).`
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(healthUrl, { method: 'GET', headers, credentials: 'same-origin', signal: controller.signal });
    clearTimeout(timer);
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (res.ok && data?.ok) return { ok: true, status: res.status, origin, data };
    return { ok: false, status: res.status, origin, error: `Server returned HTTP ${res.status}.` };
  } catch (err) {
    return { ok: false, status: 0, origin, error: err?.message || `Could not reach ${origin}.` };
  }
}

function fbWrap(fn, fallback) {
  return (...args) => (isFirebaseSessionActive() ? fn(...args) : fallback(...args));
}

function fbSafe(value) {
  return () => Promise.resolve(value);
}

export const api = {
  health: () => request('/health', { auth: false }),

  // auth
  signup: (displayName, password) => request('/auth/signup', { method: 'POST', body: { displayName, password }, auth: false, timeout: 20000 }),
  login: (novaId, password, twoFactorPin = null) => request('/auth/login', { method: 'POST', body: { novaId, password, twoFactorPin }, auth: false, timeout: 20000 }),
  logout: fbWrap(fbSafe({ ok: true }), () => request('/auth/logout', { method: 'POST', body: {}, suppressExpired: true })),
  session: fbWrap(firebaseApi.session, (opts = {}) => request('/auth/session', { auth: true, suppressExpired: true, ...opts })),
  me: fbWrap(firebaseApi.me, (opts = {}) => request('/auth/me', opts)),
  updateMe: fbWrap(firebaseApi.updateMe, (payload) => request('/auth/me', { method: 'PUT', body: payload })),
  lookup: fbWrap(firebaseApi.lookup, (novaId) => request(`/auth/lookup/${encodeURIComponent(novaId)}`)),

  // conversations
  conversations: fbWrap(firebaseApi.conversations, () => request('/conversations')),
  createDm: fbWrap(firebaseApi.createDm, (novaId) => request('/conversations/dm', { method: 'POST', body: { novaId } })),
  createGroup: fbWrap(firebaseApi.createGroup, (nameOrPayload, memberNovaIds) => {
    const body = typeof nameOrPayload === 'object' && nameOrPayload !== null
      ? nameOrPayload
      : { name: nameOrPayload, memberNovaIds };
    return request('/conversations/group', { method: 'POST', body });
  }),
  createChannel: fbWrap(firebaseApi.createChannel, (name) => request('/conversations/channel', { method: 'POST', body: { name } })),
  createCommunity: (name, description) => request('/conversations/community', { method: 'POST', body: { name, description } }),
  exportConversation: (id) => `${apiOrigin()}/api/conversations/${encodeURIComponent(id)}/export`,
  setDisappearing: (id, seconds) => request(`/conversations/${encodeURIComponent(id)}/disappearing`, { method: 'POST', body: { seconds } }),
  joinConversation: (inviteCode) => request('/conversations/join', { method: 'POST', body: { inviteCode } }),
  members: fbWrap(firebaseApi.members, (id) => request(`/conversations/${encodeURIComponent(id)}/members`)),
  addMember: (id, novaId) => request(`/conversations/${encodeURIComponent(id)}/members`, { method: 'POST', body: { novaId } }),
  addMembers: (id, novaIds) => request(`/conversations/${encodeURIComponent(id)}/members`, { method: 'POST', body: { novaIds } }),
  updateMemberRole: (id, userId, role) => request(`/conversations/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}/role`, { method: 'PATCH', body: { role } }),
  moderateMember: (id, userId, action, durationSeconds = 0) => request(`/conversations/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}/moderation`, { method: 'PATCH', body: { action, durationSeconds } }),
  removeMember: (id, userId) => request(`/conversations/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
  transferOwnership: (id, userId) => request(`/conversations/${encodeURIComponent(id)}/ownership`, { method: 'POST', body: { userId } }),
  updateConversation: (id, patch) => request(`/conversations/${encodeURIComponent(id)}`, { method: 'PUT', body: patch }),
  deleteConversation: (id) => request(`/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  messages: fbWrap(firebaseApi.messages, (id, before) => request(`/conversations/${encodeURIComponent(id)}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`)),
  sendMessage: fbWrap(firebaseApi.sendMessage, (id, payload) => request(`/conversations/${encodeURIComponent(id)}/messages`, { method: 'POST', body: payload })),
  consumeViewOnce: (id, messageId) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/consume-view-once`, { method: 'POST', body: {} }),
  forwardMessage: (id, messageId, targetConversationIds) => request(`/conversations/${encodeURIComponent(id)}/forward`, { method: 'POST', body: { messageId, targetConversationIds } }),
  markConversationRead: fbWrap(firebaseApi.markConversationRead, (id) => request(`/conversations/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} })),
  markConversationUnread: fbWrap(firebaseApi.markConversationUnread, (id) => request(`/conversations/${encodeURIComponent(id)}/unread`, { method: 'POST', body: {} })),
  searchGlobal: fbWrap(fbSafe({ conversations: [], messages: [] }), (q, filter = 'all') => request(`/conversations/search?q=${encodeURIComponent(q || '')}&filter=${encodeURIComponent(filter || 'all')}`)),
  searchMessages: fbWrap(fbSafe({ messages: [] }), (id, q, filter = 'all') => request(`/conversations/${encodeURIComponent(id)}/search?q=${encodeURIComponent(q || '')}&filter=${encodeURIComponent(filter || 'all')}`)),
  editMessage: fbWrap(firebaseApi.editMessage, (id, messageId, content) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`, { method: 'PATCH', body: { content } })),
  deleteMessage: fbWrap(firebaseApi.deleteMessage, (id, messageId, scope) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE', body: { scope } })),
  react: (id, messageId, reaction) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/reactions`, { method: 'POST', body: { reaction } }),
  saveMessage: (id, messageId) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/save`, { method: 'POST', body: {} }),
  pinMessage: (id, messageId) => request(`/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/pin`, { method: 'POST', body: {} }),

  // status
  createStatus: fbWrap(firebaseApi.createStatus, (payload) => request('/status', { method: 'POST', body: payload })),
  statusFeed: fbWrap(firebaseApi.statusFeed, () => request('/status/feed')),
  viewStatus: fbWrap(fbSafe({ ok: true }), (id) => request(`/status/${encodeURIComponent(id)}/view`, { method: 'POST', body: {} })),
  deleteStatus: fbWrap(firebaseApi.deleteStatus, (id) => request(`/status/${encodeURIComponent(id)}`, { method: 'DELETE' })),

  // posts
  posts: fbWrap(firebaseApi.posts, (feed) => request(`/posts${feed ? `?feed=${encodeURIComponent(feed)}` : ''}`)),
  postDetails: (id) => request(`/posts/${encodeURIComponent(id)}`),
  createPost: fbWrap(firebaseApi.createPost, (payload) => request('/posts', { method: 'POST', body: payload })),
  deletePost: fbWrap(firebaseApi.deletePost, (id) => request(`/posts/${encodeURIComponent(id)}`, { method: 'DELETE' })),
  likePost: fbWrap(firebaseApi.likePost, (id) => request(`/posts/${encodeURIComponent(id)}/like`, { method: 'POST', body: {} })),
  repostPost: (id) => request(`/posts/${encodeURIComponent(id)}/repost`, { method: 'POST', body: {} }),
  bookmarkPost: (id) => request(`/posts/${encodeURIComponent(id)}/bookmark`, { method: 'POST', body: {} }),
  comments: fbWrap(firebaseApi.comments, (id) => request(`/posts/${encodeURIComponent(id)}/comments`)),
  addComment: fbWrap(firebaseApi.addComment, (id, content) => request(`/posts/${encodeURIComponent(id)}/comments`, { method: 'POST', body: { content } })),

  // notifications
  notifications: fbWrap(firebaseApi.notifications, () => request('/notifications')),
  unreadCount: fbWrap(firebaseApi.unreadCount, () => request('/notifications/unread-count')),
  markRead: fbWrap(firebaseApi.markRead, (id) => request('/notifications/read', { method: 'POST', body: id ? { id } : {} })),

  reactStatus: fbWrap(fbSafe({ ok: true }), (id, emoji) => request(`/status/${encodeURIComponent(id)}/react`, { method: 'POST', body: { emoji } })),

  // profile
  profileSettings: fbWrap(firebaseApi.profileSettings, () => request('/profile/settings')),
  updateProfileSettings: fbWrap(firebaseApi.updateProfileSettings, (patch) => request('/profile/settings', { method: 'PUT', body: patch })),
  userProfile: fbWrap(firebaseApi.userProfile, (id) => request(`/profile/user/${encodeURIComponent(id)}`)),
  followUser: fbWrap(fbSafe({ ok: true }), (userId) => request(`/profile/follow/${encodeURIComponent(userId)}`, { method: 'POST', body: {} })),
  changePassword: (currentPassword, newPassword) => request('/profile/change-password', { method: 'POST', body: { currentPassword, newPassword } }),
  deleteAccount: (password) => request('/profile/delete-account', { method: 'POST', body: { password } }),
  toggleStar: (messageId) => request(`/profile/starred/${encodeURIComponent(messageId)}`, { method: 'POST' }),
  backupDataUrl: () => `${apiOrigin()}/api/profile/backup`,
  block: (novaIdOrPayload) => request('/profile/block', {
    method: 'POST',
    body: typeof novaIdOrPayload === 'object' && novaIdOrPayload !== null ? novaIdOrPayload : { novaId: novaIdOrPayload }
  }),
  stickerPacks: fbWrap(fbSafe({ packs: [] }), () => request('/profile/stickers')),
  addSticker: (payload) => request('/profile/stickers', { method: 'POST', body: payload }),
  unblock: (userId) => request('/profile/unblock', { method: 'POST', body: { userId } }),

  // friends & friend requests
  friends: fbWrap(firebaseApi.friends, () => request('/friends')),
  sendFriendRequest: fbWrap(firebaseApi.sendFriendRequest, (payload) => request('/friends/request', {
    method: 'POST',
    body: typeof payload === 'string' ? { targetUserId: payload } : payload
  })),
  acceptFriendRequest: fbWrap(firebaseApi.acceptFriendRequest, (id) => request(`/friends/requests/${encodeURIComponent(id)}/accept`, { method: 'POST', body: {} })),
  declineFriendRequest: fbWrap(firebaseApi.declineFriendRequest, (id) => request(`/friends/requests/${encodeURIComponent(id)}/decline`, { method: 'POST', body: {} })),
  cancelFriendRequest: fbWrap(firebaseApi.deleteFriendRequest, (id) => request(`/friends/requests/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} })),
  deleteFriendRequest: fbWrap(firebaseApi.deleteFriendRequest, (id) => request(`/friends/requests/${encodeURIComponent(id)}`, { method: 'DELETE' })),
  blockFriendRequest: (id) => request(`/friends/requests/${encodeURIComponent(id)}/block`, { method: 'POST', body: {} }),
  removeFriend: (userId) => request(`/friends/${encodeURIComponent(userId)}`, { method: 'DELETE' }),

  // message requests
  messageRequests: fbWrap(firebaseApi.messageRequests, () => request('/message-requests')),
  sendMessageRequest: (payload) => request('/message-requests', { method: 'POST', body: payload }),
  acceptMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}/accept`, { method: 'POST', body: {} }),
  declineMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}/decline`, { method: 'POST', body: {} }),
  deleteMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  blockMessageRequest: (id) => request(`/message-requests/${encodeURIComponent(id)}/block`, { method: 'POST', body: {} }),

  // discover
  discover: fbWrap(firebaseApi.discover, (search) => request(`/discover/users${search ? `?search=${encodeURIComponent(search)}` : ''}`)),
  discoverChannels: fbWrap(firebaseApi.discoverChannels, (search) => request(`/discover/channels${search ? `?search=${encodeURIComponent(search)}` : ''}`)),

  // admin
  adminUsers: fbWrap(firebaseApi.adminUsers, (search) => request(`/admin/users${search ? `?search=${encodeURIComponent(search)}` : ''}`)),
  adminChannels: fbWrap(firebaseApi.discoverChannels, (search) => request(`/admin/channels${search ? `?search=${encodeURIComponent(search)}` : ''}`)),
  adminVerifyChannel: (id) => request(`/admin/channels/${encodeURIComponent(id)}/verify`, { method: 'POST', body: {} }),
  adminUnverifyChannel: (id) => request(`/admin/channels/${encodeURIComponent(id)}/unverify`, { method: 'POST', body: {} }),
  adminBan: fbWrap(firebaseApi.adminBan, (id, reason) => request(`/admin/users/${encodeURIComponent(id)}/ban`, { method: 'POST', body: { reason } })),
  adminUnban: fbWrap(firebaseApi.adminUnban, (id) => request(`/admin/users/${encodeURIComponent(id)}/unban`, { method: 'POST', body: {} })),
  adminVerify: fbWrap(firebaseApi.adminVerify, (id) => request(`/admin/users/${encodeURIComponent(id)}/verify`, { method: 'POST', body: {} })),
  adminUnverify: fbWrap(firebaseApi.adminUnverify, (id) => request(`/admin/users/${encodeURIComponent(id)}/unverify`, { method: 'POST', body: {} })),
  adminDelete: (id) => request(`/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // calls
  iceServers: fbWrap(fbSafe({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }), () => request('/calls/ice-servers')),
  allCallHistory: fbWrap(firebaseApi.allCallHistory, () => request('/calls/history')),
  callHistory: fbWrap(fbSafe({ calls: [] }), (conversationId) => request(`/calls/history/${encodeURIComponent(conversationId)}`)),
  activeCall: fbWrap(fbSafe({ active: false }), (conversationId) => request(`/calls/active/${encodeURIComponent(conversationId)}`)),
  startCall: (conversationId, kind) => request('/calls', { method: 'POST', body: { conversationId, kind } }),
  updateCall: (id, stateName) => request(`/calls/${encodeURIComponent(id)}`, { method: 'PATCH', body: { state: stateName } }),
  joinCall: (id) => request(`/calls/${encodeURIComponent(id)}/join`, { method: 'POST' }),
  leaveCall: (id) => request(`/calls/${encodeURIComponent(id)}/leave`, { method: 'POST' }),

  // folders
  folders: fbWrap(firebaseApi.folders, () => request('/folders')),
  createFolder: fbWrap(firebaseApi.createFolder, (name, conversationIds = []) => request('/folders', { method: 'POST', body: { name, conversationIds } })),
  updateFolder: (id, patch) => request(`/folders/${encodeURIComponent(id)}`, { method: 'PUT', body: patch }),
  deleteFolder: fbWrap(firebaseApi.deleteFolder, (id) => request(`/folders/${encodeURIComponent(id)}`, { method: 'DELETE' })),
  reorderFolders: (order) => request('/folders/reorder', { method: 'PATCH', body: { order } }),

  // reminders
  reminders: fbWrap(firebaseApi.reminders, () => request('/reminders')),
  createReminder: (conversationId, remindAt, note = '', messageId = null) => request('/reminders', { method: 'POST', body: { conversationId, remindAt, note, messageId } }),
  deleteReminder: (id) => request(`/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // support & reporting
  submitSupport: fbWrap(firebaseApi.submitSupport, (payload) => request('/support', { method: 'POST', body: payload, auth: Boolean(state.token), timeout: 20000 })),
  mySupportTickets: fbWrap(firebaseApi.mySupportTickets, () => request('/support/mine')),
  adminSupportTickets: (status = 'all', search = '') => request(`/support/admin?status=${encodeURIComponent(status)}&search=${encodeURIComponent(search)}`),
  adminUpdateSupportTicket: (id, patch) => request(`/support/admin/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),

  // storage
  upload: (data, mimeType, filename, extra = {}) => request('/storage/upload', { method: 'POST', body: { data, mimeType, filename, ...extra }, timeout: 45000 }),

  // android apk / app package
  apkStatus: () => Promise.resolve({ hasCompiledApk: false, apkDownloadUrl: null }),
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
