// calls.js - Real WebRTC 1-to-1 voice/video, group voice/video calling, responsive video grid, active speaker detection, device switching, and floating mini bar.
import { api, ApiError } from './api.js';
import { pref } from './settings.js';
import { state, emit, on, saveCachedConversations } from './state.js';
import {
  inviteCall, signalCall, stateCall,
  startGroupCall, joinGroupCall, signalGroupCall, mediaStateGroupCall, leaveGroupCall, endGroupCall
} from './socket.js';
import {
  $, avatar, icon, escapeHtml, toast, confirmSheet, openSheet, closeSheet,
  conversationTitle, conversationAvatarUser, formatTime, dayLabel, skeletonList, setBusy
} from './ui.js';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];
let iceServersPromise = null;

let els = {};
let session = null;
let callTimer = null;
let ringTimeout = null;

// Web Audio synthesizer for ringtones and call chimes
let audioCtx = null;
let currentToneNodes = [];

function getAudioContext() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) audioCtx = new AudioContextClass();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function stopAudioTones() {
  currentToneNodes.forEach((node) => {
    try {
      if (typeof node.stop === 'function') node.stop();
      if (typeof node.disconnect === 'function') node.disconnect();
    } catch {}
  });
  currentToneNodes = [];
}

function playToneSequence(steps, loopInterval = 0) {
  stopAudioTones();
  const ctx = getAudioContext();
  if (!ctx) return;

  function runOnce() {
    steps.forEach(({ freq, type = 'sine', startTime, duration, gain = 0.14 }) => {
      try {
        const osc = ctx.createOscillator();
        const gainNode = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, ctx.currentTime + startTime);
        gainNode.gain.setValueAtTime(0.001, ctx.currentTime + startTime);
        gainNode.gain.exponentialRampToValueAtTime(gain, ctx.currentTime + startTime + 0.04);
        gainNode.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startTime + duration);
        osc.connect(gainNode);
        gainNode.connect(ctx.destination);
        osc.start(ctx.currentTime + startTime);
        osc.stop(ctx.currentTime + startTime + duration);
        currentToneNodes.push(osc, gainNode);
      } catch {}
    });
  }

  runOnce();
  if (loopInterval > 0) {
    const timer = setInterval(() => {
      if (!session) {
        clearInterval(timer);
        stopAudioTones();
      } else {
        runOnce();
      }
    }, loopInterval);
    currentToneNodes.push({ stop: () => clearInterval(timer) });
  }
}

function playRingback() {
  playToneSequence([
    { freq: 440, startTime: 0, duration: 1.8, gain: 0.1 },
    { freq: 480, startTime: 0, duration: 1.8, gain: 0.1 }
  ], 4000);
}

function playIncomingRingtone() {
  playToneSequence([
    { freq: 523.25, startTime: 0, duration: 0.22, gain: 0.15 },
    { freq: 659.25, startTime: 0.18, duration: 0.22, gain: 0.15 },
    { freq: 783.99, startTime: 0.36, duration: 0.3, gain: 0.18 },
    { freq: 1046.50, startTime: 0.62, duration: 0.45, gain: 0.2 }
  ], 2600);
}

function playConnectChime() {
  playToneSequence([
    { freq: 587.33, startTime: 0, duration: 0.12, gain: 0.12 },
    { freq: 880.00, startTime: 0.1, duration: 0.22, gain: 0.15 }
  ], 0);
}

function playDisconnectChime() {
  playToneSequence([
    { freq: 440.00, startTime: 0, duration: 0.15, gain: 0.12 },
    { freq: 330.00, startTime: 0.12, duration: 0.25, gain: 0.12 }
  ], 0);
}

// Active Speaker Detection using Web Audio API
function setupAudioEnergyMonitoring(stream, onEnergyChange) {
  const ctx = getAudioContext();
  if (!ctx || !stream || !stream.getAudioTracks().length) return null;
  try {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.4;
    source.connect(analyser);

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    let speaking = false;
    const interval = setInterval(() => {
      if (!session) {
        clearInterval(interval);
        try { source.disconnect(); } catch {}
        return;
      }
      analyser.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      const avg = sum / dataArray.length;
      const nowSpeaking = avg > 16;
      if (nowSpeaking !== speaking) {
        speaking = nowSpeaking;
        onEnergyChange(speaking);
      }
    }, 120);

    return {
      cleanup: () => {
        clearInterval(interval);
        try { source.disconnect(); } catch {}
      }
    };
  } catch {
    return null;
  }
}

export function initCalls() {
  els = {
    screen: $('#screen-call'),
    minimize: $('#call-minimize'),
    peerName: $('#call-peer-name'),
    participantsCount: $('#call-participants-count'),
    mode: $('#call-mode'),
    topTimer: $('#call-top-timer'),
    avatar: $('#call-avatar'),
    name: $('#call-name'),
    stateText: $('#call-state'),
    center: $('#call-center'),
    stage: $('#call-stage'),
    remoteVideo: $('#remote-video'),
    localVideo: $('#local-video'),
    remoteAudio: $('#remote-audio'),
    groupGrid: $('#call-group-grid'),
    controls: $('#call-controls'),
    incoming: $('#call-incoming'),
    mute: $('#call-mute'),
    speaker: $('#call-speaker'),
    camera: $('#call-camera'),
    flip: $('#call-flip'),
    participantsBtn: $('#call-participants-btn'),
    end: $('#call-end'),
    accept: $('#call-accept'),
    decline: $('#call-decline'),
    // Floating mini bar
    miniBar: $('#call-mini-bar'),
    miniExpand: $('#call-mini-expand'),
    miniName: $('#call-mini-name'),
    miniTime: $('#call-mini-time'),
    miniMute: $('#call-mini-mute'),
    miniEnd: $('#call-mini-end')
  };

  els.mute?.addEventListener('click', toggleMute);
  els.speaker?.addEventListener('click', toggleSpeaker);
  els.camera?.addEventListener('click', toggleCamera);
  els.flip?.addEventListener('click', flipCamera);
  els.participantsBtn?.addEventListener('click', openCallParticipantsSheet);
  els.end?.addEventListener('click', onEndButtonClicked);
  els.accept?.addEventListener('click', acceptIncoming);
  els.decline?.addEventListener('click', () => endCall('declined'));
  els.minimize?.addEventListener('click', minimizeCall);

  // Mini bar buttons
  els.miniExpand?.addEventListener('click', expandCall);
  els.miniMute?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMute();
  });
  els.miniEnd?.addEventListener('click', (e) => {
    e.stopPropagation();
    onEndButtonClicked();
  });

  on('call:start', ({ conversation, kind, isGroup, joinOnly }) => {
    startCall(conversation, kind, isGroup, joinOnly);
  });
  on('call:incoming', onIncoming);
  on('call:signal', onSignal);
  on('call:state', onCallState);

  // Group events
  on('call:group:incoming', onGroupIncoming);
  on('call:group:user-joined', onGroupUserJoined);
  on('call:group:user-left', onGroupUserLeft);
  on('call:group:signal', onGroupSignal);
  on('call:group:media-state', onGroupMediaState);
  on('call:group:ended', onGroupEnded);

  // Real-time call history sync
  on('call:history-updated', () => loadCallsHistory({ force: true, silent: true }));
  on('message:new', (msg) => {
    if (msg?.media_type === 'call') {
      loadCallsHistory({ force: true, silent: true });
    }
  });

  // Calls screen & Keypad wiring
  $('#calls-search')?.addEventListener('input', () => renderCallsScreen());
  $('#calls-refresh-btn')?.addEventListener('click', () => loadCallsHistory({ force: true }));
  $('#calls-keypad-fab')?.addEventListener('click', () => openKeypadSheet());
  $('#calls-new-fab')?.addEventListener('click', () => openNewCallSheet());
  on('calls:keypad', () => openKeypadSheet());
  on('calls:group-picker', () => openNewCallSheet({ groupsOnly: true }));
}

function setControlVisible(btn, visible) {
  if (!btn) return;
  btn.hidden = !visible;
  btn.classList.toggle('hidden', !visible);
  const wrap = btn.closest('.call-control-item');
  if (wrap) {
    wrap.hidden = !visible;
    wrap.classList.toggle('hidden', !visible);
  }
}

