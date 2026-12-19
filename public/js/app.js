// app.js - boot + router
import { api } from './api.js';
import { state, loadToken, saveToken, clearSession, on, off, emit, saveCachedMe, saveCachedConversations } from './state.js';
import { hydrateFromLocalDb } from './localDb.js';
import { $, avatar, toast, openSheet, closeSheet } from './ui.js';
import { connectSocket, disconnectSocket, sendMessage, updateSocketToken } from './socket.js';

import { initAuth, showAuth, hideAuth, logout, forceLogout } from './auth.js';
import { initChats, refreshConversations, showChatsLoading, showChatsError, renderMeHeader, exitArchiveMode, renderChats, loadFolders, renderFolderTabs } from './chats.js';
import { initChat, openConversation, closeConversation, scrollToMessageDeep, isContactInfoOpen, closeContactInfo } from './chat.js';
import { initStatus, loadStatuses } from './status.js';
import { initDiscover, loadDiscover, openSavedMessages, renderMeHub } from './discover.js';
import { initPosts, loadPosts, isPostDetailOpen, closePostDetail } from './posts.js';
import { initProfile, renderProfile } from './profile.js';
import { initSettings, loadProfileSettings, renderSettingsScreen, applyThemePreferences } from './settings.js';
import { initAdmin, openAdminPanel } from './admin.js';
import { initNotifications, refreshUnread } from './notifications.js';
import { initFriends, loadFriendsData, openFriendsScreen } from './friends.js';
import { initMessageRequests, loadMessageRequests, openMessageRequestsScreen } from './messageRequests.js';
import { initCalls, loadCallsHistory } from './calls.js';
import { initViewport } from './viewport.js';
import { applyActiveWallpaper } from './wallpaper.js';
import { openSupportHub } from './support.js';
import { initAi, openAiChatPane, closeAiChat, isAiChatOpen, preloadAiSummary } from './ai.js';

const SCREENS = {
  chats: '#screen-chats',
  calls: '#screen-calls',
  status: '#screen-status',
  posts: '#screen-posts',
  discover: '#screen-discover',
  settings: '#screen-settings',
  profile: '#screen-profile',
  'friend-requests': '#screen-friend-requests',
  'message-requests': '#screen-message-requests'
};

let currentTab = 'chats';
const loadedTabs = new Set(['chats']);
let deferredInstallPrompt = null;

const isDesktop = () => window.matchMedia('(min-width: 900px)').matches;
const isStandalonePwa = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

export async function promptInstall() {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') {
      deferredInstallPrompt = null;
      document.getElementById('drawer-install')?.classList.add('hidden');
    }
    return true;
  }
  if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !isStandalonePwa()) {
    openSheet({
      title: 'Install DARK CHAT',
      body: `<div class="sheet-pad stack" style="text-align:center;align-items:center">
        <img src="assets/logo.jpg?v=5" alt="DARK CHAT" style="width:64px;height:64px;border-radius:16px">
        <div style="font-size:17px;font-weight:700">Add to Home Screen</div>
        <div class="muted" style="font-size:13.5px;line-height:1.5;max-width:300px">
          Tap the <b>Share</b> button in Safari's toolbar, then select <b>Add to Home Screen</b> to install DARK CHAT.
        </div>
      </div>`
    });
    return true;
  }
  toast('Open your browser menu to install DARK CHAT');
  return false;
}

function wireInstallPrompt() {
  const drawerInstallBtn = document.getElementById('drawer-install');
  const syncInstallBtn = () => {
    if (!drawerInstallBtn) return;
    if (isStandalonePwa() || window.Capacitor?.isNativePlatform?.()) {
      drawerInstallBtn.classList.add('hidden');
      return;
    }
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    drawerInstallBtn.classList.toggle('hidden', !deferredInstallPrompt && !isIos);
  };
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    syncInstallBtn();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    syncInstallBtn();
    toast('DARK CHAT installed', 'success');
  });
  syncInstallBtn();
}

