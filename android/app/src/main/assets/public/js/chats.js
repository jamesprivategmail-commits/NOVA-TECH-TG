// chats.js - conversation list screen, chat folders, global filtered message search, and group creation
import { api, ApiError } from './api.js';
import { pref } from './settings.js';
import { state, emit, on, isUnread, totalUnreadCount, syncAllUnread, saveCachedConversations } from './state.js';
import { saveLocalKv } from './localDb.js';
import {
  $, avatar, icon, escapeHtml, timeAgo, formatTime, conversationTitle, conversationAvatarUser, conversationIsVerified, verifyBadge,
  emptyState, errorState, skeletonList, toast, openSheet, closeSheet, confirmSheet, setBusy, fileToDataUrl
} from './ui.js';

let els = {};
let searchDebounceTimer = null;

async function openNotesToSelf() {
  if (!state.me?.novaId) return toast('Sign in first');
  try {
    const res = await api.createDm(state.me.novaId);
    const refreshed = await api.conversations();
    state.conversations = refreshed.conversations || [];
    saveCachedConversations(state.conversations);
    emit('conversations:changed');
    const conv = state.conversations.find((c) => c.id === res.conversationId);
    if (conv) emit('chat:open', conv);
    else toast('Saved Messages ready');
  } catch (err) {
    toast(err.message || 'Could not open Saved Messages');
  }
}

export async function loadFolders() {
  try {
    const res = await api.folders();
    if (Array.isArray(res.folders)) {
      state.folders = res.folders;
      void saveLocalKv('folders', res.folders);
      renderFolderTabs();
      renderChats();
    }
  } catch {
    // non-fatal; default tabs still render
  }
}

function defaultFoldersFallback() {
  return [
    { id: 'all', name: 'All', system: true, filter: 'all' },
    { id: 'personal', name: 'Personal', system: true, filter: 'personal' },
    { id: 'groups', name: 'Groups', system: true, filter: 'groups' },
    { id: 'unread', name: 'Unread', system: true, filter: 'unread' },
    { id: 'work', name: 'Work', system: false, conversation_ids: [] }
  ];
}

function activeFolderList() {
  return state.folders && state.folders.length ? state.folders : defaultFoldersFallback();
}

function folderUnreadCount(folder) {
  let count = 0;
  for (const conv of state.conversations || []) {
    if (conv.archived || conv.type === 'channel') continue;
    if (!matchesFolder(conv, folder)) continue;
    if (isUnread(conv)) {
      const c = typeof state.unread[conv.id] === 'number' ? state.unread[conv.id] : (conv.unread_count || 1);
      count += Math.max(1, c);
    }
  }
  return count;
}

function matchesFolder(conv, folder) {
  if (!folder) return true;
  const fId = String(folder.id || folder.filter || 'all');
  if (fId === 'all') return true;
  if (fId === 'personal') return conv.type === 'dm' || conv.type === 'notes';
  if (fId === 'groups') return conv.type === 'group';
  if (fId === 'unread') return isUnread(conv);
  const ids = Array.isArray(folder.conversation_ids) ? folder.conversation_ids.map(String) : [];
  return ids.includes(String(conv.id));
}

export function renderFolderTabs() {
  if (!els.filters) return;
  const folders = activeFolderList();
  const isArchived = state.filter === 'archived';
  els.filters.innerHTML = folders.map((f) => {
    const active = !isArchived && String(state.activeFolderId) === String(f.id);
    const unread = f.id === 'unread' ? totalUnreadCount() : (f.id === 'all' ? 0 : folderUnreadCount(f));
    const badge = unread > 0 ? ` <span class="chip-count">${unread > 99 ? '99+' : unread}</span>` : '';
    return `<button type="button" class="chip${active ? ' active' : ''}${unread > 0 ? ' has-count' : ''}" data-folder-id="${escapeHtml(f.id)}" data-filter="${escapeHtml(f.filter || f.id)}" data-label="${escapeHtml(f.name)}">${escapeHtml(f.name)}${badge}</button>`;
  }).join('');
}

export function syncChatsMoreBadge() {
  const badge = $('#chats-more-badge');
  if (!badge) return;
  const notifCount = Number(state.unreadNotifications) || 0;
  const msgReqCount = Number(state.messageRequests?.incoming?.length ?? state.messageRequests?.unreadCount ?? 0) || 0;
  const total = notifCount + msgReqCount;
  badge.textContent = total > 99 ? '99+' : String(total);
  badge.classList.toggle('hidden', total < 1);
}

function closeChatsMoreMenu() {
  const menu = els.moreMenu || $('#chats-more-menu');
  const btn = els.moreBtn || $('#chats-more-btn');
  if (!menu) return;
  menu.classList.add('hidden');
  btn?.setAttribute('aria-expanded', 'false');
}

function toggleChatsMoreMenu(force) {
  const menu = els.moreMenu || $('#chats-more-menu');
  const btn = els.moreBtn || $('#chats-more-btn');
  if (!menu) return;
  const open = typeof force === 'boolean' ? force : menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !open);
  btn?.setAttribute('aria-expanded', open ? 'true' : 'false');
}

