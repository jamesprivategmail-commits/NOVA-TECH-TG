// messageRequests.js - Dedicated Message Requests inbox & composer
import { api, ApiError, mediaSrc } from './api.js';
import { state, emit, on } from './state.js';
import {
  $, avatar, icon, escapeHtml, timeAgo, emptyState, errorState, skeletonList,
  toast, openSheet, closeSheet, confirmSheet, setBusy, verifyBadge
} from './ui.js';
import { openUserProfileSheet } from './profile.js';
import { refreshConversations } from './chats.js';

let els = {};
let activeSubTab = 'incoming'; // 'incoming' | 'sent'
let loadingRequests = false;

export function initMessageRequests() {
  els = {
    screen: $('#screen-message-requests'),
    backBtn: $('#mr-back-btn'),
    refreshBtn: $('#mr-refresh-btn'),
    subtabs: $('#mr-subtabs'),
    list: $('#mr-list'),
    chatsBtn: $('#chats-msg-req-btn'),
    chatsBadge: $('#chats-msg-req-badge'),
    drawerBadge: $('#drawer-msg-req-badge'),
    tabIncomingCount: $('#mr-tab-incoming-count'),
    tabSentCount: $('#mr-tab-sent-count')
  };

  els.backBtn?.addEventListener('click', () => emit('tab:show', 'chats'));
  els.refreshBtn?.addEventListener('click', () => loadMessageRequests());
  els.chatsBtn?.addEventListener('click', () => openMessageRequestsScreen('incoming'));

  els.subtabs?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mr-tab]');
    if (!btn) return;
    setActiveSubTab(btn.dataset.mrTab);
  });

  on('auth:signed-in', () => loadMessageRequests());
  on('tab:show', (tab) => {
    if (tab === 'message-requests') {
      loadMessageRequests();
    }
  });
  on('navigate:message-requests', ({ tab } = {}) => {
    openMessageRequestsScreen(tab || 'incoming');
  });
  on('message-request:compose', ({ targetUser, initialText = '' } = {}) => {
    if (targetUser) openSendMessageRequestSheet(targetUser, initialText);
  });

  on('message_request:new', (payload) => {
    loadMessageRequests();
    const senderName = payload?.request?.user?.displayName || 'Someone';
    toast(`New message request from ${senderName}`);
  });

  on('message_request:accepted', async (payload) => {
    await Promise.allSettled([loadMessageRequests(), refreshConversations()]);
    const name = payload?.byUser?.displayName || 'Someone';
    toast(`Message request accepted with ${name}`, 'success');
  });

  on('message_request:updated', () => loadMessageRequests());
  on('user:profile-updated', (updatedUser) => {
    patchMessageRequestUsers(updatedUser);
    renderMessageRequestsScreen();
  });

  syncMessageRequestBadges();
}

function patchMessageRequestUsers(updated) {
  if (!updated || !updated.id) return;
  const uid = String(updated.id);
  const patchUser = (u) => {
    if (!u || String(u.id) !== uid) return;
    if (updated.displayName !== undefined) u.displayName = updated.displayName;
    if (updated.avatarUrl !== undefined) u.avatarUrl = updated.avatarUrl;
    if (updated.avatarColor !== undefined) u.avatarColor = updated.avatarColor;
    if (updated.bio !== undefined) u.bio = updated.bio;
    if (updated.isVerified !== undefined) u.isVerified = updated.isVerified;
  };
  const data = state.messageRequests;
  if (!data) return;
  (data.incoming || []).forEach((r) => patchUser(r.user));
  (data.sent || []).forEach((r) => patchUser(r.user));
}

function setActiveSubTab(tab) {
  if (!['incoming', 'sent'].includes(tab)) tab = 'incoming';
  activeSubTab = tab;
  els.subtabs?.querySelectorAll('[data-mr-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mrTab === tab);
  });
  renderMessageRequestsScreen();
}

export function openMessageRequestsScreen(subTab = 'incoming') {
  activeSubTab = ['incoming', 'sent'].includes(subTab) ? subTab : 'incoming';
  els.subtabs?.querySelectorAll('[data-mr-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mrTab === activeSubTab);
  });
  emit('tab:show', 'message-requests');
}

