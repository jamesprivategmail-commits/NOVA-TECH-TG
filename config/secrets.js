const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const SECRET_FILE = path.join(__dirname, '..', 'db', '.jwt-secret');
const FIREBASE_CFG_FILE = path.join(__dirname, '..', 'firebase-applet-config.json');

function deriveProjectSecret() {
  try {
    if (fs.existsSync(FIREBASE_CFG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(FIREBASE_CFG_FILE, 'utf8'));
      const seed = [
        cfg.projectId || '',
        cfg.firestoreDatabaseId || '',
        cfg.appId || '',
        cfg.messagingSenderId || '',
        'dark-chat-jwt-v1'
      ].join('|');
      return crypto.createHash('sha256').update(seed).digest('hex');
    }
  } catch {
    // ignore config read failure
  }
  return crypto.createHash('sha256').update('dark-chat-default-jwt-secret-v1').digest('hex');
}

const DETERMINISTIC_SECRET = deriveProjectSecret();

function loadSecrets() {
  const candidates = [];
  const envSecret = process.env.JWT_SECRET && process.env.JWT_SECRET.trim();
  if (envSecret) candidates.push(envSecret);

  try {
    if (fs.existsSync(SECRET_FILE)) {
      const existing = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32) {
        candidates.push(existing);
      }
    }
  } catch {
    // ignore read error
  }

  candidates.push(DETERMINISTIC_SECRET);

  const unique = Array.from(new Set(candidates.filter(Boolean)));
  const primary = unique[0] || DETERMINISTIC_SECRET;
  if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = primary;
  }
  return { primary, all: unique };
}

const { primary: JWT_SECRET, all: JWT_VERIFY_SECRETS } = loadSecrets();

function verifyJwtToken(token) {
  let lastErr = null;
  for (const secret of JWT_VERIFY_SECRETS) {
    try {
      return jwt.verify(token, secret);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Invalid token');
}

module.exports = {
  JWT_SECRET,
  JWT_VERIFY_SECRETS,
  verifyJwtToken
};

