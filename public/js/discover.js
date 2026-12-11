// discover.js - find people, send friend requests, and start chats or message requests
import { api, ApiError } from './api.js';
import { state, emit, on } from './state.js';
import {
  $, avatar, icon, escapeHtml, emptyState, errorState, skeletonList, toast, verifyBadge
} from './ui.js';
import { openUserProfileSheet } from './profile.js';
import { openSendFriendRequestSheet } from './friends.js';

let els = {};
let seq = 0;
let discoverUsers = [];

export function initDiscover() {
  els = {
    hub: $('#discover-me-hub'),
    list: $('#discover-list'),
    search: $('#discover-search'),
    count: $('#discover-count')
  };
  els.search?.addEventListener('input', debounce(() => loadDiscover(), 260));
  $('#discover-add-fab')?.addEventListener('click', () => openSendFriendRequestSheet());
  on('me:updated', () => renderMeHub());
  on('friends:changed', () => {
    renderMeHub();
    const screen = $('#screen-discover');
    if (screen && !screen.hidden) loadDiscover();
  });
  on('user:profile-updated', (updated) => {
    if (!updated?.id) return;
    if (state.me && String(updated.id) === String(state.me.id)) renderMeHub();
    const hit = discoverUsers.find((u) => String(u.id) === String(updated.id));
    if (hit) {
      if (updated.displayName !== undefined) hit.displayName = updated.displayName;
      if (updated.avatarUrl !== undefined) hit.avatarUrl = updated.avatarUrl;
      if (updated.avatarColor !== undefined) hit.avatarColor = updated.avatarColor;
      if (updated.bio !== undefined) hit.bio = updated.bio;
      if (updated.isVerified !== undefined) hit.isVerified = updated.isVerified;
      const screen = $('#screen-discover');
      if (screen && !screen.hidden) renderDiscoverUsers();
    }
  });
  renderMeHub();
  renderIntro();
}