export function syncMessageRequestBadges(incomingOverride = null) {
  const incomingCount = incomingOverride !== null
    ? Number(incomingOverride) || 0
    : (state.messageRequests?.incoming?.length ?? state.messageRequests?.unreadCount ?? 0);
  const sentCount = state.messageRequests?.sent?.length ?? 0;

  if (els.chatsBadge) {
    els.chatsBadge.textContent = incomingCount > 99 ? '99+' : String(incomingCount);
    els.chatsBadge.classList.toggle('hidden', incomingCount < 1);
  }
  if (els.drawerBadge) {
    els.drawerBadge.textContent = incomingCount > 99 ? '99+' : String(incomingCount);
    els.drawerBadge.classList.toggle('hidden', incomingCount < 1);
  }
  if (els.tabIncomingCount) {
    els.tabIncomingCount.textContent = String(incomingCount);
    els.tabIncomingCount.classList.toggle('hidden', incomingCount < 1);
  }
  if (els.tabSentCount) {
    els.tabSentCount.textContent = String(sentCount);
    els.tabSentCount.classList.toggle('hidden', sentCount < 1);
  }
  emit('header:badges-sync');
}

export async function loadMessageRequests() {
  if (loadingRequests) return state.messageRequests;
  loadingRequests = true;
  if (els.list && (!state.messageRequests || (!state.messageRequests.incoming.length && !state.messageRequests.sent.length))) {
    if (!els.screen?.hidden) els.list.innerHTML = skeletonList(4);
  }
  try {
    const res = await api.messageRequests();
    state.messageRequests = {
      incoming: res.incoming || [],
      sent: res.sent || [],
      unreadCount: res.unreadCount ?? (res.incoming || []).length
    };
    syncMessageRequestBadges();
    renderMessageRequestsScreen();
    emit('message-requests:changed', state.messageRequests);
    return state.messageRequests;
  } catch (err) {
    if (!els.screen?.hidden && els.list) {
      els.list.innerHTML = errorState({
        title: 'Could not load message requests',
        subtitle: err.message,
        retryId: 'mr-retry-btn'
      });
      $('#mr-retry-btn')?.addEventListener('click', loadMessageRequests);
    }
    return state.messageRequests;
  } finally {
    loadingRequests = false;
  }
}

function renderMessageRequestsScreen() {
  if (!els.list) return;
  const data = state.messageRequests || { incoming: [], sent: [] };

  if (activeSubTab === 'incoming') {
    const list = data.incoming || [];
    if (!list.length) {
      els.list.innerHTML = emptyState({
        iconName: 'message',
        title: 'No message requests',
        subtitle: 'Messages from people who are not yet your friends arrive here so you can preview and decide before chatting.'
      });
      return;
    }
    els.list.innerHTML = list.map(incomingMrCardHtml).join('');
    wireIncomingMrCards(els.list);
    return;
  }

  const sent = data.sent || [];
  if (!sent.length) {
    els.list.innerHTML = emptyState({
      iconName: 'send',
      title: 'No sent message requests',
      subtitle: 'Message requests waiting for approval from non-friends will appear here.'
    });
    return;
  }
  els.list.innerHTML = sent.map(sentMrCardHtml).join('');
  wireSentMrCards(els.list);
}

function renderPreviewContent(req) {
  const msgs = Array.isArray(req.messages) ? req.messages : [];
  const last = msgs[msgs.length - 1];
  const text = last?.content || req.preview || '';
  let mediaPreview = '';
  if (last?.media_url) {
    const src = mediaSrc(last.media_url);
    if (last.media_type === 'image') {
      mediaPreview = `<img class="req-msg-media" src="${escapeHtml(src)}" alt="Attachment">`;
    } else if (last.media_type === 'video') {
      mediaPreview = `<video class="req-msg-media" src="${escapeHtml(src)}" muted playsinline preload="metadata"></video>`;
    }
  }
  return `<div class="request-card-msg-preview">
    ${mediaPreview}
    <div class="request-card-msg-text">${escapeHtml(text || 'Attachment')}</div>
  </div>`;
}