export function showTab(name) {
  if (!SCREENS[name]) return;
  if (isContactInfoOpen()) closeContactInfo();
  if (name !== 'chats' && isAiChatOpen()) {
    closeAiChat({ notify: false });
  }
  currentTab = name;
  Object.entries(SCREENS).forEach(([key, sel]) => {
    const el = $(sel);
    if (!el) return;
    const active = key === name;
    el.classList.toggle('active', active);
    el.hidden = !active;
  });
  document.querySelectorAll('.bottom-nav .nav').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === name));
  emit('tab:show', name);

  // Lazy-load data only on tab view
  if (name === 'calls') loadCallsHistory();
  if (name === 'status') loadStatuses();
  if (name === 'posts') loadPosts();
  if (name === 'discover') { renderMeHub(); loadDiscover(); }
  if (name === 'settings') renderSettingsScreen(null);
  if (name === 'profile') renderProfile();
  if (name === 'friend-requests') loadFriendsData();
  if (name === 'message-requests') loadMessageRequests();
  loadedTabs.add(name);
  updateLayout();
}

function openAiAssistant() {
  showTab('chats');
  if (isPostDetailOpen()) closePostDetail();
  if (state.activeConv) closeConversation();
  const screen = $('#screen-chat');
  if (screen) {
    screen.hidden = true;
    screen.classList.remove('active');
  }
  history.pushState({ app: true, tab: 'chats', aiChat: true }, '', '#chats/ai');
  openAiChatPane();
}

function applyUserProfileUpdate(updated) {
  if (!updated || !updated.id) return;
  const uid = String(updated.id);

  if (state.me && String(state.me.id) === uid) {
    Object.assign(state.me, {
      novaId: updated.novaId ?? state.me.novaId,
      displayName: updated.displayName ?? state.me.displayName,
      email: updated.email !== undefined ? updated.email : state.me.email,
      avatarUrl: updated.avatarUrl !== undefined ? updated.avatarUrl : state.me.avatarUrl,
      avatarData: updated.avatarData !== undefined
        ? updated.avatarData
        : (updated.avatarUrl !== undefined ? updated.avatarUrl : state.me.avatarData),
      avatarColor: updated.avatarColor ?? state.me.avatarColor,
      bio: updated.bio !== undefined ? updated.bio : state.me.bio,
      isVerified: updated.isVerified !== undefined ? updated.isVerified : state.me.isVerified,
      isAdmin: updated.isAdmin !== undefined ? updated.isAdmin : state.me.isAdmin,
      numberLocked: updated.numberLocked !== undefined ? updated.numberLocked : state.me.numberLocked
    });
    saveCachedMe(state.me);
    renderMeHeader();
    renderProfile(true);
  }

  let convChanged = false;
  for (const conv of state.conversations || []) {
    if (conv.other_user && String(conv.other_user.id) === uid) {
      if (updated.displayName !== undefined) {
        conv.other_user.display_name = updated.displayName;
        if (conv.type === 'dm') conv.name = updated.displayName;
      }
      if (updated.avatarUrl !== undefined) conv.other_user.avatar_url = updated.avatarUrl;
      if (updated.avatarColor !== undefined) conv.other_user.avatar_color = updated.avatarColor;
      if (updated.isVerified !== undefined) conv.other_user.is_verified = updated.isVerified;
      convChanged = true;
    }
    if (conv.members && conv.members[uid]) {
      if (updated.displayName !== undefined) conv.members[uid].display_name = updated.displayName;
      if (updated.avatarUrl !== undefined) conv.members[uid].avatar_url = updated.avatarUrl;
      if (updated.avatarColor !== undefined) conv.members[uid].avatar_color = updated.avatarColor;
      if (updated.isVerified !== undefined) conv.members[uid].is_verified = updated.isVerified;
      convChanged = true;
    }
  }
  if (state.activeConv?.other_user && String(state.activeConv.other_user.id) === uid) {
    if (updated.displayName !== undefined) {
      state.activeConv.other_user.display_name = updated.displayName;
      if (state.activeConv.type === 'dm') state.activeConv.name = updated.displayName;
    }
    if (updated.avatarUrl !== undefined) state.activeConv.other_user.avatar_url = updated.avatarUrl;
    if (updated.avatarColor !== undefined) state.activeConv.other_user.avatar_color = updated.avatarColor;
    if (updated.isVerified !== undefined) state.activeConv.other_user.is_verified = updated.isVerified;
  }
  if (convChanged) {
    saveCachedConversations(state.conversations);
    emit('conversations:changed');
  }

  let msgsChanged = false;
  for (const list of Object.values(state.messages || {})) {
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      if (String(m.sender_id) === uid) {
        if (updated.displayName !== undefined) m.display_name = updated.displayName;
        if (updated.avatarUrl !== undefined) m.avatar_url = updated.avatarUrl;
        if (updated.avatarColor !== undefined) m.avatar_color = updated.avatarColor;
        if (updated.isVerified !== undefined) m.is_verified = updated.isVerified;
        msgsChanged = true;
      }
    }
  }
  if (msgsChanged || state.activeConv?.other_user?.id === uid) {
    emit('chat:user-updated', updated);
  }

  let postsChanged = false;
  for (const p of state.posts || []) {
    if (String(p.user_id) === uid) {
      if (updated.displayName !== undefined) p.display_name = updated.displayName;
      if (updated.avatarUrl !== undefined) p.avatar_url = updated.avatarUrl;
      if (updated.avatarColor !== undefined) p.avatar_color = updated.avatarColor;
      if (updated.isVerified !== undefined) p.is_verified = updated.isVerified;
      postsChanged = true;
    }
    if (p.quote_post && String(p.quote_post.user_id) === uid) {
      if (updated.displayName !== undefined) p.quote_post.display_name = updated.displayName;
      if (updated.avatarUrl !== undefined) p.quote_post.avatar_url = updated.avatarUrl;
      if (updated.avatarColor !== undefined) p.quote_post.avatar_color = updated.avatarColor;
      if (updated.isVerified !== undefined) p.quote_post.is_verified = updated.isVerified;
      postsChanged = true;
    }
  }
  if (postsChanged) emit('posts:updated');

  let statusesChanged = false;
  for (const s of state.statuses || []) {
    if (String(s.user_id) === uid) {
      if (updated.displayName !== undefined) s.display_name = updated.displayName;
      if (updated.avatarUrl !== undefined) s.avatar_url = updated.avatarUrl;
      if (updated.avatarColor !== undefined) s.avatar_color = updated.avatarColor;
      if (updated.isVerified !== undefined) s.is_verified = updated.isVerified;
      statusesChanged = true;
    }
  }
  if (statusesChanged) emit('status:changed');

  let notifsChanged = false;
  for (const n of state.notifications || []) {
    if (String(n.actor_id) === uid && updated.displayName !== undefined) {
      n.actor_name = updated.displayName;
      notifsChanged = true;
    }
  }
  if (notifsChanged) emit('notifications:changed');
}