// ----------------------------------------------------
// CALL DISPATCH (1-to-1 or GROUP)
// ----------------------------------------------------
async function startCall(conversation, kind, forceGroup = false, joinOnly = false) {
  if (session) {
    if (session.call?.conversation_id === conversation.id) {
      expandCall();
      return;
    }
    toast('A call is already in progress');
    return;
  }

  const isGroup = forceGroup || conversation.type === 'group' || conversation.type === 'channel' || (conversation.member_ids || []).length > 2;

  if (kind === 'video' && !pref('allowVideoCalls', true)) {
    toast('Video calls are turned off in Settings');
    return;
  }
  if (kind === 'voice' && !pref('allowVoiceCalls', true)) {
    toast('Voice calls are turned off in Settings');
    return;
  }

  if (isGroup) {
    if (!joinOnly) {
      const ok = await confirmSheet({
        title: `Start Group ${kind === 'video' ? 'Video' : 'Voice'} Call?`,
        message: `All members in "${conversation.name || 'this group'}" will be notified and invited to join this ${kind} call.`,
        confirmText: 'Start Call'
      });
      if (!ok) return;
    }
    startGroupCallSession(conversation, kind, joinOnly);
  } else {
    startDmCallSession(conversation, kind);
  }
}

// ----------------------------------------------------
// 1-TO-1 CALL SESSION
// ----------------------------------------------------
async function startDmCallSession(conversation, kind) {
  const target = conversation.other_user;
  if (!target) {
    toast('Calls need a valid recipient');
    return;
  }

  try {
    const res = await api.startCall(conversation.id, kind);
    const call = res.call;
    session = {
      isGroup: false,
      conversation,
      call,
      kind,
      targetUserId: target.id,
      direction: 'outgoing',
      pc: null,
      localStream: null,
      remoteStream: null,
      pendingSignals: [],
      pendingIce: [],
      muted: false,
      speakerOn: false,
      outputDeviceId: null,
      cameraOff: kind !== 'video',
      facingMode: 'user',
      answeredAt: null,
      remoteVideoActive: false,
      state: 'ringing'
    };

    showCallUi(conversation, target, kind, 'Calling...', 'outgoing');
    playRingback();

    // 40 second ringing timeout for unanswered calls
    clearTimeout(ringTimeout);
    ringTimeout = setTimeout(() => {
      if (session && session.state === 'ringing') {
        toast('No answer');
        endCall('missed');
      }
    }, 40000);

    await setup1to1Peer();
    if (!session || session.ending) return;
    const offer = await session.pc.createOffer();
    await session.pc.setLocalDescription(offer);

    inviteCall(target.id, call);
    signalCall(target.id, call.id, { type: 'offer', sdp: session.pc.localDescription });
    if (session && session.state === 'ringing' && els.stateText) {
      els.stateText.textContent = 'Ringing...';
    }
  } catch (err) {
    stopAudioTones();
    toast(err.message || 'Could not start call');
    cleanup();
  }
}

async function onIncoming({ call, fromUserId, caller }) {
  if (session) {
    stateCall(fromUserId, call.id, 'busy');
    return;
  }
  const kind = call.kind || 'voice';
  if (kind === 'video' && !pref('allowVideoCalls', true)) {
    stateCall(fromUserId, call.id, 'declined');
    api.updateCall(call.id, 'declined').catch(() => {});
    return;
  }
  if (kind === 'voice' && !pref('allowVoiceCalls', true)) {
    stateCall(fromUserId, call.id, 'declined');
    api.updateCall(call.id, 'declined').catch(() => {});
    return;
  }

  const conv = state.conversations.find((c) => String(c.id) === String(call.conversation_id));
  const peer = conv?.other_user
    ? { ...(caller || {}), ...conv.other_user }
    : (caller || { id: fromUserId, display_name: 'Incoming call' });
  const effectiveConv = conv || {
    id: call.conversation_id,
    type: 'dm',
    name: peer.display_name || 'Incoming call',
    other_user: peer
  };

  if (!conv) {
    api.conversations().then((res) => {
      if (res?.conversations) {
        state.conversations = res.conversations;
        saveCachedConversations(state.conversations);
        const found = state.conversations.find((c) => String(c.id) === String(call.conversation_id));
        if (found && session && session.call?.id === call.id) {
          session.conversation = found;
        }
      }
    }).catch(() => {});
  }

  if (pref('callNotifications', true)) {
    toast(`${peer.display_name || 'Someone'} is calling…`);
  }
  playIncomingRingtone();

  session = {
    isGroup: false,
    conversation: effectiveConv,
    call,
    kind: call.kind,
    targetUserId: fromUserId,
    direction: 'incoming',
    pc: null,
    localStream: null,
    remoteStream: null,
    pendingSignals: [],
    pendingIce: [],
    muted: false,
    speakerOn: false,
    outputDeviceId: null,
    cameraOff: call.kind !== 'video',
    facingMode: 'user',
    answeredAt: null,
    remoteVideoActive: false,
    state: 'ringing'
  };

  showCallUi(
    effectiveConv,
    peer,
    call.kind,
    kind === 'video' ? 'Incoming video call' : 'Incoming voice call',
    'incoming'
  );
}

async function acceptIncoming() {
  if (!session) return;
  stopAudioTones();
  clearTimeout(ringTimeout);

  if (session.isGroup) {
    acceptGroupIncoming();
    return;
  }

  try {
    els.incoming.hidden = true;
    els.controls.hidden = false;
    els.stateText.textContent = 'Connecting...';

    await setup1to1Peer();
    if (!session || session.ending) return;

    session.answeredAt = Date.now();
    session.state = 'connected';
    stateCall(session.targetUserId, session.call.id, 'accepted');
    api.updateCall(session.call.id, 'accepted').catch(() => {});
    playConnectChime();
    startCallTimer();
  } catch (err) {
    toast('Could not start media: ' + (err.message || err));
    endCall('ended');
  }
}

async function setup1to1Peer() {
  const kind = session.kind;
  const constraints = kind === 'video'
    ? { audio: true, video: { facingMode: session.facingMode || 'user', width: { ideal: 1280 }, height: { ideal: 720 } } }
    : { audio: true, video: false };

  try {
    session.localStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    if (kind === 'video') {
      try {
        session.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        session.kind = 'voice';
        session.cameraOff = true;
        toast('Camera unavailable, continuing with voice only');
      } catch {
        toast('Microphone permission is required');
        throw err;
      }
    } else {
      toast('Microphone permission is required');
      throw err;
    }
  }

  let iceServers = ICE_SERVERS;
  try {
    iceServersPromise ||= api.iceServers();
    iceServers = (await iceServersPromise).iceServers || ICE_SERVERS;
  } catch {}

  const pc = new RTCPeerConnection({ iceServers });
  session.pc = pc;
  session.remoteStream = new MediaStream();

  if (session.localStream) {
    session.localStream.getTracks().forEach((t) => pc.addTrack(t, session.localStream));
    if (session.kind === 'video') {
      els.localVideo.srcObject = session.localStream;
      els.localVideo.classList.remove('hidden');
      els.localVideo.classList.toggle('is-mirrored', (session.facingMode || 'user') === 'user');
      setControlVisible(els.camera, true);
      setControlVisible(els.flip, true);
      session.cameraOff = false;
    } else {
      setControlVisible(els.camera, false);
      setControlVisible(els.flip, false);
    }
    // Monitor local speaking energy
    setupAudioEnergyMonitoring(session.localStream, (speaking) => {
      if (els.avatar) els.avatar.parentElement?.classList.toggle('speaking', speaking);
    });
  }

  pc.ontrack = (event) => {
    event.streams[0]?.getTracks().forEach((t) => {
      if (!session.remoteStream.getTracks().some((existing) => existing.id === t.id)) {
        session.remoteStream.addTrack(t);
      }
    });
    if (session.kind === 'video') {
      els.remoteVideo.srcObject = session.remoteStream;
      const revealRemoteVideo = () => {
        if (!session || session.isGroup || session.kind !== 'video') return;
        const hasVideo = session.remoteStream?.getVideoTracks().some((t) => t.readyState === 'live');
        if (hasVideo) {
          session.remoteVideoActive = true;
          els.remoteVideo.classList.remove('hidden');
          els.stage?.classList.add('has-remote-video');
          els.center?.classList.add('hidden');
        }
      };
      els.remoteVideo.onloadedmetadata = revealRemoteVideo;
      els.remoteVideo.onplaying = revealRemoteVideo;
      if (session.remoteStream.getVideoTracks().length) {
        revealRemoteVideo();
      }
      els.remoteVideo.play?.().catch(() => {});
      if (els.remoteAudio) {
        els.remoteAudio.srcObject = session.remoteStream;
        els.remoteAudio.play?.().catch(() => {});
      }
      applySpeakerOutput().catch(() => {});
    } else {
      els.remoteAudio.srcObject = session.remoteStream;
      els.remoteAudio.play?.().catch(() => {});
      applySpeakerOutput().catch(() => {});
    }

    // Monitor remote speaking energy
    setupAudioEnergyMonitoring(session.remoteStream, (speaking) => {
      if (els.avatar && session.kind !== 'video') {
        els.avatar.parentElement?.classList.toggle('speaking', speaking);
      }
    });
  };

  pc.onicecandidate = (event) => {
    if (event.candidate && session?.targetUserId) {
      signalCall(session.targetUserId, session.call.id, { type: 'ice', candidate: event.candidate });
    }
  };

  pc.onconnectionstatechange = () => {
    if (!session || session.pc !== pc || session.ending) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(session.disconnectTimer);
      stopAudioTones();
      clearTimeout(ringTimeout);
      if (session.answeredAt) {
        session.state = 'connected';
        els.incoming.hidden = true;
        els.controls.hidden = false;
        setControlVisible(els.camera, session.kind === 'video');
        setControlVisible(els.flip, session.kind === 'video' && !session.cameraOff);
        startCallTimer();
      }
    } else if (pc.connectionState === 'disconnected' && session) {
      if (session.answeredAt) {
        els.stateText.textContent = 'Reconnecting...';
        session.state = 'reconnecting';
      }
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = setTimeout(() => {
        if (session && session.pc === pc && pc.connectionState === 'disconnected') {
          clearInterval(callTimer);
          callTimer = null;
          els.stateText.textContent = 'Call ended';
          endCall(session.answeredAt ? 'ended' : 'cancelled');
        }
      }, 8000);
    } else if (['failed', 'closed'].includes(pc.connectionState) && session) {
      clearInterval(callTimer);
      callTimer = null;
      els.stateText.textContent = 'Call ended';
      endCall(session.answeredAt ? 'ended' : 'cancelled');
    }
  };

  const queuedSignals = session.pendingSignals.splice(0);
  for (const signal of queuedSignals) await handle1to1Signal(signal.fromUserId, signal.signal);
  await flush1to1PendingIce();
}

