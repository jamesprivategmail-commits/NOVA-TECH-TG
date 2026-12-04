// friends.js - Dedicated Friends Requests & Friends management section
import { api, ApiError } from './api.js';
import { state, emit, on } from './state.js';
import {
  $, avatar, icon, escapeHtml, timeAgo, emptyState, errorState, skeletonList,
  toast, openSheet, closeSheet, confirmSheet, setBusy, verifyBadge
} from './ui.js';
import { openUserProfileSheet } from './profile.js';
import { refreshConversations } from './chats.js';

let els = {};
let activeSubTab = 'incoming'; // 'incoming' | 'sent' | 'friends'
let loadingFriends = false;

export function initFriends() {
  els = {
    screen: $('#screen-friend-requests'),
    backBtn: $('#fr-back-btn'),
    addBtn: $('#fr-add-btn'),
    subtabs: $('#fr-subtabs'),
    list: $('#fr-list'),
    discoverBtn: $('#discover-friend-req-btn'),
    discoverBadge: $('#discover-friend-req-badge'),
    drawerBadge: $('#drawer-friend-req-badge'),
    tabIncomingCount: $('#fr-tab-incoming-count'),
    tabSentCount: $('#fr-tab-sent-count'),
    tabFriendsCount: $('#fr-tab-friends-count')
  };

  els.backBtn?.addEventListener('click', () => emit('tab:show', 'discover'));
  els.addBtn?.addEventListener('click', openSendFriendRequestSheet);
  els.discoverBtn?.addEventListener('click', () => openFriendsScreen('incoming'));

  els.subtabs?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-fr-tab]');
    if (!btn) return;
    setActiveSubTab(btn.dataset.frTab);
  });

  on('auth:signed-in', () => loadFriendsData());
  on('tab:show', (tab) => {
    if (tab === 'friend-requests') {
      loadFriendsData();
    }
  });
  on('navigate:friend-requests', ({ tab } = {}) => {
    openFriendsScreen(tab || 'incoming');
  });
  on('friends:refresh', () => loadFriendsData());

  on('friend:request', (payload) => {
    loadFriendsData();
    const name = payload?.request?.user?.displayName || 'Someone';
    toast(`${name} sent you a friend request`);
  });

  on('friend:accepted', (payload) => {
    if (typeof payload?.friendsCount === 'number' && state.me) {
      state.me.friendsCount = payload.friendsCount;
      emit('me:updated', state.me);
    }
    loadFriendsData();
    const name = payload?.friend?.displayName || 'Someone';
    toast(`${name} and you are now friends!`, 'success');
  });

  on('friend:declined', () => loadFriendsData());
  on('friend:cancelled', () => loadFriendsData());
  on('friend:removed', (payload) => {
    if (typeof payload?.friendsCount === 'number' && state.me) {
      state.me.friendsCount = payload.friendsCount;
      emit('me:updated', state.me);
    }
    loadFriendsData();
  });
  on('friend:updated', () => loadFriendsData());
  on('user:profile-updated', (updatedUser) => {
    patchFriendsUserCache(updatedUser);
    renderFriendsScreen();
  });

  syncFriendBadges();
}

function patchFriendsUserCache(updated) {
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
  const data = state.friendsData;
  if (!data) return;
  (data.incoming || []).forEach((r) => patchUser(r.user));
  (data.sent || []).forEach((r) => patchUser(r.user));
  (data.friends || []).forEach((u) => patchUser(u));
}

function setActiveSubTab(tab) {
  if (!['incoming', 'sent', 'friends'].includes(tab)) tab = 'incoming';
  activeSubTab = tab;
  els.subtabs?.querySelectorAll('[data-fr-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.frTab === tab);
  });
  renderFriendsScreen();
}

export function openFriendsScreen(subTab = 'incoming') {
  activeSubTab = ['incoming', 'sent', 'friends'].includes(subTab) ? subTab : 'incoming';
  els.subtabs?.querySelectorAll('[data-fr-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.frTab === activeSubTab);
  });
  emit('tab:show', 'friend-requests');
}

