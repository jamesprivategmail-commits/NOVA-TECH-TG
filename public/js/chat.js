// chat.js - conversation screen: history, realtime, sending, media, view-once, code snippets, forwarding, pins, reminders, search
import { api, mediaSrc, apiBase, ApiError } from './api.js';
import { pref } from './settings.js';
import { applyActiveWallpaper, openWallpaperPicker } from './wallpaper.js';
import { openStickerPicker, saveSentStickerToPack } from './stickers.js';
import { state, emit, on, markRead, bumpUnread, saveCachedConversations } from './state.js';
import { joinConversation, sendMessage as socketSend, sendTyping, markConversationRead } from './socket.js';
import {
  $, avatar, icon, escapeHtml, formatTime, dayLabel, lastSeenLabel, conversationTitle, conversationIsVerified, verifyBadge,
  conversationAvatarUser, toast, openSheet, closeSheet, confirmSheet, promptSheet,
  emptyState, errorState, setBusy, fileToDataUrl, humanSize, linkify
} from './ui.js';
import { openCodeEditorSheet, codeSnippetBubbleHtml, wireCodeBlocks, highlightCode } from './codeHighlight.js';
import { openReportUserSheet, openReportMessageSheet } from './support.js';

let els = {};
let replyTo = null;
let attachment = null; // { type, name, mime, dataUrl, duration, size, waveform }
let typingSent = false;
let typingTimer = null;
let mediaRecorder = null;
let recChunks = [];
let recAmplitudes = [];
let recLiveBars = [];
let recTimeData = null;
let recFreqData = null;
let lastWaveShift = 0;
let lastAmpSample = 0;
let recording = false;
let recStartTime = 0;
let recStream = null;
let recAudioCtx = null;
let recAnalyser = null;
let recAnimId = null;
let recTimerId = null;
let recordedBlob = null;
let recordedDuration = 0;
let recordingStopAction = 'preview'; // 'preview' | 'send' | 'cancel'
let previewAudio = null;
let loadingOlder = false;
let searchSeq = 0;
let searchFilter = 'all';
let searchDebounceTimer = null;
let messagePollTimer = null;
const unreadDividerMsgId = {}; // conversationId -> messageId

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

function safeEscape(val) {
  if (window.CSS && typeof CSS.escape === 'function') return CSS.escape(val);
  return String(val || '').replace(/["\\]/g, '\\$&');
}

function getFileExt(name = '') {
  const parts = String(name).split('.');
  return parts.length > 1 ? parts.pop().toLowerCase().slice(0, 8) : '';
}

function fileCategoryBadge(name = '', mime = '') {
  const ext = getFileExt(name).toUpperCase();
  if (ext === 'ZIP' || /zip/i.test(mime)) return 'ZIP';
  if (['PDF', 'DOC', 'DOCX', 'TXT', 'RTF', 'MD', 'CSV', 'XLS', 'XLSX', 'PPT', 'PPTX'].includes(ext)) return ext;
  if (['JS', 'TS', 'PY', 'HTML', 'CSS', 'PHP', 'JAVA', 'CPP', 'C', 'GO', 'RS', 'RB', 'JSON', 'SQL', 'SH', 'XML', 'YAML'].includes(ext)) return ext;
  if (ext) return ext;
  return 'FILE';
}

function canPinInConversation(conv) {
  if (!conv) return false;
  if (!['group', 'channel'].includes(conv.type)) return true;
  const whoCanPin = conv?.settings?.who_can_pin || 'all';
  if (whoCanPin !== 'admins') return true;
  const role = conv.role || conv.members?.[state.me?.id]?.role || (String(conv.owner_id) === String(state.me?.id) ? 'owner' : 'member');
  return ['owner', 'admin'].includes(role) || Boolean(state.me?.isAdmin);
}

// Audio manager for WhatsApp-style voice note bubbles (singleton player)
export const VoiceAudioManager = {
  currentMsgId: null,
  audio: null,
  speed: 1, // 1 | 1.5 | 2

  play(msgId, url, duration) {
    if (!url) {
      toast('Voice note audio is unavailable');
      return;
    }

    if (this.currentMsgId === msgId && this.audio) {
      if (this.audio.paused) {
        this.audio.play().catch((err) => {
          console.warn('Voice play resume error:', err);
          toast('Playback failed');
        });
        this.updatePlayState(true);
      } else {
        this.audio.pause();
        this.updatePlayState(false);
      }
      return;
    }

    this.stop();
    this.currentMsgId = msgId;
    const resolvedUrl = mediaSrc(url);
    this.audio = new Audio(resolvedUrl);
    this.audio.playbackRate = this.speed;
    this.audio.preload = 'auto';

    this.audio.addEventListener('play', () => this.updatePlayState(true));
    this.audio.addEventListener('pause', () => this.updatePlayState(false));
    this.audio.addEventListener('timeupdate', () => this.onTimeUpdate());
    this.audio.addEventListener('ended', () => this.onEnded(duration));
    this.audio.addEventListener('error', (e) => {
      console.warn('Voice playback error:', e);
      toast('Failed to load audio');
      this.stop();
    });

    this.updatePlayState(true);
    this.audio.play().catch((err) => {
      console.warn('Audio play rejected:', err);
      this.updatePlayState(false);
    });
  },

  seek(msgId, url, duration, fraction) {
    if (this.currentMsgId !== msgId || !this.audio) {
      this.play(msgId, url, duration);
    }
    if (this.audio) {
      const dur = this.audio.duration || duration || 1;
      const targetTime = Math.max(0, Math.min(dur, fraction * dur));
      if (Number.isFinite(targetTime)) {
        this.audio.currentTime = targetTime;
        this.onTimeUpdate();
        if (this.audio.paused) {
          this.audio.play().catch(() => {});
        }
      }
    }
  },

  toggleSpeed() {
    const speeds = [1, 1.5, 2];
    const nextIdx = (speeds.indexOf(this.speed) + 1) % speeds.length;
    this.speed = speeds[nextIdx];
    if (this.audio) {
      this.audio.playbackRate = this.speed;
    }
    document.querySelectorAll('.voice-speed-pill').forEach((btn) => {
      btn.textContent = `${this.speed}x`;
    });
  },

  onTimeUpdate() {
    if (!this.audio || !this.currentMsgId) return;
    const bubble = document.querySelector(`.voice-bubble[data-voice-msg="${safeEscape(this.currentMsgId)}"]`);
    if (!bubble) return;
    const dur = this.audio.duration || Number(bubble.dataset.voiceDuration) || 0;
    const cur = this.audio.currentTime || 0;
    const pct = dur > 0 ? Math.min(1, cur / dur) : 0;

    const bars = bubble.querySelectorAll('.voice-bar');
    const activeCount = Math.round(pct * bars.length);
    bars.forEach((b, i) => {
      b.classList.toggle('active', i < activeCount);
    });

    const timeEl = bubble.querySelector('[data-voice-time]');
    if (timeEl) {
      timeEl.textContent = formatDuration(cur);
    }
  },

  onEnded(originalDuration) {
    this.updatePlayState(false);
    if (!this.currentMsgId) return;
    const bubble = document.querySelector(`.voice-bubble[data-voice-msg="${safeEscape(this.currentMsgId)}"]`);
    if (!bubble) return;
    const bars = bubble.querySelectorAll('.voice-bar');
    bars.forEach((b) => b.classList.remove('active'));
    const timeEl = bubble.querySelector('[data-voice-time]');
    if (timeEl) {
      timeEl.textContent = formatDuration(originalDuration || 0);
    }
  },

  updatePlayState(isPlaying) {
    if (!this.currentMsgId) return;
    const bubble = document.querySelector(`.voice-bubble[data-voice-msg="${safeEscape(this.currentMsgId)}"]`);
    if (!bubble) return;
    const playBtn = bubble.querySelector('.voice-play-btn');
    if (playBtn) {
      playBtn.innerHTML = `<svg class="icon"><use href="${isPlaying ? '#i-pause' : '#i-play'}"></use></svg>`;
      playBtn.setAttribute('aria-label', isPlaying ? 'Pause voice note' : 'Play voice note');
    }
  },

  stop() {
    if (this.audio) {
      this.audio.pause();
      this.audio.src = '';
      this.audio = null;
    }
    if (this.currentMsgId) {
      const bubble = document.querySelector(`.voice-bubble[data-voice-msg="${safeEscape(this.currentMsgId)}"]`);
      if (bubble) {
        const playBtn = bubble.querySelector('.voice-play-btn');
        if (playBtn) playBtn.innerHTML = `<svg class="icon"><use href="#i-play"></use></svg>`;
        const bars = bubble.querySelectorAll('.voice-bar');
        bars.forEach((b) => b.classList.remove('active'));
        const timeEl = bubble.querySelector('[data-voice-time]');
        if (timeEl) timeEl.textContent = formatDuration(bubble.dataset.voiceDuration || 0);
      }
      this.currentMsgId = null;
    }
  },

  syncCurrentUI() {
    if (!this.currentMsgId || !this.audio) return;
    this.updatePlayState(!this.audio.paused);
    this.onTimeUpdate();
    const bubble = document.querySelector(`.voice-bubble[data-voice-msg="${safeEscape(this.currentMsgId)}"]`);
    if (bubble) {
      const speedBtn = bubble.querySelector('.voice-speed-pill');
      if (speedBtn) speedBtn.textContent = `${this.speed}x`;
    }
  }
};

function syncViewOnceUI() {
  const active = Boolean(state.viewOnceComposer);
  if (els.viewOnceBtn) {
    els.viewOnceBtn.classList.toggle('active', active);
    els.viewOnceBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    els.viewOnceBtn.title = active ? 'View Once active (tap to turn off)' : 'Turn on View Once for next message';
  }
  if (els.viewOnceBanner) {
    els.viewOnceBanner.classList.toggle('hidden', !active);
  }
}

export function initChat() {
  els = {
    screen: $('#screen-chat'),
    messages: $('#messages'),
    title: $('#chat-title'),
    sub: $('#chat-sub'),
    chatAvatar: $('#chat-avatar'),
    back: $('#chat-back'),
    userBtn: $('#chat-user-btn'),
    callBtn: $('#chat-call-btn'),
    videoBtn: $('#chat-video-btn'),
    searchBtn: $('#chat-search-btn'),
    moreWrap: $('#chat-more-wrap'),
    moreBtn: $('#chat-more-btn'),
    moreMenu: $('#chat-more-menu'),
    searchBar: $('#chat-searchbar'),
    searchInput: $('#chat-search-input'),
    searchGo: $('#chat-search-go'),
    searchFilters: $('#chat-search-filters'),
    searchClose: $('#chat-search-close'),
    pinnedBar: $('#pinned-bar'),
    typing: $('#typing-indicator'),
    replyPreview: $('#reply-preview'),
    replyName: $('#reply-preview-name'),
    replyText: $('#reply-preview-text'),
    replyCancel: $('#reply-cancel'),
    darkPairCodeBar: $('#dark-pair-code-bar'),
    darkPairCodeInput: $('#dark-pair-code-input'),
    darkPairCodeSubmit: $('#dark-pair-code-submit'),
    blockedNotice: $('#blocked-chat-notice'),
    emojiPicker: $('#emoji-picker'),
    composer: $('#composer'),
    input: $('#composer-input'),
    attachBtn: $('#composer-attach'),
    codeBtn: $('#composer-code-btn'),
    viewOnceBtn: $('#composer-view-once-btn'),
    viewOnceBanner: $('#view-once-banner'),
    viewOnceBannerOff: $('#view-once-banner-off'),
    attachInput: $('#attach-input'),
    voiceBtn: $('#composer-voice'),
    composerMain: $('#composer-main-content'),
    voiceRecBar: $('#voice-recording-bar'),
    voiceRecDot: $('#voice-rec-dot'),
    voiceRecTimer: $('#voice-rec-timer'),
    voiceRecCanvas: $('#voice-rec-canvas'),
    voiceRecCancel: $('#voice-rec-cancel'),
    voiceRecStop: $('#voice-rec-stop'),
    voiceRecSend: $('#voice-rec-send'),
    voicePrevBar: $('#voice-preview-bar'),
    voicePrevPlay: $('#voice-preview-play'),
    voicePrevPlayIcon: $('#voice-preview-play-icon'),
    voicePrevScrubber: $('#voice-preview-scrubber'),
    voicePrevBars: $('#voice-preview-bars'),
    voicePrevProgress: $('#voice-preview-progress'),
    voicePrevTime: $('#voice-preview-time'),
    voicePrevDelete: $('#voice-preview-delete'),
    voicePrevSend: $('#voice-preview-send'),
    attachPreview: $('#attachment-preview'),
    attachPreviewInner: $('#attachment-preview-inner'),
    attachProgress: $('#attachment-progress'),
    attachCancel: $('#attachment-cancel'),
    groupCallBanner: $('#group-call-banner'),
    groupCallBannerTitle: $('#group-call-banner-title'),
    groupCallBannerSub: $('#group-call-banner-sub'),
    groupCallBannerIcon: $('#group-call-banner-icon'),
    groupCallBannerJoin: $('#group-call-banner-join')
  };

  els.back?.addEventListener('click', closeConversation);
  els.userBtn?.addEventListener('click', openConversationInfo);
  els.callBtn?.addEventListener('click', () => startCall('voice'));
  els.videoBtn?.addEventListener('click', () => startCall('video'));
  els.groupCallBannerJoin?.addEventListener('click', () => {
    const conv = state.activeConv;
    if (!conv) return;
    emit('call:start', { conversation: conv, kind: 'video', isGroup: true, joinOnly: true });
  });

  on('call:group:active-updated', (payload) => {
    if (state.activeConv?.id === payload.conversationId) {
      showActiveCallBanner(payload);
    }
  });

  on('call:group:ended', (payload) => {
    if (state.activeConv?.id === payload.conversationId) {
      hideActiveCallBanner();
    }
  });

  els.searchBtn?.addEventListener('click', () => toggleSearch());
  els.searchClose?.addEventListener('click', () => toggleSearch(false));
  els.searchGo?.addEventListener('click', () => runChatSearch());
  els.searchFilters?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-search-filter]');
    if (!chip) return;
    searchFilter = chip.dataset.searchFilter || 'all';
    els.searchFilters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    if (searchFilter !== 'all' || els.searchInput?.value.trim()) {
      runChatSearch();
    }
  });
  els.searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runChatSearch();
    }
  });
  els.searchInput?.addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    if (els.searchInput.value.trim().length >= 2) {
      searchDebounceTimer = setTimeout(() => runChatSearch(), 320);
    }
  });

  els.moreBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleChatMenu();
  });
  els.moreMenu?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-act]');
    if (!item || !state.activeConv) return;
    const act = item.dataset.act;
    const conv = state.activeConv;
    const role = conv.role || conv.members?.[state.me?.id]?.role;
    closeChatMenu();
    handleChatAction(act, conv, role);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!els.moreWrap || els.moreMenu?.classList.contains('hidden')) return;
    if (!els.moreWrap.contains(e.target)) closeChatMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.moreMenu && !els.moreMenu.classList.contains('hidden')) {
      closeChatMenu();
    }
  });
  els.replyCancel?.addEventListener('click', clearReply);
  els.attachCancel?.addEventListener('click', () => clearAttachment());

  // View Once composer toggle
  els.viewOnceBtn?.addEventListener('click', () => {
    state.viewOnceComposer = !state.viewOnceComposer;
    syncViewOnceUI();
    if (state.viewOnceComposer) {
      toast('View Once enabled for next message');
    }
  });
  els.viewOnceBannerOff?.addEventListener('click', () => {
    state.viewOnceComposer = false;
    syncViewOnceUI();
  });

  // Code snippet button
  els.codeBtn?.addEventListener('click', openCodeSnippetComposer);

  // Voice recording & preview listeners
  els.voiceBtn?.addEventListener('click', () => {
    if (els.input?.value.trim() || attachment) {
      handleSend();
      return;
    }
    if (recording) stopVoiceRecording('preview');
    else startVoiceRecording();
  });
  els.voiceRecCancel?.addEventListener('click', cancelVoiceRecording);
  els.voiceRecStop?.addEventListener('click', () => stopVoiceRecording('preview'));
  els.voiceRecSend?.addEventListener('click', () => stopVoiceRecording('send'));

  els.voicePrevPlay?.addEventListener('click', togglePreviewPlayback);
  els.voicePrevScrubber?.addEventListener('click', seekPreviewAudio);
  els.voicePrevDelete?.addEventListener('click', deleteVoicePreview);
  els.voicePrevSend?.addEventListener('click', () => {
    if (recordedBlob) executeSendVoiceNote(recordedBlob, recordedDuration, recAmplitudes);
  });

  // Scroll-to-bottom control
  if (!document.getElementById('scroll-bottom-fab')) {
    const fab = document.createElement('button');
    fab.id = 'scroll-bottom-fab';
    fab.type = 'button';
    fab.className = 'scroll-bottom-fab hidden';
    fab.setAttribute('aria-label', 'Scroll to latest');
    fab.innerHTML = '↓';
    (els.messages?.parentElement || document.body).appendChild(fab);
    fab.addEventListener('click', () => scrollToEnd());
  }
  els.messages?.addEventListener('scroll', () => {
    const fab = document.getElementById('scroll-bottom-fab');
    if (!fab || !els.messages) return;
    const dist = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight;
    fab.classList.toggle('hidden', dist < 120);
  });

  els.darkPairCodeSubmit?.addEventListener('click', submitDarkPairCode);
  els.darkPairCodeInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitDarkPairCode(); }
  });

  els.composer?.addEventListener('submit', (e) => { e.preventDefault(); handleSend(); });
  els.input?.addEventListener('input', onInput);
  els.input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && pref('enterToSend', true)) {
      e.preventDefault();
      handleSend();
    }
  });
  els.attachBtn?.addEventListener('click', openAttachmentMenuSheet);
  els.attachInput?.addEventListener('change', onAttachSelected);
  $('#composer-sticker')?.addEventListener('click', () => {
    openStickerPicker({
      onPick: async (sticker) => {
        const conv = state.activeConv;
        if (!conv) return;
        attachment = {
          type: 'sticker',
          name: 'sticker',
          mime: sticker.mime || 'image/png',
          dataUrl: sticker.url,
          size: 0,
          duration: null,
          remoteUrl: sticker.url.startsWith('data:') ? null : sticker.url
        };
        showAttachmentPreview();
        await handleSend();
      }
    });
  });

  els.messages?.addEventListener('scroll', onMessagesScroll);
  els.messages?.addEventListener('click', onMessagesClick);

  // Mobile long-press to open message options cleanly without interfering with scroll/taps
  let pressTimer = null;
  let pressStartX = 0;
  let pressStartY = 0;
  let longPressed = false;
  els.messages?.addEventListener('touchstart', (e) => {
    const bubble = e.target.closest('[data-bubble]');
    if (!bubble || !e.touches?.[0]) return;
    pressStartX = e.touches[0].clientX;
    pressStartY = e.touches[0].clientY;
    longPressed = false;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      longPressed = true;
      const id = bubble.getAttribute('data-bubble');
      const msg = (state.messages[state.activeConv?.id] || []).find((m) => String(m.id) === String(id));
      if (msg) openMessageActions(msg);
    }, 480);
  }, { passive: true });
  els.messages?.addEventListener('touchmove', (e) => {
    if (!pressTimer || !e.touches?.[0]) return;
    const dx = Math.abs(e.touches[0].clientX - pressStartX);
    const dy = Math.abs(e.touches[0].clientY - pressStartY);
    if (dx > 10 || dy > 10) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  }, { passive: true });
  els.messages?.addEventListener('touchend', (e) => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
    if (longPressed) {
      longPressed = false;
      e.preventDefault?.();
    }
  });

  els.input?.addEventListener('focus', () => {
    requestAnimationFrame(() => {
      scrollToEnd();
      setTimeout(scrollToEnd, 100);
      setTimeout(scrollToEnd, 250);
    });
  });

  on('keyboard:open', () => {
    if (state.activeConv && !els.screen?.hidden) {
      requestAnimationFrame(() => {
        scrollToEnd();
        setTimeout(scrollToEnd, 100);
      });
    }
  });

  on('keyboard:close', () => {
    if (state.activeConv && !els.screen?.hidden) {
      requestAnimationFrame(() => {
        scrollToEnd();
      });
    }
  });

  on('message:new', onIncomingMessage);
  on('message:reaction', onMessageReaction);
  on('message:view-once-consumed', onViewOnceConsumed);
  on('message:pinned', onMessagePinned);
  on('conversation:updated', onConversationUpdated);
  on('messages:read', onMessagesRead);
  on('typing', onTyping);
  on('presence', onPresence);
  on('wallpaper:changed', () => applyActiveWallpaper(state.activeConv));
  on('chat:user-updated', () => {
    if (state.activeConv) {
      renderHeader();
      renderMessages(false);
    }
  });
  on('me:updated', () => {
    if (state.activeConv) {
      renderHeader();
      renderMessages(false);
    }
  });
  on('friend:removed', ({ userId }) => {
    if (state.activeConv?.type === 'dm' && String(state.activeConv.other_user?.id) === String(userId)) {
      emit('data:refresh-conversations');
    }
  });
}