async function onSignal({ callId, signal, fromUserId }) {
  if (!session || session.isGroup || session.call.id !== callId) return;
  if (!session.pc) {
    session.pendingSignals.push({ fromUserId, signal });
    return;
  }
  await handle1to1Signal(fromUserId, signal);
}

async function handle1to1Signal(fromUserId, signal) {
  if (!session?.pc) return;
  const pc = session.pc;
  try {
    if (signal.type === 'offer') {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      await flush1to1PendingIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      signalCall(fromUserId, session.call.id, { type: 'answer', sdp: session.pc.localDescription });
    } else if (signal.type === 'answer') {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      await flush1to1PendingIce();
    } else if (signal.type === 'ice' && signal.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      else session.pendingIce.push(signal.candidate);
    }
  } catch (err) {
    console.error('Signal handling error:', err);
  }
}

async function flush1to1PendingIce() {
  if (!session?.pc?.remoteDescription) return;
  const candidates = session.pendingIce.splice(0);
  for (const candidate of candidates) {
    try { await session.pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch {}
  }
}

function onCallState({ callId, state: callState, call: updatedCall }) {
  if (!session || session.isGroup || session.call.id !== callId) return;
  stopAudioTones();
  clearTimeout(ringTimeout);

  if (callState === 'accepted') {
    playConnectChime();
    els.incoming.hidden = true;
    els.controls.hidden = false;
    setControlVisible(els.camera, session.kind === 'video');
    setControlVisible(els.flip, session.kind === 'video' && !session.cameraOff);
    session.answeredAt = session.answeredAt || (updatedCall?.answered_at ? new Date(updatedCall.answered_at).getTime() : Date.now());
    session.state = 'connected';
    startCallTimer();
  } else if (callState === 'declined') {
    clearInterval(callTimer);
    callTimer = null;
    session.ending = true;
    els.stateText.textContent = 'Declined';
    els.topTimer?.classList.add('hidden');
    toast('Call declined');
    playDisconnectChime();
    loadCallsHistory({ force: true, silent: true });
    setTimeout(() => cleanup(), 800);
  } else if (callState === 'busy') {
    clearInterval(callTimer);
    callTimer = null;
    session.ending = true;
    els.stateText.textContent = 'Busy';
    els.topTimer?.classList.add('hidden');
    toast('Recipient is on another call');
    playDisconnectChime();
    loadCallsHistory({ force: true, silent: true });
    setTimeout(() => cleanup(), 800);
  } else if (['ended', 'missed', 'cancelled'].includes(callState)) {
    clearInterval(callTimer);
    callTimer = null;
    session.ending = true;
    els.stateText.textContent = callState === 'missed' ? 'Missed call' : (callState === 'cancelled' ? 'Cancelled' : 'Call ended');
    els.topTimer?.classList.add('hidden');
    playDisconnectChime();
    loadCallsHistory({ force: true, silent: true });
    setTimeout(() => cleanup(), 800);
  }
}

// ----------------------------------------------------
// GROUP CALL SESSION (SFU / Multi-Peer WebRTC)
// ----------------------------------------------------
async function startGroupCallSession(conversation, kind) {
  try {
    const res = await api.startCall(conversation.id, kind);
    const call = res.call;

    session = {
      isGroup: true,
      conversation,
      call,
      kind,
      direction: 'outgoing',
      peers: new Map(), // userId -> { pc, stream, tile, audioEl, videoEl, isSpeaking, monitoring }
      localStream: null,
      muted: false,
      speakerOn: false,
      outputDeviceId: null,
      cameraOff: kind !== 'video',
      facingMode: 'user',
      answeredAt: null,
      state: 'ringing'
    };

    showCallUi(conversation, { display_name: conversation.name || 'Group Call' }, kind, 'Connecting...', 'outgoing');

    // Start local media
    await setupGroupLocalMedia();

    // Notify backend and join call room
    startGroupCall(conversation.id, call);
    const joinResult = await joinGroupCall({
      conversationId: conversation.id,
      callId: call.id,
      kind,
      mediaState: { muted: session.muted, cameraOff: session.cameraOff }
    });

    const existing = joinResult.participants || [];
    if (existing.length > 0) {
      session.answeredAt = Date.now();
      session.state = 'connected';
      startCallTimer();
    } else {
      els.stateText.textContent = 'Waiting for others...';
    }
    renderGroupGrid();

    // Connect with any participants already in room
    for (const p of existing) {
      if (p.userId !== state.me?.id) {
        initiateGroupPeerConnection(p);
      }
    }
  } catch (err) {
    stopAudioTones();
    toast(err.message || 'Could not start group call');
    cleanup();
  }
}

function onGroupIncoming({ call, fromUserId, conversationId, caller }) {
  if (session) return; // already in a call
  const kind = call.kind || 'video';
  const conv = state.conversations.find((c) => c.id === conversationId);

  playIncomingRingtone();
  if (pref('callNotifications', true)) {
    toast(`Group ${kind} call started in ${conv?.name || 'group'}`);
  }

  session = {
    isGroup: true,
    conversation: conv,
    call,
    kind,
    targetUserId: fromUserId,
    direction: 'incoming',
    peers: new Map(),
    localStream: null,
    muted: false,
    speakerOn: false,
    outputDeviceId: null,
    cameraOff: kind !== 'video',
    facingMode: 'user',
    state: 'ringing'
  };

  showCallUi(conv || { name: 'Group Call' }, caller || { display_name: conv?.name || 'Group Call' }, kind, 'Incoming group call', 'incoming');
}

async function acceptGroupIncoming() {
  if (!session || !session.isGroup) return;
  stopAudioTones();
  try {
    els.incoming.hidden = true;
    els.controls.hidden = false;
    els.stateText.textContent = 'Connecting...';
    session.answeredAt = Date.now();
    session.state = 'connected';
    playConnectChime();
    startCallTimer();

    await setupGroupLocalMedia();

    const joinResult = await joinGroupCall({
      conversationId: session.conversation?.id || session.call.conversation_id,
      callId: session.call.id,
      kind: session.kind,
      mediaState: { muted: session.muted, cameraOff: session.cameraOff }
    });

    renderGroupGrid();

    const existing = joinResult.participants || [];
    for (const p of existing) {
      if (p.userId !== state.me?.id) {
        initiateGroupPeerConnection(p);
      }
    }
  } catch (err) {
    toast('Could not join group call');
    cleanup();
  }
}

async function setupGroupLocalMedia() {
  const kind = session.kind;
  const constraints = kind === 'video'
    ? { audio: true, video: { facingMode: session.facingMode || 'user', width: { ideal: 1280 }, height: { ideal: 720 } } }
    : { audio: true, video: false };

  try {
    session.localStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    if (kind === 'video') {
      try {
        session.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        session.kind = 'voice';
        session.cameraOff = true;
        toast('Camera unavailable, joining with voice only');
      } catch {
        toast('Microphone permission is required');
        throw err;
      }
    } else {
      toast('Microphone permission is required');
      throw err;
    }
  }

  if (session.kind === 'video') {
    setControlVisible(els.camera, true);
    setControlVisible(els.flip, true);
  } else {
    setControlVisible(els.camera, false);
    setControlVisible(els.flip, false);
  }

  // Setup local speaking monitor
  setupAudioEnergyMonitoring(session.localStream, (speaking) => {
    const localTile = els.groupGrid?.querySelector(`[data-user="${state.me?.id}"]`);
    if (localTile) localTile.classList.toggle('is-speaking', speaking);
  });
}

async function initiateGroupPeerConnection(remoteParticipant) {
  const remoteUserId = remoteParticipant.userId;
  if (!session || !session.isGroup || session.peers.has(remoteUserId)) return;

  let iceServers = ICE_SERVERS;
  try {
    iceServersPromise ||= api.iceServers();
    iceServers = (await iceServersPromise).iceServers || ICE_SERVERS;
  } catch {}

  const pc = new RTCPeerConnection({ iceServers });
  const remoteStream = new MediaStream();

  const peerData = {
    userId: remoteUserId,
    info: remoteParticipant,
    pc,
    stream: remoteStream,
    isSpeaking: false,
    muted: remoteParticipant.muted,
    cameraOff: remoteParticipant.cameraOff
  };
  session.peers.set(remoteUserId, peerData);

  // Add local tracks
  if (session.localStream) {
    session.localStream.getTracks().forEach((t) => pc.addTrack(t, session.localStream));
  }

  pc.ontrack = (event) => {
    event.streams[0]?.getTracks().forEach((t) => remoteStream.addTrack(t));
    updateGroupPeerMedia(remoteUserId);
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      signalGroupCall({
        callId: session.call.id,
        targetUserId: remoteUserId,
        signal: { type: 'ice', candidate: event.candidate }
      });
    }
  };

  // Monitor remote speaker energy
  peerData.monitoring = setupAudioEnergyMonitoring(remoteStream, (speaking) => {
    peerData.isSpeaking = speaking;
    const tile = els.groupGrid?.querySelector(`[data-user="${remoteUserId}"]`);
    if (tile) tile.classList.toggle('is-speaking', speaking);
  });

  renderGroupGrid();

  // Create offer to newcomer
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    signalGroupCall({
      callId: session.call.id,
      targetUserId: remoteUserId,
      signal: { type: 'offer', sdp: pc.localDescription }
    });
  } catch (err) {
    console.error('Error creating group offer:', err);
  }
}