function incomingMrCardHtml(req) {
  const u = req.user || {};
  return `<div class="request-card" data-mr-id="${escapeHtml(req.id)}">
    <div class="request-card-top">
      <button type="button" class="request-card-user" data-view-profile="${escapeHtml(u.id || req.senderId)}">
        ${avatar(u, { size: 'sm' })}
        <div class="request-card-meta">
          <div class="request-card-name truncate">${escapeHtml(u.displayName || 'DARK CHAT User')} ${verifyBadge(u.isVerified)}</div>
          <div class="request-card-sub truncate">${escapeHtml(u.novaId || '')} · ${escapeHtml(timeAgo(req.updatedAt || req.createdAt))}</div>
        </div>
      </button>
      <button type="button" class="btn btn-ghost btn-sm" data-view-profile="${escapeHtml(u.id || req.senderId)}">Profile</button>
    </div>
    ${renderPreviewContent(req)}
    <div class="request-card-actions">
      <button type="button" class="btn btn-primary btn-sm grow" data-mr-accept="${escapeHtml(req.id)}">${icon('check')} Accept</button>
      <button type="button" class="btn btn-ghost btn-sm grow" data-mr-decline="${escapeHtml(req.id)}">Decline</button>
      <button type="button" class="btn btn-ghost btn-sm" data-mr-delete="${escapeHtml(req.id)}" title="Delete request" aria-label="Delete request">${icon('trash')}</button>
      <button type="button" class="btn btn-danger-ghost btn-sm" data-mr-block="${escapeHtml(req.id)}" data-user-name="${escapeHtml(u.displayName || 'this sender')}" title="Block sender" aria-label="Block sender">${icon('ban')}</button>
    </div>
  </div>`;
}

function sentMrCardHtml(req) {
  const u = req.user || {};
  return `<div class="request-card" data-mr-id="${escapeHtml(req.id)}">
    <div class="request-card-top">
      <button type="button" class="request-card-user" data-view-profile="${escapeHtml(u.id || req.recipientId)}">
        ${avatar(u, { size: 'sm' })}
        <div class="request-card-meta">
          <div class="request-card-name truncate">${escapeHtml(u.displayName || 'DARK CHAT User')} ${verifyBadge(u.isVerified)}</div>
          <div class="request-card-sub truncate">${escapeHtml(u.novaId || '')} · Sent ${escapeHtml(timeAgo(req.updatedAt || req.createdAt))}</div>
        </div>
      </button>
      <span class="req-status-pill">Pending</span>
    </div>
    ${renderPreviewContent(req)}
    <div class="request-card-actions">
      <button type="button" class="btn btn-ghost btn-sm grow" data-view-profile="${escapeHtml(u.id || req.recipientId)}">View Profile</button>
      <button type="button" class="btn btn-danger-ghost btn-sm grow" data-mr-delete="${escapeHtml(req.id)}">Delete Request</button>
    </div>
  </div>`;
}

function wireIncomingMrCards(root) {
  root.querySelectorAll('[data-view-profile]').forEach((btn) => {
    btn.addEventListener('click', () => openUserProfileSheet(btn.dataset.viewProfile));
  });
  root.querySelectorAll('[data-mr-accept]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, 'Accepting...');
      try {
        const res = await api.acceptMessageRequest(btn.dataset.mrAccept);
        await Promise.allSettled([loadMessageRequests(), refreshConversations()]);
        toast('Message request accepted — moved to Messages', 'success');
        const conv = state.conversations.find((c) => String(c.id) === String(res.conversationId));
        if (conv) {
          emit('tab:show', 'chats');
          emit('chat:open', conv);
        }
      } catch (err) {
        toast(err.message || 'Could not accept message request');
        setBusy(btn, false);
      }
    });
  });
  root.querySelectorAll('[data-mr-decline]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, 'Declining...');
      try {
        await api.declineMessageRequest(btn.dataset.mrDecline);
        toast('Message request declined');
        await loadMessageRequests();
      } catch (err) {
        toast(err.message || 'Could not decline message request');
        setBusy(btn, false);
      }
    });
  });
  root.querySelectorAll('[data-mr-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, '...');
      try {
        await api.deleteMessageRequest(btn.dataset.mrDelete);
        toast('Message request deleted');
        await loadMessageRequests();
      } catch (err) {
        toast(err.message || 'Could not delete message request');
        setBusy(btn, false);
      }
    });
  });
  root.querySelectorAll('[data-mr-block]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ok = await confirmSheet({
        title: 'Block sender',
        message: `Block ${btn.dataset.userName || 'this user'}? They will be prevented from contacting you again.`,
        confirmText: 'Block',
        danger: true
      });
      if (!ok) return;
      setBusy(btn, true, 'Blocking...');
      try {
        const res = await api.blockMessageRequest(btn.dataset.mrBlock);
        if (res.blockedUserId) {
          state.settings.blockedUserIds = Array.from(new Set([...(state.settings.blockedUserIds || []), res.blockedUserId]));
        }
        toast('Sender blocked', 'success');
        await loadMessageRequests();
        emit('friends:refresh');
      } catch (err) {
        toast(err.message || 'Could not block sender');
        setBusy(btn, false);
      }
    });
  });
}