export function initChats() {
  els = {
    list: $('#chats-list'),
    search: $('#chats-search'),
    filters: $('#chat-filters'),
    foldersManageBtn: $('#folders-manage-btn'),
    moreWrap: $('#chats-more-wrap'),
    moreBtn: $('#chats-more-btn'),
    moreMenu: $('#chats-more-menu'),
    globalSearchBtn: $('#chats-global-search-btn'),
    newGroupBtn: $('#new-group-btn'),
    requestsStrip: $('#chats-requests-strip'),
    newBtn: $('#new-chat-btn'),
    updatesBtn: $('#header-updates-btn'),
    archiveBackBtn: $('#archive-back-btn')
  };

  els.search?.addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => renderChats(), 120);
  });

  els.filters?.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.filter = chip.dataset.filter || chip.dataset.folderId || 'all';
    state.activeFolderId = chip.dataset.folderId || state.filter;
    syncArchiveUi();
    renderFolderTabs();
    renderChats();
  });

  els.moreBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleChatsMoreMenu();
  });
  els.moreMenu?.addEventListener('click', (e) => {
    if (e.target.closest('.header-submenu-item')) {
      closeChatsMoreMenu();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!els.moreMenu || els.moreMenu.classList.contains('hidden')) return;
    if (!els.moreWrap?.contains(e.target)) closeChatsMoreMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.moreMenu && !els.moreMenu.classList.contains('hidden')) {
      closeChatsMoreMenu();
    }
  });

  els.foldersManageBtn?.addEventListener('click', openFolderManagerSheet);
  els.globalSearchBtn?.addEventListener('click', openGlobalSearchSheet);
  els.newGroupBtn?.addEventListener('click', openNewGroupSheet);
  els.archiveBackBtn?.addEventListener('click', exitArchiveMode);

  const adminBtn = $('#admin-btn') || $('#drawer-admin');
  if (adminBtn) {
    const isAdmin = Boolean(state.me?.isAdmin);
    adminBtn.hidden = !isAdmin;
    adminBtn.classList.toggle('hidden', !isAdmin);
    if (adminBtn.id === 'admin-btn') {
      adminBtn.addEventListener('click', () => emit('admin:open-panel'));
    }
  }
  els.newBtn?.addEventListener('click', openNewChatSheet);
  $('#chats-new-fab')?.addEventListener('click', openNewChatSheet);
  els.updatesBtn?.addEventListener('click', () => emit('tab:show', 'posts'));
  on('chats:manage-folders', openFolderManagerSheet);
  on('chats:new-group', openNewGroupSheet);
  on('chats:open-archived', () => {
    emit('tab:show', 'chats');
    state.filter = 'archived';
    renderFolderTabs();
    renderChats();
  });

  on('conversations:changed', () => { renderFolderTabs(); renderChats(); updateChatsNavDot(); });
  on('ai:changed', () => renderChats());
  on('folders:refresh', loadFolders);
  on('friends:changed', () => renderRequestsStrip());
  on('message-requests:changed', () => { renderRequestsStrip(); syncChatsMoreBadge(); });
  on('notifications:changed', syncChatsMoreBadge);
  on('header:badges-sync', syncChatsMoreBadge);
  on('me:updated', renderMeHeader);
  on('tab:show', closeChatsMoreMenu);
  on('unread:changed', () => { renderFolderTabs(); updateChatsNavDot(); });
  on('settings:changed', () => { renderChats(); renderFolderTabs(); updateChatsNavDot(); });
  on('chat:open', (conv) => {
    closeChatsMoreMenu();
    els.list?.querySelectorAll('[data-conv]').forEach((row) => {
      row.classList.toggle('active-chat', conv && row.dataset.conv === String(conv.id));
    });
    els.list?.querySelectorAll('[data-ai-chat]').forEach((row) => row.classList.remove('active-chat'));
  });
  on('call:group:active-updated', (payload) => {
    state.activeCalls = state.activeCalls || {};
    state.activeCalls[payload.conversationId] = payload;
    renderChats();
  });
  on('call:group:ended', (payload) => {
    if (state.activeCalls) delete state.activeCalls[payload.conversationId];
    renderChats();
  });
  on('presence', ({ userId, online }) => {
    state.presence[userId] = online;
    updatePresenceDots();
  });

  renderFolderTabs();
  renderChats();
  renderRequestsStrip();
  updateChatsNavDot();
  syncChatsMoreBadge();
}