export function syncFriendBadges(incomingCountOverride = null) {
  const incomingCount = incomingCountOverride !== null
    ? Number(incomingCountOverride) || 0
    : (state.friendsData?.incoming?.length ?? state.friendsData?.unreadCount ?? 0);
  const sentCount = state.friendsData?.sent?.length ?? 0;
  const friendsCount = state.friendsData?.friends?.length ?? state.friendsData?.friendsCount ?? 0;

  if (els.discoverBadge) {
    els.discoverBadge.textContent = incomingCount > 99 ? '99+' : String(incomingCount);
    els.discoverBadge.classList.toggle('hidden', incomingCount < 1);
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
  if (els.tabFriendsCount) {
    els.tabFriendsCount.textContent = String(friendsCount);
    els.tabFriendsCount.classList.toggle('hidden', friendsCount < 1);
  }
}

export async function loadFriendsData() {
  if (loadingFriends) return state.friendsData;
  loadingFriends = true;
  if (els.list && (!state.friendsData || (!state.friendsData.incoming.length && !state.friendsData.sent.length && !state.friendsData.friends.length))) {
    if (!els.screen?.hidden) els.list.innerHTML = skeletonList(4);
  }
  try {
    const res = await api.friends();
    state.friendsData = {
      incoming: res.incoming || [],
      sent: res.sent || [],
      friends: res.friends || [],
      unreadCount: res.unreadCount ?? (res.incoming || []).length,
      friendsCount: res.friendsCount ?? (res.friends || []).length
    };
    if (state.me) {
      state.me.friendsCount = state.friendsData.friendsCount;
    }
    syncFriendBadges();
    renderFriendsScreen();
    emit('friends:changed', state.friendsData);
    return state.friendsData;
  } catch (err) {
    if (!els.screen?.hidden && els.list) {
      els.list.innerHTML = errorState({
        title: 'Could not load friends requests',
        subtitle: err.message,
        retryId: 'fr-retry-btn'
      });
      $('#fr-retry-btn')?.addEventListener('click', loadFriendsData);
    }
    return state.friendsData;
  } finally {
    loadingFriends = false;
  }
}

function renderFriendsScreen() {
  if (!els.list) return;
  const data = state.friendsData || { incoming: [], sent: [], friends: [] };

  if (activeSubTab === 'incoming') {
    const list = data.incoming || [];
    if (!list.length) {
      els.list.innerHTML = emptyState({
        iconName: 'user-plus',
        title: 'No incoming friend requests',
        subtitle: 'When someone wants to connect with you as a friend, their request will appear here.',
        actionLabel: 'Send Friend Request',
        actionId: 'fr-empty-send-btn'
      });
      $('#fr-empty-send-btn')?.addEventListener('click', openSendFriendRequestSheet);
      return;
    }
    els.list.innerHTML = list.map(incomingCardHtml).join('');
    wireIncomingCards(els.list);
    return;
  }

  if (activeSubTab === 'sent') {
    const list = data.sent || [];
    if (!list.length) {
      els.list.innerHTML = emptyState({
        iconName: 'send',
        title: 'No sent friend requests',
        subtitle: 'Outgoing friend requests waiting for acceptance will appear here.',
        actionLabel: 'Add Friend by ID',
        actionId: 'fr-empty-send-btn'
      });
      $('#fr-empty-send-btn')?.addEventListener('click', openSendFriendRequestSheet);
      return;
    }
    els.list.innerHTML = list.map(sentCardHtml).join('');
    wireSentCards(els.list);
    return;
  }

  // Friends tab
  const friends = data.friends || [];
  if (!friends.length) {
    els.list.innerHTML = emptyState({
      iconName: 'users',
      title: 'No friends yet',
      subtitle: 'Accepted friend requests appear here. Only accepted friends can view your status updates and friends count.',
      actionLabel: 'Find People',
      actionId: 'fr-empty-discover-btn'
    });
    $('#fr-empty-discover-btn')?.addEventListener('click', () => emit('tab:show', 'discover'));
    return;
  }
  els.list.innerHTML = friends.map(friendCardHtml).join('');
  wireFriendCards(els.list);
}

function incomingCardHtml(req) {
  const u = req.user || {};
  return `<div class="request-card" data-fr-id="${escapeHtml(req.id)}" data-user-id="${escapeHtml(u.id || req.senderId)}">
    <div class="request-card-top">
      <button type="button" class="request-card-user" data-view-profile="${escapeHtml(u.id || req.senderId)}">
        ${avatar(u, { size: 'sm' })}
        <div class="request-card-meta">
          <div class="request-card-name truncate">${escapeHtml(u.displayName || 'DARK CHAT User')} ${verifyBadge(u.isVerified)}</div>
          <div class="request-card-sub truncate">${escapeHtml(u.novaId || '')} · ${escapeHtml(timeAgo(req.createdAt))}</div>
          ${u.bio ? `<div class="request-card-bio truncate">${escapeHtml(u.bio)}</div>` : ''}
        </div>
      </button>
      <button type="button" class="btn btn-ghost btn-sm" data-view-profile="${escapeHtml(u.id || req.senderId)}" title="View profile">Profile</button>
    </div>
    <div class="request-card-actions">
      <button type="button" class="btn btn-primary btn-sm grow" data-fr-accept="${escapeHtml(req.id)}">${icon('check')} Accept</button>
      <button type="button" class="btn btn-ghost btn-sm grow" data-fr-decline="${escapeHtml(req.id)}">Decline</button>
      <button type="button" class="btn btn-ghost btn-sm" data-fr-delete="${escapeHtml(req.id)}" title="Delete request" aria-label="Delete request">${icon('trash')}</button>
      <button type="button" class="btn btn-danger-ghost btn-sm" data-fr-block="${escapeHtml(req.id)}" data-user-name="${escapeHtml(u.displayName || 'this user')}" title="Block user" aria-label="Block user">${icon('ban')}</button>
    </div>
  </div>`;
}

function sentCardHtml(req) {
  const u = req.user || {};
  return `<div class="request-card" data-fr-id="${escapeHtml(req.id)}">
    <div class="request-card-top">
      <button type="button" class="request-card-user" data-view-profile="${escapeHtml(u.id || req.recipientId)}">
        ${avatar(u, { size: 'sm' })}
        <div class="request-card-meta">
          <div class="request-card-name truncate">${escapeHtml(u.displayName || 'DARK CHAT User')} ${verifyBadge(u.isVerified)}</div>
          <div class="request-card-sub truncate">${escapeHtml(u.novaId || '')} · Sent ${escapeHtml(timeAgo(req.createdAt))}</div>
        </div>
      </button>
      <span class="req-status-pill">Pending</span>
    </div>
    <div class="request-card-actions">
      <button type="button" class="btn btn-ghost btn-sm grow" data-view-profile="${escapeHtml(u.id || req.recipientId)}">View Profile</button>
      <button type="button" class="btn btn-danger-ghost btn-sm grow" data-fr-cancel="${escapeHtml(req.id)}">Cancel Request</button>
    </div>
  </div>`;
}

function friendCardHtml(u) {
  return `<div class="request-card" data-friend-id="${escapeHtml(u.id)}">
    <div class="request-card-top">
      <button type="button" class="request-card-user" data-view-profile="${escapeHtml(u.id)}">
        ${avatar(u, { size: 'sm' })}
        <div class="request-card-meta">
          <div class="request-card-name truncate">${escapeHtml(u.displayName || 'DARK CHAT User')} ${verifyBadge(u.isVerified)}</div>
          <div class="request-card-sub truncate">${escapeHtml(u.novaId || '')}</div>
          ${u.bio ? `<div class="request-card-bio truncate">${escapeHtml(u.bio)}</div>` : ''}
        </div>
      </button>
    </div>
    <div class="request-card-actions">
      <button type="button" class="btn btn-primary btn-sm grow" data-friend-message="${escapeHtml(u.novaId || '')}">${icon('message')} Message</button>
      <button type="button" class="btn btn-ghost btn-sm" data-view-profile="${escapeHtml(u.id)}">Profile</button>
      <button type="button" class="btn btn-danger-ghost btn-sm" data-friend-remove="${escapeHtml(u.id)}" data-user-name="${escapeHtml(u.displayName || 'this friend')}" title="Remove friend">Remove</button>
    </div>
  </div>`;
}

function wireIncomingCards(root) {
  root.querySelectorAll('[data-view-profile]').forEach((btn) => {
    btn.addEventListener('click', () => openUserProfileSheet(btn.dataset.viewProfile));
  });
  root.querySelectorAll('[data-fr-accept]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, 'Accepting...');
      try {
        const res = await api.acceptFriendRequest(btn.dataset.frAccept);
        if (state.me && typeof res.friendsCount === 'number') {
          state.me.friendsCount = res.friendsCount;
          emit('me:updated', state.me);
        }
        toast('Friend request accepted!', 'success');
        await loadFriendsData();
        emit('status:refresh');
      } catch (err) {
        toast(err.message || 'Could not accept friend request');
        setBusy(btn, false);
      }
    });
  });
  root.querySelectorAll('[data-fr-decline]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, 'Declining...');
      try {
        await api.declineFriendRequest(btn.dataset.frDecline);
        toast('Friend request declined');
        await loadFriendsData();
      } catch (err) {
        toast(err.message || 'Could not decline request');
        setBusy(btn, false);
      }
    });
  });
  root.querySelectorAll('[data-fr-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, '...');
      try {
        await api.deleteFriendRequest(btn.dataset.frDelete);
        toast('Friend request deleted');
        await loadFriendsData();
      } catch (err) {
        toast(err.message || 'Could not delete request');
        setBusy(btn, false);
      }
    });
  });
  root.querySelectorAll('[data-fr-block]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ok = await confirmSheet({
        title: 'Block user',
        message: `Block ${btn.dataset.userName || 'this user'}? They will no longer be able to send you friend or message requests.`,
        confirmText: 'Block',
        danger: true
      });
      if (!ok) return;
      setBusy(btn, true, '...');
      try {
        const res = await api.blockFriendRequest(btn.dataset.frBlock);
        if (res.blockedUserId) {
          state.settings.blockedUserIds = Array.from(new Set([...(state.settings.blockedUserIds || []), res.blockedUserId]));
        }
        toast('User blocked', 'success');
        await loadFriendsData();
        emit('status:refresh');
      } catch (err) {
        toast(err.message || 'Could not block user');
        setBusy(btn, false);
      }
    });
  });
}