async function onGroupUserJoined({ callId, user }) {
  if (!session || !session.isGroup || session.call.id !== callId) return;
  if (user.userId === state.me?.id) return;
  toast(`${user.displayName || 'Someone'} joined the call`);
  if (!session.answeredAt) {
    session.answeredAt = Date.now();
    session.state = 'connected';
    startCallTimer();
  }
  initiateGroupPeerConnection(user);
}

function onGroupUserLeft({ callId, userId }) {
  if (!session || !session.isGroup || session.call.id !== callId) return;
  const peer = session.peers.get(userId);
  if (peer) {
    if (peer.monitoring) peer.monitoring.cleanup();
    if (peer.pc) {
      try { peer.pc.close(); } catch {}
    }
    session.peers.delete(userId);
    toast(`${peer.info?.displayName || 'A participant'} left the call`);
    renderGroupGrid();
  }
}

async function onGroupSignal({ callId, fromUserId, signal }) {
  if (!session || !session.isGroup || session.call.id !== callId) return;

  let peer = session.peers.get(fromUserId);
  if (!peer) {
    // Received incoming offer from a peer
    let iceServers = ICE_SERVERS;
    try {
      iceServersPromise ||= api.iceServers();
      iceServers = (await iceServersPromise).iceServers || ICE_SERVERS;
    } catch {}

    const pc = new RTCPeerConnection({ iceServers });
    const remoteStream = new MediaStream();
    peer = {
      userId: fromUserId,
      info: { userId: fromUserId, displayName: 'Participant' },
      pc,
      stream: remoteStream,
      isSpeaking: false,
      muted: false,
      cameraOff: session.kind !== 'video'
    };
    session.peers.set(fromUserId, peer);

    if (session.localStream) {
      session.localStream.getTracks().forEach((t) => pc.addTrack(t, session.localStream));
    }

    pc.ontrack = (event) => {
      event.streams[0]?.getTracks().forEach((t) => remoteStream.addTrack(t));
      updateGroupPeerMedia(fromUserId);
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        signalGroupCall({
          callId: session.call.id,
          targetUserId: fromUserId,
          signal: { type: 'ice', candidate: event.candidate }
        });
      }
    };

    peer.monitoring = setupAudioEnergyMonitoring(remoteStream, (speaking) => {
      peer.isSpeaking = speaking;
      const tile = els.groupGrid?.querySelector(`[data-user="${fromUserId}"]`);
      if (tile) tile.classList.toggle('is-speaking', speaking);
    });

    renderGroupGrid();
  }

  const pc = peer.pc;
  try {
    if (signal.type === 'offer') {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      signalGroupCall({
        callId: session.call.id,
        targetUserId: fromUserId,
        signal: { type: 'answer', sdp: pc.localDescription }
      });
    } else if (signal.type === 'answer') {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    } else if (signal.type === 'ice' && signal.candidate) {
      if (pc.remoteDescription) {
        await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      }
    }
  } catch (err) {
    console.error('Group signal error:', err);
  }
}

function onGroupMediaState({ callId, userId, muted, cameraOff }) {
  if (!session || !session.isGroup || session.call.id !== callId) return;
  const peer = session.peers.get(userId);
  if (peer) {
    if (muted !== undefined) peer.muted = muted;
    if (cameraOff !== undefined) peer.cameraOff = cameraOff;
    updateGroupPeerMedia(userId);
  }
}

function onGroupEnded({ callId }) {
  if (!session || !session.isGroup || session.call.id !== callId) return;
  clearInterval(callTimer);
  callTimer = null;
  toast('Group call ended');
  playDisconnectChime();
  loadCallsHistory({ force: true, silent: true });
  cleanup();
}

// ----------------------------------------------------
// RESPONSIVE VIDEO GRID RENDERING
// ----------------------------------------------------
function renderGroupGrid() {
  if (!els.groupGrid || !session?.isGroup) return;

  const totalTiles = 1 + session.peers.size; // local + remotes
  els.groupGrid.setAttribute('data-count', String(Math.min(totalTiles, 9)));
  if (els.participantsCount) {
    els.participantsCount.textContent = `${totalTiles} participant${totalTiles > 1 ? 's' : ''}`;
    els.participantsCount.classList.remove('hidden');
  }

  // Preserve existing video elements to avoid re-play hitches
  const existingTiles = new Map();
  els.groupGrid.querySelectorAll('.call-tile').forEach((tile) => {
    existingTiles.set(tile.dataset.user, tile);
  });

  // Local tile
  let localTile = existingTiles.get(state.me?.id);
  if (!localTile) {
    localTile = createParticipantTile(state.me, true);
    els.groupGrid.appendChild(localTile);
  }
  updateTileContent(localTile, state.me, true, session.muted, session.cameraOff, session.localStream);

  // Remote tiles
  for (const [userId, peer] of session.peers.entries()) {
    let tile = existingTiles.get(userId);
    if (!tile) {
      tile = createParticipantTile(peer.info || { id: userId, display_name: 'User' }, false);
      els.groupGrid.appendChild(tile);
    }
    updateTileContent(tile, peer.info, false, peer.muted, peer.cameraOff, peer.stream);
  }

  // Clean up removed peers
  for (const [userId, tile] of existingTiles.entries()) {
    if (userId !== state.me?.id && !session.peers.has(userId)) {
      tile.remove();
    }
  }
}

function createParticipantTile(user, isLocal) {
  const tile = document.createElement('div');
  tile.className = 'call-tile';
  tile.dataset.user = user.id;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  if (isLocal) video.muted = true;
  tile.appendChild(video);

  const audio = document.createElement('audio');
  audio.autoplay = true;
  if (isLocal) audio.muted = true;
  tile.appendChild(audio);

  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'call-tile-avatar-wrap';
  tile.appendChild(avatarWrap);

  const meta = document.createElement('div');
  meta.className = 'call-tile-meta';
  meta.innerHTML = `
    <span class="call-tile-name">${escapeHtml(user.display_name || (isLocal ? 'You' : 'User'))}</span>
    <span class="call-tile-mute hidden">${icon('mic-off')}</span>
  `;
  tile.appendChild(meta);

  return tile;
}