export function renderRequestsStrip() {
  const strip = els.requestsStrip || $('#chats-requests-strip');
  if (!strip) return;
  const msgCount = state.messageRequests?.incoming?.length ?? state.messageRequests?.unreadCount ?? 0;
  const frCount = state.friendsData?.incoming?.length ?? state.friendsData?.unreadCount ?? 0;
  if (msgCount < 1 && frCount < 1) {
    strip.innerHTML = '';
    strip.classList.add('hidden');
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = `
    ${msgCount > 0 ? `<button type="button" class="request-strip-pill" id="strip-msg-req">
      ${icon('message')} <span>Message Requests</span> <b>${msgCount}</b>
    </button>` : ''}
    ${frCount > 0 ? `<button type="button" class="request-strip-pill" id="strip-fr-req">
      ${icon('user-plus')} <span>Friends Requests</span> <b>${frCount}</b>
    </button>` : ''}
  `;
  strip.querySelector('#strip-msg-req')?.addEventListener('click', () => emit('navigate:message-requests', { tab: 'incoming' }));
  strip.querySelector('#strip-fr-req')?.addEventListener('click', () => emit('navigate:friend-requests', { tab: 'incoming' }));
}

function updateChatsNavDot() {
  const dot = $('#nav-dot-chats');
  if (!dot) return;
  const total = pref('showUnreadBadges', true) ? totalUnreadCount() : 0;
  dot.classList.toggle('hidden', total < 1);
  dot.textContent = total > 99 ? '99+' : (total > 0 ? String(total) : '');
}

export function setConversations(list) {
  state.conversations = Array.isArray(list) ? list : [];
  for (const conv of state.conversations) {
    if (conv.marked_unread) {
      state.unread[conv.id] = Math.max(1, conv.unread_count || 1);
      conv.unread_count = state.unread[conv.id];
      continue;
    }
    const isMine = conv.last_sender_id && state.me?.id && String(conv.last_sender_id) === String(state.me.id);
    if (isMine) {
      state.unread[conv.id] = 0;
      conv.unread_count = 0;
    } else if (typeof conv.unread_count === 'number') {
      state.unread[conv.id] = conv.unread_count;
    } else {
      state.unread[conv.id] = 0;
      conv.unread_count = 0;
    }
  }
  syncAllUnread(state.unread);
  saveCachedConversations(state.conversations);
  emit('conversations:changed');
}

export function renderMeHeader() {
  const me = state.me;
  if (!me) return;
  const node = $('#me-avatar');
  if (node) node.outerHTML = avatar(me, { size: 'sm', id: 'me-avatar' });
  const sub = $('#me-id-sub');
  if (sub) sub.textContent = me.novaId || '';
  const adminBtn = $('#admin-btn') || $('#drawer-admin');
  if (adminBtn) {
    adminBtn.hidden = !me.isAdmin;
    adminBtn.classList.toggle('hidden', !me.isAdmin);
  }
}

function updatePresenceDots() {
  els.list?.querySelectorAll('[data-presence-user]').forEach((dot) => {
    const uid = dot.getAttribute('data-presence-user');
    dot.classList.toggle('hidden', !state.presence[uid]);
  });
}

function filteredConversations() {
  const term = (els.search?.value || '').trim().toLowerCase();
  const folder = activeFolderList().find((f) => String(f.id) === String(state.activeFolderId));
  const list = state.conversations.filter((conv) => {
    if (conv.type === 'channel') return false;
    if (state.filter === 'archived') {
      if (!conv.archived) return false;
    } else {
      if (conv.archived) return false;
      if (folder && !matchesFolder(conv, folder)) return false;
    }
    if (!term) return true;
    const hay = [
      conversationTitle(conv),
      conv.last_message,
      conv.other_user?.nova_id,
      conv.invite_code
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(term);
  });

  list.sort((a, b) => {
    if (a.type === 'notes' && b.type !== 'notes') return -1;
    if (b.type === 'notes' && a.type !== 'notes') return 1;
    if (a.pinned && !b.pinned) return -1;
    if (b.pinned && !a.pinned) return 1;
    return 0;
  });
  return list;
}

function previewHtml(conv) {
  if (!conv.last_message) return `<span class="truncate">No messages yet</span>`;
  const mine = conv.last_sender_id === state.me?.id;
  const prefix = mine ? 'You: ' : '';
  const body = conv.last_message;
  const hasMedia = !body || /^(📷 Photo|Voice note|Attachment|Sticker|🎥 Video|👁️ View once|💻 Code)/.test(body);
  const mediaIcon = body === '📷 Photo' ? icon('image')
    : body === 'Voice note' ? icon('mic')
    : body.startsWith('💻') ? icon('code')
    : (hasMedia ? icon('file') : '');
  return `${mediaIcon}<span class="truncate">${escapeHtml(prefix + body)}</span>`;
}

function conversationRow(conv) {
  const isMine = conv.last_sender_id && state.me?.id && String(conv.last_sender_id) === String(state.me.id);
  const unreadCount = conv.marked_unread
    ? Math.max(1, (typeof state.unread[conv.id] === 'number' ? state.unread[conv.id] : (conv.unread_count || 1)))
    : (isMine ? 0 : ((typeof state.unread[conv.id] === 'number') ? state.unread[conv.id] : (conv.unread_count || 0)));
  const user = conversationAvatarUser(conv);
  const typeLabel = conv.type === 'group' ? 'Group'
    : conv.type === 'channel' ? 'Channel'
    : conv.type === 'notes' ? 'Saved Notes' : '';
  const pin = conv.pinned ? `<span class="pin-flag">${icon('pin')}</span>` : '';
  const metaParts = [];
  if (typeLabel) metaParts.push(escapeHtml(typeLabel));
  if (conv.archived) metaParts.push('Archived');
  const online = conv.type === 'dm' && conv.other_user && !conv.other_user.hide_online && state.presence[conv.other_user.id];
  const liveCall = state.activeCalls && state.activeCalls[conv.id] && state.activeCalls[conv.id].active
    ? `<span class="meta-live-call"><span class="meta-live-dot" aria-hidden="true"></span>Live call (${state.activeCalls[conv.id].count || 1})</span>`
    : '';
  const metaLine = [liveCall, ...metaParts].filter(Boolean).join(' · ');
  const isActive = state.activeConv && String(state.activeConv.id) === String(conv.id);
  return `<button class="chat-row${unreadCount > 0 ? ' is-unread' : ''}${isActive ? ' active-chat' : ''}" data-conv="${escapeHtml(conv.id)}">
    <span class="avatar-wrap">
      ${avatar(user)}
      ${online ? `<span class="online-dot" data-presence-user="${escapeHtml(conv.other_user.id)}"></span>` : ''}
    </span>
    <span class="chat-info">
      <span class="chat-top">
        ${pin}
        <span class="chat-name truncate">${escapeHtml(conversationTitle(conv))} ${verifyBadge(conversationIsVerified(conv))}</span>
        <span class="chat-time">${escapeHtml(timeAgo(conv.last_message_at))}</span>
      </span>
      <span class="chat-bottom">
        <span class="chat-preview">${previewHtml(conv)}</span>
        ${unreadCount > 0 && pref('showUnreadBadges', true) ? `<span class="unread" aria-label="${unreadCount} unread">${unreadCount > 99 ? '99+' : unreadCount}</span>` : ''}
      </span>
      ${metaLine ? `<span class="chat-meta-inline">${metaLine}</span>` : ''}
    </span>
  </button>`;
}

export function exitArchiveMode() {
  state.filter = 'all';
  state.activeFolderId = 'all';
  const chatsScreen = document.getElementById('screen-chats');
  chatsScreen?.classList.remove('archive-mode');
  const title = chatsScreen?.querySelector('.header-title');
  if (title) title.textContent = 'DARK CHAT';
  const backBtn = document.getElementById('archive-back-btn');
  if (backBtn) backBtn.classList.add('hidden');
  const adminBtn = document.getElementById('admin-btn') || document.getElementById('drawer-admin');
  if (adminBtn) {
    const isAdmin = Boolean(state.me?.isAdmin);
    adminBtn.hidden = !isAdmin;
    adminBtn.classList.toggle('hidden', !isAdmin);
  }
  renderFolderTabs();
  if (els.list) els.list._renderedHtml = null;
  renderChats();
}

export function syncArchiveUi() {
  const isArchived = state.filter === 'archived';
  const chatsScreen = document.getElementById('screen-chats');
  chatsScreen?.classList.toggle('archive-mode', isArchived);
  const title = chatsScreen?.querySelector('.header-title');
  if (title) title.textContent = isArchived ? 'Archived Chats' : 'DARK CHAT';
  const backBtn = document.getElementById('archive-back-btn');
  if (backBtn) backBtn.classList.toggle('hidden', !isArchived);
  const adminBtn = document.getElementById('admin-btn') || document.getElementById('drawer-admin');
  if (adminBtn) {
    const isAdmin = Boolean(state.me?.isAdmin);
    adminBtn.hidden = !isAdmin;
    adminBtn.classList.toggle('hidden', !isAdmin);
  }
}

function shouldShowDarkAiEntry() {
  if (state.filter === 'archived') return false;
  const fId = String(state.activeFolderId || state.filter || 'all');
  if (fId !== 'all' && fId !== 'personal') return false;
  const term = (els.search?.value || '').trim().toLowerCase();
  if (!term) return true;
  const summary = state.aiSummary || {};
  const hay = [
    'dark ai',
    'ai assistant',
    'codex',
    summary.title,
    summary.preview,
    summary.model
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(term);
}

function darkAiRowHtml() {
  if (!shouldShowDarkAiEntry()) return '';
  const summary = state.aiSummary || {};
  const preview = summary.preview || (summary.title && summary.title !== 'New AI Chat' ? summary.title : 'AI chat, code, ZIP & file tools');
  const model = summary.model || 'gpt-6-sol';
  const timeText = summary.updatedAt ? timeAgo(summary.updatedAt) : '';
  const isActive = Boolean(state.aiChatOpen);
  return `<button type="button" class="chat-row${isActive ? ' active-chat' : ''}" id="ai-chat-entry" data-ai-chat="true">
    <span class="avatar-wrap">
      <span class="avatar ai-entry-avatar">${icon('sparkles')}</span>
    </span>
    <span class="chat-info">
      <span class="chat-top">
        <span class="pin-flag">${icon('pin')}</span>
        <span class="chat-name truncate">DARK AI ${verifyBadge(true)}</span>
        <span class="chat-time">${escapeHtml(timeText)}</span>
      </span>
      <span class="chat-bottom">
        <span class="chat-preview"><span class="truncate">${escapeHtml(preview)}</span></span>
      </span>
      <span class="chat-meta-inline">AI Assistant · ${escapeHtml(model)}</span>
    </span>
  </button>`;
}

export function renderChats() {
  if (!els.list) return;
  syncArchiveUi();
  const list = filteredConversations();
  const isArchived = state.filter === 'archived';
  const aiEntryHtml = darkAiRowHtml();
  const archiveEntry = isArchived ? '' : `<button class="archived-entry" id="archived-entry" type="button">
    <span class="archived-entry-icon"><svg class="icon"><use href="#i-archive"></use></svg></span>
    <span class="archived-entry-copy"><b>Archived Chats</b><small>View archived conversations</small></span>
  </button>`;
  const archiveBackBanner = isArchived ? `<div class="archive-header-banner">
    <button class="archive-back-inline" id="archive-back-inline" type="button">
      <svg class="icon"><use href="#i-arrow-left"></use></svg>
      <span>Back to All Chats</span>
    </button>
  </div>` : '';

  if (!state.conversations.length && !aiEntryHtml) {
    const emptyHtml = archiveBackBanner + archiveEntry + emptyState({
      iconName: 'message',
      title: 'No conversations yet',
      subtitle: 'Start a chat with a friend\'s DARK CHAT ID or create a new group.',
      actionLabel: 'New chat',
      actionId: 'empty-new-chat'
    });
    els.list.innerHTML = emptyHtml;
    els.list._renderedHtml = emptyHtml;
    $('#empty-new-chat')?.addEventListener('click', openNewChatSheet);
    wireArchiveButtons();
    return;
  }
  if (!list.length && !aiEntryHtml) {
    const archivedEmpty = state.filter === 'archived';
    const unreadEmpty = state.activeFolderId === 'unread';
    const emptyHtml = archiveBackBanner + archiveEntry + emptyState({
      iconName: archivedEmpty ? 'bookmark' : (unreadEmpty ? 'message' : 'folder'),
      title: archivedEmpty ? 'No archived chats' : (unreadEmpty ? 'No unread chats' : 'No chats in this folder'),
      subtitle: archivedEmpty
        ? 'Archive a chat from its options menu to hide it from the main list.'
        : (unreadEmpty ? 'You are all caught up.' : 'Add chats to this folder using the folder manager or adjust your search.')
    });
    els.list.innerHTML = emptyHtml;
    els.list._renderedHtml = emptyHtml;
    wireArchiveButtons();
    return;
  }
  const privacyFooter = `<div class="chats-privacy-footer">${icon('lock')}<span>Your messages are private and encrypted in transit</span></div>`;
  const nextHtml = archiveBackBanner + archiveEntry + aiEntryHtml + list.map(conversationRow).join('') + privacyFooter;
  if (els.list._renderedHtml !== nextHtml) {
    els.list.innerHTML = nextHtml;
    els.list._renderedHtml = nextHtml;
    wireArchiveButtons();
    els.list.querySelector('[data-ai-chat]')?.addEventListener('click', () => emit('ai:open'));
    els.list.querySelectorAll('[data-conv]').forEach((row) => {
      row.addEventListener('click', () => {
        const conv = state.conversations.find((c) => c.id === row.dataset.conv);
        if (conv) emit('chat:open', conv);
      });
    });
  }
  updatePresenceDots();
}

function wireArchiveButtons() {
  els.list?.querySelector('#archived-entry')?.addEventListener('click', () => {
    state.filter = 'archived';
    renderFolderTabs();
    syncArchiveUi();
    if (els.list) els.list._renderedHtml = null;
    renderChats();
  });
  els.list?.querySelector('#archive-back-inline')?.addEventListener('click', exitArchiveMode);
}

export function showChatsLoading() {
  if (els.list && (!state.conversations || !state.conversations.length)) {
    els.list.innerHTML = skeletonList(7);
  }
}

export function showChatsError(message) {
  if (!els.list) return;
  els.list.innerHTML = errorState({ title: 'Could not load chats', subtitle: message, retryId: 'retry-chats' });
  $('#retry-chats')?.addEventListener('click', () => emit('data:refresh-conversations'));
}

// ---------------- Global Message Search across all conversations ----------------
export function openGlobalSearchSheet() {
  let activeFilter = 'all';
  let timer = null;
  let seq = 0;

  openSheet({
    title: 'Search Messages',
    body: `
      <div class="sheet-pad stack" style="gap:10px">
        <label class="search" style="margin:0">
          <svg class="icon"><use href="#i-search"></use></svg>
          <input id="global-msg-q" type="search" placeholder="Search text, filenames, links, code..." autocomplete="off">
        </label>
        <div class="chips" id="global-msg-filters" style="padding:0">
          <button type="button" class="chip active" data-gf="all">All</button>
          <button type="button" class="chip" data-gf="media">Photos &amp; Videos</button>
          <button type="button" class="chip" data-gf="files">Documents &amp; Files</button>
          <button type="button" class="chip" data-gf="links">Links</button>
          <button type="button" class="chip" data-gf="voice">Voice</button>
          <button type="button" class="chip" data-gf="code">Code Snippets</button>
        </div>
      </div>
      <div class="sheet-body" id="global-msg-results"></div>
    `,
    onMount(sheet) {
      const qInput = sheet.querySelector('#global-msg-q');
      const resultsBox = sheet.querySelector('#global-msg-results');
      const filterRow = sheet.querySelector('#global-msg-filters');
      qInput?.focus();

      const runSearch = async () => {
        const q = qInput?.value.trim() || '';
        if (!q && activeFilter === 'all') {
          resultsBox.innerHTML = emptyState({
            iconName: 'search',
            title: 'Search across your chats',
            subtitle: 'Enter a keyword or pick a filter like Photos & Videos, Documents, Links, Voice, or Code.'
          });
          return;
        }
        const mySeq = ++seq;
        resultsBox.innerHTML = skeletonList(4);
        try {
          const res = await api.searchGlobal(q, activeFilter);
          if (mySeq !== seq) return;
          const items = res.results || [];
          if (!items.length) {
            resultsBox.innerHTML = emptyState({
              iconName: 'search',
              title: 'No matching messages',
              subtitle: 'Try a different keyword or filter.'
            });
            return;
          }
          resultsBox.innerHTML = items.map((m) => {
            const label = m.content || m.file_name || m.code_snippet?.filename || (m.media_type ? `[${m.media_type}]` : 'Message');
            return `<button type="button" class="option" data-jump-conv="${escapeHtml(m.conversation_id)}" data-jump-msg="${escapeHtml(m.id)}">
              <span class="option-icon">${icon(m.media_type === 'code' ? 'code' : m.media_type === 'voice' ? 'mic' : m.media_type === 'image' ? 'image' : 'message')}</span>
              <span class="option-copy">
                <b>${escapeHtml(m.conversation_title || 'Chat')} · <span class="muted">${escapeHtml(m.display_name || 'User')}</span></b>
                <small class="truncate">${escapeHtml(label)}</small>
              </span>
              <span class="muted" style="font-size:11.5px;flex-shrink:0">${escapeHtml(formatTime(m.created_at))}</span>
            </button>`;
          }).join('');
          resultsBox.querySelectorAll('[data-jump-msg]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const cid = btn.dataset.jumpConv;
              const mid = btn.dataset.jumpMsg;
              closeSheet();
              const conv = state.conversations.find((c) => String(c.id) === String(cid));
              if (conv) {
                emit('chat:open-and-scroll', { conv, messageId: mid });
              }
            });
          });
        } catch (err) {
          resultsBox.innerHTML = `<div class="sheet-pad alert alert-error">${escapeHtml(err.message || 'Search failed')}</div>`;
        }
      };

      qInput?.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(runSearch, 250);
      });
      filterRow?.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-gf]');
        if (!chip) return;
        activeFilter = chip.dataset.gf;
        filterRow.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
        runSearch();
      });
      runSearch();
    }
  });
}

