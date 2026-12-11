// wallpaper.js - Custom chat wallpaper support per-chat & all chats
import { api, mediaSrc } from './api.js';
import { state, emit, saveCachedConversations } from './state.js';
import { $, icon, toast, openSheet, closeSheet, fileToDataUrl, setBusy } from './ui.js';

export const WALLPAPER_PRESETS = [
  { id: 'default', name: 'Theme Default', style: 'default', preview: 'linear-gradient(135deg, #273244 0%, #141b26 100%)' },
  { id: 'pure-dark', name: 'Pure Black', style: '#000000', preview: '#000000' },
  { id: 'midnight', name: 'Midnight', style: 'linear-gradient(180deg, #102347 0%, #071022 100%)', preview: 'linear-gradient(180deg, #102347 0%, #071022 100%)' },
  { id: 'ocean', name: 'Ocean Blue', style: 'linear-gradient(155deg, #0c4a6e 0%, #082f49 52%, #041524 100%)', preview: 'linear-gradient(155deg, #0c4a6e 0%, #082f49 52%, #041524 100%)' },
  { id: 'cyber', name: 'Cyber Slate', style: 'linear-gradient(135deg, #1e293b 0%, #0f172a 55%, #020617 100%)', preview: 'linear-gradient(135deg, #1e293b 0%, #0f172a 55%, #020617 100%)' },
  { id: 'crimson', name: 'Crimson Dusk', style: 'linear-gradient(180deg, #5c121b 0%, #2a070c 55%, #120305 100%)', preview: 'linear-gradient(180deg, #5c121b 0%, #2a070c 55%, #120305 100%)' },
  { id: 'emerald', name: 'Emerald Abyss', style: 'linear-gradient(180deg, #064e3b 0%, #042f24 55%, #02140f 100%)', preview: 'linear-gradient(180deg, #064e3b 0%, #042f24 55%, #02140f 100%)' },
  { id: 'amethyst', name: 'Amethyst Void', style: 'linear-gradient(180deg, #4c1d95 0%, #2e1065 55%, #120626 100%)', preview: 'linear-gradient(180deg, #4c1d95 0%, #2e1065 55%, #120626 100%)' },
  { id: 'sunset', name: 'Sunset Ember', style: 'linear-gradient(160deg, #7c2d12 0%, #431407 55%, #1c0803 100%)', preview: 'linear-gradient(160deg, #7c2d12 0%, #431407 55%, #1c0803 100%)' },
  { id: 'doodle', name: 'Chat Dots', style: 'radial-gradient(rgba(255,255,255,0.22) 1.5px, transparent 1.5px) 0 0 / 22px 22px, #111520', preview: 'radial-gradient(rgba(255,255,255,0.34) 1.5px, transparent 1.5px) 0 0 / 12px 12px, #111520' },
  { id: 'matrix', name: 'Matrix Grid', style: 'linear-gradient(rgba(16,185,129,0.22) 1px, transparent 1px) 0 0 / 24px 24px, linear-gradient(90deg, rgba(16,185,129,0.22) 1px, transparent 1px) 0 0 / 24px 24px, #04160e', preview: 'linear-gradient(rgba(16,185,129,0.36) 1px, transparent 1px) 0 0 / 12px 12px, linear-gradient(90deg, rgba(16,185,129,0.36) 1px, transparent 1px) 0 0 / 12px 12px, #04160e' },
  { id: 'stars', name: 'Deep Space', style: 'radial-gradient(ellipse at bottom, #1e3a5f 0%, #090d16 70%, #030508 100%)', preview: 'radial-gradient(ellipse at bottom, #1e3a5f 0%, #090d16 70%, #030508 100%)' }
];

export function getPerChatWallpapers() {
  const settingsMap = state.settings?.privacySettings?.chatWallpapers || {};
  let localMap = {};
  try {
    localMap = JSON.parse(localStorage.getItem('darkchat_wallpapers_by_conv') || '{}');
  } catch (e) {}
  return { ...localMap, ...settingsMap };
}