function wireSentCards(root) {
  root.querySelectorAll('[data-view-profile]').forEach((btn) => {
    btn.addEventListener('click', () => openUserProfileSheet(btn.dataset.viewProfile));
  });
  root.querySelectorAll('[data-fr-cancel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      setBusy(btn, true, 'Cancelling...');
      try {
        await api.cancelFriendRequest(btn.dataset.frCancel);
        toast('Friend request cancelled');
        await loadFriendsData();
      } catch (err) {
        toast(err.message || 'Could not cancel request');
        setBusy(btn, false);
      }
    });
  });
}

function wireFriendCards(root) {
  root.querySelectorAll('[data-view-profile]').forEach((btn) => {
    btn.addEventListener('click', () => openUserProfileSheet(btn.dataset.viewProfile));
  });
  root.querySelectorAll('[data-friend-message]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const novaId = btn.dataset.friendMessage;
      if (!novaId) return;
      setBusy(btn, true, 'Opening...');
      try {
        const dm = await api.createDm(novaId);
        await refreshConversations();
        const conv = state.conversations.find((c) => c.id === dm.conversationId);
        if (conv) emit('chat:open', conv);
      } catch (err) {
        toast(err.message || 'Could not open chat');
      } finally {
        setBusy(btn, false);
      }
    });
  });
  root.querySelectorAll('[data-friend-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ok = await confirmSheet({
        title: 'Remove friend',
        message: `Remove ${btn.dataset.userName || 'this user'} from your friends? They will immediately lose access to your status updates and friends count.`,
        confirmText: 'Remove Friend',
        danger: true
      });
      if (!ok) return;
      setBusy(btn, true, 'Removing...');
      try {
        const res = await api.removeFriend(btn.dataset.friendRemove);
        if (state.me && typeof res.userFriendsCount === 'number') {
          state.me.friendsCount = res.userFriendsCount;
          emit('me:updated', state.me);
        }
        toast('Friend removed');
        await loadFriendsData();
        emit('status:refresh');
      } catch (err) {
        toast(err.message || 'Could not remove friend');
        setBusy(btn, false);
      }
    });
  });
}