// ---------------- Chat Folder Manager Sheet ----------------
export function openFolderManagerSheet() {
  const renderList = async (sheet) => {
    const body = sheet.querySelector('#folder-mgr-list');
    if (!body) return;
    const folders = activeFolderList();
    body.innerHTML = folders.map((f, idx) => {
      const isSys = Boolean(f.system);
      const count = isSys ? (f.id === 'all' ? 'All chats' : 'Auto-filtered') : `${(f.conversation_ids || []).length} chats`;
      return `<div class="folder-mgr-row">
        <div class="folder-mgr-info">
          <b>${escapeHtml(f.name)}</b>
          <small class="muted">${escapeHtml(count)}</small>
        </div>
        <div class="folder-mgr-actions">
          ${idx > 0 ? `<button type="button" class="icon-btn" data-f-up="${escapeHtml(f.id)}" title="Move left">${icon('arrow-up')}</button>` : ''}
          ${idx < folders.length - 1 ? `<button type="button" class="icon-btn" data-f-down="${escapeHtml(f.id)}" title="Move right">${icon('arrow-down')}</button>` : ''}
          ${!isSys ? `<button type="button" class="btn btn-ghost btn-sm" data-f-edit="${escapeHtml(f.id)}">Edit</button>` : ''}
          ${!isSys ? `<button type="button" class="icon-btn" data-f-del="${escapeHtml(f.id)}" title="Delete folder" style="color:var(--danger)">${icon('trash')}</button>` : ''}
        </div>
      </div>`;
    }).join('');

    const reorder = async (id, delta) => {
      const ids = folders.map((f) => String(f.id));
      const i = ids.indexOf(String(id));
      const target = i + delta;
      if (i < 0 || target < 0 || target >= ids.length) return;
      const [moved] = ids.splice(i, 1);
      ids.splice(target, 0, moved);
      try {
        const res = await api.reorderFolders(ids);
        state.folders = res.folders || state.folders;
        renderFolderTabs();
        renderList(sheet);
      } catch (err) { toast(err.message || 'Could not reorder folders'); }
    };

    body.querySelectorAll('[data-f-up]').forEach((b) => b.addEventListener('click', () => reorder(b.dataset.fUp, -1)));
    body.querySelectorAll('[data-f-down]').forEach((b) => b.addEventListener('click', () => reorder(b.dataset.fDown, 1)));
    body.querySelectorAll('[data-f-edit]').forEach((b) => b.addEventListener('click', () => {
      const folder = folders.find((f) => String(f.id) === String(b.dataset.fEdit));
      if (folder) openFolderEditSheet(folder);
    }));
    body.querySelectorAll('[data-f-del]').forEach((b) => b.addEventListener('click', async () => {
      const folder = folders.find((f) => String(f.id) === String(b.dataset.fDel));
      if (!folder) return;
      const ok = await confirmSheet({
        title: `Delete folder "${folder.name}"?`,
        message: 'Deleting a folder only removes the folder organization. Your conversations and messages remain intact.',
        confirmText: 'Delete Folder',
        danger: true
      });
      if (!ok) return;
      try {
        const res = await api.deleteFolder(folder.id);
        state.folders = res.folders || [];
        if (String(state.activeFolderId) === String(folder.id)) {
          state.activeFolderId = 'all';
          state.filter = 'all';
        }
        renderFolderTabs();
        renderChats();
        openFolderManagerSheet();
        toast('Folder deleted', 'success');
      } catch (err) {
        toast(err.message || 'Could not delete folder');
      }
    }));
  };

  openSheet({
    title: 'Chat Folders',
    body: `
      <div class="sheet-pad">
        <div class="muted" style="font-size:12.5px;margin-bottom:8px">Organize chats into tabs. Deleting a folder never deletes conversations.</div>
        <div id="folder-mgr-list" class="stack" style="gap:8px"></div>
      </div>
    `,
    footer: `<div class="sheet-pad"><button type="button" class="btn btn-primary btn-block" id="folder-create-btn">${icon('plus')} Create New Folder</button></div>`,
    onMount(sheet) {
      renderList(sheet);
      sheet.querySelector('#folder-create-btn')?.addEventListener('click', () => openFolderEditSheet(null));
    }
  });
}

