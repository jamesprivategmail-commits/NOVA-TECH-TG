// socket.js - real-time layer over the existing Socket.IO server
import { state, emit, saveToken } from './state.js';
import { api, apiOrigin } from './api.js';
import { isFirebaseSessionActive, subscribeConversationMessages, firebaseApi } from './firebaseEngine.js';

let socket = null;
let connecting = null;

export function connectSocket() {
  if (isFirebaseSessionActive()) {
    state.socketReady = true;
    emit('socket:state', { connected: true });
    return Promise.resolve(null);
  }
  if (typeof state.token === 'string' && state.token.startsWith('local.')) {
    state.socketReady = false;
    return Promise.resolve(null);
  }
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
    let serverUrl = undefined;
    try {
      serverUrl = apiOrigin() || undefined;
    } catch { /* ignore */ }
    socket = io(serverUrl, { auth: { token: state.token }, transports: ['websocket', 'polling'] });

    socket.on('connect', () => { state.socketReady = true; emit('socket:state', { connected: true }); });
    socket.on('disconnect', () => { state.socketReady = false; emit('socket:state', { connected: false }); });
    socket.on('connect_error', (err) => {
      state.socketReady = false;
      const errMsg = err?.message || '';
      emit('socket:state', { connected: false, error: errMsg });
      if (errMsg === 'Invalid token' || errMsg === 'Account not found' || errMsg === 'No token provided') {
        const epochAtErr = state.sessionEpoch;
        api.session({ retries: 0, timeout: 5000 }).then((res) => {
          if (state.sessionEpoch !== epochAtErr) return;
          if (!res?.authenticated) {
            const outsideGrace = !state.lastLoginAt || (Date.now() - state.lastLoginAt > 8000);
            if (outsideGrace) emit('auth:expired', {});
          } else if (res.token) {
            saveToken(res.token);
            updateSocketToken(res.token);
            if (socket && !socket.connected) {
              try { socket.connect(); } catch { /* ignore */ }
            }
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
    socket.on('call:history-updated', (payload) => emit('call:history-updated', payload));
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
  if (isFirebaseSessionActive()) {
    subscribeConversationMessages(conversationId);
    return;
  }
  if (socket) socket.emit('conversation:join', { conversationId });
}

export function sendMessage({ conversationId, content, media, viewOnce = false, codeSnippet = null, location = null, sharedContact = null, fileName = null, fileSize = null, replyToId, statusReply, clientMessageId }) {
  if (isFirebaseSessionActive()) {
    return firebaseApi.sendMessage(conversationId, { content, media, viewOnce, replyToId })
      .then((res) => ({ ok: true, message: res.message }))
      .catch((err) => ({ error: err?.message || 'Could not send message' }));
  }
  return new Promise((resolve) => {
    if (!socket || !socket.connected) return resolve({ error: 'Socket not connected' });
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ error: 'Send timed out' }); } }, 4500);
    socket.emit('message:send', { conversationId, content, media, viewOnce, codeSnippet, location, sharedContact, fileName, fileSize, replyToId, statusReply, clientMessageId }, (ack) => {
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