function showChatPlaceholder() {
  const screen = $('#screen-chat');
  if (!screen) return;
  screen.hidden = false;
  screen.classList.add('active', 'is-placeholder');
  const messages = $('#messages');
  if (messages) {
    messages.innerHTML = `<div class="desktop-welcome">
      <img src="assets/logo.jpg?v=5" alt="DARK CHAT" class="desktop-welcome-logo">
      <div class="desktop-welcome-title">Welcome to DARK CHAT</div>
      <div class="desktop-welcome-sub">Select a conversation from the left, start a new chat with a friend's DARK CHAT ID, or open Updates.</div>
      <div class="desktop-welcome-actions">
        <button type="button" class="btn btn-primary btn-sm" id="welcome-new-chat">New chat</button>
        <button type="button" class="btn btn-ghost btn-sm" id="welcome-ai">DARK AI</button>
        <button type="button" class="btn btn-ghost btn-sm" id="welcome-updates">Updates</button>
        <button type="button" class="btn btn-ghost btn-sm" id="welcome-saved">Saved Messages</button>
      </div>
    </div>`;
    $('#welcome-new-chat')?.addEventListener('click', () => document.getElementById('new-chat-btn')?.click());
    $('#welcome-ai')?.addEventListener('click', openAiAssistant);
    $('#welcome-updates')?.addEventListener('click', () => showTab('posts'));
    $('#welcome-saved')?.addEventListener('click', () => openSavedMessages());
  }
  const title = $('#chat-title'); if (title) title.textContent = 'DARK CHAT';
  const sub = $('#chat-sub'); if (sub) sub.textContent = 'Private real-time messaging';
  const avatarEl = $('#chat-avatar');
  if (avatarEl) avatarEl.outerHTML = '<span class="avatar avatar-sm" id="chat-avatar"><img src="assets/logo.jpg?v=5" alt=""></span>';
}