function openFolderEditSheet(existingFolder = null) {
  const isEdit = Boolean(existingFolder);
  const selectedIds = new Set((existingFolder?.conversation_ids || []).map(String));
  const eligible = (state.conversations || []).filter((c) => c.type !== 'channel');

  openSheet({
    title: isEdit ? `Edit "${escapeHtml(existingFolder.name)}"` : 'Create Folder',
    body: `
      <div class="sheet-pad stack" style="gap:12px">
        <label class="field">
          <span class="field-label">Folder Name</span>
          <input class="input" id="folder-name-input" maxlength="40" value="${escapeHtml(existingFolder?.name || '')}" placeholder="e.g. Clients, Family, Projects">
        </label>
        <div class="field-label">Included Chats (${eligible.length})</div>
        <div class="stack" style="gap:4px;max-height:260px;overflow:auto">
          ${eligible.map((c) => `
            <label class="option" style="padding:8px 10px;border:1px solid var(--line);border-radius:10px">
              <input type="checkbox" class="folder-chat-pick" value="${escapeHtml(c.id)}" ${selectedIds.has(String(c.id)) ? 'checked' : ''}>
              <span>${avatar(conversationAvatarUser(c), { size: 'sm' })}</span>
              <span class="option-copy"><b>${escapeHtml(conversationTitle(c))}</b><small>${escapeHtml(c.type)}</small></span>
            </label>
          `).join('') || '<div class="muted">No conversations available yet.</div>'}
        </div>
      </div>
    `,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button type="button" class="btn btn-ghost grow" id="folder-edit-cancel">Cancel</button>
      <button type="button" class="btn btn-primary grow" id="folder-edit-save">${isEdit ? 'Save Folder' : 'Create Folder'}</button>
    </div>`,
    onMount(sheet) {
      sheet.querySelector('#folder-edit-cancel')?.addEventListener('click', openFolderManagerSheet);
      sheet.querySelector('#folder-edit-save')?.addEventListener('click', async (e) => {
        const name = sheet.querySelector('#folder-name-input')?.value.trim();
        if (!name) { toast('Enter a folder name'); return; }
        const conversationIds = Array.from(sheet.querySelectorAll('.folder-chat-pick:checked')).map((el) => el.value);
        setBusy(e.currentTarget, true, 'Saving...');
        try {
          if (isEdit) {
            const res = await api.updateFolder(existingFolder.id, { name, conversationIds });
            state.folders = res.folders || state.folders;
          } else {
            const res = await api.createFolder(name, conversationIds);
            state.folders = res.folders || state.folders;
          }
          renderFolderTabs();
          renderChats();
          toast(isEdit ? 'Folder updated' : 'Folder created', 'success');
          openFolderManagerSheet();
        } catch (err) {
          toast(err.message || 'Could not save folder');
          setBusy(e.currentTarget, false);
        }
      });
    }
  });
}

// ---------------- New Group Creation Flow ----------------
export async function openNewGroupSheet() {
  let avatarData = null;
  let avatarMime = null;
  let friends = state.friendsData?.friends || [];
  if (!friends.length) {
    try {
      const fRes = await api.friends();
      friends = fRes.friends || [];
    } catch { /* fallback */ }
  }

  openSheet({
    title: 'New Group',
    body: `
      <div class="sheet-pad stack" style="gap:12px">
        <div id="ng-error" class="alert alert-error hidden"></div>
        <div class="row" style="gap:12px;align-items:center">
          <button type="button" class="group-avatar-picker" id="ng-avatar-btn" title="Choose group photo">
            ${icon('camera-plus')}
          </button>
          <input type="file" id="ng-avatar-input" accept="image/*" class="hidden">
          <label class="field grow">
            <span class="field-label">Group Name</span>
            <input class="input" id="ng-name" maxlength="80" placeholder="e.g. Weekend Squad, Dev Team" autocomplete="off">
          </label>
        </div>
        <label class="field">
          <span class="field-label">Who can pin messages</span>
          <select class="input" id="ng-who-pin">
            <option value="all">All group members</option>
            <option value="admins">Admins &amp; owner only</option>
          </select>
        </label>
        <div class="field-label">Select Friends (${friends.length})</div>
        <div class="stack" id="ng-friends-list" style="gap:4px;max-height:210px;overflow:auto">
          ${friends.length ? friends.map((f) => `
            <label class="option" style="padding:8px 10px;border:1px solid var(--line);border-radius:10px">
              <input type="checkbox" class="ng-friend-pick" value="${escapeHtml(f.id)}">
              <span>${avatar({ displayName: f.displayName, avatarUrl: f.avatarUrl, avatarColor: f.avatarColor }, { size: 'sm' })}</span>
              <span class="option-copy"><b>${escapeHtml(f.displayName || 'Friend')}</b><small>${escapeHtml(f.novaId || '')}</small></span>
            </label>
          `).join('') : '<div class="muted" style="font-size:12.5px">No friends added yet. You can add members by DARK CHAT ID below or invite them later.</div>'}
        </div>
        <label class="field">
          <span class="field-label">Additional DARK CHAT IDs (optional, comma-separated)</span>
          <input class="input" id="ng-extra-ids" placeholder="DC-XXXX, DC-YYYY" autocomplete="off">
        </label>
      </div>
    `,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button type="button" class="btn btn-ghost grow" id="ng-cancel">Cancel</button>
      <button type="button" class="btn btn-primary grow" id="ng-create">${icon('users')} Create Group</button>
    </div>`,
    onMount(sheet) {
      const avBtn = sheet.querySelector('#ng-avatar-btn');
      const avInput = sheet.querySelector('#ng-avatar-input');
      avBtn?.addEventListener('click', () => avInput?.click());
      avInput?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file || !file.type.startsWith('image/')) return;
        if (file.size > 6 * 1024 * 1024) { toast('Group image max 6MB'); return; }
        avatarData = await fileToDataUrl(file);
        avatarMime = file.type;
        avBtn.innerHTML = `<img src="${escapeHtml(avatarData)}" alt="Group">`;
      });
      sheet.querySelector('#ng-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#ng-create')?.addEventListener('click', async (e) => {
        const errBox = sheet.querySelector('#ng-error');
        errBox.classList.add('hidden');
        const name = sheet.querySelector('#ng-name')?.value.trim();
        if (!name) {
          errBox.textContent = 'Enter a group name';
          errBox.classList.remove('hidden');
          return;
        }
        const memberIds = Array.from(sheet.querySelectorAll('.ng-friend-pick:checked')).map((el) => el.value);
        const memberNovaIds = (sheet.querySelector('#ng-extra-ids')?.value || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const whoCanPin = sheet.querySelector('#ng-who-pin')?.value || 'all';
        const btn = e.currentTarget;
        setBusy(btn, true, 'Creating...');
        try {
          const res = await api.createGroup({
            name,
            memberIds,
            memberNovaIds,
            avatarData,
            avatarMime,
            whoCanPin
          });
          await refreshConversations();
          closeSheet();
          const created = state.conversations.find((c) => c.id === res.conversation?.id) || res.conversation;
          toast('Group created!', 'success');
          if (created) emit('chat:open', created);
        } catch (err) {
          errBox.textContent = err instanceof ApiError ? err.message : 'Could not create group';
          errBox.classList.remove('hidden');
          setBusy(btn, false);
        }
      });
    }
  });
}