function openCodeSnippetComposer() {
  const conv = state.activeConv;
  if (!conv) return;
  openCodeEditorSheet({
    initialViewOnce: Boolean(state.viewOnceComposer),
    onSend: ({ codeSnippet, caption, viewOnce }) => {
      sendCodeSnippetMessage({ codeSnippet, caption, viewOnce });
    }
  });
}

function onMessageReaction(payload) {
  if (!payload) return;
  const { conversationId, messageId, reactions, entries } = payload;
  const conv = state.activeConv;
  if (!conv || String(conv.id) !== String(conversationId)) return;
  const list = state.messages[conv.id] || [];
  const msg = list.find((m) => String(m.id) === String(messageId));
  if (!msg) return;
  msg.reactions = Array.isArray(entries) ? entries : (Array.isArray(reactions) ? reactions : []);
  renderMessages(false);
}

function onViewOnceConsumed(payload) {
  if (!payload?.conversationId || !payload?.messageId) return;
  const list = state.messages[payload.conversationId] || [];
  const msg = list.find((m) => String(m.id) === String(payload.messageId));
  if (!msg) return;
  const myId = String(state.me?.id || '');
  msg.view_once_consumed_by = payload.consumedBy || {
    ...(msg.view_once_consumed_by || {}),
    [String(payload.consumedByUserId)]: payload.consumedAt || new Date().toISOString()
  };
  const consumedCount = Object.keys(msg.view_once_consumed_by || {}).length;
  msg.view_once_consumed_count = consumedCount;
  const isSender = String(msg.sender_id) === myId;
  if (String(payload.consumedByUserId) === myId || (isSender && consumedCount > 0) || payload.allConsumed) {
    msg.view_once_consumed = true;
  }
  if (payload.allConsumed) {
    msg.view_once_expired = true;
    msg.view_once_expired_global = true;
    msg.content = null;
    msg.media_url = null;
    msg.media_data = null;
    msg.code_snippet = null;
  }
  if (state.activeConv?.id === payload.conversationId) {
    renderMessages(false);
  }
}

function onMessagePinned(payload) {
  if (!payload?.conversationId || !payload?.messageId) return;
  const list = state.messages[payload.conversationId] || [];
  const msg = list.find((m) => String(m.id) === String(payload.messageId));
  if (!msg) return;
  msg.pinned_at = payload.pinned ? (payload.pinned_at || new Date().toISOString()) : null;
  msg.pinned_by = payload.pinned ? (payload.pinned_by || null) : null;
  if (state.activeConv?.id === payload.conversationId) {
    renderMessages(false);
  }
}

function onConversationUpdated(payload) {
  const updated = payload?.conversation;
  if (!updated?.id) return;
  const existing = (state.conversations || []).find((c) => String(c.id) === String(updated.id));
  if (existing) {
    Object.assign(existing, updated);
    saveCachedConversations(state.conversations);
    emit('conversations:changed');
  }
  if (state.activeConv && String(state.activeConv.id) === String(updated.id)) {
    Object.assign(state.activeConv, updated);
    renderHeader();
    renderMessages(false);
  }
}

// ---------------- open / close ----------------
export async function openConversation(conv, { skipScrollToEnd = false } = {}) {
  if (!conv) return;
  const prevLastReadAt = conv.last_read_at || state.readAt[conv.id] || null;
  const prevUnreadCount = conv.marked_unread
    ? Math.max(1, conv.unread_count || state.unread[conv.id] || 1)
    : (conv.unread_count || state.unread[conv.id] || 0);
  const wasMarkedUnread = Boolean(conv.marked_unread);
  conv.marked_unread = false;

  state.activeConv = conv;
  state.viewOnceComposer = false;
  closeChatMenu();
  syncViewOnceUI();
  applyActiveWallpaper(conv);
  replyTo = null;
  clearAttachment(false);
  clearReply();
  els.screen.hidden = false;
  els.screen.classList.remove('is-placeholder');
  els.screen.classList.add('active');
  document.querySelectorAll('.screen-list').forEach((s) => s.classList.add('chat-open'));
  renderHeader();
  els.darkPairCodeBar?.classList.toggle('hidden', conv.other_user?.id !== 'u_dark_pair');
  updateBlockedChatState(conv);
  checkActiveCallBanner(conv);
  markRead(conv.id);

  // Instant UI: If messages already exist in memory for this chat, render them immediately
  const cachedMessages = state.messages[conv.id];
  if (Array.isArray(cachedMessages) && cachedMessages.length > 0) {
    renderMessages(!skipScrollToEnd);
  } else {
    els.messages.innerHTML = `<div style="padding:20px">${emptyState({ iconName: 'message', title: 'Loading messages', subtitle: '' })}</div>`;
  }

  joinConversation(conv.id);

  try {
    const [res, callHistoryRes] = await Promise.all([
      api.messages(conv.id),
      api.callHistory(conv.id).catch(() => ({ calls: [] }))
    ]);

    const remoteMessages = res.messages || [];
    const currentList = state.messages[conv.id] || [];
    const mergedMap = new Map();
    for (const m of currentList) mergedMap.set(String(m.id), m);
    for (const m of remoteMessages) mergedMap.set(String(m.id), { ...(mergedMap.get(String(m.id)) || {}), ...m, _status: 'sent' });
    const sorted = Array.from(mergedMap.values()).sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    state.messages[conv.id] = sorted;

    // Identify first unread incoming message for visual Unread Messages divider
    unreadDividerMsgId[conv.id] = null;
    if (prevUnreadCount > 0 || wasMarkedUnread) {
      const incomingOnly = sorted.filter((m) => String(m.sender_id) !== String(state.me?.id) && !m.call_log);
      let firstUnread = null;
      if (prevLastReadAt) {
        const cutoff = new Date(prevLastReadAt).getTime();
        firstUnread = incomingOnly.find((m) => new Date(m.created_at).getTime() > cutoff) || null;
      }
      if (!firstUnread && incomingOnly.length) {
        const idx = Math.max(0, incomingOnly.length - Math.max(1, prevUnreadCount));
        firstUnread = incomingOnly[idx];
      }
      if (firstUnread) unreadDividerMsgId[conv.id] = firstUnread.id;
    }

    const calls = callHistoryRes.calls || [];
    if (calls.length) {
      const callLogs = calls.map((call) => ({
        id: `call_${call.id}`,
        conversation_id: conv.id,
        sender_id: call.initiator_id,
        created_at: call.ended_at || call.started_at,
        call_log: { kind: call.kind, state: call.state, started_at: call.started_at, ended_at: call.ended_at },
        display_name: conv.other_user?.display_name || conv.name || 'Call'
      }));
      const existing = new Set(state.messages[conv.id].map((message) => message.id));
      state.messages[conv.id].push(...callLogs.filter((message) => !existing.has(message.id)));
      state.messages[conv.id].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    }

    markConversationRead(conv.id);
    api.markConversationRead(conv.id).catch(() => {});
    conv.last_read_at = new Date().toISOString();
    state.hasMore[conv.id] = remoteMessages.length >= 50;
    renderMessages(!skipScrollToEnd);
    startMessagePolling(conv.id);
  } catch (err) {
    if (!state.messages[conv.id] || !state.messages[conv.id].length) {
      els.messages.innerHTML = errorState({ title: 'Could not load messages', subtitle: err.message, retryId: 'retry-messages' });
      $('#retry-messages')?.addEventListener('click', () => openConversation(conv));
    }
  }
  setTimeout(() => els.input?.focus({ preventScroll: true }), 80);
}

function updateBlockedChatState(conv) {
  const blockedByMe = Boolean(conv?.blocked_by_me);
  const blockedMe = Boolean(conv?.blocked_me);
  const blocked = blockedByMe || blockedMe;
  els.blockedNotice?.classList.toggle('hidden', !blocked);
  els.composer?.classList.toggle('hidden', blocked);
  els.composer?.setAttribute('data-state', blocked ? 'blocked' : 'open');
  els.blockedNotice?.classList.toggle('is-blocked', blocked);
  els.darkPairCodeBar?.classList.toggle('hidden', blocked || conv?.other_user?.id !== 'u_dark_pair');
  if (!els.blockedNotice || !blocked) { renderRestrictionState(); return; }
  if (blockedByMe) {
    const name = escapeHtml(conv.other_user?.display_name || 'this user');
    els.blockedNotice.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-ban"></use></svg><span>You blocked ${name}.</span><button class="btn btn-ghost btn-sm" id="unblock-chat-user">Unblock</button>`;
    els.blockedNotice.querySelector('#unblock-chat-user')?.addEventListener('click', async () => {
      try {
        await api.unblock(conv.other_user.id);
        conv.blocked_by_me = false;
        state.settings.blockedUserIds = (state.settings.blockedUserIds || []).filter((id) => id !== conv.other_user.id);
        updateBlockedChatState(conv);
        toast('User unblocked', 'success');
      } catch (err) { toast(err.message || 'Could not unblock'); }
    });
  } else {
    els.blockedNotice.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-ban"></use></svg><span>You are blocked from messaging this person</span>';
  }
  renderRestrictionState();
}

function submitDarkPairCode() {
  const code = els.darkPairCodeInput?.value.trim() || '';
  if (!/^\d{6}$/.test(code)) {
    toast('Enter the six-digit Dark code');
    return;
  }
  els.input.value = code;
  els.darkPairCodeInput.value = '';
  handleSend();
}

export function closeConversation() {
  clearInterval(messagePollTimer);
  messagePollTimer = null;
  state.activeConv = null;
  state.viewOnceComposer = false;
  closeChatMenu();
  syncViewOnceUI();
  hideActiveCallBanner();
  els.screen.hidden = true;
  document.querySelectorAll('.screen-list').forEach((s) => s.classList.remove('chat-open'));
  clearTyping();
  stopTypingSignal();
  state.searchOpen = false;
  els.searchBar?.classList.add('hidden');
  if (recording) cancelVoiceRecording();
  stopPreviewAudio();
  VoiceAudioManager.stop();
  resetComposerToMain();
}

function clearTyping() {
  if (els.typing) {
    els.typing.classList.add('hidden');
    els.typing.textContent = '';
  }
}

function renderHeader() {
  const conv = state.activeConv;
  if (!conv) return;
  const user = conversationAvatarUser(conv);
  els.chatAvatar.outerHTML = avatar(user, { size: 'sm', id: 'chat-avatar' });
  els.chatAvatar = $('#chat-avatar');
  els.title.innerHTML = `${escapeHtml(conversationTitle(conv))} ${verifyBadge(conversationIsVerified(conv))}`;
  if (conv.is_locked) els.title.innerHTML = `${icon('lock')} ${els.title.innerHTML}`;
  renderPresenceState();
  const role = conv.role || conv.members?.[state.me?.id]?.role;
  const canPost = conv.type !== 'channel' || ['owner', 'admin'].includes(role);
  els.input.disabled = !canPost;
  els.input.placeholder = canPost ? 'Message' : 'Only admins can post in this channel';
  if (els.voiceBtn) els.voiceBtn.disabled = !canPost;
  if (els.codeBtn) els.codeBtn.disabled = !canPost;
  if (els.viewOnceBtn) els.viewOnceBtn.disabled = !canPost;
  renderRestrictionState();
}

function renderRestrictionState() {
  const conv = state.activeConv;
  if (!conv || !els.input || !els.blockedNotice) return;
  const role = conv.role || conv.members?.[state.me?.id]?.role;
  const lockedForMe = conv.is_locked && (conv.type === 'channel' || !['owner', 'admin'].includes(role));
  if (lockedForMe) {
    els.input.disabled = true;
    if (els.voiceBtn) els.voiceBtn.disabled = true;
    if (els.codeBtn) els.codeBtn.disabled = true;
    if (els.viewOnceBtn) els.viewOnceBtn.disabled = true;
    els.input.placeholder = conv.type === 'channel' ? 'This channel is currently paused' : 'Group is locked — only admins can send messages';
    [els.attachBtn, els.voiceBtn, els.codeBtn, els.viewOnceBtn].forEach((button) => { if (button) button.disabled = true; });
    if (!els.blockedNotice.textContent.includes('blocked')) {
      els.blockedNotice.innerHTML = `<span>${conv.type === 'channel' ? 'This channel is currently paused by the owner.' : 'This group is locked. Only admins can send messages and manage the group.'}</span>`;
      els.blockedNotice.classList.remove('hidden');
    }
  } else {
    [els.attachBtn, els.voiceBtn, els.codeBtn, els.viewOnceBtn].forEach((button) => { if (button) button.disabled = false; });
    if (!els.blockedNotice.textContent.includes('blocked')) els.blockedNotice.classList.add('hidden');
  }
}

function renderPresenceState() {
  const conv = state.activeConv;
  if (!conv || !els.sub) return;
  if (conv.type === 'notes') {
    els.sub.textContent = 'Private saved messages';
    els.sub.classList.remove('online');
    return;
  }
  if (conv.type !== 'dm' || !conv.other_user) {
    const n = (conv.member_ids || []).length;
    els.sub.textContent = conv.type === 'channel' ? 'Channel' : `${n} member${n === 1 ? '' : 's'}`;
    els.sub.classList.remove('online');
    return;
  }
  const hideOnline = Boolean(conv.other_user.hide_online);
  const hideLastSeen = Boolean(conv.other_user.hide_last_seen);
  const online = !hideOnline && Boolean(state.presence[conv.other_user.id]);
  if (online) {
    els.sub.textContent = 'online';
    els.sub.classList.add('online');
    return;
  }
  const label = hideLastSeen ? 'last seen recently' : lastSeenLabel(conv.other_user.last_seen, false);
  els.sub.textContent = label;
  els.sub.classList.remove('online');
}

// ---------------- typing ----------------
function onInput() {
  autoGrow();
  const typing = els.input.value.length > 0;
  updateComposerActionState();
  if (typing && !typingSent && state.activeConv) {
    typingSent = true;
    sendTyping(state.activeConv.id, true);
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTypingSignal, 1800);
}

function stopTypingSignal() {
  if (typingSent && state.activeConv) sendTyping(state.activeConv.id, false);
  typingSent = false;
}

function onTyping(payload) {
  if (!state.activeConv || payload.conversationId !== state.activeConv.id) return;
  if (payload.userId === state.me?.id) return;
  if (!state.typing[payload.conversationId]) state.typing[payload.conversationId] = {};
  const map = state.typing[payload.conversationId];
  if (payload.isTyping) {
    map[payload.userId] = Date.now() + 3000;
  } else {
    delete map[payload.userId];
  }
  renderTyping();
}

function renderTyping() {
  const conv = state.activeConv;
  if (!conv || !els.typing) return;
  const map = state.typing[conv.id] || {};
  const now = Date.now();
  const names = Object.keys(map).filter((uid) => map[uid] > now);
  if (!names.length) {
    els.typing.classList.add('hidden');
    els.typing.textContent = '';
    return;
  }
  const label = conv.type === 'dm' ? 'typing...' : `${names.length} typing...`;
  els.typing.textContent = label;
  els.typing.classList.remove('hidden');
}

function onPresence(payload) {
  state.presence[payload.userId] = payload.online;
  if (state.activeConv && state.activeConv.type === 'dm' && state.activeConv.other_user?.id === payload.userId) {
    if (!state.activeConv.other_user.hide_last_seen) {
      state.activeConv.other_user.last_seen = new Date().toISOString();
    }
    renderPresenceState();
  }
}

function onMessagesRead(payload) {
  if (!payload?.conversationId) return;
  const ids = new Set(payload.messageIds || []);
  (state.messages[payload.conversationId] || []).forEach((msg) => {
    if (ids.has(msg.id)) msg.read_at = payload.readAt;
  });
  if (state.activeConv?.id === payload.conversationId) renderMessages(false);
}

