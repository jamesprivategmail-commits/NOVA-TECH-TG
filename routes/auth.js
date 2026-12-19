const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/secrets');
const {
  createUser,
  getUserById,
  getUserByNovaId,
  getUserByEmail,
  findLoginCandidates,
  updateUser,
  uploadToStorage,
  getFriendsCount
} = require('../db/firebase');
const { generateNovaId, randomAvatarColor } = require('../db/idGen');
const { requireAuth, resolveAuthUser } = require('../middleware/auth');
const { isAdminNovaId } = require('../middleware/admin');

const router = express.Router();

function sign(user) {
  return jwt.sign(
    { id: user.id, novaId: user.nova_id, displayName: user.display_name },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

function isSecureRequest(req) {
  if (req?.secure) return true;
  const fwd = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return fwd === 'https';
}

function setSessionCookie(req, res, token) {
  const secure = isSecureRequest(req);
  res.cookie('dc_session', token, {
    httpOnly: true,
    sameSite: secure ? 'none' : 'lax',
    secure,
    partitioned: secure,
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000
  });
}

function clearSessionCookie(req, res) {
  const secure = isSecureRequest(req);
  res.clearCookie('dc_session', {
    path: '/',
    sameSite: secure ? 'none' : 'lax',
    secure,
    partitioned: secure
  });
}

function normalizeIdentifier(val) {
  return String(val || '').trim().toUpperCase().replace(/[\s()-]/g, '');
}

function publicUser(u, extras = {}) {
  const avatar = u.avatar_url || (u.avatar_data ? (u.avatar_data.startsWith('data:') ? u.avatar_data : `data:${u.avatar_mime || 'image/jpeg'};base64,${u.avatar_data}`) : null);
  const isAdmin = isAdminNovaId(u.nova_id, u);
  return {
    id: u.id,
    novaId: u.nova_id,
    displayName: u.display_name,
    email: u.email || null,
    avatarColor: u.avatar_color,
    avatarUrl: avatar,
    avatarData: avatar,
    bio: u.bio,
    isVerified: !!u.is_verified,
    isAdmin,
    numberLocked: Boolean(u.number_locked || isAdmin),
    createdAt: u.created_at,
    lastSeen: u.last_seen,
    ...extras
  };
}

// POST /api/auth/signup { displayName, password }
router.post('/signup', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!displayName) return res.status(400).json({ error: 'Display name is required' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const novaId = await generateNovaId();
    const hash = await bcrypt.hash(password, 10);
    const avatarColor = randomAvatarColor();

    const user = await createUser({
      novaId,
      displayName: displayName.slice(0, 60),
      passwordHash: hash,
      avatarColor
    });

    const persisted = await getUserById(user.id);
    if (!persisted) {
      return res.status(500).json({ error: 'Could not save your account. Please try again.' });
    }

    const token = sign(persisted);
    setSessionCookie(req, res, token);
    res.json({ token, user: publicUser(persisted, { friendsCount: 0 }) });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ error: 'Signup failed, try again' });
  }
});

// POST /api/auth/login { novaId, password, twoFactorPin }
router.post('/login', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const novaId = typeof body.novaId === 'string' ? body.novaId : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const twoFactorPin = body.twoFactorPin;
    if (!novaId || !password) return res.status(400).json({ error: 'DARK CHAT ID, name, or email and password are required' });

    const rawIdentifier = String(novaId).replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const candidates = await findLoginCandidates(rawIdentifier);
    if (!candidates.length) {
      return res.status(401).json({ error: 'Account not found or wrong password' });
    }

    let user = null;
    for (const cand of candidates) {
      if (cand?.password_hash && await bcrypt.compare(String(password), cand.password_hash)) {
        user = cand;
        break;
      }
    }

    if (!user) return res.status(401).json({ error: 'Wrong DARK CHAT ID, email, or password' });

    if (user.is_banned) {
      return res.status(403).json({ error: user.ban_reason ? `Account banned: ${user.ban_reason}` : 'Your account has been banned.' });
    }

    // Two-step verification check
    const privacy = user.privacy_settings || {};
    if (privacy.twoFactorEnabled && privacy.twoFactorPin) {
      if (!twoFactorPin) {
        return res.json({ requireTwoFactor: true, message: 'Two-step verification is enabled. Enter your 6-digit security PIN.' });
      }
      if (String(twoFactorPin).trim() !== String(privacy.twoFactorPin).trim()) {
        return res.status(401).json({ error: 'Incorrect 6-digit PIN. Please try again.' });
      }
    }

    const updated = await updateUser(user.id, { last_seen: new Date().toISOString() });
    const targetUser = updated || user;
    const token = sign(targetUser);
    setSessionCookie(req, res, token);
    const friendsCount = await getFriendsCount(targetUser.id);
    res.json({ token, user: publicUser(targetUser, { friendsCount }) });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed, try again' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

// GET /api/auth/session - soft session check on boot without 401 noise
router.get('/session', async (req, res) => {
  try {
    const resolved = await resolveAuthUser(req);
    if (!resolved || !resolved.user || resolved.banned) {
      if (resolved?.banned || resolved?.invalidCookie) {
        clearSessionCookie(req, res);
      }
      return res.json({ authenticated: false, user: null });
    }
    const token = sign(resolved.user);
    setSessionCookie(req, res, token);
    const friendsCount = await getFriendsCount(resolved.user.id);
    return res.json({ authenticated: true, token, user: publicUser(resolved.user, { friendsCount }) });
  } catch (err) {
    console.error('Session check error:', err);
    return res.status(503).json({ error: 'Temporary session check error' });
  }
});

// GET /api/auth/me
router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const token = sign(user);
    setSessionCookie(req, res, token);
    const friendsCount = await getFriendsCount(user.id);
    res.json({ token, user: publicUser(user, { friendsCount }) });
  } catch (err) {
    console.error('Me error:', err);
    res.status(500).json({ error: 'Failed to retrieve profile' });
  }
});

