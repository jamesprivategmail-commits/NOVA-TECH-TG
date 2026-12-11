// auth.js - signup / login / session screens
import { api, ApiError, isNativeShell, apiOrigin, setApiBaseOverride, probeServerHealth } from './api.js';
import { state, saveToken, saveCachedMe, clearSession, emit } from './state.js';
import { $, toast, setBusy, icon, openSheet, closeSheet, escapeHtml } from './ui.js';
import { openSupportHub } from './support.js';

let els = {};

function openServerUrlSheet() {
  const current = apiOrigin() || '';
  openSheet({
    title: 'Server Connection',
    body: `<div class="sheet-pad stack">
      <div class="muted" style="font-size:13px;line-height:1.5">
        Enter the live URL of your DARK CHAT server (for example, your published app URL or self-hosted server).
      </div>
      <label class="field">
        <span class="field-label">Backend Server URL</span>
        <input class="input" id="server-url-input" type="url" placeholder="https://your-darkchat-host" value="${escapeHtml(current)}">
      </label>
      <div id="server-url-feedback" class="auth-error hidden" style="margin:0"></div>
    </div>`,
    footer: `<div class="sheet-pad row" style="gap:8px">
      <button type="button" class="btn btn-ghost" id="server-url-reset">Default</button>
      <button type="button" class="btn btn-primary grow" id="server-url-save">Test &amp; Save</button>
    </div>`,
    onMount(sheet) {
      const input = sheet.querySelector('#server-url-input');
      const feedback = sheet.querySelector('#server-url-feedback');
      const saveBtn = sheet.querySelector('#server-url-save');
      const resetBtn = sheet.querySelector('#server-url-reset');

      const showFeedback = (msg, ok = false) => {
        feedback.textContent = msg || '';
        feedback.classList.toggle('hidden', !msg);
        feedback.style.background = ok ? 'rgba(16,185,129,0.12)' : '';
        feedback.style.color = ok ? '#10b981' : '';
        feedback.style.borderColor = ok ? 'rgba(16,185,129,0.35)' : '';
      };

      resetBtn?.addEventListener('click', () => {
        setApiBaseOverride('');
        if (input) input.value = apiOrigin() || '';
        showFeedback('Restored default server URL.', true);
      });

      saveBtn?.addEventListener('click', async () => {
        const raw = input?.value.trim() || '';
        if (!raw) {
          setApiBaseOverride('');
          closeSheet();
          toast(`Server reset to ${apiOrigin() || 'default'}`);
          return;
        }
        setBusy(saveBtn, true, 'Testing...');
        showFeedback('');
        try {
          const check = await probeServerHealth(raw);
          if (!check.ok) {
            showFeedback(check.error || 'Could not reach that server.', false);
            return;
          }
          setApiBaseOverride(check.origin);
          showError('');
          closeSheet();
          toast(`Connected to ${check.origin}`, 'success');
        } finally {
          setBusy(saveBtn, false);
        }
      });

      input?.focus();
    }
  });
}

export function initAuth() {
  els = {
    screen: $('#auth-screen'),
    error: $('#auth-error'),
    signupForm: $('#signup-form'),
    loginForm: $('#login-form'),
    loginCredentials: $('#login-credentials'),
    login2faSection: $('#login-2fa-section'),
    login2faPin: $('#login-2fa-pin'),
    login2faBack: $('#login-2fa-back'),
    loginSubmit: $('#login-submit'),
    signupName: $('#signup-name'),
    signupPassword: $('#signup-password'),
    loginNovaId: $('#login-novaid'),
    loginPassword: $('#login-password'),
    reveal: $('#nova-id-reveal'),
    revealValue: $('#revealed-nova-id'),
    copyBtn: $('#copy-id-btn'),
    revealContinue: $('#reveal-continue'),
    toLogin: $('#toggle-to-login'),
    toSignup: $('#toggle-to-signup')
  };

  els.toLogin.querySelector('button')?.addEventListener('click', () => switchMode('login'));
  els.toSignup.querySelector('button')?.addEventListener('click', () => switchMode('signup'));
  els.signupForm.addEventListener('submit', onSignup);
  els.loginForm.addEventListener('submit', onLogin);
  els.login2faBack?.addEventListener('click', reset2faStep);
  [els.loginNovaId, els.loginPassword, els.login2faPin, els.signupName, els.signupPassword].forEach((input) => {
    input?.addEventListener('input', () => showError(''));
  });
  els.copyBtn.addEventListener('click', copyId);
  els.revealContinue.addEventListener('click', () => {
    els.reveal.classList.add('hidden');
    emit('auth:signed-in', state.me);
  });
  els.screen?.querySelectorAll('[data-toggle-pwd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.togglePwd);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.innerHTML = icon(show ? 'eye-off' : 'eye');
    });
  });
  $('#auth-support-btn')?.addEventListener('click', () => {
    openSupportHub({
      defaultTab: 'account_security',
      guestMode: true,
      prefillAccountId: els.loginNovaId?.value.trim() || ''
    });
  });
  const serverBtn = $('#auth-server-btn');
  if (serverBtn && isNativeShell()) {
    serverBtn.classList.remove('hidden');
    serverBtn.addEventListener('click', openServerUrlSheet);
  }
}