function updateLayout() {
  const screen = $('#screen-chat');
  if (!screen) return;
  if (isAiChatOpen()) {
    screen.hidden = true;
    screen.classList.remove('active');
    return;
  }
  if (state.activeConv) return; // chat module controls visibility
  if (isDesktop()) showChatPlaceholder();
  else { screen.hidden = true; screen.classList.remove('active'); }
}

async function loadConversations() {
  showChatsLoading();
  try {
    await refreshConversations();
  } catch (err) {
    if (Array.isArray(state.conversations) && state.conversations.length > 0) {
      renderChats();
    } else {
      showChatsError(err.message || 'Network error');
    }
  }
}

async function onSignedIn({ keepTab = false } = {}) {
  ensureModulesInitialized();
  hideAuth();
  renderMeHeader();

  // Hydrate WhatsApp-style local IndexedDB immediately so chats, folders, posts, and statuses appear offline/instantly
  try {
    const localSnap = await hydrateFromLocalDb(state.me?.id || null);
    if ((!state.conversations || !state.conversations.length) && localSnap.conversations.length) {
      state.conversations = localSnap.conversations;
      emit('conversations:changed');
    }
    if ((!state.folders || !state.folders.length) && localSnap.folders.length) {
      state.folders = localSnap.folders;
      renderFolderTabs();
    }
    if ((!state.posts || !state.posts.length) && localSnap.posts.length) {
      state.posts = localSnap.posts;
      emit('posts:updated');
    }
    if ((!state.statuses || !state.statuses.length) && localSnap.statuses.length) {
      state.statuses = localSnap.statuses;
      emit('status:changed');
    }
  } catch { /* non-fatal */ }

  if (!keepTab) {
    showTab('chats');
  }
  updateLayout();

  // Connect socket immediately without waiting for other APIs
  connectSocket().catch(() => {
    // Non-fatal, retried automatically
  });

  // Fast background sync of chats, folders, friends, message requests, unread badges, and profile settings
  Promise.allSettled([
    loadConversations(),
    loadFolders(),
    loadFriendsData(),
    loadMessageRequests(),
    loadProfileSettings().then(() => applyActiveWallpaper()),
    refreshUnread(),
    preloadAiSummary()
  ]);
  applyActiveWallpaper();
}