function updateTileContent(tile, user, isLocal, muted, cameraOff, stream) {
  const video = tile.querySelector('video');
  const audio = tile.querySelector('audio');
  const avatarWrap = tile.querySelector('.call-tile-avatar-wrap');
  const muteBadge = tile.querySelector('.call-tile-mute');
  const nameBadge = tile.querySelector('.call-tile-name');

  if (nameBadge) {
    nameBadge.textContent = isLocal ? 'You' : (user?.displayName || user?.display_name || 'Participant');
  }

  if (muteBadge) {
    muteBadge.classList.toggle('hidden', !muted);
  }

  const showVideo = !cameraOff && session.kind === 'video' && stream;
  if (video) {
    video.classList.toggle('hidden', !showVideo);
    if (showVideo && video.srcObject !== stream) {
      video.srcObject = stream;
      video.play().catch(() => {});
    }
  }

  if (audio && !isLocal && stream) {
    if (audio.srcObject !== stream) {
      audio.srcObject = stream;
      audio.play().catch(() => {});
      if (session.outputDeviceId && typeof audio.setSinkId === 'function') {
        audio.setSinkId(session.outputDeviceId).catch(() => {});
      }
    }
  }

  if (avatarWrap) {
    avatarWrap.classList.toggle('hidden', showVideo);
    if (!showVideo && !avatarWrap.querySelector('.avatar')) {
      avatarWrap.innerHTML = avatar(user || { display_name: isLocal ? 'You' : 'User' }, { size: 'lg' });
    }
  }
}

function updateGroupPeerMedia(userId) {
  if (!session?.isGroup) return;
  const peer = session.peers.get(userId);
  if (!peer) return;
  const tile = els.groupGrid?.querySelector(`[data-user="${userId}"]`);
  if (tile) {
    updateTileContent(tile, peer.info, false, peer.muted, peer.cameraOff, peer.stream);
  }
}

// ----------------------------------------------------
// UI CONTROLS & STATE
// ----------------------------------------------------
function showCallUi(conversation, peer, kind, stateText, direction) {
  const peerUser = peer || {};
  els.screen.hidden = false;
  els.miniBar?.classList.add('hidden');

  els.peerName.textContent = peerUser.display_name || conversation?.name || 'Call';
  els.mode.textContent = kind === 'video' ? 'VIDEO' : 'VOICE';
  els.name.textContent = peerUser.display_name || conversation?.name || 'Call';
  els.stateText.textContent = stateText;

  if (els.topTimer) {
    els.topTimer.textContent = '00:00';
    els.topTimer.classList.add('hidden');
  }
  if (els.miniName) els.miniName.textContent = peerUser.display_name || conversation?.name || 'Call';
  if (els.miniTime) els.miniTime.textContent = '00:00';

  els.stage?.classList.toggle('is-video-call', kind === 'video');
  els.stage?.classList.remove('has-remote-video');

  if (session?.isGroup) {
    els.center.classList.add('hidden');
    els.remoteVideo.classList.add('hidden');
    els.localVideo.classList.add('hidden');
    els.groupGrid.classList.remove('hidden');
  } else {
    els.groupGrid.classList.add('hidden');
    els.avatar.outerHTML = avatar(peerUser, { size: 'xl', id: 'call-avatar' });
    els.avatar = $('#call-avatar');
    els.remoteVideo.classList.add('hidden');
    els.localVideo.classList.add('hidden');
    els.center.classList.remove('hidden');
    if (els.participantsCount) els.participantsCount.classList.add('hidden');
  }

  setControlVisible(els.camera, kind === 'video');
  if (els.camera) {
    els.camera.classList.remove('off');
    els.camera.innerHTML = icon('video');
  }
  setControlVisible(els.flip, kind === 'video');
  setControlVisible(els.participantsBtn, Boolean(session?.isGroup));

  if (els.mute) {
    els.mute.classList.remove('off');
    els.mute.innerHTML = icon('mic');
  }
  if (els.speaker) {
    els.speaker.classList.remove('off');
    els.speaker.setAttribute('aria-pressed', 'false');
    els.speaker.innerHTML = icon('volume-off');
  }

  if (direction === 'incoming') {
    els.incoming.hidden = false;
    els.controls.hidden = true;
  } else {
    els.incoming.hidden = true;
    els.controls.hidden = false;
  }
}

function startCallTimer() {
  clearInterval(callTimer);
  if (!session || session.ending) return;
  const answeredAt = session.answeredAt || Date.now();
  session.answeredAt = answeredAt;

  const updateTick = () => {
    if (!session || session.ending || (session.state !== 'connected' && session.state !== 'ongoing')) return;
    const seconds = Math.max(0, Math.floor((Date.now() - answeredAt) / 1000));
    const timeFormatted = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    if (els.stateText) els.stateText.textContent = timeFormatted;
    if (els.topTimer) {
      els.topTimer.textContent = timeFormatted;
      els.topTimer.classList.remove('hidden');
    }
    if (els.miniTime) els.miniTime.textContent = timeFormatted;
  };

  updateTick();
  callTimer = setInterval(updateTick, 1000);
}

function toggleMute() {
  if (!session?.localStream) return;
  session.muted = !session.muted;
  session.localStream.getAudioTracks().forEach((t) => { t.enabled = !session.muted; });

  els.mute?.classList.toggle('off', session.muted);
  if (els.mute) els.mute.innerHTML = icon(session.muted ? 'mic-off' : 'mic');
  els.miniMute?.classList.toggle('off', session.muted);
  if (els.miniMute) els.miniMute.innerHTML = icon(session.muted ? 'mic-off' : 'mic');

  if (session.isGroup) {
    mediaStateGroupCall({ callId: session.call.id, muted: session.muted, cameraOff: session.cameraOff });
    const localTile = els.groupGrid?.querySelector(`[data-user="${state.me?.id}"]`);
    if (localTile) {
      localTile.querySelector('.call-tile-mute')?.classList.toggle('hidden', !session.muted);
    }
  }
}

function toggleCamera() {
  if (!session?.localStream) return;
  session.cameraOff = !session.cameraOff;
  session.localStream.getVideoTracks().forEach((t) => { t.enabled = !session.cameraOff; });

  els.camera?.classList.toggle('off', session.cameraOff);
  if (els.camera) els.camera.innerHTML = icon(session.cameraOff ? 'video-off' : 'video');
  setControlVisible(els.flip, session.kind === 'video' && !session.cameraOff);

  if (!session.isGroup) {
    els.localVideo?.classList.toggle('hidden', session.cameraOff);
  } else {
    mediaStateGroupCall({ callId: session.call.id, muted: session.muted, cameraOff: session.cameraOff });
    renderGroupGrid();
  }
}

async function flipCamera() {
  if (!session?.localStream) return;
  const currentVideoTrack = session.localStream.getVideoTracks()[0];
  if (!currentVideoTrack) return;

  const currentFacing = session.facingMode || 'user';
  const newFacing = currentFacing === 'user' ? 'environment' : 'user';

  try {
    const newStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { exact: newFacing } }
    }).catch(() => navigator.mediaDevices.getUserMedia({ video: { facingMode: newFacing } }));

    const newVideoTrack = newStream.getVideoTracks()[0];
    if (!newVideoTrack) return;

    if (session.pc) {
      const senders = session.pc.getSenders();
      const videoSender = senders.find((s) => s.track && s.track.kind === 'video');
      if (videoSender) videoSender.replaceTrack(newVideoTrack);
    }

    if (session.peers) {
      for (const peer of session.peers.values()) {
        const sender = peer.pc?.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender) sender.replaceTrack(newVideoTrack);
      }
    }

    currentVideoTrack.stop();
    session.localStream.removeTrack(currentVideoTrack);
    session.localStream.addTrack(newVideoTrack);
    session.facingMode = newFacing;

    if (els.localVideo) {
      els.localVideo.srcObject = session.localStream;
      els.localVideo.classList.toggle('is-mirrored', newFacing === 'user');
    }
    if (session.isGroup) renderGroupGrid();
    toast(`Switched to ${newFacing === 'user' ? 'front' : 'rear'} camera`);
  } catch {
    toast('Camera flip not supported on this device');
  }
}

async function setAudioOutput(element, deviceId) {
  if (element && typeof element.setSinkId === 'function') {
    await element.setSinkId(deviceId);
    return true;
  }
  return false;
}

async function applySpeakerOutput() {
  if (!session) return false;
  const elements = [els.remoteAudio, els.remoteVideo].filter(Boolean);
  if (session.isGroup && els.groupGrid) {
    els.groupGrid.querySelectorAll('audio').forEach((a) => elements.push(a));
  }
  const supported = await Promise.all(
    elements.map((element) => setAudioOutput(element, session.outputDeviceId || 'default'))
  );
  return supported.some(Boolean);
}

