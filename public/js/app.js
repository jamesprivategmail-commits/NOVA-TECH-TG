// app.js - boot + router
import { api } from './api.js';
import { state, loadToken, on, emit, saveCachedMe } from './state.js';
import { $, avatar, toast, openSheet, closeSheet } from './ui.js';
import { connectSocket, disconnectSocket, sendMessage } from './socket.js';

import { initAuth, showAuth, hideAuth, forceLogout, logout } from './auth.js';
import { initChats, refreshConversations, showChatsLoading, showChatsError, renderMeHeader, exitArchiveMode, renderChats } from './chats.js';
import { initChat, openConversation, closeConversation } from './chat.js';
import { initStatus, loadStatuses } from './status.js';
import { initDiscover, loadDiscover, openSavedMessages } from './discover.js';
import { initPosts, loadPosts, isPostDetailOpen, closePostDetail } from './posts.js';
import { initProfile, renderProfile } from './profile.js';
import { initSettings, loadProfileSettings } from './settings.js';
import { initAdmin, openAdminPanel } from './admin.js';
import { initNotifications, refreshUnread } from './notifications.js';
import { initCalls } from './calls.js';
import { initViewport } from './viewport.js';
import { applyActiveWallpaper } from './wallpaper.js';

const SCREENS = {
  chats: '#screen-chats',
  status: '#screen-status',
  posts: '#screen-posts',
  discover: '#screen-discover',
  profile: '#screen-profile'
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
  if (name === 'status') loadStatuses();
  if (name === 'posts') loadPosts();
  if (name === 'discover') loadDiscover();
  if (name === 'profile') renderProfile();
  loadedTabs.add(name);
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
        <button type="button" class="btn btn-ghost btn-sm" id="welcome-updates">Updates</button>
        <button type="button" class="btn btn-ghost btn-sm" id="welcome-saved">Saved Messages</button>
      </div>
    </div>`;
    $('#welcome-new-chat')?.addEventListener('click', () => document.getElementById('new-chat-btn')?.click());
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
  if (state.activeConv) return; // chat module controls visibility
  if (isDesktop()) showChatPlaceholder();
  else { screen.hidden = true; screen.classList.remove('active'); }
}

async function loadConversations() {
  showChatsLoading();
  try {
    await refreshConversations();
  } catch (err) {
    showChatsError(err.message || 'Network error');
  }
}

async function onSignedIn() {
  hideAuth();
  renderMeHeader();
  showTab('chats');
  updateLayout();

  // Connect socket immediately without waiting for other APIs
  connectSocket().catch(() => {
    // Non-fatal, retried automatically
  });

  // Fast background sync of chats, unread badges, and profile settings
  Promise.allSettled([
    loadConversations(),
    loadProfileSettings().then(() => applyActiveWallpaper()),
    refreshUnread()
  ]);
  applyActiveWallpaper();
  on('wallpaper:changed', () => applyActiveWallpaper());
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
    closeDrawer(); showTab('profile');
    requestAnimationFrame(() => document.getElementById('profile-settings-action')?.click());
  });
  document.getElementById('drawer-calls')?.addEventListener('click', () => { closeDrawer(); toast('Open a conversation to start a call'); });
  document.getElementById('drawer-saved')?.addEventListener('click', () => { closeDrawer(); openSavedMessages(); });
  document.getElementById('drawer-install')?.addEventListener('click', () => { closeDrawer(); promptInstall(); });
  drawer?.querySelectorAll('[data-drawer-tab]').forEach((button) => button.addEventListener('click', () => { closeDrawer(); showTab(button.dataset.drawerTab); }));
  document.getElementById('header-updates-btn')?.addEventListener('click', () => showTab('posts'));
  document.getElementById('posts-back-btn')?.addEventListener('click', () => showTab('chats'));
  const chatsScreen = document.getElementById('screen-chats');
  const allChip = document.querySelector('#chat-filters [data-filter="all"]');
  const unreadChip = document.querySelector('#chat-filters [data-filter="unread"]');
  const groupsChip = document.querySelector('#chat-filters [data-filter="groups"]');

  const setArchiveMode = (active) => {
    state.filter = active ? 'archived' : 'all';
    chatsScreen?.classList.toggle('archive-mode', active);
    if (chatsScreen) {
      const title = chatsScreen.querySelector('.header-title');
      if (title) title.textContent = active ? 'Archived Chats' : 'DARK CHAT';
    }
    const backBtn = document.getElementById('archive-back-btn');
    if (backBtn) backBtn.classList.toggle('hidden', !active);
    document.querySelectorAll('#chat-filters .chip').forEach((c) => {
      c.classList.toggle('active', !active && c.dataset.filter === 'all');
    });
    renderChats();
  };

  allChip?.addEventListener('click', () => exitArchiveMode());
  unreadChip?.addEventListener('click', () => setArchiveMode(false));
  groupsChip?.addEventListener('click', () => setArchiveMode(false));
  document.getElementById('archive-back-btn')?.addEventListener('click', () => exitArchiveMode());
  document.getElementById('drawer-admin')?.addEventListener('click', () => {
    closeDrawer();
    openAdminPanel();
  });
  document.getElementById('chats-list')?.addEventListener('click', (event) => {
    if (event.target.closest('#archived-entry')) setArchiveMode(true);
  });
  drawer?.querySelector('[data-drawer-filter]')?.addEventListener('click', () => {
    closeDrawer();
    showTab('chats');
    setArchiveMode(true);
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
    if (event.state?.app && isPostDetailOpen()) {
      closePostDetail();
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
  on('tab:show', () => updateLayout());
  on('pwa:install', () => promptInstall());
  on('auth:signed-in', onSignedIn);
  on('auth:expired', () => { disconnectSocket(); forceLogout('Your session expired - please log in again.'); });
  on('auth:logout', () => { disconnectSocket(); logout(); });
  on('me:updated', () => { renderMeHeader(); renderProfile(); emit('conversations:changed'); });
  on('data:refresh-conversations', () => loadConversations());
  on('notification:open-chat', async ({ conversationId }) => {
    try {
      await refreshConversations();
      const conv = state.conversations.find((item) => String(item.id) === String(conversationId));
      if (!conv) return toast('Chat is no longer available');
      closeSheet();
      emit('chat:open', conv);
    } catch { toast('Could not open that chat'); }
  });
  on('admin:open', () => openAdminPanel());
  on('admin:open-panel', () => openAdminPanel());
  on('chat:open', (conv) => {
    showTab(currentTab);
    history.pushState({ app: true, tab: currentTab, chat: true }, '', `#${currentTab}/chat`);
    openConversation(conv);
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

async function boot() {
  initViewport();
  wireConnectivity();
  wireInstallPrompt();
  wireChrome();
  wireEvents();
  initAuth();

  const token = loadToken();
  if (!token) {
    showAuth();
    return;
  }

  initChats();
  initChat();
  initStatus();
  initDiscover();
  initPosts();
  initProfile();
  initSettings();
  initAdmin();
  initNotifications();
  initCalls();

  // If we already have a cached profile, display UI IMMEDIATELY (0ms boot)
  if (state.me) {
    hideAuth();
    renderMeHeader();
    showTab('chats');
    updateLayout();
    connectSocket().catch(() => {});
  }

  // Validate / refresh profile and conversations in background
  try {
    const res = await api.me();
    state.me = res.user;
    saveCachedMe(res.user);
    await onSignedIn();
  } catch (err) {
    if (!state.me) {
      showAuth();
    }
  }
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* SW optional */ });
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