function wireChrome() {
  const appUrl = location.href.split('#')[0];
  const drawer = document.getElementById('side-drawer');
  const menuBtn = document.getElementById('menu-btn');
  const closeDrawer = () => {
    drawer?.classList.remove('open');
    drawer?.setAttribute('aria-hidden', 'true');
    menuBtn?.setAttribute('aria-expanded', 'false');
  };
  const openDrawer = () => {
    drawer?.classList.add('open');
    drawer?.setAttribute('aria-hidden', 'false');
    menuBtn?.setAttribute('aria-expanded', 'true');
  };
  menuBtn?.addEventListener('click', () => drawer?.classList.contains('open') ? closeDrawer() : openDrawer());
  document.getElementById('drawer-scrim')?.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawer?.classList.contains('open')) closeDrawer();
  });
  document.getElementById('drawer-profile-btn')?.addEventListener('click', () => { closeDrawer(); showTab('profile'); });
  document.getElementById('drawer-settings')?.addEventListener('click', () => {
    closeDrawer();
    showTab('settings');
  });
  document.getElementById('drawer-calls')?.addEventListener('click', () => {
    closeDrawer();
    showTab('calls');
  });
  document.getElementById('drawer-saved')?.addEventListener('click', () => { closeDrawer(); openSavedMessages(); });
  document.getElementById('drawer-support')?.addEventListener('click', () => { closeDrawer(); openSupportHub(); });
  document.getElementById('drawer-install')?.addEventListener('click', () => { closeDrawer(); promptInstall(); });
  drawer?.querySelectorAll('[data-drawer-tab]').forEach((button) => button.addEventListener('click', () => {
    closeDrawer();
    const tab = button.dataset.drawerTab;
    if (tab === 'friend-requests') openFriendsScreen('incoming');
    else if (tab === 'message-requests') openMessageRequestsScreen('incoming');
    else showTab(tab);
  }));
  drawer?.querySelectorAll('#new-chat-btn, #new-group-btn, #chats-global-search-btn, #notifications-btn').forEach((button) => {
    button.addEventListener('click', closeDrawer);
  });
  document.getElementById('drawer-ai')?.addEventListener('click', () => { closeDrawer(); openAiAssistant(); });
  document.getElementById('header-status-btn')?.addEventListener('click', () => showTab('status'));
  document.getElementById('header-status-quick-btn')?.addEventListener('click', () => showTab('status'));
  document.getElementById('header-updates-btn')?.addEventListener('click', () => showTab('posts'));
  document.getElementById('header-updates-quick-btn')?.addEventListener('click', () => showTab('posts'));
  document.getElementById('status-back-btn')?.addEventListener('click', () => showTab('chats'));
  document.getElementById('posts-back-btn')?.addEventListener('click', () => showTab('chats'));
  document.getElementById('archive-back-btn')?.addEventListener('click', () => exitArchiveMode());
  document.getElementById('drawer-admin')?.addEventListener('click', () => {
    closeDrawer();
    openAdminPanel();
  });
  drawer?.querySelector('[data-drawer-filter]')?.addEventListener('click', () => {
    closeDrawer();
    showTab('chats');
    state.filter = 'archived';
    renderFolderTabs();
    renderChats();
  });
  document.getElementById('header-more-btn')?.addEventListener('click', () => menuBtn?.click());
  const syncDrawerProfile = () => {
    const me = state.me;
    if (!me) return;
    const avatarEl = document.getElementById('drawer-avatar');
    if (avatarEl) avatarEl.outerHTML = avatar(me, { size: 'lg', id: 'drawer-avatar' });
    const name = document.getElementById('drawer-name');
    const handle = document.getElementById('drawer-handle');
    if (name) name.textContent = me.displayName || 'DARK CHAT';
    if (handle) handle.textContent = me.novaId || '';
    const drawerAdmin = document.getElementById('drawer-admin');
    if (drawerAdmin) drawerAdmin.classList.toggle('hidden', !me.isAdmin);
  };
  on('me:updated', syncDrawerProfile);
  syncDrawerProfile();
  // Keep an in-app history entry so the first browser Back action is handled by the SPA.
  history.replaceState({ app: true, tab: currentTab, chat: false }, '', `${appUrl}#chats`);
  history.pushState({ app: true, tab: currentTab, chat: false }, '', `${appUrl}#chats`);
  document.querySelectorAll('.bottom-nav .nav').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      history.pushState({ app: true, tab, chat: false }, '', `${appUrl}#${tab}`);
      showTab(tab);
    });
  });
  window.addEventListener('popstate', (event) => {
    if (isContactInfoOpen()) {
      closeContactInfo();
      return;
    }
    if (event.state?.app && isPostDetailOpen()) {
      closePostDetail();
      return;
    }
    if (event.state?.app && isAiChatOpen()) {
      closeAiChat({ notify: true });
      return;
    }
    if (event.state?.app && state.activeConv) {
      closeConversation();
      return;
    }
    if (event.state?.app) {
      const tab = event.state.tab || 'chats';
      showTab(SCREENS[tab] ? tab : 'chats');
      return;
    }
    // The sentinel entry prevents the first Back action from leaving the app.
    history.pushState({ app: true, tab: currentTab, chat: false }, '', `${appUrl}#${currentTab}`);
  });
  window.addEventListener('resize', updateLayout);
}