async function toggleSpeaker() {
  if (!session) return;
  const next = !session.speakerOn;
  session.speakerOn = next;
  try {
    if (next && !session.outputDeviceId && typeof navigator.mediaDevices?.selectAudioOutput === 'function') {
      const output = await navigator.mediaDevices.selectAudioOutput();
      session.outputDeviceId = output?.deviceId || null;
    }
    if (!next) session.outputDeviceId = null;
    const supported = await applySpeakerOutput();
    els.speaker?.classList.toggle('off', !next);
    els.speaker?.setAttribute('aria-pressed', String(next));
    els.speaker?.setAttribute('aria-label', next ? 'Speaker on' : 'Speaker off');
    if (els.speaker) els.speaker.innerHTML = icon(next ? 'volume' : 'volume-off');
    if (!supported && next) toast('Speaker routing controlled by device/browser');
  } catch {
    session.speakerOn = !next;
    toast('Could not change speaker output');
  }
}

// ----------------------------------------------------
// MINIMIZE / BACKGROUND CALLING
// ----------------------------------------------------
function minimizeCall() {
  if (!session) return;
  els.screen.hidden = true;
  els.miniBar?.classList.remove('hidden');
}

function expandCall() {
  if (!session) return;
  els.miniBar?.classList.add('hidden');
  els.screen.hidden = false;
}

function openCallParticipantsSheet() {
  if (!session?.isGroup) return;
  const rows = [
    {
      name: state.me?.displayName || 'You',
      me: true,
      muted: session.muted,
      cameraOff: session.cameraOff,
      speaking: false,
      user: state.me
    },
    ...Array.from(session.peers.values()).map((p) => ({
      name: p.info?.displayName || p.info?.display_name || 'Participant',
      me: false,
      muted: p.muted,
      cameraOff: p.cameraOff,
      speaking: p.isSpeaking,
      user: p.info
    }))
  ];
  openSheet({
    title: `Participants (${rows.length})`,
    body: `<div class="sheet-body">${rows.map((r) => `
      <div class="option">
        <span>${avatar(r.user || { displayName: r.name }, { size: 'sm' })}</span>
        <span class="option-copy">
          <b>${escapeHtml(r.name)}${r.me ? ' (You)' : ''}</b>
          <small>${r.muted ? 'Muted' : (r.speaking ? 'Speaking...' : 'Audio active')}${session.kind === 'video' ? (r.cameraOff ? ' · Camera off' : ' · Video on') : ''}</small>
        </span>
        <span class="muted">${icon(r.muted ? 'mic-off' : 'mic')}</span>
      </div>
    `).join('')}</div>`,
    footer: `<div class="sheet-pad"><button type="button" class="btn btn-ghost btn-block" id="call-parts-close">Close</button></div>`,
    onMount(sheet) {
      sheet.querySelector('#call-parts-close')?.addEventListener('click', closeSheet);
    }
  });
}

// ----------------------------------------------------
// END OR LEAVE CALL
// ----------------------------------------------------
async function onEndButtonClicked() {
  if (!session) return;

  if (session.isGroup && session.peers.size > 0) {
    const isOwner = session.call?.initiator_id === state.me?.id;
    if (isOwner) {
      openSheet({
        title: 'Group Call',
        body: `<div class="sheet-pad"><p class="muted">Do you want to leave the call or end it for everyone?</p></div>`,
        footer: `<div class="sheet-pad stack" style="gap:8px">
          <button type="button" class="btn btn-ghost btn-block" id="gc-leave-btn">Leave Call</button>
          <button type="button" class="btn btn-danger btn-block" id="gc-end-all-btn">End Call for Everyone</button>
        </div>`,
        onMount(sheet) {
          sheet.querySelector('#gc-leave-btn')?.addEventListener('click', () => { closeSheet(); leaveCurrentGroupCall(); });
          sheet.querySelector('#gc-end-all-btn')?.addEventListener('click', () => { closeSheet(); endCall('ended'); });
        }
      });
      return;
    } else {
      leaveCurrentGroupCall();
      return;
    }
  }

  const terminalState = (!session.isGroup && !session.answeredAt && session.direction === 'outgoing')
    ? 'cancelled'
    : 'ended';
  endCall(terminalState);
}

async function leaveCurrentGroupCall() {
  if (!session || !session.isGroup) return;
  clearInterval(callTimer);
  callTimer = null;
  const { call, conversation } = session;
  leaveGroupCall({ callId: call.id, conversationId: conversation?.id || call.conversation_id });
  api.leaveCall(call.id).catch(() => {});
  playDisconnectChime();
  cleanup();
  loadCallsHistory({ force: true, silent: true });
  toast('You left the call');
}

async function endCall(finalState) {
  if (!session || session.ending) return;
  session.ending = true;
  clearInterval(callTimer);
  callTimer = null;
  stopAudioTones();
  clearTimeout(ringTimeout);
  clearTimeout(session.disconnectTimer);

  const { targetUserId, call, isGroup, conversation } = session;

  if (isGroup) {
    endGroupCall({ callId: call.id, conversationId: conversation?.id || call.conversation_id });
  } else if (targetUserId) {
    try { stateCall(targetUserId, call.id, finalState); } catch {}
  }

  api.updateCall(call.id, finalState).catch(() => {});
  playDisconnectChime();

  if (els.stateText) {
    els.stateText.textContent = finalState === 'declined'
      ? 'Declined'
      : (finalState === 'cancelled'
        ? 'Cancelled'
        : (finalState === 'missed' ? 'No answer' : 'Call ended'));
  }
  els.topTimer?.classList.add('hidden');
  loadCallsHistory({ force: true, silent: true });
  setTimeout(() => cleanup(), 500);
}

function cleanup() {
  stopAudioTones();
  clearTimeout(ringTimeout);
  clearInterval(callTimer);
  callTimer = null;

  if (session?.disconnectTimer) clearTimeout(session.disconnectTimer);

  if (session?.pc) {
    try { session.pc.close(); } catch {}
  }

  if (session?.peers) {
    for (const peer of session.peers.values()) {
      if (peer.monitoring) peer.monitoring.cleanup();
      if (peer.pc) {
        try { peer.pc.close(); } catch {}
      }
    }
  }

  if (session?.localStream) {
    session.localStream.getTracks().forEach((t) => t.stop());
  }

  session = null;

  if (els.screen) els.screen.hidden = true;
  if (els.miniBar) els.miniBar.classList.add('hidden');
  if (els.topTimer) {
    els.topTimer.textContent = '00:00';
    els.topTimer.classList.add('hidden');
  }
  els.stage?.classList.remove('is-video-call', 'has-remote-video');

  if (els.remoteVideo) {
    els.remoteVideo.onloadedmetadata = null;
    els.remoteVideo.onplaying = null;
    els.remoteVideo.srcObject = null;
    els.remoteVideo.classList.add('hidden');
  }
  if (els.localVideo) {
    els.localVideo.srcObject = null;
    els.localVideo.classList.add('hidden');
    els.localVideo.classList.remove('is-mirrored');
  }
  if (els.remoteAudio) {
    els.remoteAudio.srcObject = null;
  }
  if (els.groupGrid) {
    els.groupGrid.innerHTML = '';
    els.groupGrid.classList.add('hidden');
  }
  if (els.participantsCount) {
    els.participantsCount.classList.add('hidden');
  }

  els.mute?.classList.remove('off');
  els.speaker?.classList.remove('off');
  els.speaker?.setAttribute('aria-pressed', 'false');
  if (els.speaker) els.speaker.innerHTML = icon('volume-off');
  els.camera?.classList.remove('off');
  setControlVisible(els.flip, false);
  setControlVisible(els.participantsBtn, false);
  if (els.mute) els.mute.innerHTML = icon('mic');
  if (els.camera) {
    els.camera.innerHTML = icon('video');
    setControlVisible(els.camera, true);
  }
}

// ----------------------------------------------------
// CALLS HISTORY SCREEN & KEYPAD DIALER
// ----------------------------------------------------
let callsHistoryFeed = [];
let callsHistoryLoaded = false;

function formatCallDurationSec(call) {
  if (!call || call.state !== 'ended') return '';
  let sec = Number.isFinite(Number(call.duration_seconds))
    ? Math.round(Number(call.duration_seconds))
    : null;
  if (sec === null && call.answered_at && call.ended_at) {
    sec = Math.max(0, Math.round((new Date(call.ended_at).getTime() - new Date(call.answered_at).getTime()) / 1000));
  }
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatCallDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const datePart = dayLabel(iso);
  const timePart = formatTime(iso);
  if (datePart && timePart) return `${datePart}, ${timePart}`;
  return timePart || datePart || '';
}

