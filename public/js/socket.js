// socket.js - real-time layer over the existing Socket.IO server
import { state, emit, saveToken } from './state.js';
import { api, apiOrigin } from './api.js';

let socket = null;
let connecting = null;

export function connectSocket() {
  if (socket) {
    if (state.token && socket.auth?.token !== state.token) {
      socket.auth = { token: state.token };
      try { socket.disconnect().connect(); } catch { /* ignore */ }
    } else if (!socket.connected && state.token) {
      try { socket.connect(); } catch { /* ignore */ }
    }
    return Promise.resolve(socket);
  }
  if (connecting) return connecting;
  connecting = (async () => {
    let io;
    try {
      const mod = await import('./socket.io.esm.min.js');
      io = mod.io || mod.default?.io || mod.default;
    } catch (err) {
      try {
        const mod = await import('/socket.io/socket.io.esm.min.js');
        io = mod.io || mod.default?.io || mod.default;
      } catch {
        throw new Error('Unable to load realtime client');
      }
    }
    // When UI is hosted on WebView assets or web, connect to the configured API origin
    let serverUrl = undefined;
    try {
      const isNativeShell = typeof location !== 'undefined' && (location.hostname.includes('appassets.androidplatform.net') || location.protocol === 'file:');
      const meta = document.querySelector('meta[name="api-base"]');
      const base = (typeof window !== 'undefined' && window.__API_BASE__)
        || (isNativeShell ? localStorage.getItem('apiBase') : '')
        || (meta && meta.content)
        || '';
      if (base && /^https?:\/\//.test(base) && !base.includes('ais-dev-si4qe2vjzzkc5btvtulch6')) {
        serverUrl = base.replace(/\/api\/?$/, '');
      } else {
        serverUrl = apiOrigin() || undefined;
      }
    } catch { /* ignore */ }
    socket = io(serverUrl, { auth: { token: state.token }, transports: ['websocket', 'polling'] });

    socket.on('connect', () => { state.socketReady = true; emit('socket:state', { connected: true }); });
    socket.on('disconnect', () => { state.socketReady = false; emit('socket:state', { connected: false }); });
    socket.on('connect_error', (err) => {
      state.socketReady = false;
      const errMsg = err?.message || '';
      emit('socket:state', { connected: false, error: errMsg });
      if (errMsg === 'Invalid token' || errMsg === 'Account not found') {
        const epochAtErr = state.sessionEpoch;
        api.session({ retries: 0, timeout: 5000 }).then((res) => {
          if (state.sessionEpoch !== epochAtErr) return;
          if (!res?.authenticated) {
            emit('auth:expired', { message: 'Your session expired. Please log in again.' });
          } else if (res.token) {
            saveToken(res.token);
            updateSocketToken(res.token);
          }
        }).catch(() => { /* transient offline error */ });
      }
    });

    socket.on('message:new', (msg) => emit('message:new', msg));
    socket.on('message:reaction', (payload) => emit('message:reaction', payload));
    socket.on('message:updated', (payload) => emit('message:updated', payload));
    socket.on('message:view-once-consumed', (payload) => emit('message:view-once-consumed', payload));
    socket.on('message:pinned', (payload) => emit('message:pinned', payload));
    socket.on('conversation:updated', (payload) => emit('conversation:updated', payload));
    socket.on('conversations:refresh', () => emit('data:refresh-conversations'));
    socket.on('reminder:due', (payload) => emit('reminder:due', payload));
    socket.on('notification:new', (notification) => emit('notification:new', notification));
    socket.on('messages:read', (payload) => emit('messages:read', payload));
    socket.on('typing', (payload) => emit('typing', payload));
    socket.on('presence', (payload) => emit('presence', payload));
    socket.on('call:incoming', (payload) => emit('call:incoming', payload));
    socket.on('call:signal', (payload) => emit('call:signal', payload));
    socket.on('call:state', (payload) => emit('call:state', payload));
    socket.on('call:group:incoming', (payload) => emit('call:group:incoming', payload));
    socket.on('call:group:user-joined', (payload) => emit('call:group:user-joined', payload));
    socket.on('call:group:user-left', (payload) => emit('call:group:user-left', payload));
    socket.on('call:group:signal', (payload) => emit('call:group:signal', payload));
    socket.on('call:group:media-state', (payload) => emit('call:group:media-state', payload));
    socket.on('call:group:ended', (payload) => emit('call:group:ended', payload));
    socket.on('call:group:active-updated', (payload) => emit('call:group:active-updated', payload));
    socket.on('status:feed-updated', () => emit('status:refresh'));
    socket.on('friend:request', (payload) => emit('friend:request', payload));
    socket.on('friend:accepted', (payload) => emit('friend:accepted', payload));
    socket.on('friend:declined', (payload) => emit('friend:declined', payload));
    socket.on('friend:cancelled', (payload) => emit('friend:cancelled', payload));
    socket.on('friend:removed', (payload) => emit('friend:removed', payload));
    socket.on('friend:updated', (payload) => emit('friend:updated', payload));
    socket.on('message_request:new', (payload) => emit('message_request:new', payload));
    socket.on('message_request:accepted', (payload) => emit('message_request:accepted', payload));
    socket.on('message_request:updated', (payload) => emit('message_request:updated', payload));
    socket.on('user:profile-updated', (payload) => {
      if (!payload?.user) return;
      if (state.me && String(payload.user.id) === String(state.me.id)) {
        emit('me:updated', payload.user);
      }
      emit('user:profile-updated', payload.user);
    });

    return socket;
  })();
  return connecting;
}

