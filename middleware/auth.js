const { verifyJwtToken } = require('../config/secrets');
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

function getTokenCandidates(req) {
  const candidates = [];
  const seen = new Set();
  const push = (raw, source) => {
    const tok = sanitizeToken(raw);
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      candidates.push({ token: tok, source });
    }
  };

  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    push(header.slice(7), 'bearer');
  }
  if (req.query && typeof req.query.token === 'string') {
    push(req.query.token, 'query');
  }
  const cookies = parseCookies(req.headers.cookie);
  push(cookies.dc_session, 'cookie');
  return candidates;
}

function getTokenFromRequest(req) {
  const candidates = getTokenCandidates(req);
  return candidates.length ? candidates[0].token : null;
}

async function resolveAuthUser(req) {
  const candidates = getTokenCandidates(req);
  if (!candidates.length) return null;

  let bannedResult = null;
  let hadValidJwtWithoutUser = false;
  let cookieHadIssue = false;

  for (const { token, source } of candidates) {
    let payload;
    try {
      payload = verifyJwtToken(token);
    } catch {
      if (source === 'cookie') cookieHadIssue = true;
      continue;
    }
    const user = await getUserById(payload.id);
    if (user && !user.is_banned) {
      return { payload, user, banned: false, source };
    }
    if (user && user.is_banned) {
      if (source === 'cookie') cookieHadIssue = true;
      bannedResult = { payload, user, banned: true, source };
      continue;
    }
    if (source === 'cookie') cookieHadIssue = true;
    hadValidJwtWithoutUser = true;
  }

  if (bannedResult) return bannedResult;
  if (hadValidJwtWithoutUser || cookieHadIssue) {
    return { payload: null, user: null, banned: false, invalidCookie: cookieHadIssue };
  }
  return null;
}

async function requireAuth(req, res, next) {
  const candidates = getTokenCandidates(req);
  if (!candidates.length) return res.status(401).json({ error: 'Not authenticated' });

  let payload = null;
  let user = null;
  let bannedUser = null;
  let lookupFailed = false;

  for (const { token } of candidates) {
    let decoded;
    try {
      decoded = verifyJwtToken(token);
    } catch {
      continue;
    }
    try {
      // Banned or deleted accounts lose access immediately
      const found = await getUserById(decoded.id);
      if (found && !found.is_banned) {
        payload = decoded;
        user = found;
        break;
      }
      if (found && found.is_banned) {
        bannedUser = found;
        continue;
      }
      if (!payload) payload = decoded;
    } catch (err) {
      console.error('Auth user lookup error:', err);
      lookupFailed = true;
    }
  }

  if (lookupFailed && !user) {
    return res.status(500).json({ error: 'Authentication check failed, please retry' });
  }
  if (!user) {
    if (bannedUser) {
      return res.status(403).json({
        error: bannedUser.ban_reason ? `Account banned: ${bannedUser.ban_reason}` : 'Your account has been banned.'
      });
    }
    if (!payload) {
      return res.status(401).json({ error: 'Please log in to continue' });
    }
    return res.status(401).json({ error: 'Account not found' });
  }

  req.user = payload; // { id, novaId, displayName }
  req.authUser = user;
  next();
}

module.exports = { requireAuth, getTokenFromRequest, resolveAuthUser, parseCookies };