// ---------------- messages ----------------
function messageMediaUrl(msg) {
  const url = msg.media_url || msg.media_data;
  if (typeof url !== 'string' || !url) return null;
  if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('/') || /^https?:\/\//i.test(url)) {
    return mediaSrc(url);
  }
  return null;
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem}`;
}

function getWaveformBars(msg, barCount = 28) {
  if (Array.isArray(msg.waveform) && msg.waveform.length >= 8) {
    const raw = msg.waveform;
    const bars = [];
    for (let i = 0; i < barCount; i++) {
      const idx = Math.floor((i / barCount) * raw.length);
      const val = Math.max(0.14, Math.min(1, Number(raw[idx]) || 0.2));
      bars.push(Math.round(val * 24));
    }
    return bars;
  }
  const seedStr = String(msg.id || 'voice');
  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
  const bars = [];
  for (let i = 0; i < barCount; i++) {
    hash = (hash * 1664525 + 1013904223) >>> 0;
    const norm = (hash % 100) / 100;
    const height = Math.round(5 + norm * 19);
    bars.push(height);
  }
  return bars;
}

function voicePlayerHtml(msg) {
  const url = messageMediaUrl(msg);
  const own = msg.sender_id === state.me?.id;
  const duration = Number(msg.media_duration) || 0;
  const bars = getWaveformBars(msg, 28);
  const barsHtml = bars.map((h, i) => `<span class="voice-bar" data-bar="${i}" style="height:${h}px"></span>`).join('');
  const durationText = formatDuration(duration);
  const isPlaying = VoiceAudioManager.currentMsgId === msg.id && VoiceAudioManager.audio && !VoiceAudioManager.audio.paused;

  return `<div class="voice-bubble ${own ? 'own' : ''}" data-voice-msg="${escapeHtml(msg.id)}" data-voice-url="${escapeHtml(url)}" data-voice-duration="${duration}">
    <button type="button" class="voice-play-btn" data-action="voice-play" aria-label="${isPlaying ? 'Pause voice note' : 'Play voice note'}">
      <svg class="icon"><use href="${isPlaying ? '#i-pause' : '#i-play'}"></use></svg>
    </button>
    <div class="voice-player-main">
      <div class="voice-waveform" data-action="voice-seek" role="progressbar" aria-label="Audio scrubber" aria-valuenow="0" aria-valuemin="0" aria-valuemax="100">
        ${barsHtml}
      </div>
      <div class="voice-player-meta">
        <span class="voice-duration" data-voice-time>${durationText}</span>
        <button type="button" class="voice-speed-pill" data-action="voice-speed" aria-label="Playback speed">${VoiceAudioManager.speed || 1}x</button>
      </div>
    </div>
  </div>`;
}

function mediaHtml(msg) {
  if (msg.view_once) return '';
  if (msg.code_snippet) {
    return codeSnippetBubbleHtml(msg.code_snippet, { msgId: msg.id });
  }
  const url = messageMediaUrl(msg);
  const type = msg.media_type;
  if (!type || !url) return '';
  if (type === 'sticker') {
    const isVideo = (msg.media_mime || '').startsWith('video/');
    const media = isVideo
      ? `<video class="sticker-media" src="${escapeHtml(url)}" autoplay loop muted playsinline></video>`
      : `<img class="sticker-media" src="${escapeHtml(url)}" alt="Sticker" loading="lazy">`;
    return `<div class="sticker-bubble" data-save-sticker="${escapeHtml(msg.id || '')}" data-sticker-url="${escapeHtml(url)}" data-sticker-mime="${escapeHtml(msg.media_mime || '')}" data-sticker-type="${isVideo ? 'video' : 'image'}">${media}</div>`;
  }
  if (type === 'image') {
    return `<div class="media"><img src="${escapeHtml(url)}" alt="Photo" loading="lazy" data-open-media="${escapeHtml(url)}" onerror="this.closest('.media').style.display='none'"></div>`;
  }
  if (type === 'video') {
    return `<div class="media"><video src="${escapeHtml(url)}" controls playsinline preload="metadata" style="max-width:100%;border-radius:12px;background:#000" onerror="this.closest('.media').style.display='none'"></video></div>`;
  }
  if (type === 'voice' || type === 'audio') {
    return voicePlayerHtml(msg);
  }
  const name = msg.file_name || msg.media_name || (msg.media_mime ? `file.${msg.media_mime.split('/')[1]?.split(';')[0] || 'bin'}` : 'file');
  const badge = fileCategoryBadge(name, msg.media_mime);
  const sizeStr = msg.file_size ? humanSize(Number(msg.file_size)) : '';
  return `<div class="media-file-card">
    <div class="media-file-row">
      <span class="file-type-badge">${escapeHtml(badge)}</span>
      <div class="media-file-info">
        <span class="file-name truncate">${escapeHtml(name)}</span>
        ${sizeStr ? `<small class="muted">${escapeHtml(sizeStr)}</small>` : ''}
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-file-download="${escapeHtml(msg.id)}" data-file-url="${escapeHtml(url)}" data-file-name="${escapeHtml(name)}">${icon('download')}<span>Download</span></button>
    </div>
    <div class="file-dl-progress hidden"><span></span><small></small></div>
  </div>`;
}

function viewOnceBubbleHtml(msg) {
  const own = String(msg.sender_id) === String(state.me?.id);
  const consumedCount = Object.keys(msg.view_once_consumed_by || {}).length;
  const consumed = Boolean(msg.view_once_consumed || (own && consumedCount > 0));
  const expired = Boolean(msg.view_once_expired || msg.view_once_expired_global);
  const kind = msg.view_once_kind || msg.media_type || (msg.code_snippet ? 'code' : 'message');
  const kindLabel = kind === 'image' ? 'Photo'
    : kind === 'video' ? 'Video'
    : kind === 'voice' ? 'Voice note'
    : kind === 'audio' ? 'Audio'
    : kind === 'code' ? 'Code snippet'
    : (kind === 'file' || kind === 'zip') ? 'File'
    : 'Message';

  if (own) {
    if (consumed || expired) {
      return `<div class="view-once-card view-once-consumed">${icon('view-once')}<span><b>View once ${escapeHtml(kindLabel)}</b> · Opened</span></div>`;
    }
    return `<div class="view-once-card">${icon('view-once')}<span><b>View once ${escapeHtml(kindLabel)} sent</b> · Waiting to open</span></div>`;
  }

  if (consumed || expired) {
    return `<div class="view-once-card view-once-consumed">${icon('view-once')}<span><b>${expired && !consumed ? 'This message has expired' : 'Opened'}</b></span></div>`;
  }

  return `<button type="button" class="view-once-card is-sealed" data-vo-open="${escapeHtml(msg.id)}">
    ${icon('view-once')}
    <span><b>View once · ${escapeHtml(kindLabel)}</b><small>Tap to open once</small></span>
  </button>`;
}

function replyQuoteHtml(msg) {
  const status = msg.status_reply;
  const statusMedia = status?.media_url
    ? (status.media_type === 'video'
      ? `<video class="status-reply-media" src="${escapeHtml(mediaSrc(status.media_url))}" muted playsinline preload="metadata"></video>`
      : `<img class="status-reply-media" src="${escapeHtml(mediaSrc(status.media_url))}" alt="Replied status">`)
    : '';
  const statusQuote = status ? `<div class="status-reply-quote"><span class="who">Replying to ${escapeHtml(status.author || 'status')}</span>${statusMedia}<div class="status-reply-text">${escapeHtml(status.content || 'Status post')}</div></div>` : '';
  if (!msg.reply_to_id) return statusQuote;
  const list = state.messages[msg.conversation_id] || [];
  const target = list.find((m) => String(m.id) === String(msg.reply_to_id));
  if (!target) {
    return `${statusQuote}<div class="reply-quote is-clickable" data-reply-jump="${escapeHtml(msg.reply_to_id)}"><span class="who">Reply</span> · Jump to original message</div>`;
  }
  const who = target.sender_id === state.me?.id ? 'You' : (target.display_name || 'User');
  const text = target.deleted_for_everyone
    ? 'This message was deleted'
    : target.view_once
      ? '👁️ View once message'
      : (target.content || (target.code_snippet ? `💻 ${target.code_snippet.filename || 'Code'}` : (target.media_type === 'voice' ? `🎤 Voice note (${formatDuration(target.media_duration || 0)})` : (target.file_name || (target.media_type ? 'Attachment' : '')))));
  return `${statusQuote}<div class="reply-quote is-clickable" data-reply-jump="${escapeHtml(msg.reply_to_id)}"><span class="who">${escapeHtml(who)}</span><div class="truncate">${escapeHtml(text)}</div></div>`;
}

function reactionsHtml(msg) {
  const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
  const counts = new Map();
  const myId = String(state.me?.id || '');
  for (const r of reactions) {
    if (!r || !r.reaction) continue;
    const key = r.reaction;
    if (!counts.has(key)) counts.set(key, { count: 0, mine: false });
    const entry = counts.get(key);
    entry.count += 1;
    if (String(r.user_id) === myId) entry.mine = true;
  }
  const chips = [...counts.entries()].map(([emoji, info]) =>
    `<button type="button" class="reaction ${info.mine ? 'mine' : ''}" data-react="${escapeHtml(emoji)}" data-react-msg="${escapeHtml(msg.id)}" title="${escapeHtml(emoji)} ${info.count}">${escapeHtml(emoji)} ${info.count}</button>`
  ).join('');
  return chips ? `<div class="reactions">${chips}</div>` : '';
}

function metaHtml(msg) {
  if (msg._status === 'failed') {
    return `<div class="meta"><span class="failed">Failed</span> · <button class="retry" data-retry="${escapeHtml(msg.id)}">Retry</button></div>`;
  }
  const edited = msg.edited_at ? '<span class="edited">edited</span>' : '';
  const ticking = msg._status === 'sending'
    ? `<span class="sending" title="Sending" aria-label="Sending">${icon('send')}</span>`
    : msg.read_at ? `<span class="seen read" title="Read" aria-label="Read">${icon('check-check')}</span>` : `<span class="sent" title="Sent" aria-label="Sent">${icon('check')}</span>`;
  const pin = msg.pinned_at ? `<span class="pin-flag" title="Pinned">${icon('pin')}</span>` : '';
  return `<div class="meta">${edited}${pin}<span>${escapeHtml(formatTime(msg.created_at))}</span>${msg.sender_id === state.me?.id ? ticking : ''}</div>`;
}

function messageHtml(msg, index, list) {
  if (msg.call_log) {
    const ownCall = msg.sender_id === state.me?.id;
    const log = msg.call_log;
    const seconds = log.ended_at && log.started_at ? Math.max(0, Math.round((new Date(log.ended_at) - new Date(log.started_at)) / 1000)) : 0;
    const duration = seconds ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : '';
    const label = log.state === 'missed' ? 'Missed call' : log.state === 'declined' ? 'Declined call' : log.state === 'busy' ? 'Busy' : log.state === 'ringing' ? 'Ongoing call' : 'Call ended';
    const cls = ['message', 'call-log', ownCall ? 'own' : ''].filter(Boolean).join(' ');
    return `<div class="${cls}" data-msg="${escapeHtml(msg.id)}"><div class="bubble call-bubble">${icon(log.state === 'missed' ? 'phone-off' : 'phone')}<span>${label}${duration ? ` · ${duration}` : ''}</span></div><div class="meta">${escapeHtml(formatTime(msg.created_at))}</div></div>`;
  }
  const own = msg.sender_id === state.me?.id;
  const prev = list[index - 1];
  const grouped = prev && !prev.call_log && prev.sender_id === msg.sender_id && dayLabel(prev.created_at) === dayLabel(msg.created_at);
  const deleted = msg.deleted_for_everyone;
  const sender = !own && !grouped ? `<span class="sender" style="color:${escapeHtml(msg.avatar_color || '#3da9ff')}">${escapeHtml(msg.display_name || 'User')} ${verifyBadge(msg.is_verified)}</span>` : '';
  const forwardedTag = !deleted && (msg.forwarded_from_id || msg.forwarded_from_meta)
    ? `<div class="msg-forwarded">${icon('forward')}<span>Forwarded</span></div>`
    : '';
  const bubbleClass = ['bubble'];
  if (deleted) bubbleClass.push('deleted');
  if (msg.view_once) bubbleClass.push('is-view-once');
  const isSticker = !deleted && !msg.view_once && !msg.code_snippet && msg.media_type === 'sticker' && Boolean(messageMediaUrl(msg));
  const isFailed = msg._status === 'failed';
  const inlineMeta = !isSticker && !isFailed;
  if (inlineMeta) bubbleClass.push('has-inline-meta');
  const textHtml = !deleted && !msg.view_once && msg.content
    ? `<span class="text">${linkify(msg.content)}</span>`
    : '';
  const meta = metaHtml(msg);
  const textRowHtml = inlineMeta && textHtml
    ? `<div class="bubble-text-line">${textHtml}${meta}</div>`
    : (inlineMeta ? `${textHtml}${meta}` : textHtml);
  const inner = deleted
    ? `<div class="bubble-text-line"><span class="text">${icon('alert')} This message was deleted</span>${inlineMeta ? meta : ''}</div>`
    : msg.view_once
      ? `${sender}${replyQuoteHtml(msg)}${viewOnceBubbleHtml(msg)}${inlineMeta ? meta : ''}`
      : `${sender}${forwardedTag}${replyQuoteHtml(msg)}${mediaHtml(msg)}${textRowHtml}`;
  const cls = ['message'];
  if (own) cls.push('own');
  if (grouped) cls.push('grouped');
  const moreBtn = !deleted && !isFailed
    ? `<button type="button" class="msg-more-btn" data-msg-menu="${escapeHtml(msg.id)}" aria-label="Message options" title="Message options">${icon('more-vertical')}</button>`
    : '';
  return `<div class="${cls.join(' ')}" data-msg="${escapeHtml(msg.id)}">
    <div class="msg-bubble-wrap">
      <div class="${bubbleClass.join(' ')}" data-bubble="${escapeHtml(msg.id)}">
        ${inner}
      </div>
      ${moreBtn}
    </div>
    ${deleted ? '' : reactionsHtml(msg)}
    ${inlineMeta ? '' : meta}
  </div>`;
}

export function renderMessages(scrollToBottom = false) {
  const conv = state.activeConv;
  if (!conv) return;
  const list = (state.messages[conv.id] || []).slice().sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  if (!list.length) {
    els.messages.innerHTML = emptyState({ iconName: 'message', title: 'No messages yet', subtitle: 'Say hello to start the conversation.' });
    els.messages._renderedHtml = '';
    renderPinned(list);
    return;
  }
  let html = '';
  if (state.hasMore[conv.id]) html += `<button class="day" id="load-older">${icon('refresh')} Load earlier messages</button>`;
  let lastDay = null;
  const dividerTarget = unreadDividerMsgId[conv.id] || null;
  list.forEach((msg, i) => {
    const day = dayLabel(msg.created_at);
    if (day !== lastDay) { html += `<div class="day">${escapeHtml(day)}</div>`; lastDay = day; }
    if (dividerTarget && String(msg.id) === String(dividerTarget)) {
      html += `<div class="unread-divider"><span>Unread messages</span></div>`;
    }
    html += messageHtml(msg, i, list);
  });
  if (els.messages._renderedHtml !== html) {
    els.messages.innerHTML = html;
    els.messages._renderedHtml = html;
    wireCodeBlocks(els.messages);
    const older = $('#load-older');
    if (older) older.addEventListener('click', loadOlder);
    els.messages.querySelectorAll('[data-save-sticker]').forEach((node) => {
      node.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        try {
          await saveSentStickerToPack({
            url: node.dataset.stickerUrl,
            mime: node.dataset.stickerMime,
            type: node.dataset.stickerType
          });
        } catch (err) {
          toast(err.message || 'Could not save sticker');
        }
      });
      node.title = 'Long-press / right-click to save to a pack';
    });
  }
  renderPinned(list);
  VoiceAudioManager.syncCurrentUI();
  if (scrollToBottom) scrollToEnd();
}

function pinnedPreviewText(m) {
  if (!m) return '';
  if (m.view_once) return '👁️ View once message';
  if (m.content) return m.content;
  if (m.code_snippet) return `💻 ${m.code_snippet.filename || m.code_snippet.language || 'Code snippet'}`;
  if (m.file_name) return `📎 ${m.file_name}`;
  return m.media_type ? `[${m.media_type}]` : 'Attachment';
}

function renderPinned(list) {
  const pinned = list.filter((m) => m.pinned_at && !m.deleted_for_everyone);
  if (!pinned.length) {
    els.pinnedBar.classList.add('hidden');
    els.pinnedBar.innerHTML = '';
    return;
  }
  const latest = pinned[pinned.length - 1];
  const title = pinned.length === 1 ? 'Pinned message' : `${pinned.length} pinned messages`;
  els.pinnedBar.innerHTML = `
    ${icon('pin')}
    <div class="pin-body">
      <div class="pin-title">${escapeHtml(title)}</div>
      <div class="truncate">${escapeHtml(pinnedPreviewText(latest))}</div>
    </div>
    <button type="button" class="btn btn-ghost btn-sm" id="pinned-bar-all">${pinned.length > 1 ? 'View all' : 'Manage'}</button>
  `;
  els.pinnedBar.classList.remove('hidden');
  els.pinnedBar.onclick = (e) => {
    if (e.target.closest('#pinned-bar-all') || pinned.length > 1) {
      openPinnedMessagesSheet(state.activeConv, pinned);
    } else {
      scrollToMessageDeep(latest.id);
    }
  };
}

function openPinnedMessagesSheet(conv, pinnedList = null) {
  if (!conv) return;
  const list = pinnedList || (state.messages[conv.id] || []).filter((m) => m.pinned_at && !m.deleted_for_everyone);
  const canPin = canPinInConversation(conv);

  openSheet({
    title: `Pinned Messages (${list.length})`,
    body: list.length
      ? `<div class="sheet-body">${list.slice().reverse().map((m) => {
          const who = m.sender_id === state.me?.id ? 'You' : (m.display_name || 'User');
          return `<div class="option" style="justify-content:space-between;gap:10px">
            <button type="button" class="option-copy" data-pin-jump="${escapeHtml(m.id)}" style="background:transparent;border:0;text-align:left;cursor:pointer;padding:0;color:inherit">
              <b>${escapeHtml(who)} · <small class="muted">${escapeHtml(formatTime(m.created_at))}</small></b>
              <small class="truncate">${escapeHtml(pinnedPreviewText(m))}</small>
            </button>
            ${canPin ? `<button type="button" class="btn btn-ghost btn-sm" data-pin-remove="${escapeHtml(m.id)}">Unpin</button>` : ''}
          </div>`;
        }).join('')}</div>`
      : emptyState({ iconName: 'pin', title: 'No pinned messages', subtitle: 'Pin important messages to find them quickly.' }),
    onMount(sheet) {
      sheet.querySelectorAll('[data-pin-jump]').forEach((btn) => {
        btn.addEventListener('click', () => {
          closeSheet();
          scrollToMessageDeep(btn.dataset.pinJump);
        });
      });
      sheet.querySelectorAll('[data-pin-remove]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const msg = (state.messages[conv.id] || []).find((m) => String(m.id) === String(btn.dataset.pinRemove));
          if (msg) {
            await togglePin(msg);
            closeSheet();
            const remaining = (state.messages[conv.id] || []).filter((m) => m.pinned_at && !m.deleted_for_everyone);
            if (remaining.length) openPinnedMessagesSheet(conv, remaining);
          }
        });
      });
    }
  });
}

function scrollToEnd() {
  requestAnimationFrame(() => { els.messages.scrollTop = els.messages.scrollHeight; });
}

function scrollToMessage(id) {
  const node = els.messages?.querySelector(`[data-msg="${safeEscape(String(id))}"]`);
  if (!node) return false;
  node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  node.classList.remove('msg-highlight');
  void node.offsetWidth;
  node.classList.add('msg-highlight');
  setTimeout(() => node.classList.remove('msg-highlight'), 1800);
  return true;
}

export async function scrollToMessageDeep(id) {
  const conv = state.activeConv;
  if (!conv || !id) return;
  if (scrollToMessage(id)) return;

  // Attempt up to 6 older history pages to locate deep/older messages
  for (let page = 0; page < 6; page++) {
    const list = state.messages[conv.id] || [];
    if (!list.length || state.hasMore[conv.id] === false) break;
    const oldest = list[0]?.created_at;
    if (!oldest) break;
    try {
      const res = await api.messages(conv.id, oldest);
      const older = res.messages || [];
      if (older.length < 50) state.hasMore[conv.id] = false;
      if (!older.length) break;
      const existing = new Set(list.map((m) => m.id));
      const newOnes = older.filter((m) => !existing.has(m.id));
      if (!newOnes.length) break;
      state.messages[conv.id] = [...newOnes, ...list];
      renderMessages(false);
      if (scrollToMessage(id)) return;
    } catch {
      break;
    }
  }
  toast('Could not find that message in loaded history');
}

async function loadOlder() {
  const conv = state.activeConv;
  if (!conv || loadingOlder) return;
  const list = state.messages[conv.id] || [];
  if (!list.length) return;
  loadingOlder = true;
  const btn = $('#load-older');
  if (btn) btn.textContent = 'Loading...';
  try {
    const oldest = list[0].created_at;
    const res = await api.messages(conv.id, oldest);
    const older = res.messages || [];
    if (older.length < 50) state.hasMore[conv.id] = false;
    const existing = new Set(list.map((m) => m.id));
    const merged = [...older.filter((m) => !existing.has(m.id)), ...list];
    state.messages[conv.id] = merged;
    const prevHeight = els.messages.scrollHeight;
    renderMessages(false);
    els.messages.scrollTop = els.messages.scrollHeight - prevHeight;
  } catch (err) {
    toast(err.message || 'Could not load earlier messages');
  } finally {
    loadingOlder = false;
  }
}

function startMessagePolling(conversationId) {
  clearInterval(messagePollTimer);
  const poll = async () => {
    if (!state.activeConv || state.activeConv.id !== conversationId) return;
    try {
      const res = await api.messages(conversationId);
      const remote = res.messages || [];
      if (!Array.isArray(remote)) return;
      const local = state.messages[conversationId] || [];
      const keyOf = (m) => `${m.id}:${m.read_at || ''}:${(m.reactions || []).length}:${m.pinned_at || ''}:${m.view_once_consumed ? 1 : 0}:${Object.keys(m.view_once_consumed_by || {}).length}:${m.edited_at || ''}`;
      const previousKey = local.map(keyOf).join('|');

      const mergedMap = new Map();
      for (const m of local) mergedMap.set(String(m.id), m);
      for (const m of remote) {
        const existing = mergedMap.get(String(m.id)) || {};
        mergedMap.set(String(m.id), { ...existing, ...m, _status: 'sent' });
      }
      const merged = Array.from(mergedMap.values()).sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      state.messages[conversationId] = merged;
      const nextKey = merged.map(keyOf).join('|');
      if (previousKey !== nextKey) {
        renderMessages(false);
        if (document.visibilityState === 'visible') {
          markRead(conversationId);
          markConversationRead(conversationId);
        }
      }
    } catch {
      // Retry quietly on the next tick while Socket.IO remains the primary path.
    }
  };
  messagePollTimer = setInterval(poll, state.socketReady ? 20000 : 8000);
}

function onMessagesScroll() {
  renderTyping();
  if (els.messages.scrollTop < 40 && state.hasMore[state.activeConv?.id]) loadOlder();
}

// ---------------- incoming ----------------
export function onIncomingMessage(msg) {
  if (!msg || !msg.conversation_id) return;
  const convId = msg.conversation_id;
  if (!state.messages[convId]) state.messages[convId] = [];
  const list = state.messages[convId];
  const idx = list.findIndex((m) => m.id === msg.id);
  const isDuplicate = idx > -1;
  const pendingIdx = !isDuplicate ? list.findIndex((m) => m._status === 'sending' &&
    m.sender_id === msg.sender_id &&
    (m.content || '') === (msg.content || '') &&
    Math.abs(new Date(m.created_at).getTime() - new Date(msg.created_at).getTime()) < 6000) : -1;
  if (pendingIdx > -1) list.splice(pendingIdx, 1);
  if (isDuplicate) list[idx] = { ...list[idx], ...msg, _status: 'sent' };
  else list.push({ ...msg, _status: 'sent' });

  let conv = state.conversations.find((c) => c.id === convId);
  if (conv) {
    conv.last_message = msg.view_once
      ? '👁️ View once message'
      : (msg.content || (msg.code_snippet ? `💻 ${msg.code_snippet.language || 'Code'} snippet` : (msg.file_name ? `📎 ${msg.file_name}` : (msg.media_type ? 'Attachment' : ''))));
    conv.last_message_at = msg.created_at;
    conv.last_sender_id = msg.sender_id;
    conv.marked_unread = false;
    if (conv.archived && pref('unarchiveOnNewMessage', true) && String(msg.sender_id) !== String(state.me?.id)) {
      conv.archived = false;
      api.updateConversation(convId, { archived: false }).catch(() => {});
    }
  }

  const isCurrentActive = state.activeConv && state.activeConv.id === convId;

  if (isCurrentActive) {
    const atBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 120;
    renderMessages(false);
    if (atBottom || msg.sender_id === state.me?.id) scrollToEnd();
    if (document.visibilityState === 'visible') {
      markRead(convId);
      markConversationRead(convId);
    } else if (!isDuplicate && String(msg.sender_id) !== String(state.me?.id)) {
      bumpUnread(convId);
    }
  } else {
    if (!isDuplicate && String(msg.sender_id) !== String(state.me?.id)) {
      bumpUnread(convId);
    }
  }

  if (conv) {
    emit('conversations:changed');
  } else {
    api.conversations().then((res) => {
      state.conversations = res.conversations || [];
      if (!isDuplicate && String(msg.sender_id) !== String(state.me?.id)) {
        bumpUnread(convId);
      }
      emit('conversations:changed');
    }).catch(() => {});
  }
}

// ---------------- sending ----------------
function autoGrow() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 140)}px`;
}