// PUT /api/auth/me { displayName, bio, email, novaId, avatarData, avatarMime, avatarColor, removeAvatar } - edit profile
router.put('/me', requireAuth, async (req, res) => {
  try {
    const currentUser = await getUserById(req.user.id);
    if (!currentUser) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const { displayName, bio, email, novaId, avatarData, avatarMime, avatarColor, removeAvatar } = req.body;
    const updates = {};

    if (displayName !== undefined) {
      const trimmed = String(displayName).trim();
      if (!trimmed) return res.status(400).json({ error: 'Display name cannot be empty' });
      updates.display_name = trimmed.slice(0, 60);
    }
    if (bio !== undefined) {
      updates.bio = String(bio || '').slice(0, 160);
    }
    if (email !== undefined) {
      const cleanEmail = String(email || '').trim();
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address' });
      }
      if (cleanEmail) {
        const existingByEmail = await getUserByEmail(cleanEmail);
        if (existingByEmail && String(existingByEmail.id) !== String(req.user.id)) {
          return res.status(409).json({ error: 'That email is already in use by another account' });
        }
      }
      updates.email = cleanEmail || null;
    }
    if (avatarColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(avatarColor).trim())) {
      updates.avatar_color = String(avatarColor).trim();
    }
    if (novaId !== undefined) {
      const isNumberLocked = Boolean(currentUser.number_locked || isAdminNovaId(currentUser.nova_id, currentUser));
      if (isNumberLocked) {
        if (normalizeIdentifier(novaId) !== normalizeIdentifier(currentUser.nova_id)) {
          return res.status(403).json({ error: 'The phone number / DARK CHAT ID for the admin account is locked and cannot be changed.' });
        }
      } else {
        const cleanNovaId = String(novaId || '').trim().toUpperCase();
        if (!cleanNovaId) {
          return res.status(400).json({ error: 'DARK CHAT ID cannot be empty' });
        }
        if (cleanNovaId.length < 3 || cleanNovaId.length > 40) {
          return res.status(400).json({ error: 'DARK CHAT ID must be 3 to 40 characters' });
        }
        const existingById = await getUserByNovaId(cleanNovaId);
        if (existingById && String(existingById.id) !== String(req.user.id)) {
          return res.status(409).json({ error: 'That DARK CHAT ID is already in use' });
        }
        updates.nova_id = cleanNovaId;
      }
    }
    if (removeAvatar === true || avatarData === null) {
      updates.avatar_url = null;
      updates.avatar_data = null;
      updates.avatar_mime = null;
    } else if (avatarData) {
      if (typeof avatarData === 'string' && !avatarData.startsWith('/api/storage/files/')) {
        const uploaded = await uploadToStorage({
          data: avatarData,
          mimeType: avatarMime || 'image/jpeg',
          filename: `avatar_${req.user.id}.jpg`,
          userId: req.user.id
        });
        updates.avatar_url = uploaded.url;
        updates.avatar_data = uploaded.url;
        updates.avatar_mime = uploaded.mimeType;
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    updates.updated_at = new Date().toISOString();
    const updated = await updateUser(req.user.id, updates);
    if (!updated) {
      return res.status(404).json({ error: 'Account not found' });
    }
    const friendsCount = await getFriendsCount(updated.id);
    const pub = publicUser(updated, { friendsCount });
    const token = sign(updated);
    setSessionCookie(req, res, token);
    // Broadcast live profile update to all connected clients without leaking private friendsCount
    const broadcastPub = publicUser(updated);
    req.app.get('io')?.emit('user:profile-updated', { user: broadcastPub });
    res.json({ token, user: pub });
  } catch (err) {
    console.error('Update profile error:', err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// GET /api/auth/lookup/:novaId - find a user
router.get('/lookup/:novaId', requireAuth, async (req, res) => {
  try {
    const user = await getUserByNovaId(req.params.novaId.trim().toUpperCase());
    if (!user) return res.status(404).json({ error: 'No one has that DARK CHAT ID' });
    const friendsCount = String(user.id) === String(req.user.id)
      ? await getFriendsCount(user.id)
      : undefined;
    res.json({ user: publicUser(user, friendsCount !== undefined ? { friendsCount } : {}) });
  } catch (err) {
    console.error('Lookup error:', err);
    res.status(500).json({ error: 'Lookup failed' });
  }
});

module.exports = router;