// ---------------- new chat / group / channel / join ----------------
function getQuickContactsForNewChat() {
  const seen = new Set();
  const list = [];
  const meId = state.me?.id ? String(state.me.id) : '';
  for (const f of state.friendsData?.friends || []) {
    const id = String(f.id || '');
    if (!id || id === meId || seen.has(id)) continue;
    seen.add(id);
    list.push({
      id,
      novaId: f.novaId || f.nova_id || '',
      displayName: f.displayName || f.display_name || 'Friend',
      avatarUrl: f.avatarUrl || f.avatar_url || null,
      avatarColor: f.avatarColor || f.avatar_color || null
    });
  }
  for (const c of state.conversations || []) {
    if (c.type !== 'dm' || !c.other_user) continue;
    const u = c.other_user;
    const id = String(u.id || '');
    if (!id || id === meId || seen.has(id)) continue;
    seen.add(id);
    list.push({
      id,
      novaId: u.novaId || u.nova_id || '',
      displayName: u.displayName || u.display_name || conversationTitle(c),
      avatarUrl: u.avatarUrl || u.avatar_url || null,
      avatarColor: u.avatarColor || u.avatar_color || null
    });
  }
  return list;
}

export function openNewChatSheet() {
  const quickContacts = getQuickContactsForNewChat();
  openSheet({
    title: 'New Chat',
    body: `
      <div class="sheet-pad stack new-chat-sheet-body">
        <div class="grouped-card-list">
          <button type="button" class="option" id="nc-new-group-call">
            <span class="option-icon">${icon('phone-plus')}</span>
            <span class="option-copy"><b>New group call</b><small>Call members in an existing group</small></span>
            <span class="chevron">${icon('chevron-right')}</span>
          </button>
          <button type="button" class="option" id="nc-create-group">
            <span class="option-icon">${icon('users')}</span>
            <span class="option-copy"><b>Create Group</b><small>Group chat with photo, friends &amp; permissions</small></span>
            <span class="chevron">${icon('chevron-right')}</span>
          </button>
          <button type="button" class="option" id="nc-add-contact-toggle">
            <span class="option-icon">${icon('user-plus')}</span>
            <span class="option-copy"><b>Start chat by DARK CHAT ID</b><small>Message, create channel/community, or join by code</small></span>
            <span class="chevron">${icon('chevron-right')}</span>
          </button>
          <button type="button" class="option" id="open-notes-btn">
            <span class="option-icon">${icon('bookmark')}</span>
            <span class="option-copy"><b>Saved Messages</b><small>Private notes &amp; files to yourself</small></span>
            <span class="chevron">${icon('chevron-right')}</span>
          </button>
        </div>

        <div id="nc-advanced-wrap" class="grouped-card-list hidden" style="padding:12px 14px">
          <div class="tabs" id="new-tabs" style="padding:0 0 10px">
            <button data-tab="dm" class="active">Direct ID</button>
            <button data-tab="channel">Channel</button>
            <button data-tab="community">Community</button>
            <button data-tab="join">Join Code</button>
          </div>
          <div id="new-error" class="alert alert-error hidden"></div>
          <div id="pane-dm">
            <label class="field"><span class="field-label">DARK CHAT ID</span>
              <input class="input" id="dm-novaid" placeholder="Enter DARK CHAT ID" autocomplete="off"></label>
          </div>
          <div id="pane-channel" class="hidden">
            <label class="field"><span class="field-label">Channel name</span>
              <input class="input" id="channel-name" placeholder="Announcements"></label>
          </div>
          <div id="pane-community" class="hidden">
            <label class="field"><span class="field-label">Community name</span>
              <input class="input" id="community-name" placeholder="Tech / Gaming / Neighborhood"></label>
            <label class="field" style="margin-top:8px"><span class="field-label">Community description</span>
              <input class="input" id="community-desc" placeholder="Announcements and topic groups for all members"></label>
          </div>
          <div id="pane-join" class="hidden">
            <label class="field"><span class="field-label">Invite code</span>
              <input class="input" id="join-code" placeholder="e.g. AB3D7KQ"></label>
          </div>
          <button class="btn btn-primary btn-block" id="new-submit" style="margin-top:10px">Continue</button>
        </div>

        <div class="nc-contacts-section">
          <div class="nc-section-hint">Tap on a contact to start a conversation</div>
          <label class="search sheet-search-inline" for="nc-contact-filter">
            ${icon('search')}
            <input id="nc-contact-filter" type="search" placeholder="Search" autocomplete="off">
          </label>
          <div id="nc-quick-contacts" class="grouped-card-list" style="margin-top:10px"></div>
        </div>
      </div>`,
    onMount(sheet) {
      const advWrap = sheet.querySelector('#nc-advanced-wrap');
      const tabs = sheet.querySelector('#new-tabs');
      const panes = {
        dm: sheet.querySelector('#pane-dm'),
        channel: sheet.querySelector('#pane-channel'),
        community: sheet.querySelector('#pane-community'),
        join: sheet.querySelector('#pane-join')
      };
      let mode = 'dm';
      const showError = (msg) => {
        const box = sheet.querySelector('#new-error');
        box.textContent = msg || '';
        box.classList.toggle('hidden', !msg);
      };

      sheet.querySelector('#nc-new-group-call')?.addEventListener('click', () => {
        closeSheet();
        emit('calls:group-picker');
      });
      sheet.querySelector('#nc-create-group')?.addEventListener('click', () => {
        closeSheet();
        openNewGroupSheet();
      });
      sheet.querySelector('#nc-add-contact-toggle')?.addEventListener('click', () => {
        advWrap?.classList.toggle('hidden');
        if (!advWrap?.classList.contains('hidden')) {
          sheet.querySelector('#dm-novaid')?.focus();
        }
      });
      sheet.querySelector('#open-notes-btn')?.addEventListener('click', async () => {
        closeSheet();
        await openNotesToSelf();
      });

      const renderQuickContacts = () => {
        const host = sheet.querySelector('#nc-quick-contacts');
        if (!host) return;
        const q = (sheet.querySelector('#nc-contact-filter')?.value || '').trim().toLowerCase();
        const filtered = quickContacts.filter((u) => {
          const hay = `${u.displayName} ${u.novaId}`.toLowerCase();
          return !q || hay.includes(q);
        });
        if (!filtered.length) {
          host.innerHTML = `<div class="empty" style="padding:20px 12px">
            <div class="title">${q ? 'No matching contacts' : 'No contacts yet'}</div>
            <div class="muted" style="font-size:12.5px">Tap "Start chat by DARK CHAT ID" above or explore Contacts.</div>
          </div>`;
          return;
        }
        host.innerHTML = filtered.map((u) => `
          <button type="button" class="option" data-nc-uid="${escapeHtml(u.novaId)}">
            ${avatar(u, { size: 'sm' })}
            <span class="option-copy"><b>${escapeHtml(u.displayName)}</b><small>${escapeHtml(u.novaId || '')}</small></span>
            <span class="chevron">${icon('chevron-right')}</span>
          </button>`).join('');
        host.querySelectorAll('[data-nc-uid]').forEach((row) => {
          row.addEventListener('click', async () => {
            const nid = row.dataset.ncUid;
            if (!nid) return;
            row.disabled = true;
            try {
              const res = await api.createDm(nid);
              await refreshConversations();
              closeSheet();
              const conv = state.conversations.find((c) => c.id === res.conversationId);
              if (conv) emit('chat:open', conv);
            } catch (err) {
              if (err instanceof ApiError && err.data?.requiresMessageRequest && err.data?.targetUser) {
                closeSheet();
                emit('message-request:compose', { targetUser: err.data.targetUser });
                return;
              }
              toast(err?.message || 'Could not open chat');
              row.disabled = false;
            }
          });
        });
      };

      sheet.querySelector('#nc-contact-filter')?.addEventListener('input', renderQuickContacts);
      renderQuickContacts();

      tabs?.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        mode = btn.dataset.tab;
        tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
        Object.entries(panes).forEach(([key, pane]) => pane.classList.toggle('hidden', key !== mode));
        showError('');
      });

      sheet.querySelector('#new-submit')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        showError('');
        try {
          setBusy(btn, true, 'Working...');
          if (mode === 'dm') {
            const novaId = sheet.querySelector('#dm-novaid').value.trim();
            if (!novaId) throw new ApiError('Enter a DARK CHAT ID');
            const res = await api.createDm(novaId);
            await refreshConversations();
            closeSheet();
            const conv = state.conversations.find((c) => c.id === res.conversationId);
            if (conv) emit('chat:open', conv);
            else toast('Chat ready');
          } else if (mode === 'channel') {
            const name = sheet.querySelector('#channel-name').value.trim();
            if (!name) throw new ApiError('Enter a channel name');
            const res = await api.createChannel(name);
            await refreshConversations();
            closeSheet();
            const created = state.conversations.find((c) => c.id === res.conversation?.id);
            toast('Channel created', 'success');
            if (created) emit('chat:open', created);
          } else if (mode === 'community') {
            const name = sheet.querySelector('#community-name').value.trim();
            const description = sheet.querySelector('#community-desc').value.trim();
            if (!name) throw new ApiError('Enter a community name');
            const res = await api.createCommunity(name, description);
            await refreshConversations();
            closeSheet();
            const created = state.conversations.find((c) => c.id === res.conversation?.id);
            toast('Community created', 'success');
            if (created) emit('chat:open', created);
          } else {
            const code = sheet.querySelector('#join-code').value.trim();
            if (!code) throw new ApiError('Enter an invite code');
            const res = await api.joinConversation(code);
            await refreshConversations();
            closeSheet();
            const conv = state.conversations.find((c) => c.id === res.conversation?.id);
            toast('Joined', 'success');
            if (conv) emit('chat:open', conv);
          }
        } catch (err) {
          if (err instanceof ApiError && err.data?.requiresMessageRequest && err.data?.targetUser) {
            closeSheet();
            emit('message-request:compose', { targetUser: err.data.targetUser });
            return;
          }
          showError(err instanceof ApiError ? err.message : 'Something went wrong');
        } finally {
          setBusy(btn, false);
        }
      });
    }
  });
}

export async function refreshConversations() {
  const res = await api.conversations();
  setConversations(res.conversations);
  return state.conversations;
}