export function renderMeHub() {
  const hub = els.hub || $('#discover-me-hub');
  if (!hub) return;
  const me = state.me || {};
  const frCount = state.friendsData?.incoming?.length ?? state.friendsData?.unreadCount ?? 0;

  hub.innerHTML = `
    <div class="contacts-me-banner">
      <div class="contacts-me-avatar-wrap">${avatar(me, { size: 'lg' })}</div>
      <div class="contacts-me-copy">
        <div class="contacts-me-name truncate">${escapeHtml(me.displayName || 'DARK CHAT User')}</div>
        <button type="button" class="contacts-me-id" id="contacts-copy-id" title="Tap to copy DARK CHAT ID">${escapeHtml(me.novaId || 'DARK CHAT ID')}</button>
      </div>
      <button type="button" class="icon-btn contacts-me-info" id="contacts-open-profile" aria-label="Open My Profile" title="My Profile">
        ${icon('info')}
      </button>
    </div>
    <div class="contacts-quick-actions">
      <button type="button" class="contacts-qa-btn" id="contacts-qa-keypad">
        <span class="contacts-qa-circle">${icon('keypad')}</span>
        <span>Keypad</span>
      </button>
      <button type="button" class="contacts-qa-btn" id="contacts-qa-friends">
        <span class="contacts-qa-circle">${icon('heart')}${frCount > 0 ? `<span class="contacts-qa-badge">${frCount > 99 ? '99+' : frCount}</span>` : ''}</span>
        <span>Friends</span>
      </button>
      <button type="button" class="contacts-qa-btn" id="contacts-qa-invite">
        <span class="contacts-qa-circle">${icon('user-plus')}</span>
        <span>Invite</span>
      </button>
    </div>`;

  hub.querySelector('#contacts-copy-id')?.addEventListener('click', async () => {
    if (!me.novaId) return;
    try {
      await navigator.clipboard.writeText(me.novaId);
      toast('DARK CHAT ID copied', 'success');
    } catch { toast(me.novaId); }
  });
  hub.querySelector('#contacts-open-profile')?.addEventListener('click', () => emit('tab:show', 'profile'));
  hub.querySelector('#contacts-qa-keypad')?.addEventListener('click', () => emit('calls:keypad'));
  hub.querySelector('#contacts-qa-friends')?.addEventListener('click', () => emit('navigate:friend-requests', { tab: 'incoming' }));
  hub.querySelector('#contacts-qa-invite')?.addEventListener('click', async () => {
    const shareText = me.novaId
      ? `Add me on DARK CHAT! My DARK CHAT ID is: ${me.novaId}`
      : 'Join me on DARK CHAT for private messaging and calls.';
    const shareUrl = location.href.split('#')[0];
    if (navigator.share) {
      try {
        await navigator.share({ title: 'DARK CHAT', text: shareText, url: shareUrl });
        return;
      } catch (e) {
        if (e?.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(`${shareText} (${shareUrl})`);
      toast('Invite link & DARK CHAT ID copied!', 'success');
    } catch {
      toast(shareText);
    }
  });
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function renderIntro() {
  if (els.list) els.list.innerHTML = emptyState({
    iconName: 'compass',
    title: 'Find people on DARK CHAT',
    subtitle: 'Search by name or DARK CHAT ID to send a friend request or message request.'
  });
}

export async function loadDiscover() {
  let term = (els.search?.value || '').trim();
  if (term && /\d/.test(term)) {
    term = term.replace(/\s+/g, '');
  }
  const local = ++seq;
  if (!discoverUsers.length) els.list.innerHTML = skeletonList(6);
  try {
    const res = await api.discover(term);
    if (local !== seq) return;
    if (els.count) {
      const totalUsers = Number(res.totalUsers);
      els.count.textContent = Number.isFinite(totalUsers)
        ? `Total users: ${totalUsers.toLocaleString()}`
        : '';
    }
    discoverUsers = (res.users || []).filter((u) => String(u.id) !== String(state.me?.id));
    renderDiscoverUsers(term);
  } catch (err) {
    if (local !== seq) return;
    els.list.innerHTML = errorState({ title: 'Could not load people', subtitle: err.message, retryId: 'retry-discover' });
    $('#retry-discover')?.addEventListener('click', loadDiscover);
  }
}

function renderDiscoverUsers(term = (els.search?.value || '').trim()) {
  if (!els.list) return;
  if (!discoverUsers.length) {
    els.list.innerHTML = emptyState({
      iconName: 'users',
      title: term ? 'No one matches' : 'No one to show yet',
      subtitle: term ? 'Try a different name or DARK CHAT ID.' : 'When others join DARK CHAT they will appear here.'
    });
    return;
  }
  const friendsList = discoverUsers.filter((u) => u.friendshipStatus === 'friends');
  const othersList = discoverUsers.filter((u) => u.friendshipStatus !== 'friends');
  let html = '';
  if (friendsList.length) {
    html += `<div class="contacts-section-label">MY CONTACTS</div>
      <div class="grouped-card-list contacts-grouped-card">${friendsList.map(userCard).join('')}</div>`;
  }
  if (othersList.length) {
    html += `<div class="contacts-section-label">${friendsList.length ? 'ALL PEOPLE' : 'DARK CHAT CONTACTS'}</div>
      <div class="grouped-card-list contacts-grouped-card">${othersList.map(userCard).join('')}</div>`;
  }
  els.list.innerHTML = html;
  els.list.querySelectorAll('[data-open-profile]').forEach((el) => {
    el.addEventListener('click', () => openUserProfileSheet(el.dataset.openProfile));
  });
  els.list.querySelectorAll('[data-message-uid]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = discoverUsers.find((item) => String(item.id) === String(btn.dataset.messageUid));
      if (u) startChatOrRequest(u, btn);
    });
  });
  els.list.querySelectorAll('[data-friend-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = discoverUsers.find((item) => String(item.id) === String(btn.dataset.friendUid));
      if (u) handleFriendAction(u, btn.dataset.friendAction, btn);
    });
  });
}