export function disconnectSocket() {
  if (socket) {
    try { socket.disconnect(); } catch { /* ignore */ }
    socket = null;
    connecting = null;
  }
  state.socketReady = false;
}

export function updateSocketToken(token) {
  if (socket && token) {
    socket.auth = { token };
  }
}

export function joinConversation(conversationId) {
  if (socket) socket.emit('conversation:join', { conversationId });
}

export function sendMessage({ conversationId, content, media, viewOnce = false, codeSnippet = null, fileName = null, fileSize = null, replyToId, statusReply, clientMessageId }) {
  return new Promise((resolve) => {
    if (!socket || !socket.connected) return resolve({ error: 'Socket not connected' });
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ error: 'Send timed out' }); } }, 4500);
    socket.emit('message:send', { conversationId, content, media, viewOnce, codeSnippet, fileName, fileSize, replyToId, statusReply, clientMessageId }, (ack) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ack || { error: 'No response' });
    });
  });
}

export function markConversationRead(conversationId) {
  if (socket && conversationId) socket.emit('conversation:read', { conversationId });
}

export function sendTyping(conversationId, isTyping) {
  if (socket) socket.emit('typing', { conversationId, isTyping });
}

export function inviteCall(targetUserId, call) {
  if (socket) socket.emit('call:invite', { targetUserId, call });
}

export function signalCall(targetUserId, callId, signal) {
  if (socket) socket.emit('call:signal', { targetUserId, callId, signal });
}

export function stateCall(targetUserId, callId, stateName) {
  if (socket) socket.emit('call:state', { targetUserId, callId, state: stateName });
}

export function startGroupCall(conversationId, call) {
  if (socket) socket.emit('call:group:start', { conversationId, call });
}

export function joinGroupCall({ conversationId, callId, kind, mediaState }) {
  return new Promise((resolve) => {
    if (!socket) return resolve({ error: 'Not connected' });
    socket.emit('call:group:join', { conversationId, callId, kind, mediaState }, (ack) => {
      resolve(ack || {});
    });
  });
}

export function signalGroupCall({ callId, targetUserId, signal }) {
  if (socket) socket.emit('call:group:signal', { callId, targetUserId, signal });
}

export function mediaStateGroupCall({ callId, muted, cameraOff }) {
  if (socket) socket.emit('call:group:media-state', { callId, muted, cameraOff });
}

export function leaveGroupCall({ callId, conversationId }) {
  if (socket) socket.emit('call:group:leave', { callId, conversationId });
}

export function endGroupCall({ callId, conversationId }) {
  if (socket) socket.emit('call:group:end', { callId, conversationId });
}
