// profile.js - own profile screen, user profile sheet, and friendship controls
import { api, ApiError, mediaSrc } from './api.js';
import { state, emit, on, saveCachedMe, saveToken } from './state.js';
import {
  $, avatar, icon, escapeHtml, toast, openSheet, closeSheet, confirmSheet, setBusy, verifyBadge, fileToDataUrl
} from './ui.js';
import { openSettingsSheet } from './settings.js';
import { postHtml, wirePostCards } from './posts.js';
import { openReportUserSheet } from './support.js';
import { updateSocketToken } from './socket.js';

export function initProfile() {
  on('me:updated', () => renderProfile(true));
  on('settings:changed', () => renderProfile(true));
  on('friends:changed', () => renderProfile(true));
  on('profile:open-user', (userOrId) => openUserProfileSheet(userOrId));
  on('tab:show', (tab) => {
    if (tab === 'profile') {
      renderProfile();
      renderUserPosts();
      loadUserPosts();
    }
  });
  on('posts:updated', () => {
    const screen = $('#screen-profile');
    if (screen && !screen.hidden) {
      renderUserPosts();
    }
  });
  on('admin:open', () => emit('admin:open-panel'));
  on('profile:edit', openEditProfileSheet);
  on('profile:photo', triggerPhotoPicker);
}

let fileInputEl = null;

function getPhotoInput() {
  if (!fileInputEl) {
    fileInputEl = document.createElement('input');
    fileInputEl.type = 'file';
    fileInputEl.accept = 'image/*';
    fileInputEl.className = 'hidden';
    document.body.appendChild(fileInputEl);
    fileInputEl.addEventListener('change', onPhotoSelected);
  }
  return fileInputEl;
}

function triggerPhotoPicker() {
  const input = getPhotoInput();
  input.value = '';
  input.click();
}

async function onPhotoSelected(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) {
    toast('Image too large (maximum size is 8MB)');
    return;
  }
  try {
    const dataUrl = await fileToDataUrl(file);
    const mime = file.type || 'image/jpeg';
    openPhotoPreviewSheet(dataUrl, mime);
  } catch {
    toast('Could not read selected photo');
  }
}