function userCard(u) {
  let friendBtn = '';
  if (u.friendshipStatus === 'friends') {
    friendBtn = `<button type="button" class="btn btn-ghost btn-sm" data-open-profile="${escapeHtml(u.id)}">${icon('check')} Friends</button>`;
  } else if (u.friendshipStatus === 'outgoing_pending') {
    friendBtn = `<button type="button" class="btn btn-ghost btn-sm" data-friend-action="cancel" data-friend-uid="${escapeHtml(u.id)}">Requested</button>`;
  } else if (u.friendshipStatus === 'incoming_pending') {
    friendBtn = `<button type="button" class="btn btn-primary btn-sm" data-friend-action="accept" data-friend-uid="${escapeHtml(u.id)}">Accept</button>`;
  } else {
    friendBtn = `<button type="button" class="btn btn-ghost btn-sm" data-friend-action="add" data-friend-uid="${escapeHtml(u.id)}">${icon('user-plus')} Add</button>`;
  }

  let msgBtn = '';
  if (u.canMessageDirectly) {
    msgBtn = `<button type="button" class="follow-btn" data-message-uid="${escapeHtml(u.id)}" aria-label="Message ${escapeHtml(u.displayName || 'user')}">${icon('message')} Message</button>`;
  } else if (u.requiresMessageRequest) {
    msgBtn = `<button type="button" class="follow-btn" data-message-uid="${escapeHtml(u.id)}" aria-label="Send message request to ${escapeHtml(u.displayName || 'user')}">${icon('send')} Request</button>`;
  } else {
    msgBtn = `<button type="button" class="btn btn-ghost btn-sm" disabled title="Messaging restricted by user privacy">${icon('lock')} Private</button>`;
  }

  return `<div class="discover-card">
    <button type="button" class="avatar-wrap discover-profile-trigger" data-open-profile="${escapeHtml(u.id)}" aria-label="View profile">${avatar({ displayName: u.displayName, avatarUrl: u.avatarUrl, avatarColor: u.avatarColor })}</button>
    <div class="discover-head discover-profile-trigger" data-open-profile="${escapeHtml(u.id)}">
      <div class="discover-info">
        <div class="discover-name truncate">${escapeHtml(u.displayName || 'DARK CHAT User')} ${verifyBadge(u.isVerified)}</div>
        <div class="discover-handle truncate">${escapeHtml(u.novaId || '')}</div>
        ${u.bio ? `<div class="discover-bio truncate">${escapeHtml(u.bio)}</div>` : ''}
      </div>
    </div>
    <div class="discover-actions">${friendBtn}${msgBtn}</div>
  </div>`;
}

async function handleFriendAction(u, action, button) {
  button.disabled = true;
  try {
    if (action === 'add') {
      await api.sendFriendRequest({ targetUserId: u.id });
      toast(`Friend request sent to ${u.displayName || 'user'}`, 'success');
    } else if (action === 'cancel' && u.friendRequestId) {
      await api.cancelFriendRequest(u.friendRequestId);
      toast('Friend request cancelled');
    } else if (action === 'accept' && u.friendRequestId) {
      const res = await api.acceptFriendRequest(u.friendRequestId);
      if (state.me && typeof res.friendsCount === 'number') {
        state.me.friendsCount = res.friendsCount;
        emit('me:updated', state.me);
      }
      toast(`You and ${u.displayName || 'user'} are now friends!`, 'success');
      emit('status:refresh');
    }
    emit('friends:refresh');
    await loadDiscover();
  } catch (err) {
    toast(err.message || 'Could not update friend request');
  } finally {
    button.disabled = false;
  }
}

async function startChatOrRequest(u, button) {
  if (!u?.novaId) return;
  if (u.requiresMessageRequest && !u.canMessageDirectly) {
    emit('message-request:compose', { targetUser: u });
    return;
  }
  button.disabled = true;
  try {
    const res = await api.createDm(u.novaId);
    const refreshed = await api.conversations();
    state.conversations = refreshed.conversations || [];
    emit('conversations:changed');
    const conv = state.conversations.find((c) => c.id === res.conversationId);
    if (conv) emit('chat:open', conv);
    else toast('Chat ready');
  } catch (err) {
    if (err instanceof ApiError && err.data?.requiresMessageRequest) {
      emit('message-request:compose', { targetUser: err.data.targetUser || u });
    } else {
      toast(err.message || 'Could not start chat');
    }
  } finally {
    button.disabled = false;
  }
}

/** Open or create Saved Messages (notes to self) */
export async function openSavedMessages() {
  if (!state.me?.novaId) {
    toast('Sign in first');
    return;
  }
  try {
    const res = await api.createDm(state.me.novaId);
    const refreshed = await api.conversations();
    state.conversations = refreshed.conversations || [];
    emit('conversations:changed');
    const conv = state.conversations.find((c) => c.id === res.conversationId);
    if (conv) emit('chat:open', conv);
    else toast('Saved Messages ready');
  } catch (err) {
    toast(err.message || 'Could not open Saved Messages');
  }
}