function wireEvents() {
  on('tab:show', (name) => {
    if (name && SCREENS[name] && (name !== currentTab || !$(SCREENS[name])?.classList.contains('active'))) {
      showTab(name);
      return;
    }
    updateLayout();
  });
  on('pwa:install', () => promptInstall());
  on('wallpaper:changed', () => applyActiveWallpaper());
  on('auth:signed-in', () => onSignedIn());
  on('auth:logout', () => { disconnectSocket(); logout(); });
  on('session:recovered', (res) => {
    if (res?.token) updateSocketToken(res.token);
  });
  on('auth:expired', () => {
    disconnectSocket();
    closeConversation();
    forceLogout();
  });
  on('me:updated', (user) => {
    if (user && user.id) {
      applyUserProfileUpdate(user);
    } else {
      renderMeHeader();
      renderProfile(true);
      emit('conversations:changed');
    }
    if (currentTab === 'settings') renderSettingsScreen(null);
  });
  on('user:profile-updated', applyUserProfileUpdate);
  on('data:refresh-conversations', () => loadConversations());
  on('notification:open-chat', async ({ conversationId, messageId } = {}) => {
    try {
      await refreshConversations();
      const conv = state.conversations.find((item) => String(item.id) === String(conversationId));
      if (!conv) return toast('Chat is no longer available');
      closeSheet();
      showTab('chats');
      if (messageId) emit('chat:open-and-scroll', { conv, messageId });
      else emit('chat:open', conv);
    } catch { toast('Could not open that chat'); }
  });
  on('notification:open-friend-requests', () => {
    closeSheet();
    openFriendsScreen('incoming');
  });
  on('notification:open-message-requests', () => {
    closeSheet();
    openMessageRequestsScreen('incoming');
  });
  on('support:open', (opts) => openSupportHub(opts || {}));
  on('admin:open', () => openAdminPanel());
  on('admin:open-panel', () => openAdminPanel());
  on('ai:open', openAiAssistant);
  on('ai:closed', updateLayout);
  on('chat:open', (conv) => {
    if (isAiChatOpen()) closeAiChat({ notify: false });
    showTab(currentTab === 'message-requests' ? 'chats' : currentTab);
    history.pushState({ app: true, tab: currentTab, chat: true }, '', `#${currentTab}/chat`);
    openConversation(conv);
  });
  on('chat:open-and-scroll', async ({ conv, messageId } = {}) => {
    if (!conv) return;
    if (isAiChatOpen()) closeAiChat({ notify: false });
    showTab('chats');
    history.pushState({ app: true, tab: 'chats', chat: true }, '', '#chats/chat');
    await openConversation(conv, { skipScrollToEnd: Boolean(messageId) });
    if (messageId) await scrollToMessageDeep(messageId);
  });
  on('reminder:due', (payload) => {
    const label = payload?.note || payload?.conversationTitle || 'Scheduled chat reminder';
    toast(`Reminder: ${label}`, 'info');
    emit('data:refresh-conversations');
    refreshUnread();
  });
  on('chat:needs-send', async ({ conversationId, content, statusReply, media }) => {
    try {
      await refreshConversations();
      const conv = state.conversations.find((c) => c.id === conversationId);
      if (conv) openConversation(conv);
      let mediaPayload = media || null;
      // If media is a data URL, upload first so both clients can resolve it.
      if (mediaPayload && mediaPayload.data && !mediaPayload.url) {
        try {
          const uploaded = await api.upload(mediaPayload.data, mediaPayload.mime, mediaPayload.name || 'status-reply');
          mediaPayload = {
            type: mediaPayload.type,
            url: uploaded.url,
            mime: uploaded.mimeType || mediaPayload.mime,
            duration: mediaPayload.duration || null
          };
        } catch (err) {
          toast(err.message || 'Could not upload reply media');
          return;
        }
      }
      const ack = await sendMessage({ conversationId, content, statusReply, media: mediaPayload });
      if (!ack || ack.error) toast(ack?.error || 'Could not send reply');
      else toast('Reply sent', 'success');
    } catch { toast('Could not send reply'); }
  });
}


function wireConnectivity() {
  const banner = document.getElementById('offline-banner');
  const sync = () => {
    state.online = navigator.onLine !== false;
    if (banner) banner.classList.toggle('hidden', state.online);
    if (state.online) emit('connectivity:online');
    else emit('connectivity:offline');
  };
  window.addEventListener('online', sync);
  window.addEventListener('offline', sync);
  sync();
}