function updateComposerActionState() {
  const button = els.voiceBtn;
  if (!button || !els.input) return;
  const hasPayload = Boolean(els.input.value.trim() || attachment);
  button.classList.toggle('armed', hasPayload);
  button.setAttribute('aria-label', hasPayload ? 'Send message' : 'Record voice note');
  button.setAttribute('title', hasPayload ? 'Send message' : 'Record voice note');
  button.innerHTML = hasPayload ? icon('send') : icon('mic');
}

function clearReply() {
  replyTo = null;
  els.replyPreview?.classList.add('hidden');
}

function clearAttachment(resetInput = true) {
  attachment = null;
  els.attachPreview?.classList.add('hidden');
  if (els.attachPreviewInner) els.attachPreviewInner.innerHTML = '';
  if (resetInput && els.attachInput) {
    els.attachInput.value = '';
    els.attachInput.accept = '';
  }
  updateComposerActionState();
}

function openAttachmentMenuSheet() {
  const conv = state.activeConv;
  if (!conv || els.input?.disabled) return;
  const triggerPick = (accept) => {
    closeSheet();
    if (!els.attachInput) return;
    els.attachInput.accept = accept || '';
    els.attachInput.value = '';
    els.attachInput.click();
  };

  openSheet({
    title: 'Attach File or Media',
    body: `<div class="sheet-body">
      <button type="button" class="option" data-pick="media"><span class="option-icon">${icon('image')}</span><span class="option-copy"><b>Photos &amp; Videos</b><small>Share images and video clips</small></span></button>
      <button type="button" class="option" data-pick="docs"><span class="option-icon">${icon('file')}</span><span class="option-copy"><b>Documents</b><small>PDF, Word, Excel, PowerPoint, TXT, Markdown</small></span></button>
      <button type="button" class="option" data-pick="zip"><span class="option-icon">${icon('archive')}</span><span class="option-copy"><b>ZIP Archives</b><small>Compressed project bundles &amp; packages</small></span></button>
      <button type="button" class="option" data-pick="source"><span class="option-icon">${icon('code')}</span><span class="option-copy"><b>Source Code File</b><small>.js, .ts, .py, .html, .css, .php, .java, .cpp, .json, .sql</small></span></button>
      <button type="button" class="option" data-pick="snippet"><span class="option-icon">${icon('code')}</span><span class="option-copy"><b>Write Code Snippet</b><small>Send syntax-highlighted code inline</small></span></button>
      <button type="button" class="option" data-pick="any"><span class="option-icon">${icon('paperclip')}</span><span class="option-copy"><b>Other Files</b><small>Any safe file up to 50MB</small></span></button>
    </div>`,
    onMount(sheet) {
      sheet.querySelector('[data-pick="media"]')?.addEventListener('click', () => triggerPick('image/*,video/*'));
      sheet.querySelector('[data-pick="docs"]')?.addEventListener('click', () => triggerPick('.pdf,.doc,.docx,.txt,.rtf,.odt,.xls,.xlsx,.csv,.ppt,.pptx,.md'));
      sheet.querySelector('[data-pick="zip"]')?.addEventListener('click', () => triggerPick('.zip,application/zip,application/x-zip-compressed'));
      sheet.querySelector('[data-pick="source"]')?.addEventListener('click', () => triggerPick('.js,.ts,.jsx,.tsx,.mjs,.cjs,.py,.html,.css,.scss,.php,.java,.cpp,.c,.h,.cs,.go,.rs,.rb,.json,.sql,.sh,.yaml,.yml,.xml'));
      sheet.querySelector('[data-pick="snippet"]')?.addEventListener('click', () => { closeSheet(); openCodeSnippetComposer(); });
      sheet.querySelector('[data-pick="any"]')?.addEventListener('click', () => triggerPick('*/*'));
    }
  });
}

async function onAttachSelected() {
  const file = els.attachInput.files?.[0];
  if (!file) return;
  const maxSize = 50 * 1024 * 1024;
  if (file.size > maxSize) { toast('File is too large (max 50MB)'); els.attachInput.value = ''; return; }
  try {
    const dataUrl = await fileToDataUrl(file);
    const ext = getFileExt(file.name);
    const type = file.type.startsWith('image/') ? 'image'
      : file.type.startsWith('video/') ? 'video'
      : file.type.startsWith('audio/') ? 'audio'
      : (ext === 'zip' || /zip/i.test(file.type)) ? 'zip'
      : 'file';
    attachment = { type, name: file.name, mime: file.type || 'application/octet-stream', dataUrl, size: file.size, duration: null };
    showAttachmentPreview();
    updateComposerActionState();
  } catch {
    toast('Could not read that file');
  }
}

function showAttachmentPreview() {
  if (!attachment) return;
  const { type, dataUrl, name, size, mime } = attachment;
  let thumb = '';
  if (type === 'image' || type === 'sticker') thumb = `<img src="${escapeHtml(dataUrl)}" alt="" style="width:48px;height:48px;object-fit:cover;border-radius:10px">`;
  else if (type === 'video') thumb = `<video src="${escapeHtml(dataUrl)}" muted style="width:48px;height:48px;object-fit:cover;border-radius:10px"></video>`;
  else if (type === 'audio') thumb = `<span class="option-icon">${icon('music')}</span>`;
  else thumb = `<span class="file-type-badge">${escapeHtml(fileCategoryBadge(name, mime))}</span>`;
  els.attachPreviewInner.innerHTML = `${thumb}<span class="name truncate">${escapeHtml(name)} · ${escapeHtml(humanSize(size))}</span>`;
  els.attachPreview.classList.remove('hidden');
  const bar = els.attachProgress?.querySelector('span');
  if (bar) bar.style.width = '0%';
}

async function sendCodeSnippetMessage({ codeSnippet, caption = '', viewOnce = false }) {
  const conv = state.activeConv;
  if (!conv || !codeSnippet?.code) return;
  const useViewOnce = Boolean(viewOnce || state.viewOnceComposer);
  state.viewOnceComposer = false;
  syncViewOnceUI();

  const currentReply = replyTo;
  clearReply();

  const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const temp = {
    id: tempId,
    conversation_id: conv.id,
    sender_id: state.me?.id,
    content: caption || null,
    media_type: 'code',
    code_snippet: codeSnippet,
    view_once: useViewOnce,
    view_once_kind: 'code',
    reply_to_id: currentReply?.id || null,
    created_at: new Date().toISOString(),
    display_name: state.me?.displayName,
    avatar_color: state.me?.avatarColor,
    is_verified: state.me?.isVerified,
    reactions: [],
    _status: 'sending',
    _content: caption || null,
    _codeSnippet: codeSnippet,
    _viewOnce: useViewOnce,
    _reply: currentReply
  };
  state.messages[conv.id] = state.messages[conv.id] || [];
  state.messages[conv.id].push(temp);
  renderMessages(true);
  deliverTemp(conv.id, temp).catch(() => {});
}

async function handleSend() {
  const conv = state.activeConv;
  if (!conv) return;
  if (conv.blocked_by_me || conv.blocked_me) return;
  if (els.input.disabled) return;
  const content = els.input.value.trim();
  if (!content && !attachment) return;

  const currentAttachment = attachment;
  const currentReply = replyTo;
  const useViewOnce = Boolean(state.viewOnceComposer);
  state.viewOnceComposer = false;
  syncViewOnceUI();

  const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const temp = {
    id: tempId,
    conversation_id: conv.id,
    sender_id: state.me?.id,
    content: content || null,
    media_type: currentAttachment?.type || null,
    media_url: currentAttachment?.dataUrl || null,
    media_data: currentAttachment?.dataUrl || null,
    media_mime: currentAttachment?.mime || null,
    media_name: currentAttachment?.name || null,
    file_name: currentAttachment?.name || null,
    file_size: currentAttachment?.size || null,
    media_duration: currentAttachment?.duration || null,
    waveform: currentAttachment?.waveform || null,
    view_once: useViewOnce,
    view_once_kind: currentAttachment?.type || 'text',
    reply_to_id: currentReply?.id || null,
    created_at: new Date().toISOString(),
    display_name: state.me?.displayName,
    avatar_color: state.me?.avatarColor,
    is_verified: state.me?.isVerified,
    reactions: [],
    _status: 'sending',
    _content: content,
    _attachment: currentAttachment,
    _viewOnce: useViewOnce,
    _reply: currentReply
  };
  state.messages[conv.id] = state.messages[conv.id] || [];
  state.messages[conv.id].push(temp);
  els.input.value = '';
  autoGrow();
  clearReply();
  clearAttachment();
  updateComposerActionState();
  renderMessages(true);
  stopTypingSignal();

  deliverTemp(conv.id, temp).catch((err) => {
    console.error('Message delivery error:', err);
  });
}

async function deliverTemp(convId, temp) {
  const list = state.messages[convId] || [];
  const update = () => {
    const i = list.findIndex((m) => m.id === temp.id);
    if (i > -1) {
      const atBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 160;
      renderMessages(false);
      if (atBottom) scrollToEnd();
    } else {
      renderMessages(false);
    }
  };

  let mediaData = null;
  if (temp._attachment) {
    try {
      if (temp._attachment.remoteUrl) {
        mediaData = {
          type: temp._attachment.type,
          url: temp._attachment.remoteUrl,
          mime: temp._attachment.mime,
          name: temp._attachment.name,
          size: temp._attachment.size,
          duration: temp._attachment.duration,
          waveform: temp._attachment.waveform
        };
      } else {
        const uploaded = await uploadAttachment(temp._attachment, (pct) => {
          const span = els.attachProgress?.querySelector('span');
          if (span) span.style.width = `${pct}%`;
        }, convId, Boolean(temp._viewOnce));
        mediaData = {
          type: temp._attachment.type,
          url: uploaded.url,
          mime: uploaded.mimeType || temp._attachment.mime,
          name: temp._attachment.name,
          size: uploaded.size || temp._attachment.size,
          duration: temp._attachment.duration,
          waveform: temp._attachment.waveform
        };
      }
    } catch (err) {
      temp._status = 'failed';
      update();
      toast(err.message || 'Upload failed - tap retry on the message');
      return;
    }
  }

  let ack = await socketSend({
    conversationId: convId,
    content: temp._content || null,
    media: mediaData,
    viewOnce: Boolean(temp._viewOnce),
    codeSnippet: temp._codeSnippet || null,
    fileName: temp._attachment?.name || null,
    fileSize: mediaData?.size || temp._attachment?.size || null,
    replyToId: temp._reply?.id || null,
    clientMessageId: temp.id
  });

  if (!ack || ack.error) {
    try {
      const fallback = await api.sendMessage(convId, {
        clientMessageId: temp.id,
        content: temp._content || null,
        media: mediaData,
        mediaUrl: mediaData?.url || null,
        mediaMime: mediaData?.mime || null,
        mediaType: mediaData?.type || (temp._codeSnippet ? 'code' : null),
        mediaDuration: mediaData?.duration || null,
        fileName: temp._attachment?.name || null,
        fileSize: mediaData?.size || temp._attachment?.size || null,
        codeSnippet: temp._codeSnippet || null,
        viewOnce: Boolean(temp._viewOnce),
        waveform: mediaData?.waveform || null,
        replyToId: temp._reply?.id || null
      });
      ack = { ok: true, message: fallback.message, assistantMessage: fallback.assistantMessage };
    } catch (err) {
      if (err?.message && !temp._errorToastShown) {
        temp._errorToastShown = true;
        toast(err.message);
      }
    }
  }

  const i = list.findIndex((m) => m.id === temp.id);
  if (i > -1) list.splice(i, 1);

  if (ack && ack.ok && ack.message) {
    const real = { ...ack.message, _status: 'sent' };
    const exists = list.findIndex((m) => m.id === real.id);
    if (exists > -1) list[exists] = { ...list[exists], ...real };
    else list.push(real);
    if (ack.assistantMessage && !list.some((m) => m.id === ack.assistantMessage.id)) {
      list.push({ ...ack.assistantMessage, _status: 'sent' });
    }
    if (/^\.(block|unblock)\b/i.test(String(temp._content || '').trim())) {
      try {
        const refreshed = await api.conversations();
        const conv = state.activeConv;
        const latest = (refreshed.conversations || []).find((item) => item.id === convId);
        if (latest && conv?.id === convId) {
          Object.assign(conv, latest);
          updateBlockedChatState(conv);
        }
        state.conversations = refreshed.conversations || state.conversations;
        emit('conversations:changed');
      } catch { /* ignore */ }
    }
  } else {
    temp._status = 'failed';
    const failedList = state.messages[convId];
    if (!failedList.find((m) => m.id === temp.id)) failedList.push(temp);
    update();
    return;
  }
  update();
}