function openPhotoPreviewSheet(dataUrl, mime) {
  openSheet({
    title: 'Profile Photo Preview',
    body: `<div class="sheet-pad stack" style="align-items:center;text-align:center">
      <div class="photo-crop-preview" style="width:140px;height:140px;border-radius:50%;overflow:hidden;margin:12px auto;border:3px solid rgba(255,255,255,0.2);box-shadow:0 8px 24px rgba(0,0,0,0.5)">
        <img src="${escapeHtml(dataUrl)}" alt="Preview" style="width:100%;height:100%;object-fit:cover">
      </div>
      <p class="muted" style="font-size:13px;max-width:280px">This photo will appear on your profile, chat list, and messages.</p>
    </div>`,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button class="btn btn-ghost grow" id="photo-preview-cancel" type="button">Cancel</button>
      <button class="btn btn-primary grow" id="photo-preview-save" type="button">Save Photo</button>
    </div>`,
    onMount(sheet) {
      sheet.querySelector('#photo-preview-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#photo-preview-save')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        setBusy(btn, true, 'Saving...');
        try {
          const res = await api.updateMe({ avatarData: dataUrl, avatarMime: mime });
          if (res.token) {
            saveToken(res.token);
            updateSocketToken(res.token);
          }
          state.me = res.user;
          saveCachedMe(res.user);
          const pc = $('#profile-content');
          if (pc) pc._renderedMeKey = '';
          emit('me:updated', res.user);
          closeSheet();
          toast('Profile photo updated!', 'success');
        } catch (err) {
          toast(err.message || 'Could not save profile photo');
        } finally {
          setBusy(btn, false);
        }
      });
    }
  });
}

function getMyPosts() {
  const me = state.me;
  if (!me) return [];
  const myId = String(me.id);
  const myNovaId = String(me.novaId || '').toUpperCase();
  return (state.posts || []).filter((p) => {
    if (p.user_id && String(p.user_id) === myId) return true;
    if (p.author_id && String(p.author_id) === myId) return true;
    if (p.nova_id && String(p.nova_id).toUpperCase() === myNovaId) return true;
    return false;
  });
}

async function loadUserPosts() {
  try {
    const res = await api.posts();
    state.posts = res.posts || [];
    renderUserPosts();
  } catch {
    renderUserPosts();
  }
}

function renderUserPosts() {
  const container = $('#profile-posts-list');
  if (!container) return;
  const myPosts = getMyPosts();

  if (!myPosts.length) {
    container.innerHTML = `
      <div class="profile-posts-empty">
        <div class="empty-icon"><svg class="icon"><use href="#i-updates"></use></svg></div>
        <h3>No posts yet</h3>
        <p>Posts you publish in Updates will appear here on your profile page.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = myPosts.map(postHtml).join('');
  wirePostCards(container);
}

export function renderProfile(force = false) {
  const me = state.me;
  const content = $('#profile-content');
  if (!me || !content) return;

  const friendsCount = typeof me.friendsCount === 'number'
    ? me.friendsCount
    : (state.friendsData?.friendsCount ?? state.friendsData?.friends?.length ?? 0);

  const meKey = `${me.id}_${me.novaId || ''}_${me.displayName}_${me.email || ''}_${me.avatarUrl || me.avatarData || ''}_${me.bio}_${me.isVerified}_${friendsCount}`;
  if (!force && content._renderedMeKey === meKey) {
    renderUserPosts();
    return;
  }
  content._renderedMeKey = meKey;

  const cover = me.avatarUrl || me.avatarData || '';
  const coverSrc = cover ? mediaSrc(cover) : '';

  content.innerHTML = `
    <!-- 1. HEADER IMAGE: max 35% height (max 280px), object-fit cover, dark gradient -->
    <div class="profile-header-wrap">
      <div class="profile-cover-box">
        ${coverSrc ? `<img src="${escapeHtml(coverSrc)}" alt="Cover" class="profile-cover-img" onerror="var d=document.createElement('div');d.className='profile-cover-fallback';this.replaceWith(d);">` : `<div class="profile-cover-fallback"></div>`}
        <div class="profile-cover-gradient" aria-hidden="true"></div>
        <button class="profile-nav-btn profile-back" id="profile-back" aria-label="Back to chats" title="Back to chats">
          <svg class="icon"><use href="#i-arrow-left"></use></svg>
        </button>
        <button class="profile-nav-btn profile-more" id="profile-more" aria-label="More options" title="More options">
          <svg class="icon"><use href="#i-more-vertical"></use></svg>
        </button>
      </div>
    </div>

    <!-- 2. NORMAL LAYOUT FLOW: name, status, friends count, and 3 action buttons -->
    <div class="profile-body">
      <div class="profile-avatar-row">
        <div class="profile-photo-circle" id="profile-photo-circle" style="cursor:pointer" title="Tap to change photo">
          ${avatar(me, { size: 'lg' })}
        </div>
      </div>
      <div class="profile-meta">
        <h1 class="profile-name">${escapeHtml(me.displayName || 'You')} ${verifyBadge(me.isVerified)}</h1>
        <div class="profile-online">online</div>
        <button type="button" class="profile-friends-pill" id="profile-friends-pill" title="View Friends">
          ${icon('users')}
          <span><b>${friendsCount}</b> ${friendsCount === 1 ? 'Friend' : 'Friends'}</span>
        </button>
        ${me.bio ? `<div class="profile-bio">${escapeHtml(me.bio)}</div>` : ''}
      </div>

      <!-- 3 ACTION BUTTONS -->
      <div class="profile-actions">
        <button type="button" class="btn profile-action" id="profile-photo-action" title="Set photo">
          <svg class="icon"><use href="#i-camera"></use></svg>
          <span>Set Photo</span>
        </button>
        <button type="button" class="btn profile-action" id="profile-edit-action" title="Edit info">
          <svg class="icon"><use href="#i-edit"></use></svg>
          <span>Edit Info</span>
        </button>
        <button type="button" class="btn profile-action" id="profile-settings-action" title="Settings">
          <svg class="icon"><use href="#i-settings"></use></svg>
          <span>Settings</span>
        </button>
      </div>
    </div>

    <!-- INFO CARD -->
    <div class="profile-info-card">
      <div class="profile-info-title">
        <svg class="icon"><use href="#i-chevron-down"></use></svg>
        <span>Account Info</span>
      </div>
      <button type="button" class="profile-info-item-btn" id="profile-copy-id" title="Tap to copy DARK CHAT ID">
        <div class="profile-info-item-left">
          <b>${escapeHtml(me.novaId || 'Not set')}</b>
          <small>DARK CHAT ID (tap to copy)</small>
        </div>
        <svg class="icon info-copy-icon"><use href="#i-link"></use></svg>
      </button>
      ${me.email ? `
      <div class="profile-info-item">
        <b>${escapeHtml(me.email)}</b>
        <small>Email</small>
      </div>` : ''}
      <button type="button" class="profile-info-item-btn" id="profile-info-friends-btn" title="Manage Friends & Requests">
        <div class="profile-info-item-left">
          <b>${friendsCount} ${friendsCount === 1 ? 'Friend' : 'Friends'}</b>
          <small>Visible only to you and your accepted friends</small>
        </div>
        <svg class="icon info-copy-icon"><use href="#i-users"></use></svg>
      </button>
      ${me.bio ? `
      <div class="profile-info-item">
        <b>${escapeHtml(me.bio)}</b>
        <small>About / Bio</small>
      </div>` : ''}
    </div>

    <!-- POSTS SECTION (Only user's own posts) -->
    <div class="profile-tabs-bar">
      <div class="profile-tabs" role="tablist">
        <button class="profile-tab active" type="button">Posts</button>
      </div>
    </div>
    <div class="profile-posts-list" id="profile-posts-list"></div>
  `;

  content.querySelector('#profile-back')?.addEventListener('click', () => {
    emit('tab:show', 'chats');
  });
  content.querySelector('#profile-more')?.addEventListener('click', openProfileMoreMenu);
  content.querySelector('#profile-photo-circle')?.addEventListener('click', triggerPhotoPicker);
  content.querySelector('#profile-photo-action')?.addEventListener('click', triggerPhotoPicker);
  content.querySelector('#profile-edit-action')?.addEventListener('click', openEditProfileSheet);
  content.querySelector('#profile-settings-action')?.addEventListener('click', openSettingsSheet);
  content.querySelector('#profile-friends-pill')?.addEventListener('click', () => {
    emit('navigate:friend-requests', { tab: 'friends' });
  });
  content.querySelector('#profile-info-friends-btn')?.addEventListener('click', () => {
    emit('navigate:friend-requests', { tab: 'friends' });
  });
  content.querySelector('#profile-copy-id')?.addEventListener('click', async () => {
    const id = me.novaId || '';
    if (!id) return;
    try {
      await navigator.clipboard.writeText(id);
      toast('DARK CHAT ID copied to clipboard', 'success');
    } catch {
      toast(id);
    }
  });

  renderUserPosts();
}

function openProfileMoreMenu() {
  const me = state.me;
  if (!me) return;

  openSheet({
    title: 'Profile Options',
    body: `<div class="sheet-pad stack" style="gap:4px">
      <button class="setting" id="more-edit-info" type="button">
        <span class="setting-icon">${icon('edit')}</span>
        <span class="setting-copy">Edit Info<small>Update display name, bio, and profile details</small></span>
        <span class="chevron">${icon('chevron-right')}</span>
      </button>
      <button class="setting" id="more-settings" type="button">
        <span class="setting-icon">${icon('settings')}</span>
        <span class="setting-copy">Settings<small>Privacy, notifications, chat wallpaper, and security</small></span>
        <span class="chevron">${icon('chevron-right')}</span>
      </button>
      <button class="setting" id="more-share" type="button">
        <span class="setting-icon">${icon('share')}</span>
        <span class="setting-copy">Share Profile<small>Copy DARK CHAT ID and link for friends</small></span>
        <span class="chevron">${icon('chevron-right')}</span>
      </button>
      <button class="setting" id="more-logout" type="button" style="color:var(--danger)">
        <span class="setting-icon" style="color:var(--danger)">${icon('logout')}</span>
        <span class="setting-copy">Log Out<small style="color:var(--danger)">Sign out of DARK CHAT on this device</small></span>
        <span class="chevron">${icon('chevron-right')}</span>
      </button>
    </div>`,
    onMount(sheet) {
      sheet.querySelector('#more-edit-info')?.addEventListener('click', () => {
        closeSheet();
        openEditProfileSheet();
      });
      sheet.querySelector('#more-settings')?.addEventListener('click', () => {
        closeSheet();
        openSettingsSheet();
      });
      sheet.querySelector('#more-share')?.addEventListener('click', async () => {
        closeSheet();
        const link = `${window.location.origin}/#user=${encodeURIComponent(me.novaId)}`;
        try {
          await navigator.clipboard.writeText(link);
          toast('Profile link copied to clipboard!', 'success');
        } catch {
          toast(me.novaId || link);
        }
      });
      sheet.querySelector('#more-logout')?.addEventListener('click', async () => {
        closeSheet();
        const ok = await confirmSheet({
          title: 'Log out',
          message: 'Log out of DARK CHAT on this device?',
          confirmText: 'Log out',
          danger: true
        });
        if (ok) emit('auth:logout');
      });
    }
  });
}

export function openEditProfileSheet() {
  const me = state.me;
  if (!me) return;
  let avatarData = null;
  let avatarMime = null;
  let removeAvatar = false;
  const hasPhoto = Boolean(me.avatarUrl || me.avatarData);
  const numberLocked = Boolean(me.numberLocked || me.isAdmin);

  openSheet({
    title: 'Edit Profile Info',
    body: `<div class="sheet-pad stack" style="gap:14px">
      <div id="edit-error" class="alert alert-error hidden"></div>
      <div class="center stack" style="align-items:center;margin:6px 0">
        <div id="edit-avatar-preview" style="cursor:pointer" title="Tap to change photo">
          ${avatar(me, { size: 'lg' })}
        </div>
        <div class="row" style="gap:8px;margin-top:8px;justify-content:center">
          <button type="button" class="btn btn-ghost btn-sm" id="edit-change-photo-btn">
            ${icon('camera')} Change Photo
          </button>
          <button type="button" class="btn btn-ghost btn-sm${hasPhoto ? '' : ' hidden'}" id="edit-remove-photo-btn" style="color:var(--danger)">
            ${icon('trash')} Remove
          </button>
        </div>
        <input class="hidden" type="file" id="edit-avatar-input" accept="image/*">
      </div>
      <label class="field">
        <span class="field-label">Display name</span>
        <input class="input" id="edit-name" maxlength="60" value="${escapeHtml(me.displayName || '')}" placeholder="What should people call you?" required autocomplete="off">
      </label>
      <label class="field">
        <span class="field-label">Email (optional — also works for login &amp; support)</span>
        <input class="input" type="email" id="edit-email" maxlength="120" value="${escapeHtml(me.email || '')}" placeholder="you@example.com" autocomplete="email">
      </label>
      <label class="field">
        <span class="field-label">About / Bio</span>
        <textarea class="textarea" id="edit-bio" maxlength="160" rows="3" placeholder="Tell people about yourself">${escapeHtml(me.bio || '')}</textarea>
      </label>
      <label class="field">
        <span class="field-label">DARK CHAT ID / Phone${numberLocked ? ' (locked)' : ''}</span>
        <input class="input" id="edit-id" maxlength="40" value="${escapeHtml(me.novaId || '')}" placeholder="Enter DARK CHAT ID or phone" autocomplete="off" ${numberLocked ? 'readonly disabled style="opacity:0.7;cursor:not-allowed"' : ''}>
        ${numberLocked ? '<small class="muted" style="font-size:12px">Your admin number is permanently locked and cannot be changed. Everything else on your account is editable.</small>' : ''}
      </label>
    </div>`,
    footer: `<div class="sheet-pad row" style="gap:10px">
      <button class="btn btn-ghost grow" id="edit-cancel" type="button">Cancel</button>
      <button class="btn btn-primary grow" id="edit-save" type="button">Save Changes</button>
    </div>`,
    onMount(sheet) {
      const fileInput = sheet.querySelector('#edit-avatar-input');
      const removeBtn = sheet.querySelector('#edit-remove-photo-btn');
      const preview = sheet.querySelector('#edit-avatar-preview');
      sheet.querySelector('#edit-change-photo-btn')?.addEventListener('click', () => fileInput?.click());
      preview?.addEventListener('click', () => fileInput?.click());

      removeBtn?.addEventListener('click', () => {
        avatarData = null;
        avatarMime = null;
        removeAvatar = true;
        if (fileInput) fileInput.value = '';
        if (preview) {
          const currentName = sheet.querySelector('#edit-name')?.value.trim() || me.displayName;
          preview.innerHTML = avatar({ displayName: currentName, avatarColor: me.avatarColor }, { size: 'lg' });
        }
        removeBtn.classList.add('hidden');
      });

      fileInput?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (file.size > 8 * 1024 * 1024) {
          toast('Image too large (max 8MB)');
          e.target.value = '';
          return;
        }
        try {
          avatarData = await fileToDataUrl(file);
          avatarMime = file.type || 'image/jpeg';
          removeAvatar = false;
          if (preview) {
            preview.innerHTML = `<img src="${escapeHtml(avatarData)}" alt="Avatar" style="width:64px;height:64px;border-radius:50%;object-fit:cover;border:2px solid var(--text)">`;
          }
          removeBtn?.classList.remove('hidden');
        } catch {
          toast('Could not read image');
        }
      });

      sheet.querySelector('#edit-cancel')?.addEventListener('click', closeSheet);

      sheet.querySelector('#edit-save')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const name = sheet.querySelector('#edit-name').value.trim();
        const email = sheet.querySelector('#edit-email')?.value.trim() ?? '';
        const bio = sheet.querySelector('#edit-bio').value;
        const novaId = sheet.querySelector('#edit-id')?.value.trim() ?? '';
        const errBox = sheet.querySelector('#edit-error');
        const fail = (m) => {
          errBox.textContent = m;
          errBox.classList.remove('hidden');
        };
        errBox.classList.add('hidden');

        if (!name) return fail('Display name cannot be empty');
        if (!numberLocked && (!novaId || novaId.length < 3)) return fail('DARK CHAT ID must be at least 3 characters');

        const payload = { displayName: name, bio, email };
        if (!numberLocked) {
          payload.novaId = novaId;
        }
        if (removeAvatar) {
          payload.removeAvatar = true;
        } else if (avatarData) {
          payload.avatarData = avatarData;
          payload.avatarMime = avatarMime;
        }

        setBusy(btn, true, 'Saving...');
        try {
          const res = await api.updateMe(payload);
          if (res.token) {
            saveToken(res.token);
            updateSocketToken(res.token);
          }
          state.me = res.user;
          saveCachedMe(res.user);
          const pc = $('#profile-content');
          if (pc) pc._renderedMeKey = '';
          emit('me:updated', res.user);
          closeSheet();
          toast('Profile updated', 'success');
        } catch (err) {
          fail(err.message || 'Could not update profile');
        } finally {
          setBusy(btn, false);
        }
      });
    }
  });
}

