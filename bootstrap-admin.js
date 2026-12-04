require('dotenv').config();
const bcrypt = require('bcryptjs');
const { getUserByNovaId, createUser, updateUser, ensureInit } = require('./db/firebase');

const ADMIN_ID = (process.env.ADMIN_NOVA_ID || '').trim().toUpperCase();
const PASSWORD = process.env.ADMIN_PASSWORD || process.env.NEW_ADMIN_PASSWORD || '';

if (!ADMIN_ID || !PASSWORD) {
  console.error('Missing ADMIN_NOVA_ID or ADMIN_PASSWORD environment variables.');
  process.exit(1);
}

(async () => {
  await ensureInit();
  const hash = await bcrypt.hash(PASSWORD, 12);
  const existing = await getUserByNovaId(ADMIN_ID);
  if (existing) {
    await updateUser(existing.id, {
      password_hash: hash,
      is_banned: false,
      is_verified: true,
      is_admin: true
    });
    console.log('Admin credentials updated for', ADMIN_ID);
  } else {
    await createUser({
      novaId: ADMIN_ID,
      displayName: process.env.ADMIN_DISPLAY_NAME || 'Administrator',
      passwordHash: hash,
      avatarColor: '#ff3131',
      isVerified: true,
      isAdmin: true
    });
    console.log('Admin account created for', ADMIN_ID);
  }
  process.exit(0);
})().catch(err => {
  console.error('Bootstrap admin error:', err.message);
  process.exit(1);
});