function wireSentMrCards(root) {
  root.querySelectorAll('[data-view-profile]').forEach((btn) => {
    btn.addEventListener('click', () => openUserProfileSheet(btn.dataset.viewProfile));
  });
  root.querySelectorAll('[data-mr-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, 'Deleting...');
      try {
        await api.deleteMessageRequest(btn.dataset.mrDelete);
        toast('Message request deleted');
        await loadMessageRequests();
      } catch (err) {
        toast(err.message || 'Could not delete message request');
        setBusy(btn, false);
      }
    });
  });
}

export function openSendMessageRequestSheet(targetUser, initialText = '') {
  if (!targetUser) return;
  openSheet({
    title: 'Send Message Request',
    body: `<div class="sheet-pad stack" style="gap:12px">
      <div class="request-target-banner">
        ${avatar(targetUser, { size: 'sm' })}
        <div class="request-card-meta">
          <div class="request-card-name truncate">${escapeHtml(targetUser.displayName || 'DARK CHAT User')} ${verifyBadge(targetUser.isVerified)}</div>
          <div class="request-card-sub truncate">${escapeHtml(targetUser.novaId || '')}</div>
        </div>
      </div>
      <div id="mr-compose-err" class="alert alert-error hidden"></div>
      <p class="muted" style="font-size:12.5px;line-height:1.45">
        You are not friends with this user yet. Send a message request — they can preview your message and choose to accept, decline, or block it.
      </p>
      <label class="field">
        <span class="field-label">Your message</span>
        <textarea class="textarea" id="mr-compose-text" rows="3" maxlength="2000" placeholder="Write a message request...">${escapeHtml(initialText)}</textarea>
      </label>
    </div>`,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button type="button" class="btn btn-ghost grow" id="mr-compose-cancel">Cancel</button>
      <button type="button" class="btn btn-primary grow" id="mr-compose-send">${icon('send')} Send Request</button>
    </div>`,
    onMount(sheet) {
      const errBox = sheet.querySelector('#mr-compose-err');
      const textarea = sheet.querySelector('#mr-compose-text');
      textarea?.focus();
      sheet.querySelector('#mr-compose-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#mr-compose-send')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const content = (textarea?.value || '').trim();
        errBox.classList.add('hidden');
        if (!content) {
          errBox.textContent = 'Enter a message to send';
          errBox.classList.remove('hidden');
          return;
        }
        setBusy(btn, true, 'Sending...');
        try {
          await api.sendMessageRequest({
            targetUserId: targetUser.id,
            novaId: targetUser.novaId,
            content
          });
          closeSheet();
          toast('Message request sent!', 'success');
          await loadMessageRequests();
        } catch (err) {
          if (err instanceof ApiError && err.data?.code === 'DIRECT_CHAT_ALLOWED' && err.data?.conversationId) {
            await refreshConversations();
            closeSheet();
            const conv = state.conversations.find((c) => c.id === err.data.conversationId);
            if (conv) emit('chat:open', conv);
            return;
          }
          errBox.textContent = err.message || 'Could not send message request';
          errBox.classList.remove('hidden');
          setBusy(btn, false);
        }
      });
    }
  });
}