function uploadAttachment(att, onProgress, convId, viewOnce = false) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', (typeof apiBase === 'function' ? apiBase() : '/api') + '/storage/upload');
    xhr.setRequestHeader('Content-Type', 'application/json');
    if (state.token) xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const result = JSON.parse(xhr.responseText);
          if (!result?.url) return reject(new Error('Upload completed without a usable file URL'));
          resolve(result);
        } catch { reject(new Error('Upload returned an invalid response')); }
      } else {
        let message = 'Upload failed';
        try { message = JSON.parse(xhr.responseText)?.error || message; } catch { /* fallback */ }
        reject(new Error(message));
      }
    };
    xhr.onerror = () => reject(new Error('Upload failed'));
    xhr.send(JSON.stringify({
      data: att.dataUrl,
      mimeType: att.mime,
      filename: att.name,
      visibility: viewOnce ? 'view_once' : 'public',
      viewOnce: Boolean(viewOnce),
      conversationId: convId || null
    }));
  });
}

async function retryMessage(messageId) {
  const conv = state.activeConv;
  if (!conv) return;
  const list = state.messages[conv.id] || [];
  const msg = list.find((m) => m.id === messageId);
  if (!msg) return;
  const i = list.indexOf(msg);
  if (i > -1) list.splice(i, 1);
  msg.id = `temp_${Date.now()}_retry`;
  msg._status = 'sending';
  list.push(msg);
  msg._content = msg.content;
  msg._codeSnippet = msg.code_snippet || null;
  msg._viewOnce = Boolean(msg.view_once);
  msg._attachment = msg.media_data ? { type: msg.media_type, dataUrl: msg.media_data, mime: msg.media_mime, name: msg.media_name || msg.file_name, size: msg.file_size, duration: msg.media_duration, waveform: msg.waveform } : null;
  msg._reply = null;
  renderMessages(true);
  await deliverTemp(conv.id, msg);
}

// ---------------- file download with progress ----------------
async function downloadFileWithProgress(btn, rawUrl, filename) {
  const card = btn.closest('.media-file-card');
  const progWrap = card?.querySelector('.file-dl-progress');
  const progBar = progWrap?.querySelector('span');
  const progTxt = progWrap?.querySelector('small');

  try {
    btn.disabled = true;
    if (progWrap) progWrap.classList.remove('hidden');
    if (progBar) progBar.style.width = '8%';
    if (progTxt) progTxt.textContent = 'Starting download...';

    const sep = rawUrl.includes('?') ? '&' : '?';
    const dlUrl = `${rawUrl}${sep}download=1`;
    const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
    const res = await fetch(dlUrl, { headers });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);

    const total = Number(res.headers.get('Content-Length') || 0);
    let loaded = 0;
    const chunks = [];
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.length;
          if (total > 0) {
            const pct = Math.min(100, Math.round((loaded / total) * 100));
            if (progBar) progBar.style.width = `${pct}%`;
            if (progTxt) progTxt.textContent = `${pct}% · ${humanSize(loaded)} / ${humanSize(total)}`;
          } else {
            if (progBar) progBar.style.width = '65%';
            if (progTxt) progTxt.textContent = `${humanSize(loaded)} downloaded`;
          }
        }
      }
    } else {
      const buf = await res.arrayBuffer();
      chunks.push(new Uint8Array(buf));
    }

    if (progBar) progBar.style.width = '100%';
    if (progTxt) progTxt.textContent = 'Complete';

    const blob = new Blob(chunks, { type: res.headers.get('Content-Type') || 'application/octet-stream' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
      progWrap?.classList.add('hidden');
    }, 1500);
  } catch (err) {
    toast(err.message || 'Could not download file');
    progWrap?.classList.add('hidden');
  } finally {
    btn.disabled = false;
  }
}

// ---------------- View Once Viewer ----------------
async function openViewOnceMessage(msg) {
  const conv = state.activeConv;
  if (!conv || !msg) return;
  try {
    const res = await api.consumeViewOnce(conv.id, msg.id);
    const revealed = res.revealed;
    msg.view_once_consumed = true;
    msg.content = null;
    msg.media_url = null;
    msg.media_data = null;
    msg.code_snippet = null;
    if (res.allConsumed) {
      msg.view_once_expired = true;
      msg.view_once_expired_global = true;
    }
    renderMessages(false);

    showViewOnceViewerModal(revealed);
  } catch (err) {
    msg.view_once_consumed = true;
    msg.view_once_expired = true;
    renderMessages(false);
    toast(err.message || 'This message has expired');
  }
}

function showViewOnceViewerModal(revealed) {
  const viewer = $('#viewer');
  if (!viewer || !revealed) return;
  const kind = revealed.view_once_kind || revealed.media_type || (revealed.code_snippet ? 'code' : 'text');
  const url = revealed.view_once_url ? mediaSrc(revealed.view_once_url) : '';

  let contentHtml = '';
  if (kind === 'image' && url) {
    contentHtml = `<img src="${escapeHtml(url)}" alt="View Once photo" draggable="false" style="max-width:100%;max-height:70vh;border-radius:12px;user-select:none">`;
  } else if (kind === 'video' && url) {
    contentHtml = `<video src="${escapeHtml(url)}" controls autoplay playsinline controlsList="nodownload" disablePictureInPicture style="max-width:100%;max-height:70vh;border-radius:12px;background:#000"></video>`;
  } else if ((kind === 'audio' || kind === 'voice') && url) {
    contentHtml = `<div class="view-once-audio-box">
      <div style="font-size:15px;font-weight:700;margin-bottom:12px">View Once ${kind === 'voice' ? 'Voice Note' : 'Audio'}</div>
      <audio src="${escapeHtml(url)}" controls autoplay controlsList="nodownload" style="width:100%"></audio>
    </div>`;
  } else if (kind === 'code' && revealed.code_snippet) {
    const snip = revealed.code_snippet;
    contentHtml = `<div class="code-card" style="width:min(92vw,720px);text-align:left">
      <div class="code-card-head">
        <div class="code-card-meta">
          <span class="code-lang-pill">${escapeHtml(snip.language || 'code')}</span>
          <span class="code-filename">${escapeHtml(snip.filename || 'snippet')}</span>
        </div>
        <span class="muted" style="font-size:11.5px">View Once</span>
      </div>
      <pre class="code-card-pre"><code>${highlightCode(snip.code || '', snip.language || 'javascript')}</code></pre>
    </div>`;
  } else if ((kind === 'file' || kind === 'zip') && url) {
    contentHtml = `<div class="view-once-file-box">
      <span class="file-type-badge">${escapeHtml(fileCategoryBadge(revealed.file_name || 'file', revealed.media_mime))}</span>
      <div style="font-size:16px;font-weight:700">${escapeHtml(revealed.file_name || 'Attachment')}</div>
      ${revealed.file_size ? `<div class="muted">${escapeHtml(humanSize(Number(revealed.file_size)))}</div>` : ''}
      <div class="muted" style="font-size:12.5px;max-width:300px">Temporary single-view inspection. Download and forwarding are disabled for View Once files.</div>
      ${revealed.content ? `<div style="margin-top:8px">${linkify(revealed.content)}</div>` : ''}
    </div>`;
  } else {
    contentHtml = `<div class="view-once-text-box">
      <div style="font-size:17px;line-height:1.55;word-break:break-word">${linkify(revealed.content || '')}</div>
    </div>`;
  }

  viewer.hidden = false;
  viewer.innerHTML = `
    <div class="view-once-viewer-top">
      ${icon('view-once')}
      <span><b>View Once</b> · Once you close this, it will be marked opened. Screenshot prevention cannot be guaranteed on every device.</span>
    </div>
    <div class="viewer-stage view-once-viewer-stage">${contentHtml}</div>
    <div class="viewer-foot">
      <button type="button" class="btn btn-primary btn-block" id="vo-viewer-close">Close &amp; Expire</button>
    </div>
  `;

  const closeViewer = () => {
    viewer.querySelectorAll('video, audio').forEach((m) => {
      try { m.pause(); m.src = ''; } catch {}
    });
    viewer.hidden = true;
    viewer.innerHTML = '';
  };

  viewer.querySelector('#vo-viewer-close')?.addEventListener('click', closeViewer);
}

// ---------------- message actions ----------------
function onMessagesClick(event) {
  // Desktop 3-dot message menu trigger
  const menuBtn = event.target.closest('[data-msg-menu]');
  if (menuBtn) {
    event.stopPropagation();
    const id = menuBtn.getAttribute('data-msg-menu');
    const msg = (state.messages[state.activeConv?.id] || []).find((m) => String(m.id) === String(id));
    if (msg) openMessageActions(msg);
    return;
  }

  // Reply quote jump
  const replyJump = event.target.closest('[data-reply-jump]');
  if (replyJump) {
    event.stopPropagation();
    scrollToMessageDeep(replyJump.getAttribute('data-reply-jump'));
    return;
  }

  // View once tap-to-open
  const voBtn = event.target.closest('[data-vo-open]');
  if (voBtn) {
    event.stopPropagation();
    const id = voBtn.getAttribute('data-vo-open');
    const msg = (state.messages[state.activeConv?.id] || []).find((m) => String(m.id) === String(id));
    if (msg) openViewOnceMessage(msg);
    return;
  }

  // File download with live progress
  const dlBtn = event.target.closest('[data-file-download]');
  if (dlBtn) {
    event.stopPropagation();
    const url = dlBtn.getAttribute('data-file-url');
    const fname = dlBtn.getAttribute('data-file-name');
    if (url) downloadFileWithProgress(dlBtn, url, fname);
    return;
  }

  // Ignore clicks on code action buttons or links (let codeHighlight / browser handle them)
  if (event.target.closest('[data-code-copy], [data-code-download], [data-code-expand], a.msg-link')) {
    return;
  }

  // Voice note play/pause control
  const voicePlay = event.target.closest('[data-action="voice-play"]');
  if (voicePlay) {
    event.stopPropagation();
    const bubble = voicePlay.closest('.voice-bubble');
    if (bubble) {
      const msgId = bubble.getAttribute('data-voice-msg');
      const url = bubble.getAttribute('data-voice-url');
      const dur = Number(bubble.getAttribute('data-voice-duration')) || 0;
      VoiceAudioManager.play(msgId, url, dur);
    }
    return;
  }

  // Voice note scrubber seek control
  const voiceSeek = event.target.closest('[data-action="voice-seek"]');
  if (voiceSeek) {
    event.stopPropagation();
    const bubble = voiceSeek.closest('.voice-bubble');
    if (bubble) {
      const msgId = bubble.getAttribute('data-voice-msg');
      const url = bubble.getAttribute('data-voice-url');
      const dur = Number(bubble.getAttribute('data-voice-duration')) || 0;
      const rect = voiceSeek.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / (rect.width || 1)));
      VoiceAudioManager.seek(msgId, url, dur, fraction);
    }
    return;
  }

  // Voice note speed toggle
  const voiceSpeed = event.target.closest('[data-action="voice-speed"]');
  if (voiceSpeed) {
    event.stopPropagation();
    VoiceAudioManager.toggleSpeed();
    return;
  }

  const media = event.target.closest('[data-open-media]');
  if (media) {
    openLightbox(media.getAttribute('data-open-media'));
    return;
  }

  const textNode = event.target.closest('.message .text');
  if (textNode && event.type === 'contextmenu') {
    event.preventDefault();
    const text = textNode.textContent || '';
    if (text && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('Copied', 'success')).catch(() => {});
    }
    return;
  }
  const quickReact = event.target.closest('[data-quick-react]');
  if (quickReact) {
    event.stopPropagation();
    const id = quickReact.getAttribute('data-quick-react');
    const msg = (state.messages[state.activeConv?.id] || []).find((m) => String(m.id) === String(id));
    if (msg) openMessageActions(msg);
    return;
  }
  const reaction = event.target.closest('[data-react]');
  if (reaction) {
    event.stopPropagation();
    toggleReaction(reaction.getAttribute('data-react-msg'), reaction.getAttribute('data-react'));
    return;
  }
  const retry = event.target.closest('[data-retry]');
  if (retry) {
    retryMessage(retry.getAttribute('data-retry'));
    return;
  }
  const bubble = event.target.closest('[data-bubble]');
  if (bubble) {
    const id = bubble.getAttribute('data-bubble');
    const msg = (state.messages[state.activeConv?.id] || []).find((m) => String(m.id) === String(id));
    if (msg) openMessageActions(msg);
  }
}

function openLightbox(url) {
  const viewer = $('#viewer');
  viewer.hidden = false;
  viewer.innerHTML = `<div class="viewer-stage"><img src="${escapeHtml(url)}" alt=""></div>
    <div class="viewer-foot"><button class="btn btn-ghost btn-block" id="lightbox-close">Close</button></div>`;
  viewer.querySelector('#lightbox-close').addEventListener('click', () => { viewer.hidden = true; viewer.innerHTML = ''; });
}

function openMessageActions(msg) {
  const conv = state.activeConv;
  if (!conv) return;
  const own = String(msg.sender_id) === String(state.me?.id);
  const deleted = msg.deleted_for_everyone;
  const isViewOnce = Boolean(msg.view_once);
  const canPin = canPinInConversation(conv);

  const reactionRow = QUICK_REACTIONS.map((emoji) =>
    `<button class="icon-btn" data-quick="${escapeHtml(emoji)}" aria-label="React ${escapeHtml(emoji)}" style="font-size:22px">${escapeHtml(emoji)}</button>`
  ).join('') + `<button class="icon-btn" data-more-emoji="${escapeHtml(msg.id)}" aria-label="More emoji reactions" title="More reactions" style="font-size:18px">➕</button>`;

  const options = [];
  if (!deleted) {
    options.push(`<button class="option" data-act="react">${icon('smile')}<span class="option-copy">Add reaction...</span></button>`);
    options.push(`<button class="option" data-act="reply">${icon('reply')}<span class="option-copy">Reply</span></button>`);
    if (!isViewOnce) {
      options.push(`<button class="option" data-act="forward">${icon('forward')}<span class="option-copy">Forward</span></button>`);
    }
    if (!isViewOnce && msg.content) {
      options.push(`<button class="option" data-act="copy">${icon('copy')}<span class="option-copy">Copy text</span></button>`);
    }
    if (!isViewOnce) {
      options.push(`<button class="option" data-act="save">${icon('bookmark')}<span class="option-copy">${msg.saved_by_me ? 'Remove from saved' : 'Save message'}</span></button>`);
    }
    if (canPin) {
      options.push(`<button class="option" data-act="pin">${icon('pin')}<span class="option-copy">${msg.pinned_at ? 'Unpin message' : 'Pin message'}</span></button>`);
    }
    options.push(`<button class="option" data-act="remind">${icon('clock')}<span class="option-copy">Remind me about this</span></button>`);
    if (own && !isViewOnce && msg.content !== null) {
      options.push(`<button class="option" data-act="edit">${icon('edit')}<span class="option-copy">Edit message</span></button>`);
    }
    if (!own) {
      options.push(`<button class="option danger" data-act="report">${icon('flag')}<span class="option-copy">Report message</span></button>`);
    }
    options.push(`<button class="option danger" data-act="delete">${icon('trash')}<span class="option-copy">Delete</span></button>`);
  }

  openSheet({
    title: 'Message',
    body: `${!deleted ? `<div class="sheet-pad" style="flex-direction:row;justify-content:space-between">${reactionRow}</div>` : ''}
      <div class="sheet-body">${options.join('')}</div>`,
    onMount(sheet) {
      sheet.querySelectorAll('[data-quick]').forEach((btn) => btn.addEventListener('click', async () => {
        closeSheet();
        await toggleReaction(msg.id, btn.dataset.quick);
      }));
      sheet.querySelector('[data-more-emoji]')?.addEventListener('click', async () => {
        closeSheet();
        const emoji = await promptSheet({
          title: 'React with emoji',
          label: 'Type any emoji (e.g. 👍, ❤️, 🔥, 🎉, 💯)',
          value: '✨',
          confirmText: 'React'
        });
        if (emoji && emoji.trim()) await toggleReaction(msg.id, emoji.trim());
      });
      sheet.querySelectorAll('[data-act]').forEach((btn) => btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        closeSheet();
        if (act === 'react') {
          const emoji = await promptSheet({
            title: 'React with emoji',
            label: 'Type any emoji (e.g. 👍, ❤️, 🔥, 🎉, 💯)',
            value: '✨',
            confirmText: 'React'
          });
          if (emoji && emoji.trim()) await toggleReaction(msg.id, emoji.trim());
        } else if (act === 'reply') startReply(msg);
        else if (act === 'forward') openForwardSheet(msg, conv);
        else if (act === 'copy') {
          try { await navigator.clipboard.writeText(msg.content || ''); toast('Copied', 'success'); } catch { toast('Copy failed'); }
        } else if (act === 'save') await toggleSave(msg);
        else if (act === 'pin') await togglePin(msg);
        else if (act === 'remind') openReminderSheet(conv, msg);
        else if (act === 'edit') await editMessage(msg);
        else if (act === 'report') openReportMessageSheet(msg, conv);
        else if (act === 'delete') await deleteMessage(msg);
      }));
    }
  });
}