let modulesInitialized = false;
function safeInit(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error(`Failed to initialize ${name}:`, err);
  }
}

function ensureModulesInitialized() {
  if (modulesInitialized) return;
  modulesInitialized = true;
  safeInit('chats', initChats);
  safeInit('chat', initChat);
  safeInit('status', initStatus);
  safeInit('discover', initDiscover);
  safeInit('posts', initPosts);
  safeInit('profile', initProfile);
  safeInit('settings', initSettings);
  safeInit('admin', initAdmin);
  safeInit('notifications', initNotifications);
  safeInit('friends', initFriends);
  safeInit('messageRequests', initMessageRequests);
  safeInit('calls', initCalls);
  safeInit('ai', initAi);
}

async function boot() {
  applyThemePreferences();
  initViewport();
  wireConnectivity();
  wireInstallPrompt();
  wireChrome();
  wireEvents();
  initAuth();

  const token = loadToken();
  const bootEpoch = state.sessionEpoch;
  const hadCachedMe = Boolean(state.me);

  if (!token) {
    // Check if an HttpOnly dc_session cookie can restore the session automatically
    if (state.online) {
      try {
        const res = await api.session({ retries: 0, timeout: 4000 });
        if (state.sessionEpoch !== bootEpoch) return;
        if (res?.authenticated && res?.token && res?.user) {
          saveToken(res.token);
          state.me = res.user;
          saveCachedMe(res.user);
          await onSignedIn();
          return;
        }
      } catch { /* no valid cookie session */ }
    }
    if (state.sessionEpoch !== bootEpoch) return;
    showAuth(hadCachedMe ? 'login' : 'signup');
    return;
  }

  // Validate session before entering the app shell to prevent a flash-in followed by auto-logout
  try {
    const res = await api.session({ retries: 1, timeout: 8000 });
    if (state.sessionEpoch !== bootEpoch) return;
    if (!res?.authenticated || !res?.user) {
      clearSession();
      showAuth('login');
      return;
    }
    if (res.token) saveToken(res.token);
    state.me = res.user;
    saveCachedMe(res.user);
    await onSignedIn();
  } catch (err) {
    if (state.sessionEpoch !== bootEpoch) return;
    const isTransient = err?.status === 0 || (typeof err?.status === 'number' && err.status >= 500);
    // Allow offline/resilient cached fallback on transient network or 5xx server errors
    if (hadCachedMe && state.me && isTransient) {
      await onSignedIn();
      const revalidateSession = async () => {
        off('connectivity:online', revalidateSession);
        if (state.sessionEpoch !== bootEpoch) return;
        try {
          const check = await api.session({ retries: 0, timeout: 6000 });
          if (state.sessionEpoch !== bootEpoch) return;
          if (check && check.authenticated === false) {
            disconnectSocket();
            closeConversation();
            forceLogout();
            return;
          }
          if (check?.authenticated && check?.user) {
            if (check.token) {
              saveToken(check.token);
              updateSocketToken(check.token);
            }
            state.me = check.user;
            saveCachedMe(check.user);
            emit('me:updated', check.user);
            emit('data:refresh-conversations');
          }
        } catch {
          // still offline or transient error
        }
      };
      on('connectivity:online', revalidateSession);
      if (err?.status >= 500) {
        setTimeout(() => { void revalidateSession(); }, 5000);
      }
    } else if (err?.status === 401 || err?.status === 403 || !hadCachedMe) {
      clearSession();
      showAuth('login');
    } else {
      await onSignedIn();
    }
  }
}

if ('serviceWorker' in navigator && !window.Capacitor?.isNativePlatform?.()) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js?v=31', { updateViaCache: 'none' })
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => { /* SW optional */ });
  });
}

boot();

export { closeConversation };


/** Capacitor native shell hooks (Android/iOS WebView). */
async function capacitorAppInit() {
  try {
    if (!window.Capacitor?.isNativePlatform?.()) return;
    document.documentElement.classList.add('native-shell');
    document.documentElement.style.setProperty('--safe-t', 'env(safe-area-inset-top, 0px)');
  } catch { /* web only */ }
}
capacitorAppInit();