export async function loadCallsHistory({ force = false, silent = false } = {}) {
  const list = $('#calls-list');
  if (!list && !silent) return;
  if (list && !silent && !callsHistoryLoaded && !callsHistoryFeed.length) {
    list.innerHTML = skeletonList(5);
  }
  try {
    if ((!state.conversations || !state.conversations.length) || force) {
      const convRes = await api.conversations().catch(() => null);
      if (convRes?.conversations) {
        state.conversations = convRes.conversations;
        saveCachedConversations(state.conversations);
      }
    }

    let items = [];
    const globalRes = await api.allCallHistory().catch(() => null);
    if (globalRes && Array.isArray(globalRes.calls)) {
      const convById = new Map((state.conversations || []).map((c) => [String(c.id), c]));
      items = globalRes.calls.map((call) => {
        const conv = convById.get(String(call.conversation_id)) || call.conversation || {
          id: call.conversation_id,
          type: call.is_group ? 'group' : 'dm',
          name: 'Conversation'
        };
        return { conv, call };
      });
    } else {
      const candidates = (state.conversations || [])
        .filter((c) => c.type === 'dm' || c.type === 'group')
        .slice(0, 40);

      const results = await Promise.allSettled(
        candidates.map((conv) => api.callHistory(conv.id).then((res) => ({ conv, calls: res.calls || [] })))
      );

      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        const { conv, calls } = r.value;
        for (const call of calls) {
          items.push({ conv, call });
        }
      }
    }

    items.sort((a, b) => {
      const ta = new Date(a.call.started_at || a.call.created_at || 0).getTime();
      const tb = new Date(b.call.started_at || b.call.created_at || 0).getTime();
      return tb - ta;
    });

    callsHistoryFeed = items;
    callsHistoryLoaded = true;
    renderCallsScreen();
  } catch (err) {
    if (list && !silent && !callsHistoryFeed.length) {
      list.innerHTML = `<div class="calls-empty-state">
        <div class="calls-empty-graphic">${icon('phone')}</div>
        <h3>Could not load calls</h3>
        <p>${escapeHtml(err?.message || 'Check your connection and try again.')}</p>
        <button type="button" class="btn btn-primary btn-sm" id="calls-retry-btn">Retry</button>
      </div>`;
      list.querySelector('#calls-retry-btn')?.addEventListener('click', () => loadCallsHistory({ force: true }));
    }
  }
}

export function renderCallsScreen() {
  const list = $('#calls-list');
  if (!list) return;
  const q = ($('#calls-search')?.value || '').trim().toLowerCase();
  const filtered = q
    ? callsHistoryFeed.filter(({ conv, call }) => {
        const title = conversationTitle(conv).toLowerCase();
        const nid = (conv.other_user?.nova_id || conv.other_user?.novaId || '').toLowerCase();
        const st = (call.state || '').toLowerCase();
        const kind = (call.kind || 'voice').toLowerCase();
        return title.includes(q) || nid.includes(q) || st.includes(q) || kind.includes(q);
      })
    : callsHistoryFeed;

  if (!filtered.length) {
    list.innerHTML = `<div class="calls-empty-state">
      <div class="calls-empty-illustration" aria-hidden="true">
        <div class="calls-empty-phone-back"></div>
        <div class="calls-empty-phone-front">
          <span class="calls-empty-handset">${icon('phone')}</span>
        </div>
        <div class="calls-empty-clock">${icon('clock')}</div>
        <div class="calls-empty-base"></div>
      </div>
      <h3>${q ? 'No Matching Calls' : 'No Calls Yet'}</h3>
      <p>${q ? 'Try a different name or DARK CHAT ID.' : 'Your recent voice and video calls will appear here automatically.'}</p>
    </div>`;
    return;
  }

  const meId = String(state.me?.id || '');
  const convMap = new Map();
  filtered.forEach(({ conv }) => {
    if (conv?.id) convMap.set(String(conv.id), conv);
  });

  const rowsHtml = filtered.map(({ conv, call }) => {
    const title = conversationTitle(conv);
    const avUser = conversationAvatarUser(conv);
    const outgoing = String(call.initiator_id || '') === meId;
    const isMissed = call.state === 'missed';
    const isDeclined = call.state === 'declined';
    const isCancelled = call.state === 'cancelled';
    const isBusy = call.state === 'busy';
    const isVideo = call.kind === 'video';
    const dur = formatCallDurationSec(call);
    const when = formatCallDateTime(call.started_at || call.created_at);

    let statusLabel = outgoing ? 'Outgoing' : 'Incoming';
    let dirIcon = outgoing ? 'arrow-up-right' : 'arrow-down-left';
    let stateClass = outgoing ? 'is-outgoing' : 'is-incoming';

    if (isMissed) {
      statusLabel = outgoing ? 'No answer' : 'Missed';
      dirIcon = 'phone-missed';
      stateClass = 'is-missed';
    } else if (isDeclined) {
      statusLabel = 'Declined';
      dirIcon = 'phone-hangup';
      stateClass = 'is-declined';
    } else if (isCancelled) {
      statusLabel = 'Cancelled';
      dirIcon = 'arrow-up-right';
      stateClass = 'is-cancelled';
    } else if (isBusy) {
      statusLabel = 'Busy';
      dirIcon = 'phone-off';
      stateClass = 'is-missed';
    }

    const typeText = `${statusLabel} ${isVideo ? 'video' : 'voice'}${call.is_group ? ' group' : ''}`;

    return `<div class="call-log-row ${stateClass}" data-call-conv-id="${escapeHtml(conv.id)}" data-call-kind="${escapeHtml(call.kind || 'voice')}" role="button" tabindex="0">
      <div class="call-log-avatar-wrap">${avatar(avUser, { size: 'md' })}</div>
      <div class="call-log-main">
        <div class="call-log-title truncate">
          <span class="truncate">${escapeHtml(title)}</span>
          ${conv.type === 'group' ? '<span class="call-log-tag">Group</span>' : ''}
          ${isMissed && !outgoing ? '<span class="call-log-missed-pill">Missed</span>' : ''}
        </div>
        <div class="call-log-meta ${stateClass}">
          <span class="call-log-dir">${icon(dirIcon)}</span>
          <span>${escapeHtml(typeText)}</span>
          ${dur ? `<span class="call-log-dur">· ${escapeHtml(dur)}</span>` : ''}
        </div>
        <div class="call-log-when">${escapeHtml(when)}</div>
      </div>
      <div class="call-log-actions">
        <button type="button" class="icon-btn call-log-btn" data-call-again="${escapeHtml(conv.id)}" data-call-kind="voice" aria-label="Voice call ${escapeHtml(title)}" title="Voice call">${icon('phone')}</button>
        <button type="button" class="icon-btn call-log-btn" data-call-again="${escapeHtml(conv.id)}" data-call-kind="video" aria-label="Video call ${escapeHtml(title)}" title="Video call">${icon('video')}</button>
      </div>
    </div>`;
  }).join('');

  list.innerHTML = `<div class="grouped-card-list calls-grouped-card">${rowsHtml}</div>
    <div class="chats-privacy-footer">${icon('lock')}<span>Your voice and video calls are encrypted in transit</span></div>`;

  const startFromRow = (convId, kind) => {
    const conv = (state.conversations || []).find((c) => String(c.id) === String(convId))
      || convMap.get(String(convId));
    if (!conv) return;
    emit('call:start', { conversation: conv, kind: kind || 'voice' });
  };

  list.querySelectorAll('[data-call-again]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      startFromRow(btn.dataset.callAgain, btn.dataset.callKind || 'voice');
    });
  });

  list.querySelectorAll('[data-call-conv-id]').forEach((row) => {
    row.addEventListener('click', () => {
      startFromRow(row.dataset.callConvId, row.dataset.callKind || 'voice');
    });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        startFromRow(row.dataset.callConvId, row.dataset.callKind || 'voice');
      }
    });
  });
}

