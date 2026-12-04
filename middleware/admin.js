// Owner/admin access is controlled via the ADMIN_NOVA_IDS environment variable
// or the user's is_admin database flag.

function normalizeId(id) {
  return String(id || '').trim().toUpperCase().replace(/[\s-]/g, '');
}

function getAdminIds() {
  const envIds = (process.env.ADMIN_NOVA_IDS || '')
    .split(',')
    .map(s => s.trim().toUpperCase())
    .filter(Boolean);
  return Array.from(new Set(envIds));
}

function isAdminNovaId(novaId, user = null) {
  if (user && user.is_admin === true) return true;
  if (!novaId) return false;
  const adminIds = getAdminIds();
  if (!adminIds.length) return false;
  const clean = String(novaId).trim().toUpperCase();
  const normalized = normalizeId(novaId);
  return adminIds.some(adminId => {
    const adminClean = String(adminId).trim().toUpperCase();
    return adminClean === clean || normalizeId(adminClean) === normalized;
  });
}

function requireAdmin(req, res, next) {
  const user = req.authUser || null;
  if (!req.user || !isAdminNovaId(user?.nova_id || req.user.novaId, user)) {
    return res.status(403).json({ error: 'Admin access only' });
  }
  next();
}

module.exports = { requireAdmin, isAdminNovaId, getAdminIds };