function openForwardSheet(msg, sourceConv) {
  if (msg.view_once) {
    toast('View Once messages cannot be forwarded');
    return;
  }
  const targets = (state.conversations || []).filter((c) => {
    if (c.type === 'channel') {
      const r = c.role || c.members?.[state.me?.id]?.role;
      return ['owner', 'admin'].includes(r);
    }
    return !c.blocked_by_me && !c.blocked_me;
  });

  openSheet({
    title: 'Forward Message',
    body: `
      <div class="sheet-pad stack" style="gap:10px">
        <div class="muted" style="font-size:12.5px">Select one or more contacts or groups to forward this message to:</div>
        <div class="stack" style="gap:6px;max-height:300px;overflow:auto">
          ${targets.map((c) => `
            <label class="option" style="padding:8px 10px;border:1px solid var(--line);border-radius:10px">
              <input type="checkbox" class="fwd-target-pick" value="${escapeHtml(c.id)}">
              <span>${avatar(conversationAvatarUser(c), { size: 'sm' })}</span>
              <span class="option-copy"><b>${escapeHtml(conversationTitle(c))}</b><small>${escapeHtml(c.type === 'dm' ? 'Direct message' : c.type)}</small></span>
            </label>
          `).join('') || '<div class="muted">No available conversations</div>'}
        </div>
      </div>
    `,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button type="button" class="btn btn-ghost grow" id="fwd-cancel">Cancel</button>
      <button type="button" class="btn btn-primary grow" id="fwd-send">${icon('forward')} Forward</button>
    </div>`,
    onMount(sheet) {
      sheet.querySelector('#fwd-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#fwd-send')?.addEventListener('click', async (e) => {
        const ids = Array.from(sheet.querySelectorAll('.fwd-target-pick:checked')).map((el) => el.value);
        if (!ids.length) {
          toast('Select at least one chat');
          return;
        }
        const btn = e.currentTarget;
        setBusy(btn, true, 'Forwarding...');
        try {
          const res = await api.forwardMessage(sourceConv.id, msg.id, ids);
          closeSheet();
          toast(`Forwarded to ${res.count || ids.length} chat${ids.length === 1 ? '' : 's'}`, 'success');
          emit('data:refresh-conversations');
        } catch (err) {
          toast(err.message || 'Could not forward message');
          setBusy(btn, false);
        }
      });
    }
  });
}

function startReply(msg) {
  replyTo = msg;
  const who = msg.sender_id === state.me?.id ? 'You' : (msg.display_name || 'User');
  els.replyName.textContent = who;
  els.replyText.textContent = msg.view_once
    ? '👁️ View once message'
    : (msg.content || (msg.code_snippet ? `💻 ${msg.code_snippet.filename || 'Code'}` : (msg.file_name || (msg.media_type ? 'Attachment' : ''))));
  els.replyPreview.classList.remove('hidden');
  els.input.focus();
}

async function toggleReaction(messageId, reaction) {
  const conv = state.activeConv;
  if (!conv || !messageId || !reaction) return;
  const list = state.messages[conv.id] || [];
  let msg = list.find((m) => String(m.id) === String(messageId) || String(m.clientMessageId) === String(messageId));
  if (!msg) return;

  if (String(msg.id).startsWith('temp_')) {
    await new Promise((r) => setTimeout(r, 500));
    const refreshed = list.find((m) => String(m.clientMessageId) === String(messageId) || (!String(m.id).startsWith('temp_') && m.content === msg.content));
    if (refreshed && !String(refreshed.id).startsWith('temp_')) {
      msg = refreshed;
    } else {
      toast('Sending message, please react in a moment');
      return;
    }
  }

  const targetId = msg.id;
  const previousReactions = Array.isArray(msg.reactions) ? [...msg.reactions] : [];
  const reactions = [...previousReactions];
  const myId = String(state.me?.id || '');
  const idx = reactions.findIndex((r) => String(r.user_id) === myId && r.reaction === reaction);
  if (idx > -1) reactions.splice(idx, 1);
  else reactions.push({ user_id: myId, reaction });
  msg.reactions = reactions;
  renderMessages(false);
  try {
    const res = await api.react(conv.id, targetId, reaction);
    if (Array.isArray(res.entries)) msg.reactions = res.entries;
    renderMessages(false);
  } catch (err) {
    msg.reactions = previousReactions;
    renderMessages(false);
    toast(err.message || 'Reaction failed');
  }
}

async function toggleSave(msg) {
  const conv = state.activeConv;
  try {
    const res = await api.saveMessage(conv.id, msg.id);
    msg.saved_by_me = res.saved;
    toast(res.saved ? 'Saved' : 'Removed from saved', 'success');
  } catch (err) { toast(err.message || 'Could not save'); }
}

async function togglePin(msg) {
  const conv = state.activeConv;
  try {
    const res = await api.pinMessage(conv.id, msg.id);
    msg.pinned_at = res.pinned ? (res.pinned_at || new Date().toISOString()) : null;
    msg.pinned_by = res.pinned ? (res.pinned_by || state.me?.id) : null;
    renderMessages(false);
    toast(res.pinned ? 'Pinned' : 'Unpinned', 'success');
  } catch (err) { toast(err.message || 'Could not update pin'); }
}

async function editMessage(msg) {
  if (msg.view_once) {
    toast('View Once messages cannot be edited');
    return;
  }
  const conv = state.activeConv;
  const next = await promptSheet({ title: 'Edit message', label: 'Message', value: msg.content || '', confirmText: 'Save', multiline: true });
  if (next === null || next === msg.content) return;
  if (!next) { toast('Message cannot be empty'); return; }
  try {
    const res = await api.editMessage(conv.id, msg.id, next);
    msg.content = res.message?.content ?? next;
    msg.edited_at = res.message?.edited_at || new Date().toISOString();
    renderMessages(false);
  } catch (err) { toast(err.message || 'Could not edit'); }
}

async function deleteMessage(msg) {
  const conv = state.activeConv;
  const own = msg.sender_id === state.me?.id;
  const everyone = own ? await confirmSheet({ title: 'Delete message', message: 'Delete for everyone in this conversation?', confirmText: 'Delete for everyone', danger: true }) : false;
  const scope = everyone ? 'everyone' : 'me';
  if (!own && !(await confirmSheet({ title: 'Delete message', message: 'Remove this message for you?', confirmText: 'Delete', danger: true }))) return;
  try {
    await api.deleteMessage(conv.id, msg.id, scope);
    const list = state.messages[conv.id] || [];
    if (scope === 'everyone') {
      msg.deleted_for_everyone = true;
      msg.content = null;
      msg.media_url = null;
      msg.media_data = null;
      msg.code_snippet = null;
    } else {
      const i = list.indexOf(msg);
      if (i > -1) list.splice(i, 1);
    }
    renderMessages(false);
  } catch (err) { toast(err.message || 'Could not delete'); }
}

// ---------------- reminders ----------------
function openReminderSheet(conv, msg = null) {
  if (!conv) return;
  const toLocalValue = (dt) => {
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  };
  const defaultDt = new Date(Date.now() + 30 * 60 * 1000);
  const msgHint = msg ? (msg.content || msg.file_name || 'Message') : conversationTitle(conv);

  openSheet({
    title: 'Remind Me Later',
    body: `
      <div class="sheet-pad stack" style="gap:12px">
        <div class="muted" style="font-size:12.5px">Get an unread reminder notification for <b>${escapeHtml(conversationTitle(conv))}</b>.</div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button type="button" class="chip" data-preset="30m">In 30 mins</button>
          <button type="button" class="chip" data-preset="1h">In 1 hour</button>
          <button type="button" class="chip" data-preset="tomorrow">Tomorrow 9:00 AM</button>
        </div>
        <label class="field">
          <span class="field-label">Custom Date &amp; Time</span>
          <input type="datetime-local" class="input" id="rem-dt" value="${escapeHtml(toLocalValue(defaultDt))}">
        </label>
        <label class="field">
          <span class="field-label">Reminder Note (optional)</span>
          <input class="input" id="rem-note" maxlength="200" value="${escapeHtml(String(msgHint).slice(0, 100))}" placeholder="Reply back about...">
        </label>
      </div>
    `,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button type="button" class="btn btn-ghost grow" id="rem-cancel">Cancel</button>
      <button type="button" class="btn btn-primary grow" id="rem-save">${icon('clock')} Set Reminder</button>
    </div>`,
    onMount(sheet) {
      const dtInput = sheet.querySelector('#rem-dt');
      const saveReminder = async (isoString) => {
        const note = sheet.querySelector('#rem-note')?.value.trim() || '';
        const btn = sheet.querySelector('#rem-save');
        setBusy(btn, true, 'Saving...');
        try {
          await api.createReminder(conv.id, isoString, note, msg?.id || null);
          closeSheet();
          toast('Reminder scheduled', 'success');
        } catch (err) {
          toast(err.message || 'Could not schedule reminder');
          setBusy(btn, false);
        }
      };

      sheet.querySelectorAll('[data-preset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const p = btn.dataset.preset;
          let target;
          if (p === '30m') target = new Date(Date.now() + 30 * 60 * 1000);
          else if (p === '1h') target = new Date(Date.now() + 60 * 60 * 1000);
          else {
            target = new Date();
            target.setDate(target.getDate() + 1);
            target.setHours(9, 0, 0, 0);
          }
          if (dtInput) dtInput.value = toLocalValue(target);
          sheet.querySelectorAll('[data-preset]').forEach((c) => c.classList.toggle('active', c === btn));
        });
      });

      sheet.querySelector('#rem-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#rem-save')?.addEventListener('click', () => {
        const val = dtInput?.value;
        const ts = val ? new Date(val).getTime() : NaN;
        if (!Number.isFinite(ts) || ts <= Date.now() - 30000) {
          toast('Pick a valid future date and time');
          return;
        }
        saveReminder(new Date(ts).toISOString());
      });
    }
  });
}

// ---------------- search ----------------
function toggleSearch(force) {
  const open = force === undefined ? !state.searchOpen : force;
  state.searchOpen = open;
  els.searchBar?.classList.toggle('hidden', !open);
  if (open) {
    searchFilter = 'all';
    els.searchFilters?.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c.dataset.searchFilter === 'all'));
    els.searchInput?.focus();
  } else if (els.searchInput) {
    els.searchInput.value = '';
  }
}

async function runChatSearch() {
  const conv = state.activeConv;
  if (!conv) return;
  const q = els.searchInput?.value.trim() || '';
  if (!q && searchFilter === 'all') {
    toast('Enter a search term or pick a filter');
    return;
  }
  const seq = ++searchSeq;
  try {
    const res = await api.searchMessages(conv.id, q, searchFilter);
    if (seq !== searchSeq) return;
    const messages = res.messages || [];
    const filterTitle = searchFilter === 'all' ? `"${q}"` : `${searchFilter}${q ? ` · "${q}"` : ''}`;
    openSheet({
      title: `Search: ${escapeHtml(filterTitle)}`,
      body: messages.length
        ? `<div class="sheet-body">${messages.map((m) => {
            const preview = m.content || m.file_name || m.code_snippet?.filename || (m.media_type ? `[${m.media_type}]` : 'Message');
            return `<button class="option" data-goto="${escapeHtml(m.id)}">
              <span class="option-copy"><b>${escapeHtml(m.display_name || 'User')} ${verifyBadge(m.is_verified)}</b><small class="truncate">${escapeHtml(preview)}</small></span>
              <span class="muted" style="font-size:12px">${escapeHtml(formatTime(m.created_at))}</span>
            </button>`;
          }).join('')}</div>`
        : emptyState({ iconName: 'search', title: 'No matches', subtitle: 'Try another keyword or filter.' }),
      onMount(sheet) {
        sheet.querySelectorAll('[data-goto]').forEach((btn) => btn.addEventListener('click', () => {
          closeSheet();
          toggleSearch(false);
          scrollToMessageDeep(btn.dataset.goto);
        }));
      }
    });
  } catch (err) {
    toast(err.message || 'Search failed');
  }
}

// ---------------- voice notes ----------------
function resetComposerToMain() {
  if (els.composerMain) els.composerMain.classList.remove('hidden');
  if (els.voiceRecBar) els.voiceRecBar.classList.add('hidden');
  if (els.voicePrevBar) els.voicePrevBar.classList.add('hidden');
  if (els.composer) els.composer.classList.remove('recording');
  if (els.voiceRecDot) els.voiceRecDot.style.removeProperty('--voice-level');
}

async function startVoiceRecording() {
  if (recording) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('Voice recording is not supported on this device/browser');
    return;
  }

  VoiceAudioManager.stop();
  stopPreviewAudio();

  // Synchronously unlock AudioContext inside the tap gesture before awaiting getUserMedia
  cleanupAudioAnalyser();
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (AudioContextClass) {
    try {
      recAudioCtx = new AudioContextClass();
      if (recAudioCtx.state === 'suspended') recAudioCtx.resume().catch(() => {});
    } catch {
      recAudioCtx = null;
    }
  }

  try {
    recStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
  } catch (err) {
    cleanupAudioAnalyser();
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      toast('Microphone permission denied. Enable microphone access in settings.');
    } else {
      toast('Could not access microphone: ' + (err.message || 'Unknown error'));
    }
    return;
  }

  let selectedMime = '';
  const supportedMimes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/aac'];
  for (const m of supportedMimes) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) { selectedMime = m; break; }
  }

  try {
    mediaRecorder = new MediaRecorder(recStream, selectedMime ? { mimeType: selectedMime } : {});
  } catch {
    try { mediaRecorder = new MediaRecorder(recStream); } catch {
      toast('Voice recording initialization failed');
      recStream.getTracks().forEach((t) => t.stop());
      cleanupAudioAnalyser();
      return;
    }
  }

  recChunks = [];
  recAmplitudes = [];
  recLiveBars = new Array(32).fill(0.12);
  lastWaveShift = 0;
  lastAmpSample = 0;
  recordedBlob = null;
  recordedDuration = 0;
  recordingStopAction = 'preview';

  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) recChunks.push(e.data);
  };

  mediaRecorder.onstop = async () => {
    if (recStream) { recStream.getTracks().forEach((t) => t.stop()); recStream = null; }
    cleanupAudioAnalyser();

    if (recordingStopAction === 'cancel') {
      recChunks = []; recAmplitudes = []; recLiveBars = []; recordedBlob = null; recordedDuration = 0;
      resetComposerToMain();
      toast('Recording cancelled');
      return;
    }

    const duration = Math.max(1, Math.round((Date.now() - recStartTime) / 1000));
    recordedDuration = duration;
    const finalMime = mediaRecorder.mimeType || selectedMime || 'audio/webm';
    recordedBlob = new Blob(recChunks, { type: finalMime });

    if (recordingStopAction === 'send') {
      executeSendVoiceNote(recordedBlob, recordedDuration, recAmplitudes);
    } else {
      showVoicePreviewBar(recordedBlob, recordedDuration);
    }
  };

  recStartTime = Date.now();
  recording = true;
  mediaRecorder.start(100);

  // Reveal recording UI before measuring/drawing the waveform canvas
  if (els.composerMain) els.composerMain.classList.add('hidden');
  if (els.voiceRecBar) els.voiceRecBar.classList.remove('hidden');
  if (els.voicePrevBar) els.voicePrevBar.classList.add('hidden');
  if (els.composer) els.composer.classList.add('recording');
  if (els.voiceRecTimer) els.voiceRecTimer.textContent = '0:00';

  setupLiveWaveformAnalyser(recStream);
  clearInterval(recTimerId);
  recTimerId = setInterval(() => {
    if (!recording) return;
    const elapsed = Math.floor((Date.now() - recStartTime) / 1000);
    if (els.voiceRecTimer) els.voiceRecTimer.textContent = formatDuration(elapsed);
  }, 200);
}

function setupLiveWaveformAnalyser(stream) {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!recAudioCtx && AudioContextClass) {
      recAudioCtx = new AudioContextClass();
    }
    if (recAudioCtx) {
      if (recAudioCtx.state === 'suspended') recAudioCtx.resume().catch(() => {});
      const source = recAudioCtx.createMediaStreamSource(stream);
      recAnalyser = recAudioCtx.createAnalyser();
      recAnalyser.fftSize = 256;
      recAnalyser.smoothingTimeConstant = 0.45;
      source.connect(recAnalyser);
      recTimeData = new Uint8Array(recAnalyser.fftSize);
      recFreqData = new Uint8Array(recAnalyser.frequencyBinCount);
    }
  } catch {
    recAnalyser = null;
    recTimeData = null;
    recFreqData = null;
  }
  drawLiveWaveform();
}

function cleanupAudioAnalyser() {
  if (recAnimId) { cancelAnimationFrame(recAnimId); recAnimId = null; }
  clearInterval(recTimerId); recTimerId = null;
  if (recAudioCtx) { try { recAudioCtx.close(); } catch {} recAudioCtx = null; }
  recAnalyser = null;
  recTimeData = null;
  recFreqData = null;
  if (els.voiceRecDot) els.voiceRecDot.style.removeProperty('--voice-level');
}

function drawLiveWaveform() {
  if (!recording || !els.voiceRecCanvas) return;
  const canvas = els.voiceRecCanvas;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const now = performance.now();
  if (recAudioCtx && recAudioCtx.state === 'suspended') {
    recAudioCtx.resume().catch(() => {});
  }

  let liveLevel = 0.12;
  if (recAnalyser && recTimeData && recFreqData) {
    recAnalyser.getByteTimeDomainData(recTimeData);
    recAnalyser.getByteFrequencyData(recFreqData);

    let sqSum = 0;
    for (let i = 0; i < recTimeData.length; i++) {
      const norm = (recTimeData[i] - 128) / 128;
      sqSum += norm * norm;
    }
    const rms = Math.sqrt(sqSum / (recTimeData.length || 1));
    const rmsBoost = Math.min(1, rms * 4.2);

    // Speech energy sits mainly in the lower frequency bins (1..24)
    let bandSum = 0;
    let bandPeak = 0;
    const bandEnd = Math.min(recFreqData.length, 28);
    for (let i = 1; i < bandEnd; i++) {
      const v = recFreqData[i];
      bandSum += v;
      if (v > bandPeak) bandPeak = v;
    }
    const bandAvg = bandSum / Math.max(1, bandEnd - 1);
    const freqBoost = Math.min(1, ((bandAvg * 0.65 + bandPeak * 0.35) / 170));

    const combined = Math.max(rmsBoost, freqBoost);
    liveLevel = Math.max(0.1, Math.min(1, combined > 0.03 ? combined : 0.1 + 0.04 * Math.sin(now / 180)));
  } else {
    liveLevel = 0.14 + 0.08 * Math.abs(Math.sin(now / 170));
  }

  if (els.voiceRecDot) {
    els.voiceRecDot.style.setProperty('--voice-level', liveLevel.toFixed(2));
  }

  if (now - lastWaveShift >= 55) {
    recLiveBars.push(liveLevel);
    if (recLiveBars.length > 34) recLiveBars.shift();
    lastWaveShift = now;
  }

  const wallNow = Date.now();
  if (wallNow - lastAmpSample >= 100) {
    recAmplitudes.push(Number(Math.max(0.14, Math.min(1, liveLevel)).toFixed(2)));
    if (recAmplitudes.length > 100) recAmplitudes.shift();
    lastAmpSample = wallNow;
  }

  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = Math.max(80, Math.round(rect.width || canvas.clientWidth || 200));
  const cssH = Math.max(28, Math.round(rect.height || canvas.clientHeight || 36));
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const barCount = Math.max(20, Math.min(34, Math.floor((cssW + 3) / 6)));
  const bars = recLiveBars.slice(-barCount);
  while (bars.length < barCount) bars.unshift(0.1);

  const barWidth = 3;
  const step = cssW / barCount;
  const centerY = cssH / 2;

  for (let i = 0; i < barCount; i++) {
    const amp = bars[i] ?? 0.1;
    const prevAmp = i > 0 ? bars[i - 1] : amp;
    const smoothAmp = amp * 0.78 + prevAmp * 0.22;
    const minH = 4;
    const maxH = cssH - 6;
    const barHeight = Math.max(minH, Math.min(maxH, minH + smoothAmp * (maxH - minH)));
    const x = i * step + Math.max(0, (step - barWidth) / 2);
    const y = centerY - barHeight / 2;
    const isFresh = i >= barCount - 4;

    if (smoothAmp > 0.26) {
      ctx.fillStyle = isFresh ? '#ff6b73' : '#ff3b45';
    } else {
      ctx.fillStyle = isFresh ? 'rgba(255, 86, 95, 0.85)' : 'rgba(255, 59, 69, 0.45)';
    }

    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, barWidth, barHeight, 2);
    else ctx.rect(x, y, barWidth, barHeight);
    ctx.fill();
  }

  ctx.restore();
  recAnimId = requestAnimationFrame(drawLiveWaveform);
}