export async function openUserProfileSheet(userOrId) {
  const userId = typeof userOrId === 'string' ? userOrId : userOrId?.id;
  if (!userId) return;

  if (String(userId) === String(state.me?.id)) {
    closeSheet();
    emit('tab:show', 'profile');
    return;
  }

  let user = typeof userOrId === 'object' && userOrId !== null ? { ...userOrId } : null;
  openSheet({
    title: 'User Profile',
    body: `<div class="sheet-pad center stack" id="user-profile-sheet-body">
      <div class="skeleton" style="width:80px;height:80px;border-radius:50%;margin:0 auto"></div>
      <div class="skeleton" style="width:160px;height:20px;margin:8px auto"></div>
    </div>`,
    async onMount(sheet) {
      const container = sheet.querySelector('#user-profile-sheet-body');
      const loadAndRender = async () => {
        try {
          const res = await api.userProfile(userId);
          user = res.user;
        } catch {
          if (!user) {
            container.innerHTML = `<div class="muted">Could not load user details</div>`;
            return;
          }
        }

        const isFollowing = Boolean(user.isFollowing);
        const acctType = user.accountType || 'personal';
        const typeBadge = acctType === 'business' ? '<span class="chip" style="background:#202020;color:#fff;font-size:11px">Business</span>'
          : acctType === 'creator' ? '<span class="chip" style="background:#202020;color:#fff;font-size:11px">Creator</span>'
          : '';

        // Strict Friends Count Privacy: only display friendsCount when backend authorizes canSeeFriendsCount
        const friendsPill = user.canSeeFriendsCount && typeof user.friendsCount === 'number'
          ? `<div class="profile-friends-pill readonly">${icon('users')} <span><b>${user.friendsCount}</b> ${user.friendsCount === 1 ? 'Friend' : 'Friends'}</span></div>`
          : '';

        let friendBtnHtml = '';
        if (!user.isBlocked) {
          if (user.friendshipStatus === 'friends') {
            friendBtnHtml = `<button type="button" class="btn btn-ghost grow" id="sheet-unfriend-btn">${icon('user-minus')} Friends · Remove</button>`;
          } else if (user.friendshipStatus === 'incoming_pending') {
            friendBtnHtml = `
              <button type="button" class="btn btn-primary grow" id="sheet-accept-fr-btn">${icon('check')} Accept Friend</button>
              <button type="button" class="btn btn-ghost" id="sheet-decline-fr-btn">Decline</button>
            `;
          } else if (user.friendshipStatus === 'outgoing_pending') {
            friendBtnHtml = `<button type="button" class="btn btn-ghost grow" id="sheet-cancel-fr-btn">Cancel Friend Request</button>`;
          } else {
            friendBtnHtml = `<button type="button" class="btn btn-primary grow" id="sheet-add-fr-btn">${icon('user-plus')} Add Friend</button>`;
          }
        }

        let msgBtnHtml = '';
        if (user.isBlocked) {
          msgBtnHtml = `<button type="button" class="btn btn-ghost grow" disabled>${icon('ban')} Blocked</button>`;
        } else if (user.canMessageDirectly) {
          msgBtnHtml = `<button type="button" class="btn btn-primary grow" id="sheet-msg-btn">${icon('message')} Message</button>`;
        } else if (user.requiresMessageRequest) {
          msgBtnHtml = `<button type="button" class="btn btn-primary grow" id="sheet-msg-btn">${icon('send')} Message Request</button>`;
        } else {
          msgBtnHtml = `<button type="button" class="btn btn-ghost grow" id="sheet-msg-restricted" disabled>${icon('lock')} Messaging Restricted</button>`;
        }

        const blockBtnHtml = user.isBlockedByMe
          ? `<button type="button" class="btn btn-ghost btn-block" id="sheet-unblock-btn">Unblock User</button>`
          : `<button type="button" class="btn btn-danger-ghost btn-block" id="sheet-block-btn">${icon('ban')} Block User</button>`;

        container.innerHTML = `
          <div class="center" style="margin-bottom:6px">
            ${avatar({ displayName: user.displayName, avatarUrl: user.avatarUrl, avatarColor: user.avatarColor }, { size: 'lg' })}
          </div>
          <div style="font-size:19px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px">
            ${escapeHtml(user.displayName || 'DARK CHAT User')} ${verifyBadge(user.isVerified)} ${typeBadge}
          </div>
          <button type="button" class="profile-id-badge" id="sheet-user-id" title="Tap to copy">
            <span class="profile-id-label">DARK CHAT ID</span>
            <span class="profile-id-value">${escapeHtml(user.novaId || '')}</span>
          </button>
          ${friendsPill}
          ${user.bio ? `<div class="muted" style="font-size:13.5px;max-width:320px;margin:0 auto">${escapeHtml(user.bio)}</div>` : ''}
          <div class="row" style="justify-content:center;gap:8px;margin-top:10px;width:100%;flex-wrap:wrap">
            ${friendBtnHtml}
            ${msgBtnHtml}
          </div>
          <div class="row" style="justify-content:center;gap:8px;width:100%">
            <button type="button" class="btn btn-ghost grow" id="sheet-follow-btn">
              ${isFollowing ? 'Following Updates' : `${icon('user-plus')} Follow Updates`}
            </button>
          </div>
          <div class="row" style="width:100%;margin-top:4px;gap:8px">
            <div class="grow">${blockBtnHtml}</div>
            <button type="button" class="btn btn-ghost" id="sheet-report-user-btn">${icon('flag')} Report</button>
          </div>
        `;

        container.querySelector('#sheet-user-id')?.addEventListener('click', () => {
          if (!user.novaId) return;
          try {
            navigator.clipboard.writeText(user.novaId);
            toast('Copied DARK CHAT ID to clipboard', 'success');
          } catch {
            toast(user.novaId);
          }
        });

        container.querySelector('#sheet-add-fr-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          setBusy(btn, true, 'Sending...');
          try {
            await api.sendFriendRequest({ targetUserId: user.id });
            toast('Friend request sent!', 'success');
            emit('friends:refresh');
            await loadAndRender();
          } catch (err) {
            toast(err.message || 'Could not send friend request');
            setBusy(btn, false);
          }
        });

        container.querySelector('#sheet-cancel-fr-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          setBusy(btn, true, 'Cancelling...');
          try {
            await api.cancelFriendRequest(user.outgoingRequestId);
            toast('Friend request cancelled');
            emit('friends:refresh');
            await loadAndRender();
          } catch (err) {
            toast(err.message || 'Could not cancel request');
            setBusy(btn, false);
          }
        });

        container.querySelector('#sheet-accept-fr-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          setBusy(btn, true, 'Accepting...');
          try {
            const res = await api.acceptFriendRequest(user.incomingRequestId);
            if (state.me && typeof res.friendsCount === 'number') {
              state.me.friendsCount = res.friendsCount;
              emit('me:updated', state.me);
            }
            toast('Friend request accepted!', 'success');
            emit('friends:refresh');
            emit('status:refresh');
            await loadAndRender();
          } catch (err) {
            toast(err.message || 'Could not accept friend request');
            setBusy(btn, false);
          }
        });

        container.querySelector('#sheet-decline-fr-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          setBusy(btn, true, '...');
          try {
            await api.declineFriendRequest(user.incomingRequestId);
            toast('Friend request declined');
            emit('friends:refresh');
            await loadAndRender();
          } catch (err) {
            toast(err.message || 'Could not decline friend request');
            setBusy(btn, false);
          }
        });

        container.querySelector('#sheet-unfriend-btn')?.addEventListener('click', async (e) => {
          const ok = await confirmSheet({
            title: 'Remove friend',
            message: `Remove ${user.displayName || 'this user'} from your friends? They will immediately lose access to your status updates and friends count.`,
            confirmText: 'Remove Friend',
            danger: true
          });
          if (!ok) {
            openUserProfileSheet(user.id);
            return;
          }
          try {
            const res = await api.removeFriend(user.id);
            if (state.me && typeof res.userFriendsCount === 'number') {
              state.me.friendsCount = res.userFriendsCount;
              emit('me:updated', state.me);
            }
            toast('Friend removed');
            emit('friends:refresh');
            emit('status:refresh');
            openUserProfileSheet(user.id);
          } catch (err) {
            toast(err.message || 'Could not remove friend');
          }
        });

        container.querySelector('#sheet-follow-btn')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const res = await api.followUser(user.id);
            user.isFollowing = res.following;
            btn.innerHTML = res.following ? 'Following Updates' : `${icon('user-plus')} Follow Updates`;
            toast(res.following ? `Following ${user.displayName || 'user'}` : `Unfollowed ${user.displayName || 'user'}`);
            emit('following:changed', { userId: user.id, isFollowing: res.following });
          } catch (err) {
            toast(err.message || 'Could not update follow');
          } finally {
            btn.disabled = false;
          }
        });

        container.querySelector('#sheet-msg-btn')?.addEventListener('click', async (e) => {
          if (user.requiresMessageRequest && !user.canMessageDirectly) {
            closeSheet();
            emit('message-request:compose', { targetUser: user });
            return;
          }
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const dmRes = await api.createDm(user.novaId);
            const convRes = await api.conversations();
            state.conversations = convRes.conversations || [];
            emit('conversations:changed');
            closeSheet();
            const conv = state.conversations.find((c) => c.id === dmRes.conversationId);
            if (conv) emit('chat:open', conv);
            else toast('Chat opened');
          } catch (err) {
            if (err instanceof ApiError && err.data?.requiresMessageRequest) {
              closeSheet();
              emit('message-request:compose', { targetUser: err.data.targetUser || user });
            } else {
              toast(err.message || 'Could not start chat');
            }
          } finally {
            btn.disabled = false;
          }
        });

        container.querySelector('#sheet-block-btn')?.addEventListener('click', async () => {
          const ok = await confirmSheet({
            title: 'Block user',
            message: `Block ${user.displayName || 'this user'}? They will not be able to message you or send friend requests.`,
            confirmText: 'Block',
            danger: true
          });
          if (!ok) return;
          try {
            await api.block({ userId: user.id });
            state.settings.blockedUserIds = Array.from(new Set([...(state.settings.blockedUserIds || []), user.id]));
            emit('friends:refresh');
            emit('status:refresh');
            toast('User blocked', 'success');
          } catch (err) {
            toast(err.message || 'Could not block user');
          }
        });

        container.querySelector('#sheet-unblock-btn')?.addEventListener('click', async () => {
          try {
            await api.unblock(user.id);
            state.settings.blockedUserIds = (state.settings.blockedUserIds || []).filter((id) => String(id) !== String(user.id));
            emit('friends:refresh');
            toast('User unblocked', 'success');
            await loadAndRender();
          } catch (err) {
            toast(err.message || 'Could not unblock user');
          }
        });

        container.querySelector('#sheet-report-user-btn')?.addEventListener('click', () => {
          closeSheet();
          openReportUserSheet(user);
        });
      };

      await loadAndRender();
    }
  });
}