export function openSendFriendRequestSheet() {
  openSheet({
    title: 'Add Friend',
    body: `<div class="sheet-pad stack" style="gap:12px">
      <div id="fr-send-err" class="alert alert-error hidden"></div>
      <label class="field">
        <span class="field-label">Recipient DARK CHAT ID</span>
        <input class="input" id="fr-send-novaid" placeholder="Enter user's DARK CHAT ID" autocomplete="off">
      </label>
      <p class="muted" style="font-size:12.5px">Sending a friend request does not grant access to their status updates until they accept it.</p>
    </div>`,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button type="button" class="btn btn-ghost grow" id="fr-send-cancel">Cancel</button>
      <button type="button" class="btn btn-primary grow" id="fr-send-submit">Send Friend Request</button>
    </div>`,
    onMount(sheet) {
      const errBox = sheet.querySelector('#fr-send-err');
      const input = sheet.querySelector('#fr-send-novaid');
      input?.focus();
      sheet.querySelector('#fr-send-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#fr-send-submit')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const novaId = (input?.value || '').trim();
        errBox.classList.add('hidden');
        if (!novaId) {
          errBox.textContent = 'Enter a DARK CHAT ID';
          errBox.classList.remove('hidden');
          return;
        }
        setBusy(btn, true, 'Sending...');
        try {
          await api.sendFriendRequest({ novaId });
          closeSheet();
          toast('Friend request sent!', 'success');
          await loadFriendsData();
        } catch (err) {
          if (err instanceof ApiError && err.data?.code === 'REVERSE_PENDING') {
            errBox.textContent = err.message;
            errBox.classList.remove('hidden');
            await loadFriendsData();
          } else {
            errBox.textContent = err.message || 'Could not send friend request';
            errBox.classList.remove('hidden');
          }
          setBusy(btn, false);
        }
      });
    }
  });
}