function stopVoiceRecording(action = 'preview') {
  if (!recording || !mediaRecorder) return;
  recordingStopAction = action;
  recording = false;
  clearInterval(recTimerId);
  if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
}

function cancelVoiceRecording() {
  if (!recording) { resetComposerToMain(); return; }
  stopVoiceRecording('cancel');
}

function updatePreviewBars(pct) {
  if (!els.voicePrevBars) return;
  const bars = els.voicePrevBars.querySelectorAll('.voice-preview-bar-item');
  const activeCount = Math.round((Math.max(0, Math.min(100, pct)) / 100) * bars.length);
  bars.forEach((bar, idx) => {
    bar.classList.toggle('active', idx < activeCount);
  });
}

function renderPreviewWaveformBars() {
  if (!els.voicePrevBars) return;
  const count = 30;
  const source = Array.isArray(recAmplitudes) && recAmplitudes.length >= 2 ? recAmplitudes : [0.22, 0.45, 0.35, 0.6, 0.3, 0.5, 0.25, 0.4];
  const html = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.floor((i / count) * source.length);
    const val = Math.max(0.14, Math.min(1, Number(source[idx]) || 0.2));
    const h = Math.round(4 + val * 18);
    html.push(`<span class="voice-preview-bar-item" style="height:${h}px"></span>`);
  }
  els.voicePrevBars.innerHTML = html.join('');
}

function showVoicePreviewBar(blob, duration) {
  stopPreviewAudio();
  if (els.composerMain) els.composerMain.classList.add('hidden');
  if (els.voiceRecBar) els.voiceRecBar.classList.add('hidden');
  if (els.voicePrevBar) els.voicePrevBar.classList.remove('hidden');
  if (els.composer) els.composer.classList.remove('recording');

  renderPreviewWaveformBars();
  updatePreviewBars(0);
  if (els.voicePrevProgress) els.voicePrevProgress.style.width = '0%';
  if (els.voicePrevTime) els.voicePrevTime.textContent = formatDuration(duration);
  if (els.voicePrevPlayIcon) els.voicePrevPlayIcon.innerHTML = `<use href="#i-play"></use>`;
  if (els.voicePrevScrubber) els.voicePrevScrubber.setAttribute('aria-valuenow', '0');

  const url = URL.createObjectURL(blob);
  previewAudio = new Audio(url);
  previewAudio.preload = 'metadata';

  previewAudio.addEventListener('timeupdate', () => {
    if (!previewAudio) return;
    const cur = previewAudio.currentTime || 0;
    const total = previewAudio.duration || duration || 1;
    const pct = Math.min(100, Math.max(0, (cur / total) * 100));
    if (els.voicePrevProgress) els.voicePrevProgress.style.width = `${pct}%`;
    updatePreviewBars(pct);
    if (els.voicePrevScrubber) els.voicePrevScrubber.setAttribute('aria-valuenow', String(Math.round(pct)));
    if (els.voicePrevTime) els.voicePrevTime.textContent = formatDuration(cur);
  });

  previewAudio.addEventListener('ended', () => {
    if (els.voicePrevPlayIcon) els.voicePrevPlayIcon.innerHTML = `<use href="#i-play"></use>`;
    if (els.voicePrevProgress) els.voicePrevProgress.style.width = '0%';
    updatePreviewBars(0);
    if (els.voicePrevTime) els.voicePrevTime.textContent = formatDuration(duration);
  });
  previewAudio.addEventListener('pause', () => {
    if (els.voicePrevPlayIcon) els.voicePrevPlayIcon.innerHTML = `<use href="#i-play"></use>`;
  });
  previewAudio.addEventListener('play', () => {
    if (els.voicePrevPlayIcon) els.voicePrevPlayIcon.innerHTML = `<use href="#i-pause"></use>`;
  });
}

function togglePreviewPlayback() {
  if (!previewAudio) return;
  if (previewAudio.paused) { VoiceAudioManager.stop(); previewAudio.play().catch(() => toast('Playback error')); }
  else previewAudio.pause();
}

function seekPreviewAudio(e) {
  if (!previewAudio || !els.voicePrevScrubber) return;
  const rect = els.voicePrevScrubber.getBoundingClientRect();
  const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / (rect.width || 1)));
  const total = previewAudio.duration || recordedDuration || 1;
  previewAudio.currentTime = fraction * total;
  const pct = fraction * 100;
  if (els.voicePrevProgress) els.voicePrevProgress.style.width = `${pct}%`;
  updatePreviewBars(pct);
  if (previewAudio.paused) previewAudio.play().catch(() => {});
}

function stopPreviewAudio() {
  if (previewAudio) { previewAudio.pause(); previewAudio.src = ''; previewAudio = null; }
}

function deleteVoicePreview() {
  stopPreviewAudio(); recordedBlob = null; recordedDuration = 0; recAmplitudes = []; recLiveBars = [];
  resetComposerToMain();
}

async function executeSendVoiceNote(blob, duration, amplitudes) {
  if (!blob) return;
  const conv = state.activeConv;
  if (!conv) return;

  stopPreviewAudio();
  resetComposerToMain();

  const sec = Math.max(1, duration || 1);
  const dataUrl = await fileToDataUrl(blob);
  const ext = (blob.type || '').includes('mp4') ? 'm4a' : (blob.type || '').includes('ogg') ? 'ogg' : 'webm';
  const name = `voice_${Date.now()}.${ext}`;

  let waveform = [];
  if (Array.isArray(amplitudes) && amplitudes.length >= 4) {
    for (let i = 0; i < 28; i++) {
      const idx = Math.floor((i / 28) * amplitudes.length);
      waveform.push(Math.max(0.14, Math.min(1, Number(amplitudes[idx]) || 0.2)));
    }
  } else {
    let seed = Date.now();
    for (let i = 0; i < 28; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      waveform.push(Number((0.2 + ((seed % 80) / 100)).toFixed(2)));
    }
  }

  const voiceAttachment = { type: 'voice', name, mime: blob.type || 'audio/webm', dataUrl, size: blob.size, duration: sec, waveform };
  recordedBlob = null; recordedDuration = 0; recAmplitudes = [];

  const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const currentReply = replyTo;
  const useViewOnce = Boolean(state.viewOnceComposer);
  state.viewOnceComposer = false;
  syncViewOnceUI();
  clearReply();

  const temp = {
    id: tempId,
    conversation_id: conv.id,
    sender_id: state.me?.id,
    content: null,
    media_type: 'voice',
    media_url: dataUrl,
    media_data: dataUrl,
    media_mime: voiceAttachment.mime,
    media_name: voiceAttachment.name,
    file_name: voiceAttachment.name,
    file_size: voiceAttachment.size,
    media_duration: voiceAttachment.duration,
    waveform: voiceAttachment.waveform,
    view_once: useViewOnce,
    view_once_kind: 'voice',
    reply_to_id: currentReply?.id || null,
    created_at: new Date().toISOString(),
    display_name: state.me?.displayName,
    avatar_color: state.me?.avatarColor,
    is_verified: state.me?.isVerified,
    reactions: [],
    _status: 'sending',
    _content: null,
    _attachment: voiceAttachment,
    _viewOnce: useViewOnce,
    _reply: currentReply
  };

  state.messages[conv.id] = state.messages[conv.id] || [];
  state.messages[conv.id].push(temp);
  renderMessages(true);
  stopTypingSignal();
  await deliverTemp(conv.id, temp);
}

function openChangePicturePicker(conv) {
  let input = document.getElementById('temp-conv-avatar-input');
  if (!input) {
    input = document.createElement('input');
    input.id = 'temp-conv-avatar-input';
    input.type = 'file';
    input.accept = 'image/*';
    input.className = 'hidden';
    document.body.appendChild(input);
  }
  input.onchange = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/') || file.size > 8 * 1024 * 1024) {
      toast('Choose an image up to 8MB');
      return;
    }
    toast('Uploading picture...');
    try {
      const dataUrl = await fileToDataUrl(file);
      const upload = await api.upload(dataUrl, file.type, file.name);
      if (!upload?.url) throw new Error('The image upload did not return a usable URL');
      const result = await api.updateConversation(conv.id, { avatarUrl: upload.url });
      Object.assign(conv, result.conversation || {}, { avatar_url: result.conversation?.avatar_url || upload.url });
      emit('conversations:changed');
      renderHeader();
      toast(`${conv.type === 'channel' ? 'Channel' : 'Group'} picture updated!`, 'success');
      closeSheet();
    } catch (err) {
      toast(err.message || 'Could not update picture');
    }
  };
  input.value = '';
  input.click();
}

// ---------------- conversation menu ----------------
function closeChatMenu() {
  if (!els.moreMenu) return;
  els.moreMenu.classList.add('hidden');
  els.moreBtn?.setAttribute('aria-expanded', 'false');
}

function toggleChatMenu(force) {
  if (!els.moreMenu) return;
  const open = typeof force === 'boolean' ? force : els.moreMenu.classList.contains('hidden');
  if (!open) {
    closeChatMenu();
    return;
  }
  openChatMenu();
}

function menuRowHtml(act, ico, label, { badge = '', danger = false } = {}) {
  return `<button type="button" class="header-submenu-item${danger ? ' is-danger' : ''}" data-act="${escapeHtml(act)}" role="menuitem">
    <span class="header-submenu-icon">${icon(ico)}</span>
    <span class="header-submenu-label">${escapeHtml(label)}</span>
    ${badge ? `<span class="submenu-badge">${escapeHtml(badge)}</span>` : ''}
  </button>`;
}

function openChatMenu() {
  const conv = state.activeConv;
  if (!conv || !els.moreMenu) return;
  const isGroup = conv.type === 'group';
  const isChannel = conv.type === 'channel';
  const role = conv.role || conv.members?.[state.me?.id]?.role;
  const canManage = ['owner', 'admin'].includes(role) || Boolean(state.me?.isAdmin);
  const pinnedCount = (state.messages[conv.id] || []).filter((m) => m.pinned_at && !m.deleted_for_everyone).length;
  const items = [];
  items.push(menuRowHtml('call-video', 'video', 'Video'));
  items.push(menuRowHtml('search', 'search', 'Search'));
  if (pinnedCount > 0) items.push(menuRowHtml('pinned-list', 'pin', 'Pinned messages', { badge: String(pinnedCount) }));
  if (isGroup || isChannel) items.push(menuRowHtml('members', 'users', isChannel ? 'Channel info' : 'Group info'));
  if ((isGroup || isChannel) && canManage) items.push(menuRowHtml('change-picture', 'camera', `Change ${isChannel ? 'channel' : 'group'} picture`));
  if (isGroup && canManage) items.push(menuRowHtml('add', 'user-plus', 'Add member'));
  if (isGroup && canManage) items.push(menuRowHtml('rename', 'edit', 'Rename group'));
  if (isChannel && (role === 'owner' || state.me?.isAdmin)) items.push(menuRowHtml('rename', 'edit', 'Rename channel'));
  if (isChannel && conv.invite_code) items.push(menuRowHtml('invite', 'link', 'Copy invite code'));
  items.push(menuRowHtml('mute', 'bell', `${conv.muted ? 'Unmute' : 'Mute'} notifications`));
  items.push(menuRowHtml('wallpaper', 'image', 'Wallpaper'));
  items.push(menuRowHtml('remind', 'clock', 'Remind me later'));
  items.push(menuRowHtml('mark-unread', 'message-dot', 'Mark as unread'));
  items.push(menuRowHtml('pin', 'pin', `${conv.pinned ? 'Unpin' : 'Pin'} chat`));
  items.push(menuRowHtml('archive', 'archive', conv.archived ? 'Unarchive chat' : 'Archive chat'));
  if (conv.type === 'dm' && conv.other_user) {
    items.push(menuRowHtml('view-profile', 'user', 'View profile'));
  }
  items.push('<div class="header-submenu-sep" role="separator"></div>');
  items.push(menuRowHtml('clear', 'trash', 'Clear my chat', { danger: true }));
  if (conv.type === 'dm' && conv.other_user) {
    items.push(menuRowHtml('report-user', 'flag', 'Report', { danger: true }));
    items.push(menuRowHtml(conv.blocked_by_me ? 'unblock-user' : 'block-user', 'ban', conv.blocked_by_me ? 'Unblock' : 'Block', { danger: true }));
  }
  if ((isGroup || isChannel) && !canManage) items.push(menuRowHtml('leave', 'logout', 'Leave', { danger: true }));
  if ((isGroup || isChannel) && canManage) items.push(menuRowHtml('delete', 'trash', 'Delete chat', { danger: true }));

  els.moreMenu.innerHTML = items.join('');
  els.moreMenu.classList.remove('hidden');
  els.moreBtn?.setAttribute('aria-expanded', 'true');
}

async function handleChatAction(act, conv, role) {
  const canManage = ['owner', 'admin'].includes(role) || Boolean(state.me?.isAdmin);
  try {
    if (act === 'change-picture') return openChangePicturePicker(conv);
    if (act === 'call-voice') return startCall('voice');
    if (act === 'call-video') return startCall('video');
    if (act === 'wallpaper') return openWallpaperPicker({ conv });
    if (act === 'search') return toggleSearch(true);
    if (act === 'pinned-list') return openPinnedMessagesSheet(conv);
    if (act === 'remind') return openReminderSheet(conv);
    if (act === 'view-profile' && conv.other_user) return emit('profile:open-user', conv.other_user.id);
    if (act === 'report-user' && conv.other_user) return openReportUserSheet(conv.other_user);
    if (act === 'block-user' && conv.other_user) {
      const u = conv.other_user;
      const ok = await confirmSheet({ title: 'Block user', message: `Block ${u.display_name || 'this user'}?`, confirmText: 'Block', danger: true });
      if (!ok) return;
      await api.block({ userId: u.id });
      conv.blocked_by_me = true;
      state.settings.blockedUserIds = Array.from(new Set([...(state.settings.blockedUserIds || []), u.id]));
      updateBlockedChatState(conv);
      emit('friends:refresh');
      emit('status:refresh');
      toast('User blocked', 'success');
      return;
    }
    if (act === 'unblock-user' && conv.other_user) {
      const u = conv.other_user;
      await api.unblock(u.id);
      conv.blocked_by_me = false;
      state.settings.blockedUserIds = (state.settings.blockedUserIds || []).filter((id) => id !== u.id);
      updateBlockedChatState(conv);
      emit('friends:refresh');
      emit('status:refresh');
      toast('User unblocked', 'success');
      return;
    }
    if (act === 'mark-unread') {
      await api.markConversationUnread(conv.id);
      conv.marked_unread = true;
      conv.unread_count = Math.max(1, conv.unread_count || 1);
      state.unread[conv.id] = conv.unread_count;
      saveCachedConversations(state.conversations);
      emit('conversations:changed');
      emit('unread:changed');
      closeConversation();
      toast('Marked as unread', 'success');
      return;
    }
    if (act === 'members') return openConversationInfo();
    if (act === 'add') return addMemberFlow(conv);
    if (act === 'rename') {
      const name = await promptSheet({ title: `Rename ${conv.type === 'channel' ? 'channel' : 'group'}`, label: `${conv.type === 'channel' ? 'Channel' : 'Group'} name`, value: conv.name || '', confirmText: 'Save' });
      if (!name) return;
      await api.updateConversation(conv.id, { name });
      conv.name = name;
      emit('conversations:changed');
      renderHeader();
      toast('Renamed', 'success');
      return;
    }
    if (act === 'invite') {
      try { await navigator.clipboard.writeText(conv.invite_code); toast('Invite code copied', 'success'); } catch { toast(conv.invite_code); }
      return;
    }
    if (act === 'mute') {
      await api.updateConversation(conv.id, { muted: !conv.muted });
      conv.muted = !conv.muted;
      emit('conversations:changed');
      toast(conv.muted ? 'Muted' : 'Unmuted');
      return;
    }
    if (act === 'pin') {
      await api.updateConversation(conv.id, { pinned: !conv.pinned });
      conv.pinned = !conv.pinned;
      emit('conversations:changed');
      toast(conv.pinned ? 'Pinned' : 'Unpinned');
      return;
    }
    if (act === 'archive') {
      const next = !conv.archived;
      await api.updateConversation(conv.id, { archived: next });
      conv.archived = next;
      emit('conversations:changed');
      toast(next ? 'Chat archived' : 'Chat unarchived', 'success');
      if (next) closeConversation();
      return;
    }
    if (act === 'clear') {
      const ok = await confirmSheet({ title: 'Clear messages', message: 'Remove all messages from your view?', confirmText: 'Clear', danger: true });
      if (!ok) return;
      const list = state.messages[conv.id] || [];
      for (const m of list.slice()) {
        try { await api.deleteMessage(conv.id, m.id, 'me'); } catch { /* continue */ }
      }
      state.messages[conv.id] = [];
      renderMessages(false);
      toast('Cleared');
      return;
    }
    if (act === 'leave') {
      const ok = await confirmSheet({ title: 'Leave', message: 'Leave this conversation?', confirmText: 'Leave', danger: true });
      if (!ok) return;
      await api.removeMember(conv.id, state.me.id);
      state.conversations = state.conversations.filter((c) => c.id !== conv.id);
      emit('conversations:changed');
      closeConversation();
      return;
    }
    if (act === 'delete') {
      if (!canManage) { toast('Only the owner can delete'); return; }
      const ok = await confirmSheet({ title: 'Delete conversation', message: 'This deletes it for everyone. This cannot be undone.', confirmText: 'Delete', danger: true });
      if (!ok) return;
      await api.deleteConversation(conv.id);
      state.conversations = state.conversations.filter((c) => c.id !== conv.id);
      emit('conversations:changed');
      closeConversation();
      toast('Deleted');
    }
  } catch (err) {
    toast(err instanceof ApiError ? err.message : 'Action failed');
  }
}