export function openNewCallSheet({ groupsOnly = false } = {}) {
  const candidates = (state.conversations || []).filter((c) => {
    if (groupsOnly) return c.type === 'group';
    return c.type === 'dm' || c.type === 'group';
  });

  openSheet({
    title: groupsOnly ? 'New Group Call' : 'Start a Call',
    body: `
      <div class="sheet-pad stack">
        <div class="grouped-card-list">
          <button type="button" class="option" id="nc-keypad-btn">
            <span class="option-icon">${icon('keypad')}</span>
            <span class="option-copy"><b>Dial DARK CHAT ID</b><small>Enter a DARK CHAT ID on the keypad</small></span>
            <span class="chevron">${icon('chevron-right')}</span>
          </button>
        </div>
        <label class="search sheet-search-inline" for="nc-search">
          ${icon('search')}
          <input id="nc-search" type="search" placeholder="Search ${groupsOnly ? 'groups' : 'contacts & groups'}..." autocomplete="off">
        </label>
        <div id="nc-list" class="grouped-card-list"></div>
      </div>`,
    onMount(sheet) {
      const listEl = sheet.querySelector('#nc-list');
      const searchEl = sheet.querySelector('#nc-search');

      const render = () => {
        const q = (searchEl?.value || '').trim().toLowerCase();
        const items = candidates.filter((c) => {
          const title = conversationTitle(c).toLowerCase();
          const nid = (c.other_user?.nova_id || c.other_user?.novaId || '').toLowerCase();
          return !q || title.includes(q) || nid.includes(q);
        });
        if (!items.length) {
          listEl.innerHTML = `<div class="empty" style="padding:24px 12px">
            <div class="title">${groupsOnly ? 'No groups found' : 'No conversations yet'}</div>
            <div class="muted" style="font-size:13px">${groupsOnly ? 'Create a group first or search another name.' : 'Use the Keypad to call any DARK CHAT ID.'}</div>
          </div>`;
          return;
        }
        listEl.innerHTML = items.map((c) => {
          const title = conversationTitle(c);
          const avUser = conversationAvatarUser(c);
          const sub = c.type === 'group' ? `${(c.member_ids || []).length || 'Group'} members` : (c.other_user?.nova_id || c.other_user?.novaId || 'Direct chat');
          return `<div class="option nc-row">
            ${avatar(avUser, { size: 'sm' })}
            <span class="option-copy"><b>${escapeHtml(title)}</b><small>${escapeHtml(sub)}</small></span>
            <button type="button" class="icon-btn call-log-btn" data-nc-call="${escapeHtml(c.id)}" data-nc-kind="voice" aria-label="Voice call" title="Voice call">${icon('phone')}</button>
            <button type="button" class="icon-btn call-log-btn" data-nc-call="${escapeHtml(c.id)}" data-nc-kind="video" aria-label="Video call" title="Video call">${icon('video')}</button>
          </div>`;
        }).join('');

        listEl.querySelectorAll('[data-nc-call]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const conv = candidates.find((c) => String(c.id) === String(btn.dataset.ncCall));
            if (!conv) return;
            closeSheet();
            emit('call:start', { conversation: conv, kind: btn.dataset.ncKind || 'voice' });
          });
        });
      };

      sheet.querySelector('#nc-keypad-btn')?.addEventListener('click', () => {
        closeSheet();
        openKeypadSheet();
      });
      searchEl?.addEventListener('input', render);
      render();
    }
  });
}

const KEYPAD_KEYS = [
  { d: '1', sub: '' },
  { d: '2', sub: 'ABC' },
  { d: '3', sub: 'DEF' },
  { d: '4', sub: 'GHI' },
  { d: '5', sub: 'JKL' },
  { d: '6', sub: 'MNO' },
  { d: '7', sub: 'PQRS' },
  { d: '8', sub: 'TUV' },
  { d: '9', sub: 'WXYZ' },
  { d: '*', sub: '' },
  { d: '0', sub: '+' },
  { d: '#', sub: '' }
];

export function openKeypadSheet(initialId = '') {
  let lookupSeq = 0;
  let lookupTimer = null;

  openSheet({
    title: 'Keypad',
    body: `
      <div class="keypad-wrap">
        <div class="keypad-prompt-row">
          <span>Enter a DARK CHAT ID</span>
          <button type="button" class="keypad-info-btn" id="kp-info-btn" aria-label="Keypad info" title="Dial numeric IDs or paste any DARK CHAT ID">${icon('info')}</button>
        </div>
        <div class="keypad-hint hidden" id="kp-info-hint">Tap digits below or type/paste any DARK CHAT ID directly in the field.</div>
        <div class="keypad-display-wrap">
          <input type="text" class="keypad-display-input" id="kp-input" value="${escapeHtml(initialId)}" placeholder="10-0000-0000" autocomplete="off" spellcheck="false" aria-label="DARK CHAT ID">
        </div>
        <div class="keypad-match hidden" id="kp-match"></div>
        <div class="keypad-grid" id="kp-grid">
          ${KEYPAD_KEYS.map((k) => `
            <button type="button" class="keypad-key" data-kp-digit="${escapeHtml(k.d)}">
              <span class="keypad-digit">${escapeHtml(k.d)}</span>
              ${k.sub ? `<span class="keypad-letters">${escapeHtml(k.sub)}</span>` : '<span class="keypad-letters">&nbsp;</span>'}
            </button>`).join('')}
        </div>
        <div class="keypad-actions-row">
          <button type="button" class="keypad-side-btn" id="kp-video-btn" aria-label="Video call" title="Video call">
            ${icon('video')}
          </button>
          <button type="button" class="keypad-call-btn" id="kp-voice-btn" aria-label="Voice call" title="Voice call">
            ${icon('phone')}
          </button>
          <button type="button" class="keypad-side-btn" id="kp-backspace-btn" aria-label="Backspace" title="Backspace">
            ${icon('backspace')}
          </button>
        </div>
      </div>`,
    onMount(sheet) {
      const input = sheet.querySelector('#kp-input');
      const matchEl = sheet.querySelector('#kp-match');
      const infoBtn = sheet.querySelector('#kp-info-btn');
      const infoHint = sheet.querySelector('#kp-info-hint');

      infoBtn?.addEventListener('click', () => infoHint?.classList.toggle('hidden'));

      const runLookup = () => {
        clearTimeout(lookupTimer);
        const val = (input?.value || '').trim();
        if (val.length < 3) {
          matchEl?.classList.add('hidden');
          if (matchEl) matchEl.innerHTML = '';
          return;
        }
        lookupTimer = setTimeout(async () => {
          const seqId = ++lookupSeq;
          try {
            const res = await api.lookup(val);
            if (seqId !== lookupSeq) return;
            const user = res?.user;
            if (!user) {
              matchEl?.classList.add('hidden');
              return;
            }
            matchEl.classList.remove('hidden');
            matchEl.innerHTML = `
              ${avatar(user, { size: 'sm' })}
              <div class="keypad-match-copy">
                <b class="truncate">${escapeHtml(user.displayName || 'DARK CHAT User')}</b>
                <small class="truncate">${escapeHtml(user.novaId || val)}</small>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" id="kp-msg-user">Chat</button>`;
            matchEl.querySelector('#kp-msg-user')?.addEventListener('click', () => placeOrOpen('chat'));
          } catch {
            if (seqId !== lookupSeq) return;
            matchEl?.classList.add('hidden');
          }
        }, 240);
      };

      const placeOrOpen = async (mode) => {
        const targetId = (input?.value || '').trim();
        if (!targetId) {
          toast('Enter a DARK CHAT ID');
          input?.focus();
          return;
        }
        if (state.me?.novaId && targetId.toLowerCase() === state.me.novaId.toLowerCase()) {
          toast('You cannot call your own DARK CHAT ID');
          return;
        }
        const btn = mode === 'video' ? sheet.querySelector('#kp-video-btn') : sheet.querySelector('#kp-voice-btn');
        if (btn) btn.disabled = true;
        try {
          const res = await api.createDm(targetId);
          const refreshed = await api.conversations();
          state.conversations = refreshed.conversations || [];
          saveCachedConversations(state.conversations);
          emit('conversations:changed');
          const conv = state.conversations.find((c) => c.id === res.conversationId);
          closeSheet();
          if (!conv) {
            toast('Could not open conversation');
            return;
          }
          if (mode === 'chat') {
            emit('chat:open', conv);
          } else {
            emit('call:start', { conversation: conv, kind: mode === 'video' ? 'video' : 'voice' });
          }
        } catch (err) {
          if (err instanceof ApiError && err.data?.requiresMessageRequest && err.data?.targetUser) {
            closeSheet();
            emit('message-request:compose', { targetUser: err.data.targetUser });
            return;
          }
          toast(err?.message || 'DARK CHAT ID not found');
        } finally {
          if (btn) btn.disabled = false;
        }
      };

      sheet.querySelectorAll('[data-kp-digit]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (!input) return;
          input.value = `${input.value}${btn.dataset.kpDigit}`;
          runLookup();
        });
      });

      const backBtn = sheet.querySelector('#kp-backspace-btn');
      backBtn?.addEventListener('click', () => {
        if (!input) return;
        input.value = input.value.slice(0, -1);
        runLookup();
      });

      input?.addEventListener('input', runLookup);
      sheet.querySelector('#kp-voice-btn')?.addEventListener('click', () => placeOrOpen('voice'));
      sheet.querySelector('#kp-video-btn')?.addEventListener('click', () => placeOrOpen('video'));
      if (initialId) runLookup();
    }
  });
}