export function getGlobalWallpaper() {
  return state.settings?.privacySettings?.chatWallpaper || localStorage.getItem('darkchat_wallpaper_global') || null;
}

export function getActiveWallpaper(conv = state.activeConv) {
  if (conv && conv.id) {
    const perChat = getPerChatWallpapers();
    if (perChat[conv.id]) return { value: perChat[conv.id], isPerChat: true };
    if (conv.wallpaper) return { value: conv.wallpaper, isPerChat: true };
  }
  const globalWp = getGlobalWallpaper();
  if (globalWp) return { value: globalWp, isPerChat: false };
  return { value: 'default', isPerChat: false };
}

function resetWallpaperElementStyles(el) {
  el.style.background = '';
  el.style.backgroundColor = '';
  el.style.backgroundImage = '';
  el.style.backgroundSize = '';
  el.style.backgroundPosition = '';
  el.style.backgroundRepeat = '';
}

function applyWallpaperStyleToElement(el, wpValue) {
  if (!el) return;
  resetWallpaperElementStyles(el);

  if (!wpValue || wpValue === 'default' || wpValue === 'none') {
    el.classList.remove('has-wallpaper');
    return;
  }

  el.classList.add('has-wallpaper');
  const str = String(wpValue).trim();

  // Preset lookup
  const preset = WALLPAPER_PRESETS.find((p) => p.id === str);
  if (preset) {
    if (preset.style === 'default') {
      el.classList.remove('has-wallpaper');
      return;
    }
    el.style.background = preset.style;
    return;
  }

  // Image URL / base64 / storage path
  if (
    str.startsWith('url(') ||
    str.startsWith('http://') ||
    str.startsWith('https://') ||
    str.startsWith('data:') ||
    str.startsWith('blob:') ||
    str.startsWith('/api/') ||
    str.startsWith('/assets/')
  ) {
    let cleanUrl = str;
    if (!str.startsWith('url(')) {
      const resolved = mediaSrc(str);
      const safe = resolved.replace(/"/g, '\\"');
      cleanUrl = `url("${safe}")`;
    }
    el.style.backgroundImage = cleanUrl;
    el.style.backgroundSize = 'cover';
    el.style.backgroundPosition = 'center';
    el.style.backgroundRepeat = 'no-repeat';
    return;
  }

  // Gradient or solid color
  el.style.background = str;
}

export function applyActiveWallpaper(conv = state.activeConv) {
  const wallpaperEl = $('#chat-wallpaper');
  if (!wallpaperEl) return;
  const { value } = getActiveWallpaper(conv);
  applyWallpaperStyleToElement(wallpaperEl, value);
}

async function compressWallpaperDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return dataUrl;
  // Preserve animated GIFs or SVGs unmodified unless huge
  if (/^data:image\/(gif|svg\+xml)/i.test(dataUrl) && dataUrl.length < 1500000) return dataUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxSide = 1600;
        let w = img.naturalWidth || img.width || 0;
        let h = img.naturalHeight || img.height || 0;
        if (!w || !h) return resolve(dataUrl);
        if (w > maxSide || h > maxSide) {
          const ratio = Math.min(maxSide / w, maxSide / h);
          w = Math.max(1, Math.round(w * ratio));
          h = Math.max(1, Math.round(h * ratio));
        } else if (dataUrl.length < 350000) {
          return resolve(dataUrl);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(dataUrl);
        ctx.drawImage(img, 0, 0, w, h);
        const out = canvas.toDataURL('image/jpeg', 0.86);
        resolve(out && out.length < dataUrl.length ? out : dataUrl);
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function resolveWallpaperUrl(wallpaperValue) {
  if (typeof wallpaperValue === 'string' && wallpaperValue.startsWith('data:')) {
    const prepared = await compressWallpaperDataUrl(wallpaperValue);
    const match = /^data:([^;]+);base64,/i.exec(prepared);
    const mime = match ? match[1] : 'image/jpeg';
    const ext = (mime.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '') || 'jpg';
    const uploaded = await api.upload(prepared, mime, `wallpaper_${Date.now()}.${ext}`);
    return uploaded?.url || prepared;
  }
  return wallpaperValue;
}

export async function saveWallpaperForChat(convId, wallpaperValue, { clearOverride = false } = {}) {
  if (!convId) return false;
  let storedValue = wallpaperValue;
  try {
    storedValue = await resolveWallpaperUrl(wallpaperValue);
  } catch (err) {
    toast(err?.message || 'Could not upload wallpaper photo');
    return false;
  }

  const perChat = getPerChatWallpapers();
  const nextConvWallpaper = clearOverride ? null : (storedValue || 'default');
  if (clearOverride) {
    delete perChat[convId];
  } else {
    perChat[convId] = nextConvWallpaper;
  }

  try {
    localStorage.setItem('darkchat_wallpapers_by_conv', JSON.stringify(perChat));
  } catch (e) {}

  if (!state.settings.privacySettings) state.settings.privacySettings = {};
  state.settings.privacySettings.chatWallpapers = perChat;

  api.updateProfileSettings({ chatWallpapers: perChat }).catch(console.warn);

  if (state.activeConv && String(state.activeConv.id) === String(convId)) {
    state.activeConv.wallpaper = nextConvWallpaper;
    applyActiveWallpaper(state.activeConv);
  }

  const convInList = (state.conversations || []).find((c) => String(c.id) === String(convId));
  if (convInList) {
    convInList.wallpaper = nextConvWallpaper;
    saveCachedConversations(state.conversations);
  }

  api.updateConversation(convId, { wallpaper: nextConvWallpaper }).catch(() => {});
  emit('wallpaper:changed', { convId, wallpaper: nextConvWallpaper });
  return true;
}

export async function saveWallpaperForAllChats(wallpaperValue) {
  let storedValue = wallpaperValue;
  try {
    storedValue = await resolveWallpaperUrl(wallpaperValue);
  } catch (err) {
    toast(err?.message || 'Could not upload wallpaper photo');
    return false;
  }

  const val = (!storedValue || storedValue === 'default' || storedValue === 'none') ? null : storedValue;
  try {
    if (val) localStorage.setItem('darkchat_wallpaper_global', val);
    else localStorage.removeItem('darkchat_wallpaper_global');
    localStorage.removeItem('darkchat_wallpapers_by_conv');
  } catch (e) {}

  if (!state.settings.privacySettings) state.settings.privacySettings = {};
  state.settings.privacySettings.chatWallpaper = val;
  state.settings.privacySettings.chatWallpapers = {};

  // Clear per-chat overrides on conversations so the new global wallpaper applies everywhere
  const clearedIds = [];
  for (const conv of state.conversations || []) {
    if (conv.wallpaper) {
      conv.wallpaper = null;
      clearedIds.push(conv.id);
    }
  }
  if (state.activeConv) {
    if (state.activeConv.wallpaper) clearedIds.push(state.activeConv.id);
    state.activeConv.wallpaper = null;
  }
  saveCachedConversations(state.conversations);

  api.updateProfileSettings({ chatWallpaper: val, chatWallpapers: {} }).catch(console.warn);
  for (const cid of new Set(clearedIds)) {
    api.updateConversation(cid, { wallpaper: null }).catch(() => {});
  }

  applyActiveWallpaper(state.activeConv);
  emit('wallpaper:changed', { convId: null, wallpaper: val });
  return true;
}

export function openWallpaperPicker({ conv = null, onSelect = null } = {}) {
  const targetConv = conv || state.activeConv;
  const current = getActiveWallpaper(targetConv);
  let selected = current.value || 'default';

  const isPerChatMode = Boolean(targetConv && targetConv.id);
  const convTypeLabel = targetConv
    ? (targetConv.type === 'channel' ? 'channel' : targetConv.type === 'group' ? 'group' : 'chat')
    : 'chat';

  const bodyHtml = `
    <div class="wallpaper-picker-wrap">
      <div class="wallpaper-preview-box" id="wp-live-preview">
        <div class="wallpaper-preview-layer" id="wp-preview-layer"></div>
        <div class="wallpaper-preview-bubble">Hey! How does this wallpaper look? 👋</div>
        <div class="wallpaper-preview-bubble own">It looks crisp and vibrant 🔥</div>
      </div>

      <div class="wallpaper-section-label">Select preset theme</div>
      <div class="wallpaper-grid" id="wp-preset-grid">
        ${WALLPAPER_PRESETS.map((p) => `
          <button type="button" class="wallpaper-thumb ${selected === p.id || selected === p.style ? 'selected' : ''}" data-wp-val="${p.id}" style="background:${p.preview}">
            <span>${p.name}</span>
            <div class="wp-check ${selected === p.id || selected === p.style ? '' : 'hidden'}">${icon('check')}</div>
          </button>
        `).join('')}
      </div>

      <div class="wallpaper-section-label">Custom background</div>
      <div class="row" style="gap:8px;margin-bottom:10px">
        <label class="btn btn-ghost btn-sm" style="flex:1;cursor:pointer">
          ${icon('image')} Upload photo
          <input type="file" id="wp-file-input" accept="image/*" hidden>
        </label>
        <button type="button" class="btn btn-ghost btn-sm" id="wp-url-btn" style="flex:1">
          ${icon('link')} Image URL
        </button>
        <label class="btn btn-ghost btn-sm" style="flex:1;cursor:pointer">
          ${icon('edit')} Color
          <input type="color" id="wp-color-input" value="#122645" style="opacity:0;position:absolute;width:1px;height:1px">
        </label>
      </div>

      <div class="row hidden" id="wp-url-row" style="gap:8px;margin-bottom:12px">
        <input type="url" class="input" id="wp-url-input" placeholder="https://example.com/wallpaper.jpg" style="flex:1;min-width:0">
        <button type="button" class="btn btn-primary btn-sm" id="wp-url-apply">Apply</button>
      </div>

      <div class="stack" style="gap:8px;margin-top:6px">
        ${isPerChatMode ? `
          <button type="button" class="btn btn-primary btn-block" id="wp-btn-this">
            ${icon('check')} Set for this ${convTypeLabel}
          </button>
          <button type="button" class="btn btn-ghost btn-block" id="wp-btn-all">
            ${icon('check-check')} Set for all chats
          </button>
          <button type="button" class="btn btn-ghost btn-block danger" id="wp-btn-reset">
            ${icon('trash')} Reset to default
          </button>
        ` : `
          <button type="button" class="btn btn-primary btn-block" id="wp-btn-all">
            ${icon('check')} Set for all chats
          </button>
          <button type="button" class="btn btn-ghost btn-block danger" id="wp-btn-reset">
            ${icon('trash')} Reset to default
          </button>
        `}
      </div>
    </div>
  `;

  openSheet({
    title: isPerChatMode ? `Wallpaper for ${targetConv.name || convTypeLabel}` : 'Chat Wallpaper',
    body: bodyHtml,
    onMount(sheet) {
      const previewLayer = sheet.querySelector('#wp-preview-layer');
      const urlRow = sheet.querySelector('#wp-url-row');
      const urlInput = sheet.querySelector('#wp-url-input');

      const updatePreview = (val) => {
        selected = val;
        applyWallpaperStyleToElement(previewLayer, val);

        sheet.querySelectorAll('.wallpaper-thumb').forEach((thumb) => {
          const tVal = thumb.dataset.wpVal;
          const match = (tVal === val) || (WALLPAPER_PRESETS.find((p) => p.id === tVal)?.style === val);
          thumb.classList.toggle('selected', match);
          const chk = thumb.querySelector('.wp-check');
          if (chk) chk.classList.toggle('hidden', !match);
        });
      };

      updatePreview(selected);

      // Preset click
      sheet.querySelectorAll('.wallpaper-thumb').forEach((thumb) => {
        thumb.addEventListener('click', () => {
          updatePreview(thumb.dataset.wpVal);
        });
      });

      // Photo upload
      const fileInput = sheet.querySelector('#wp-file-input');
      fileInput?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const dataUrl = await fileToDataUrl(file);
          updatePreview(dataUrl);
          toast('Photo loaded into preview', 'success');
        } catch (err) {
          toast('Failed to load image');
        }
      });

      // Inline Image URL input (never destroys the picker sheet)
      const urlBtn = sheet.querySelector('#wp-url-btn');
      urlBtn?.addEventListener('click', () => {
        if (!urlRow) return;
        const willShow = urlRow.classList.contains('hidden');
        urlRow.classList.toggle('hidden', !willShow);
        if (willShow) {
          if (typeof selected === 'string' && /^https?:\/\//i.test(selected)) {
            urlInput.value = selected;
          }
          urlInput?.focus();
        }
      });

      const applyUrl = () => {
        const raw = (urlInput?.value || '').trim();
        if (!raw) { toast('Enter an image URL'); return; }
        if (!/^https?:\/\//i.test(raw) && !raw.startsWith('/')) {
          toast('Enter a valid http(s) image link');
          return;
        }
        updatePreview(raw);
        urlRow?.classList.add('hidden');
        toast('Image URL loaded into preview', 'success');
      };
      sheet.querySelector('#wp-url-apply')?.addEventListener('click', applyUrl);
      urlInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          applyUrl();
        }
      });

      // Color picker
      const colorInput = sheet.querySelector('#wp-color-input');
      colorInput?.addEventListener('input', (e) => {
        updatePreview(e.target.value);
      });

      // Save for this chat
      const btnThis = sheet.querySelector('#wp-btn-this');
      btnThis?.addEventListener('click', async () => {
        if (!targetConv || !targetConv.id) return;
        setBusy(btnThis, true, 'Applying...');
        try {
          const ok = await saveWallpaperForChat(targetConv.id, selected);
          if (!ok) return;
          closeSheet();
          toast(`Wallpaper set for this ${convTypeLabel}`, 'success');
          if (typeof onSelect === 'function') onSelect(selected, 'this');
        } finally {
          setBusy(btnThis, false);
        }
      });

      // Save for all chats
      const btnAll = sheet.querySelector('#wp-btn-all');
      btnAll?.addEventListener('click', async () => {
        setBusy(btnAll, true, 'Applying...');
        try {
          const ok = await saveWallpaperForAllChats(selected);
          if (!ok) return;
          closeSheet();
          toast('Wallpaper set for all chats', 'success');
          if (typeof onSelect === 'function') onSelect(selected, 'all');
        } finally {
          setBusy(btnAll, false);
        }
      });

      // Reset
      const btnReset = sheet.querySelector('#wp-btn-reset');
      btnReset?.addEventListener('click', async () => {
        setBusy(btnReset, true, 'Resetting...');
        try {
          if (isPerChatMode && targetConv?.id) {
            const ok = await saveWallpaperForChat(targetConv.id, 'default', { clearOverride: true });
            if (!ok) return;
            closeSheet();
            toast(`Wallpaper reset for this ${convTypeLabel}`, 'success');
          } else {
            const ok = await saveWallpaperForAllChats('default');
            if (!ok) return;
            closeSheet();
            toast('Wallpaper reset for all chats', 'success');
          }
          if (typeof onSelect === 'function') onSelect('default', 'reset');
        } finally {
          setBusy(btnReset, false);
        }
      });
    }
  });
}
