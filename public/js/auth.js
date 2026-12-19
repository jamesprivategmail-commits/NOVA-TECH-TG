// auth.js - signup / login / session screens
import { api, ApiError } from './api.js';
import { state, saveCachedMe, clearSession, emit } from './state.js';
import { $, toast, setBusy, icon } from './ui.js';
import { openSupportHub } from './support.js';
import {
  signInWithGoogle,
  signUpWithEmail,
  signInWithEmail,
  resetPasswordWithEmail,
  signOutFirebase,
  isFirebaseSessionActive
} from './firebaseEngine.js';

let els = {};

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
    signupEmail: $('#signup-email'),
    signupPassword: $('#signup-password'),
    loginNovaId: $('#login-novaid'),
    loginPassword: $('#login-password'),
    forgotPwdBtn: $('#forgot-password-btn'),
    reveal: $('#nova-id-reveal'),
    revealValue: $('#revealed-nova-id'),
    copyBtn: $('#copy-id-btn'),
    revealContinue: $('#reveal-continue'),
    toLogin: $('#toggle-to-login'),
    toSignup: $('#toggle-to-signup'),
    toggleWrap: $('.auth-toggle'),
    googleWrap: $('#firebase-google-auth')
  };

  els.toLogin.querySelector('button')?.addEventListener('click', () => switchMode('login'));
  els.toSignup.querySelector('button')?.addEventListener('click', () => switchMode('signup'));
  els.signupForm.addEventListener('submit', onSignup);
  els.loginForm.addEventListener('submit', onLogin);
  els.forgotPwdBtn?.addEventListener('click', onForgotPassword);
  $('#google-signin-btn')?.addEventListener('click', onGoogleSignIn);
  els.login2faBack?.addEventListener('click', reset2faStep);
  [els.loginNovaId, els.loginPassword, els.login2faPin, els.signupName, els.signupEmail, els.signupPassword].forEach((input) => {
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
}

function reset2faStep() {
  showError('');
  els.loginCredentials?.classList.remove('hidden');
  els.login2faSection?.classList.add('hidden');
  if (els.login2faPin) els.login2faPin.value = '';
  if (els.loginSubmit) els.loginSubmit.textContent = 'Log in';
}

function switchMode(mode) {
  showError('');
  reset2faStep();
  const login = mode === 'login';
  els.signupForm.classList.toggle('hidden', login);
  els.loginForm.classList.toggle('hidden', !login);
  els.toLogin.classList.toggle('hidden', login);
  els.toSignup.classList.toggle('hidden', !login);
  els.toggleWrap?.classList.remove('hidden');
  els.googleWrap?.classList.remove('hidden');
  els.reveal.classList.add('hidden');
  (login ? els.loginNovaId : els.signupName)?.focus();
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

function formatAuthError(err, fallback = 'Authentication failed. Please try again.') {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  if (code === 'auth/operation-not-allowed' || /operation-not-allowed/i.test(msg)) {
    return 'Email & Password sign-in is not turned on yet. Enable it in Firebase Console → Authentication → Sign-in method → Email/Password.';
  }
  if (code === 'auth/email-already-in-use' || /email-already-in-use/i.test(msg)) {
    return 'An account with this email already exists. Tap "Log in" below instead.';
  }
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found' || /invalid-credential|wrong-password|user-not-found/i.test(msg)) {
    return 'Incorrect email or password.';
  }
  if (code === 'auth/invalid-email' || /invalid-email/i.test(msg)) {
    return 'Please enter a valid email address.';
  }
  if (code === 'auth/weak-password' || /weak-password/i.test(msg)) {
    return 'Password must be at least 6 characters.';
  }
  if (code === 'auth/too-many-requests' || /too-many-requests/i.test(msg)) {
    return 'Too many attempts. Please wait a minute and try again.';
  }
  if (code === 'auth/network-request-failed' || /network-request-failed/i.test(msg)) {
    return 'Network error. Check your internet connection and try again.';
  }
  if (/popup-closed-by-user/i.test(code + msg)) {
    return 'Sign-in popup was closed before completing.';
  }
  if (/popup-blocked/i.test(code + msg)) {
    return 'Your browser blocked the Google popup. Use Email & Password above instead.';
  }
  if (/unauthorized-domain/i.test(code + msg)) {
    return 'This domain is not authorized for Google Sign-In. Use Email & Password above instead.';
  }
  if (/quota exceeded/i.test(msg)) {
    return 'Daily free Firestore quota exceeded. Please try again after midnight Pacific.';
  }
  return msg || fallback;
}

async function onSignup(event) {
  event.preventDefault();
  showError('');
  const btn = $('#signup-submit');
  if (btn?.disabled) return;
  const name = els.signupName?.value.trim() || '';
  const email = els.signupEmail?.value.trim() || '';
  const password = els.signupPassword?.value || '';
  if (!name) return showError('Enter a display name');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showError('Enter a valid email address');
  if (password.length < 6) return showError('Password must be at least 6 characters');

  setBusy(btn, true, 'Creating...');
  try {
    const res = await signUpWithEmail(name, email, password);
    if (!res?.user?.novaId) {
      throw new ApiError('Account creation failed - please try again', 500);
    }
    state.lastLoginAt = Date.now();
    state.me = res.user;
    saveCachedMe(res.user);
    els.revealValue.textContent = res.user.novaId;
    els.reveal.classList.remove('hidden');
    els.signupForm.classList.add('hidden');
    els.loginForm.classList.add('hidden');
    els.toLogin.classList.add('hidden');
    els.toSignup.classList.add('hidden');
    els.toggleWrap?.classList.add('hidden');
    els.googleWrap?.classList.add('hidden');
    els.signupForm.reset();
  } catch (err) {
    showError(formatAuthError(err, 'Signup failed. Please try again.'));
  } finally {
    setBusy(btn, false);
  }
}

async function onLogin(event) {
  event.preventDefault();
  showError('');
  const email = (els.loginNovaId?.value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  const password = els.loginPassword?.value || '';
  if (!email || !password) return showError('Enter your email address and password');

  const btn = $('#login-submit');
  if (btn?.disabled) return;
  setBusy(btn, true, 'Logging in...');
  try {
    const res = await signInWithEmail(email, password);
    if (!res?.user) {
      throw new ApiError('Login failed - please try again', 500);
    }
    state.lastLoginAt = Date.now();
    state.me = res.user;
    saveCachedMe(res.user);
    reset2faStep();
    els.loginForm.reset();
    emit('auth:signed-in', res.user);
  } catch (err) {
    showError(formatAuthError(err, 'Login failed. Please try again.'));
  } finally {
    setBusy(btn, false);
  }
}

async function onForgotPassword() {
  showError('');
  const email = (els.loginNovaId?.value || '').trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return showError('Enter your email address above, then tap Forgot password.');
  }
  const btn = els.forgotPwdBtn;
  setBusy(btn, true, 'Sending...');
  try {
    await resetPasswordWithEmail(email);
    toast('Password reset email sent', 'success');
  } catch (err) {
    showError(formatAuthError(err, 'Could not send reset email.'));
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

async function onGoogleSignIn() {
  showError('');
  const btn = $('#google-signin-btn');
  if (btn?.disabled) return;
  setBusy(btn, true, 'Signing in...');
  try {
    const res = await signInWithGoogle();
    if (!res?.user) throw new Error('Could not complete Google sign-in');
    state.lastLoginAt = Date.now();
    state.me = res.user;
    saveCachedMe(res.user);
    emit('auth:signed-in', res.user);
  } catch (err) {
    showError(formatAuthError(err, 'Google sign-in failed. Use Email & Password above instead.'));
  } finally {
    setBusy(btn, false);
  }
}

export function showAuth() {
  els.screen?.classList.remove('hidden');
  $('#app')?.classList.add('hidden');
  els.googleWrap?.classList.remove('hidden');
  els.toggleWrap?.classList.remove('hidden');
  els.signupForm?.classList.remove('hidden');
  els.loginForm?.classList.add('hidden');
  els.toLogin?.classList.remove('hidden');
  els.toSignup?.classList.add('hidden');
  els.reveal?.classList.add('hidden');
  showError('');
}

export function hideAuth() {
  els.screen?.classList.add('hidden');
  $('#app')?.classList.remove('hidden');
}

export function forceLogout() {
  if (isFirebaseSessionActive()) return;
  clearSession();
  showAuth();
  showError('');
}

// exposed for the settings screen
export function logout() {
  void signOutFirebase();
  api.logout().catch(() => {});
  clearSession();
  showAuth();
  toast('Logged out');
}

export { icon };
