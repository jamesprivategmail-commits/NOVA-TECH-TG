const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SECRET_FILE = path.join(__dirname, '..', 'db', '.jwt-secret');

function loadOrCreateJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim()) {
    return process.env.JWT_SECRET.trim();
  }
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const existing = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32) {
        process.env.JWT_SECRET = existing;
        return existing;
      }
    }
  } catch {
    // ignore read error and generate below
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(SECRET_FILE, generated, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // fallback to in-memory if filesystem is read-only
  }
  process.env.JWT_SECRET = generated;
  return generated;
}

module.exports = {
  JWT_SECRET: loadOrCreateJwtSecret()
};