function reset2faStep() {
  showError('');
  els.loginCredentials?.classList.remove('hidden');
  els.login2faSection?.classList.add('hidden');
  if (els.login2faPin) els.login2faPin.value = '';
  if (els.loginSubmit) els.loginSubmit.textContent = 'Log in';
  els.loginPassword?.focus();
}

function switchMode(mode) {
  showError('');
  reset2faStep();
  const login = mode === 'login';
  els.signupForm.classList.toggle('hidden', login);
  els.loginForm.classList.toggle('hidden', !login);
  els.toLogin.classList.toggle('hidden', login);
  els.toSignup.classList.toggle('hidden', !login);
  els.reveal.classList.add('hidden');
  (login ? els.loginNovaId : els.signupName).focus();
}

function showError(message) {
  if (!message) {
    els.error.textContent = '';
    els.error.classList.add('hidden');
    return;
  }
  els.error.textContent = message;
  els.error.classList.remove('hidden');
}

async function onSignup(event) {
  event.preventDefault();
  showError('');
  const name = els.signupName.value.trim();
  const password = els.signupPassword.value;
  if (!name) return showError('Enter a display name');
  if (password.length < 6) return showError('Password must be at least 6 characters');

  const btn = $('#signup-submit');
  setBusy(btn, true, 'Creating...');
  try {
    const res = await api.signup(name, password);
    saveToken(res.token);
    state.lastLoginAt = Date.now();
    state.me = res.user;
    saveCachedMe(res.user);
    els.revealValue.textContent = res.user.novaId;
    els.reveal.classList.remove('hidden');
    els.signupForm.classList.add('hidden');
    els.toLogin.classList.add('hidden');
    els.toSignup.classList.add('hidden');
    els.signupForm.reset();
  } catch (err) {
    showError(err instanceof ApiError ? err.message : 'Signup failed, try again');
  } finally {
    setBusy(btn, false);
  }
}

async function onLogin(event) {
  event.preventDefault();
  showError('');
  const novaId = els.loginNovaId.value.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  const password = els.loginPassword.value;
  if (!novaId || !password) return showError('Enter your DARK CHAT ID (or email) and password');

  const is2faActive = els.login2faSection && !els.login2faSection.classList.contains('hidden');
  let pin = null;
  if (is2faActive) {
    pin = els.login2faPin ? els.login2faPin.value.trim() : '';
    if (!pin) return showError('Enter your 6-digit security PIN');
    if (!/^\d{6}$/.test(pin)) return showError('PIN must be exactly 6 digits');
  }

  const btn = $('#login-submit');
  setBusy(btn, true, is2faActive ? 'Verifying...' : 'Logging in...');
  try {
    const res = await api.login(novaId, password, pin);
    if (res.requireTwoFactor) {
      els.loginCredentials?.classList.add('hidden');
      els.login2faSection?.classList.remove('hidden');
      if (els.loginSubmit) els.loginSubmit.textContent = 'Verify PIN & Log in';
      els.login2faPin?.focus();
      return;
    }
    if (!res?.token || !res?.user) {
      throw new ApiError('Login failed - please try again', 500);
    }
    saveToken(res.token);
    state.lastLoginAt = Date.now();
    state.me = res.user;
    saveCachedMe(res.user);
    reset2faStep();
    els.loginForm.reset();
    emit('auth:signed-in', res.user);
  } catch (err) {
    showError(err instanceof ApiError ? err.message : 'Login failed, try again');
  } finally {
    setBusy(btn, false);
  }
}

async function copyId() {
  const value = els.revealValue.textContent;
  try {
    await navigator.clipboard.writeText(value);
    toast('DARK CHAT ID copied', 'success');
  } catch {
    toast('Copy failed - select the ID manually');
  }
}

export function showAuth(mode = 'signup') {
  els.screen?.classList.remove('hidden');
  $('#app')?.classList.add('hidden');
  if (els.signupForm) {
    switchMode(mode === 'login' ? 'login' : 'signup');
  }
  showError('');
}

export function hideAuth() {
  els.screen?.classList.add('hidden');
  $('#app')?.classList.remove('hidden');
}

export function forceLogout() {
  clearSession();
  showAuth('login');
  showError('');
}

// exposed for the settings screen
export function logout() {
  api.logout().catch(() => {});
  clearSession();
  showAuth('login');
  toast('Logged out');
}

export { icon };