async function addMemberFlow(conv) {
  let current = [], friends = [], users = [];
  try {
    const [mRes, fRes, dRes] = await Promise.all([
      api.members(conv.id),
      api.friends().catch(() => ({ friends: [] })),
      api.discover('').catch(() => ({ users: [] }))
    ]);
    current = mRes.members || [];
    friends = fRes.friends || [];
    users = dRes.users || [];
  } catch (err) {
    toast(err instanceof ApiError ? err.message : 'Could not load users'); return;
  }
  const existing = new Set(current.map((m) => String(m.id)));
  const mergedMap = new Map();
  for (const f of friends) {
    if (!existing.has(String(f.id)) && String(f.id) !== String(state.me?.id)) {
      mergedMap.set(String(f.id), { ...f, _isFriend: true });
    }
  }
  for (const u of users) {
    if (!existing.has(String(u.id)) && String(u.id) !== String(state.me?.id) && !mergedMap.has(String(u.id))) {
      mergedMap.set(String(u.id), { ...u, _isFriend: false });
    }
  }
  const available = Array.from(mergedMap.values());
  if (!available.length) { toast('There are no users available to add'); return; }
  await new Promise((resolve) => {
    let decided = false;
    const done = async (value) => {
      if (decided) return; decided = true; closeSheet();
      if (value?.length) {
        try { await api.addMembers(conv.id, value); toast(`${value.length} member${value.length === 1 ? '' : 's'} added`, 'success'); emit('conversations:changed'); }
        catch (err) { toast(err instanceof ApiError ? err.message : 'Could not add members'); }
      }
      resolve();
    };
    openSheet({
      title: 'Add members',
      body: `<div class="sheet-body">${available.map((u) => `<label class="option"><input type="checkbox" class="member-pick" value="${escapeHtml(u.novaId || '')}"><span>${avatar({ displayName: u.displayName, avatarUrl: u.avatarUrl, avatarColor: u.avatarColor }, { size: 'sm' })}</span><span class="option-copy">${escapeHtml(u.displayName || 'DARK CHAT User')}${u._isFriend ? ' · <span style="color:var(--green)">Friend</span>' : ''}<small>${escapeHtml(u.novaId || '')}</small></span></label>`).join('')}</div>`,
      footer: `<div class="sheet-pad row"><button class="btn btn-ghost grow" data-act="cancel">Cancel</button><button class="btn btn-primary grow" data-act="add">Add selected</button></div>`,
      onMount(sheet) {
        sheet.querySelector('[data-act="cancel"]').addEventListener('click', () => done([]));
        sheet.querySelector('[data-act="add"]').addEventListener('click', () => done(Array.from(sheet.querySelectorAll('.member-pick:checked')).map((el) => el.value)));
      },
      onClose() { if (!decided) { decided = true; resolve(); } }
    });
  });
}

// ---------------- conversation info ----------------
async function openConversationInfo() {
  const conv = state.activeConv;
  if (!conv) return;
  if (conv.type === 'dm') {
    const u = conv.other_user || {};
    const hideOnline = Boolean(u.hide_online);
    const hideLastSeen = Boolean(u.hide_last_seen);
    const presenceLabel = (!hideOnline && state.presence[u.id])
      ? 'online'
      : (hideLastSeen ? 'last seen recently' : lastSeenLabel(u.last_seen, false));
    openSheet({
      title: 'Contact',
      body: `<div class="sheet-pad center stack">
        ${avatar({ displayName: u.display_name, avatarUrl: u.avatar_url, avatarColor: u.avatar_color }, { size: 'lg' })}
        <div style="font-size:19px;font-weight:700">${escapeHtml(u.display_name || 'User')} ${verifyBadge(u.is_verified)}</div>
        <div class="muted">${escapeHtml(u.nova_id || '')}</div>
        <div class="muted">${escapeHtml(presenceLabel)}</div>
      </div>`,
      footer: `<div class="sheet-pad stack">
        <button class="btn btn-primary btn-block" id="info-call">${icon('phone')} Voice call</button>
        <button class="btn btn-ghost btn-block" id="info-video">${icon('video')} Video call</button>
        <button class="btn btn-ghost btn-block" id="info-view-profile">${icon('user')} View profile & friendship</button>
        <button class="btn btn-ghost btn-block" id="info-remind">${icon('clock')} Remind me later</button>
        <button class="btn btn-ghost btn-block" id="info-wallpaper">${icon('image')} Chat wallpaper</button>
        <button class="btn btn-danger-ghost btn-block" id="info-report">${icon('flag')} Report user</button>
        <button class="btn btn-danger btn-block" id="info-block">${icon('lock')} Block user</button>
      </div>`,
      onMount(sheet) {
        sheet.querySelector('#info-call').addEventListener('click', () => { closeSheet(); startCall('voice'); });
        sheet.querySelector('#info-video').addEventListener('click', () => { closeSheet(); startCall('video'); });
        sheet.querySelector('#info-view-profile')?.addEventListener('click', () => { closeSheet(); emit('profile:open-user', u.id); });
        sheet.querySelector('#info-remind')?.addEventListener('click', () => { closeSheet(); openReminderSheet(conv); });
        sheet.querySelector('#info-wallpaper')?.addEventListener('click', () => { closeSheet(); openWallpaperPicker({ conv }); });
        sheet.querySelector('#info-report')?.addEventListener('click', () => { closeSheet(); openReportUserSheet(u); });
        sheet.querySelector('#info-block').addEventListener('click', async () => {
          closeSheet();
          const ok = await confirmSheet({ title: 'Block user', message: `Block ${u.display_name || 'this user'}?`, confirmText: 'Block', danger: true });
          if (!ok) return;
          try {
            await api.block({ userId: u.id });
            conv.blocked_by_me = true;
            state.settings.blockedUserIds = Array.from(new Set([...(state.settings.blockedUserIds || []), u.id]));
            updateBlockedChatState(conv);
            emit('friends:refresh');
            emit('status:refresh');
            toast('User blocked', 'success');
          } catch (err) { toast(err.message || 'Could not block'); }
        });
      }
    });
    return;
  }
  try {
    const res = await api.members(conv.id);
    const members = res.members || [];
    const actorRole = conv.role || conv.members?.[state.me?.id]?.role || (String(conv.owner_id) === String(state.me?.id) ? 'owner' : null);
    const canManage = ['owner', 'admin'].includes(actorRole) || Boolean(state.me?.isAdmin);
    const canChangeRoles = actorRole === 'owner' || Boolean(state.me?.isAdmin);
    const convAvatar = { displayName: conversationTitle(conv), avatarUrl: conv.avatar_url, avatarColor: conv.avatar_color || '#0A84FF' };
    const picButtonText = `Change ${conv.type === 'channel' ? 'channel' : 'group'} picture`;
    const whoCanPin = conv.settings?.who_can_pin || 'all';

    openSheet({
      title: escapeHtml(conv.type === 'channel' ? 'Channel Information' : 'Group Information'),
      body: `<div class="sheet-pad center stack" style="align-items:center;text-align:center;padding:16px 12px;border-bottom:1px solid var(--line)">
        <div style="width:76px;height:76px;border-radius:50%;overflow:hidden;margin:0 auto 10px;display:flex;align-items:center;justify-content:center;box-shadow:0 4px 14px rgba(0,0,0,0.5);border:2px solid var(--line)">
          ${avatar(convAvatar, { size: 'lg' })}
        </div>
        <div style="font-size:19px;font-weight:750">${escapeHtml(conversationTitle(conv))} ${verifyBadge(conversationIsVerified(conv))}</div>
        <div class="muted" style="font-size:12px;margin-top:2px">${conv.type === 'channel' ? 'Broadcast Channel' : 'Group Chat'} · ${members.length} member${members.length === 1 ? '' : 's'}</div>
        ${canManage ? `<button type="button" class="btn btn-ghost btn-sm" id="info-change-avatar-btn" style="margin-top:10px">${icon('camera')} ${picButtonText}</button>` : ''}
      </div>
      ${conv.type === 'group' ? `
        <div class="sheet-pad" style="border-bottom:1px solid var(--line)">
          <label class="field">
            <span class="field-label">Who can pin messages</span>
            ${canManage ? `<select class="input" id="info-who-can-pin">
              <option value="all" ${whoCanPin === 'all' ? 'selected' : ''}>All group members</option>
              <option value="admins" ${whoCanPin === 'admins' ? 'selected' : ''}>Admins &amp; owner only</option>
            </select>` : `<div class="muted" style="font-size:13px">${whoCanPin === 'admins' ? 'Admins & owner only' : 'All group members'}</div>`}
          </label>
        </div>
      ` : ''}
      <div class="sheet-pad"><div class="settings-group-title">${members.length} member${members.length === 1 ? '' : 's'}</div></div>
      <div class="sheet-body">${members.map((m) => {
        const roleLabel = m.role === 'owner' ? 'Owner' : m.role === 'admin' ? 'Admin' : 'Member';
        const muted = Boolean(m.muted_until);
        return `<div class="option member-management-row">
        ${avatar({ displayName: m.display_name, avatarUrl: m.avatar_url, avatarColor: m.avatar_color }, { size: 'sm' })}
        <span class="option-copy">${escapeHtml(m.display_name || 'User')} ${verifyBadge(m.is_verified)}<small>${escapeHtml(m.nova_id || '')} · ${roleLabel}${muted ? ' · muted' : ''}</small></span>
        ${String(m.id) === String(conv.owner_id) ? '<span class="pill">Owner</span>' : ''}
        ${m.id !== conv.owner_id && canManage ? `<span class="member-actions">
          ${canChangeRoles ? `<button type="button" class="btn btn-ghost btn-sm" data-member-role="${escapeHtml(m.id)}" data-role="${m.role === 'admin' ? 'member' : 'admin'}" title="${m.role === 'admin' ? 'Demote' : 'Promote'}">${icon(m.role === 'admin' ? 'arrow-down' : 'arrow-up')}${m.role === 'admin' ? 'Demote' : 'Promote'}</button>` : ''}
          ${canChangeRoles ? `<button type="button" class="btn btn-ghost btn-sm" data-transfer-owner="${escapeHtml(m.id)}">${icon('share')}Make owner</button>` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-member-moderation="${escapeHtml(m.id)}" data-moderation-action="${muted ? 'unmute' : 'mute'}" title="${muted ? 'Unmute' : 'Mute'}">${icon(muted ? 'volume' : 'volume-off')}${muted ? 'Unmute' : 'Mute'}</button>
          <button type="button" class="btn btn-ghost btn-sm danger-text" data-member-moderation="${escapeHtml(m.id)}" data-moderation-action="kick" title="Remove">${icon('user-minus')}Remove</button>
          <button type="button" class="btn btn-ghost btn-sm danger-text" data-member-moderation="${escapeHtml(m.id)}" data-moderation-action="ban" title="Ban">${icon('ban')}Ban</button>
        </span>` : ''}
      </div>`;
      }).join('')}</div>`,
      footer: `<div class="sheet-pad stack">
        ${canManage ? `<button type="button" class="btn btn-primary btn-block" id="footer-change-avatar-btn">${icon('camera')} ${picButtonText}</button>` : ''}
        ${conv.type === 'group' && canManage ? `<button class="btn btn-ghost btn-block" id="add-group-members">${icon('user-plus')} Add members</button>` : ''}
        ${conv.type === 'channel' && (String(conv.owner_id) === String(state.me?.id) || state.me?.isAdmin) ? `<button class="btn btn-ghost btn-block" id="rename-channel">${icon('edit')} Rename channel</button>` : ''}
        ${['group', 'channel'].includes(conv.type) && canManage ? `<button class="btn btn-ghost btn-block" id="toggle-conversation-lock">${icon(conv.is_locked ? 'unlock' : 'lock')} ${conv.is_locked ? (conv.type === 'channel' ? 'Resume channel' : 'Unlock group') : (conv.type === 'channel' ? 'Pause channel' : 'Lock group')}</button>` : ''}
        ${conv.invite_code ? `<button class="btn btn-ghost btn-block" id="copy-invite">${icon('link')} Copy invite code</button><button class="btn btn-ghost btn-block" id="custom-invite">Customize invite code</button>` : ''}
        <button class="btn btn-ghost btn-block" id="group-chat-wallpaper">${icon('image')} Chat wallpaper</button>
      </div>`,
      onMount(sheet) {
        sheet.querySelector('#info-change-avatar-btn')?.addEventListener('click', () => openChangePicturePicker(conv));
        sheet.querySelector('#footer-change-avatar-btn')?.addEventListener('click', () => openChangePicturePicker(conv));
        sheet.querySelector('#group-chat-wallpaper')?.addEventListener('click', () => { closeSheet(); openWallpaperPicker({ conv }); });
        sheet.querySelector('#info-who-can-pin')?.addEventListener('change', async (e) => {
          const val = e.target.value;
          try {
            const result = await api.updateConversation(conv.id, { settings: { who_can_pin: val } });
            Object.assign(conv, result.conversation || {});
            toast(val === 'admins' ? 'Only admins can pin messages' : 'All members can pin messages', 'success');
          } catch (err) {
            toast(err.message || 'Could not update pin permission');
          }
        });
        sheet.querySelectorAll('[data-transfer-owner]').forEach((button) => button.addEventListener('click', async () => {
          const member = members.find((item) => String(item.id) === String(button.dataset.transferOwner));
          const ok = await confirmSheet({ title: 'Transfer ownership', message: `Make ${member?.display_name || 'this member'} the new owner? You will become an admin.`, confirmText: 'Transfer', danger: true });
          if (!ok) return;
          try { await api.transferOwnership(conv.id, button.dataset.transferOwner); Object.assign(conv, { owner_id: button.dataset.transferOwner, role: 'admin' }); toast('Ownership transferred', 'success'); closeSheet(); openConversationInfo(); }
          catch (err) { toast(err.message || 'Could not transfer ownership'); }
        }));
        sheet.querySelectorAll('[data-member-role]').forEach((button) => button.addEventListener('click', async () => {
          try {
            await api.updateMemberRole(conv.id, button.dataset.memberRole, button.dataset.role);
            toast(button.dataset.role === 'admin' ? 'Member promoted' : 'Admin demoted', 'success');
            closeSheet();
            openConversationInfo();
          } catch (err) { toast(err.message || 'Could not update role'); }
        }));
        sheet.querySelectorAll('[data-member-moderation]').forEach((button) => button.addEventListener('click', async () => {
          const action = button.dataset.moderationAction;
          const targetId = button.dataset.memberModeration;
          try {
            if (action === 'kick') {
              const member = members.find((item) => String(item.id) === String(targetId));
              const ok = await confirmSheet({
                title: 'Remove member',
                message: `Remove ${member?.display_name || 'this member'} from the group?`,
                confirmText: 'Remove',
                danger: true
              });
              if (!ok) return;
              await api.removeMember(conv.id, targetId);
              toast('Member removed', 'success');
            } else {
              if (action === 'ban') {
                const member = members.find((item) => String(item.id) === String(targetId));
                const ok = await confirmSheet({
                  title: 'Ban member',
                  message: `Ban ${member?.display_name || 'this member'}? They will be removed and cannot rejoin.`,
                  confirmText: 'Ban',
                  danger: true
                });
                if (!ok) return;
              }
              await api.moderateMember(conv.id, targetId, action);
              const labels = { ban: 'Member banned', mute: 'Member muted', unmute: 'Member unmuted' };
              toast(labels[action] || 'Updated', 'success');
            }
            closeSheet();
            openConversationInfo();
          } catch (err) { toast(err.message || 'Could not update member'); }
        }));
        sheet.querySelector('#add-group-members')?.addEventListener('click', () => {
          closeSheet();
          addMemberFlow(conv);
        });
        sheet.querySelector('#rename-channel')?.addEventListener('click', () => {
          closeSheet();
          handleChatAction('rename', conv, role);
        });
        sheet.querySelector('#toggle-conversation-lock')?.addEventListener('click', async () => {
          const button = sheet.querySelector('#toggle-conversation-lock');
          setBusy(button, true, conv.is_locked ? 'Resuming...' : 'Locking...');
          try {
            const result = await api.updateConversation(conv.id, { isLocked: !conv.is_locked });
            Object.assign(conv, result.conversation || {}, { is_locked: !conv.is_locked });
            closeSheet();
            renderHeader();
            toast(conv.is_locked ? (conv.type === 'channel' ? 'Channel paused' : 'Group locked') : (conv.type === 'channel' ? 'Channel resumed' : 'Group unlocked'), 'success');
          } catch (err) { toast(err.message || 'Could not change lock state'); setBusy(button, false); }
        });
        sheet.querySelector('#copy-invite')?.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(conv.invite_code); toast('Copied', 'success'); } catch { toast(conv.invite_code); }
        });
        sheet.querySelector('#custom-invite')?.addEventListener('click', async () => {
          const code = await promptSheet({ title: 'Custom invite code', label: '6–40 letters, numbers, - or _', value: conv.invite_code, confirmText: 'Save' });
          if (!code) return;
          try { const result = await api.updateConversation(conv.id, { inviteCode: code }); conv.invite_code = result.conversation.invite_code || code.toUpperCase(); toast('Invite code updated', 'success'); }
          catch (err) { toast(err.message || 'Could not update invite'); }
        });
      }
    });
  } catch (err) {
    toast(err.message || 'Could not load members');
  }
}

// ---------------- calls (delegated to calls module via event) ----------------
function startCall(kind) {
  const conv = state.activeConv;
  if (!conv) return;
  const isGroup = conv.type === 'group' || conv.type === 'channel' || (conv.member_ids || []).length > 2;
  emit('call:start', { conversation: conv, kind, isGroup });
}

async function checkActiveCallBanner(conv) {
  if (!conv || !els.groupCallBanner) return;
  const isGroup = conv.type === 'group' || conv.type === 'channel' || (conv.member_ids || []).length > 2;
  if (!isGroup) {
    hideActiveCallBanner();
    return;
  }
  try {
    const res = await api.activeCall(conv.id);
    if (res.call && ['ringing', 'accepted', 'ongoing'].includes(res.call.state) && !res.call.ended_at) {
      showActiveCallBanner({
        callId: res.call.id,
        conversationId: conv.id,
        kind: res.call.kind || 'video',
        count: Array.isArray(res.call.participants) ? res.call.participants.length : 1
      });
    } else {
      hideActiveCallBanner();
    }
  } catch {
    hideActiveCallBanner();
  }
}

function showActiveCallBanner(payload) {
  if (!els.groupCallBanner) return;
  const kind = payload.kind === 'voice' ? 'Voice' : 'Video';
  const count = payload.count || 1;
  if (els.groupCallBannerTitle) {
    els.groupCallBannerTitle.textContent = `Ongoing Group ${kind} Call`;
  }
  if (els.groupCallBannerSub) {
    els.groupCallBannerSub.textContent = `${count} participant${count > 1 ? 's' : ''} · Tap to join`;
  }
  if (els.groupCallBannerIcon) {
    els.groupCallBannerIcon.innerHTML = icon(payload.kind === 'voice' ? 'phone' : 'video');
  }
  els.groupCallBanner.classList.remove('hidden');
}

function hideActiveCallBanner() {
  if (els.groupCallBanner) {
    els.groupCallBanner.classList.add('hidden');
  }
}
