const express = require('express');
const fs = require('fs');
const path = require('path');
const { requireAuth } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/admin');

const router = express.Router();

const ROOT_DIR = path.resolve(__dirname, '..');
const UPLOADED_APK_PATH = path.join(ROOT_DIR, 'downloads', 'dark-chat.apk');

const APK_CANDIDATES = [
  UPLOADED_APK_PATH,
  path.join(ROOT_DIR, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'),
  path.join(ROOT_DIR, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')
];

function findCompiledApk() {
  for (const candidate of APK_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        if (stat.isFile() && stat.size > 1024 * 1024) {
          const fd = fs.openSync(candidate, 'r');
          const sig = Buffer.alloc(4);
          fs.readSync(fd, sig, 0, 4, 0);
          fs.closeSync(fd);
          if (sig[0] === 0x50 && sig[1] === 0x4b) {
            return { filePath: candidate, size: stat.size, updatedAt: stat.mtime.toISOString() };
          }
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

function readApkMeta() {
  const indexHtmlPath = path.join(ROOT_DIR, 'public', 'index.html');
  let apkApiBase = null;
  try {
    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    const match = html.match(/<meta\s+name=["']apk-api-base["']\s+content=["']([^"']+)["']/i);
    if (match) apkApiBase = match[1];
  } catch { /* ignore */ }

  let packageId = 'com.darkchat.app';
  let appName = 'DARK CHAT';
  try {
    const capCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'capacitor.config.json'), 'utf8'));
    if (capCfg.appId) packageId = capCfg.appId;
    if (capCfg.appName) appName = capCfg.appName;
  } catch { /* ignore */ }

  return { apkApiBase, packageId, appName };
}

// GET /api/app/apk-status
router.get('/apk-status', (req, res) => {
  const { apkApiBase, packageId, appName } = readApkMeta();
  const externalUrl = String(process.env.ANDROID_APK_URL || '').trim() || null;
  const localApk = findCompiledApk();
  const hasCompiledApk = Boolean(externalUrl || localApk);

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    appName,
    packageId,
    version: '3.0.0',
    arch: 'arm64-v8a',
    hasCompiledApk,
    apkSource: externalUrl ? 'external' : (localApk ? 'local' : null),
    apkDownloadUrl: externalUrl || (localApk ? '/api/app/download-apk' : null),
    apkSizeBytes: localApk ? localApk.size : 0,
    apkUpdatedAt: localApk ? localApk.updatedAt : null,
    apkFilename: 'DARK-CHAT-arm64.apk',
    apiBase: apkApiBase
  });
});

// GET /api/app/download-apk
router.get('/download-apk', (req, res) => {
  const externalUrl = String(process.env.ANDROID_APK_URL || '').trim();
  if (externalUrl) {
    return res.redirect(externalUrl);
  }
  const localApk = findCompiledApk();
  if (!localApk) {
    return res.status(404).json({ error: 'Compiled APK is not available yet' });
  }
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', 'attachment; filename="DARK-CHAT-arm64.apk"');
  res.setHeader('Content-Length', String(localApk.size));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  return fs.createReadStream(localApk.filePath).pipe(res);
});

// POST /api/app/upload-apk (Admin only)
router.post('/upload-apk', requireAuth, requireAdmin, (req, res) => {
  try {
    let rawData = req.body?.data;
    if (!rawData || typeof rawData !== 'string') {
      return res.status(400).json({ error: 'APK file data is required' });
    }
    const commaIdx = rawData.indexOf(',');
    if (rawData.startsWith('data:') && commaIdx !== -1) {
      rawData = rawData.slice(commaIdx + 1);
    }
    const buffer = Buffer.from(rawData.replace(/\s+/g, ''), 'base64');
    if (buffer.length < 1024 * 1024) {
      return res.status(400).json({ error: 'Uploaded file is too small to be a valid APK' });
    }
    if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
      return res.status(400).json({ error: 'Invalid APK file format' });
    }

    fs.mkdirSync(path.dirname(UPLOADED_APK_PATH), { recursive: true });
    fs.writeFileSync(UPLOADED_APK_PATH, buffer);

    res.json({
      ok: true,
      hasCompiledApk: true,
      apkDownloadUrl: '/api/app/download-apk',
      apkSizeBytes: buffer.length,
      apkUpdatedAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('Upload APK error:', err);
    res.status(500).json({ error: 'Failed to store uploaded APK' });
  }
});

// DELETE /api/app/upload-apk (Admin only)
router.delete('/upload-apk', requireAuth, requireAdmin, (req, res) => {
  try {
    if (fs.existsSync(UPLOADED_APK_PATH)) {
      fs.unlinkSync(UPLOADED_APK_PATH);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove uploaded APK' });
  }
});

module.exports = router;
