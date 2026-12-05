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

function sanitizeToken(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return null;
  if (!/^[^.\s]+\.[^.\s]+\.[^.\s]+$/.test(trimmed)) return null;
  return trimmed;
}

function getTokenFromRequest(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const bearer = sanitizeToken(header.slice(7));
    if (bearer) return bearer;
  }
  if (req.query && typeof req.query.token === 'string') {
    const qTok = sanitizeToken(req.query.token);
    if (qTok) return qTok;
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieTok = sanitizeToken(cookies.dc_session);
  if (cookieTok) {
    return cookieTok;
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
  const bearer = header.startsWith('Bearer ') ? sanitizeToken(header.slice(7)) : null;
  const cookies = parseCookies(req.headers.cookie);
  const cookieTok = sanitizeToken(cookies.dc_session);
  const candidates = [];
  if (bearer) candidates.push(bearer);
  if (cookieTok && cookieTok !== bearer) candidates.push(cookieTok);

  if (!candidates.length) return res.status(401).json({ error: 'Not authenticated' });

  let payload = null;
  for (const cand of candidates) {
    try {
      payload = jwt.verify(cand, JWT_SECRET);
      break;
    } catch {
      payload = null;
    }
  }
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }

  let user;
  try {
    // Banned or deleted accounts lose access immediately
    user = await getUserById(payload.id);
  } catch (err) {
    console.error('Auth user lookup error:', err);
    return res.status(500).json({ error: 'Authentication check failed, please retry' });
  }

  if (!user) {
    return res.status(401).json({ error: 'Account not found' });
  }
  if (user.is_banned) {
    return res.status(403).json({
      error: user.ban_reason ? `Account banned: ${user.ban_reason}` : 'Your account has been banned.'
    });
  }

  req.user = payload; // { id, novaId, displayName }
  req.authUser = user;
  next();
}

module.exports = { requireAuth, getTokenFromRequest, resolveAuthUser, parseCookies };
