const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/secrets');
const { getUserById } = require('../db/firebase');

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function getTokenFromRequest(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  if (req.query && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.dc_session) {
    return cookies.dc_session;
  }
  return null;
}

async function resolveAuthUser(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await getUserById(payload.id);
    if (!user || user.is_banned) return { payload, user, banned: Boolean(user?.is_banned) };
    return { payload, user, banned: false };
  } catch {
    return null;
  }
}

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  const cookies = parseCookies(req.headers.cookie);
  const token = bearer || cookies.dc_session || null;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload; // { id, novaId, displayName }

    // Banned or deleted accounts lose access immediately
    const user = await getUserById(payload.id);
    if (!user) {
      return res.status(401).json({ error: 'Account not found' });
    }
    if (user.is_banned) {
      return res.status(403).json({
        error: user.ban_reason ? `Account banned: ${user.ban_reason}` : 'Your account has been banned.'
      });
    }
    req.authUser = user;

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
}

module.exports = { requireAuth, getTokenFromRequest, resolveAuthUser, parseCookies };
