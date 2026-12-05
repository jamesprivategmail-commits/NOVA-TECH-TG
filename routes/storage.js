const express = require('express');
const {
  uploadToStorage,
  getStorageFile,
  canViewUserStatus,
  verifyViewOnceMediaToken
} = require('../db/firebase');
const { requireAuth, resolveAuthUser } = require('../middleware/auth');
const { isAdminNovaId } = require('../middleware/admin');

const router = express.Router();

const MAX_BYTES = {
  image: 60 * 1024 * 1024,
  video: 120 * 1024 * 1024,
  audio: 60 * 1024 * 1024,
  document: 60 * 1024 * 1024,
  default: 60 * 1024 * 1024
};

const ALLOWED_TOP_LEVEL = ['image/', 'video/', 'audio/', 'application/', 'text/'];
const BLOCKED_MIME_EXACT = [
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-executable',
  'application/vnd.microsoft.portable-executable',
  'application/x-msdos-program'
];
const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'dll', 'bat', 'cmd', 'com', 'msi', 'scr', 'pif',
  'vbs', 'vbe', 'ps1', 'psm1', 'hta', 'cpl', 'jar', 'apk',
  'deb', 'rpm', 'app', 'dmg', 'lnk', 'reg', 'inf'
]);

function categoryForMime(mimeType) {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'document';
}

function base64ByteLength(data) {
  const commaIdx = data.indexOf(',');
  const raw = commaIdx !== -1 && data.slice(0, commaIdx).includes('base64') ? data.slice(commaIdx + 1) : data;
  const padding = raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0;
  return Math.floor((raw.length * 3) / 4) - padding;
}

function decodeBase64ToBuffer(data) {
  const commaIdx = data.indexOf(',');
  const raw = commaIdx !== -1 && data.slice(0, commaIdx).includes('base64') ? data.slice(commaIdx + 1) : data;
  return Buffer.from(raw.replace(/\s+/g, ''), 'base64');
}

function safeExtensionFromFilename(filename, mimeType) {
  const fromName = /\.([a-zA-Z0-9]{1,10})$/.exec(String(filename || ''));
  if (fromName) return fromName[1].toLowerCase();
  const fromMime = /\/([a-zA-Z0-9.+-]+)$/.exec(mimeType || '');
  return fromMime ? fromMime[1].toLowerCase().replace('+xml', '') : 'bin';
}

function scanZipBuffer(buffer) {
  // Scan ZIP local file headers (PK\x03\x04) for dangerous executables or zip bombs
  let offset = 0;
  let totalUncompressed = 0;
  let entries = 0;
  while (offset + 30 <= buffer.length && entries < 1000) {
    if (buffer[offset] === 0x50 && buffer[offset + 1] === 0x4b && buffer[offset + 2] === 0x03 && buffer[offset + 3] === 0x04) {
      const compSize = buffer.readUInt32LE(offset + 18);
      const uncompSize = buffer.readUInt32LE(offset + 22);
      const nameLen = buffer.readUInt16LE(offset + 26);
      const extraLen = buffer.readUInt16LE(offset + 28);
      const nameStart = offset + 30;
      const nameEnd = Math.min(buffer.length, nameStart + nameLen);
      const entryName = buffer.slice(nameStart, nameEnd).toString('utf8');
      const extMatch = /\.([a-zA-Z0-9]{1,10})$/.exec(entryName);
      if (extMatch && DANGEROUS_EXTENSIONS.has(extMatch[1].toLowerCase())) {
        return `Archive contains blocked executable file (${entryName})`;
      }
      totalUncompressed += uncompSize;
      if (totalUncompressed > 250 * 1024 * 1024) {
        return 'Archive uncompressed size exceeds 250MB safety limit';
      }
      if (compSize > 0 && uncompSize > 10 * 1024 * 1024 && uncompSize / compSize > 120) {
        return 'Archive rejected due to suspicious compression ratio';
      }
      entries++;
      const step = 30 + nameLen + extraLen + compSize;
      if (step <= 0) break;
      offset += step;
    } else {
      offset += 1;
      const nextSig = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), offset);
      if (nextSig === -1) break;
      offset = nextSig;
    }
  }
  return null;
}

function scanUploadedBuffer(buffer, filename, mimeType) {
  const ext = safeExtensionFromFilename(filename, mimeType);
  if (DANGEROUS_EXTENSIONS.has(ext)) {
    return `Executable file type (.${ext}) is blocked for security reasons`;
  }
  if (buffer.length >= 4) {
    // Windows PE/MZ header check
    if (buffer[0] === 0x4d && buffer[1] === 0x5a && (buffer[2] === 0x90 || buffer[2] === 0x50 || buffer[3] === 0x00)) {
      return 'Executable binary payloads are blocked for security reasons';
    }
    // Linux ELF binary
    if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
      return 'ELF binary executables are blocked for security reasons';
    }
    // Mach-O binary
    const magic = buffer.readUInt32BE(0);
    if ([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe].includes(magic)) {
      return 'Mach-O executable binaries are blocked for security reasons';
    }
  }
  if (mimeType.includes('svg') || ext === 'svg') {
    const text = buffer.toString('utf8', 0, Math.min(buffer.length, 200000));
    if (/<script\b|on\w+\s*=|javascript:/i.test(text)) {
      return 'SVG files containing scripts or event handlers are blocked';
    }
  }
  if (ext === 'zip' || mimeType === 'application/zip' || mimeType === 'application/x-zip-compressed') {
    const zipErr = scanZipBuffer(buffer);
    if (zipErr) return zipErr;
  }
  return null;
}

// GET & HEAD /api/storage/files/:fileId - serve file from storage with Range streaming + View Once enforcement
router.all('/files/:fileId', async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const file = await getStorageFile(req.params.fileId);
    if (!file) {
      return res.status(404).json({ error: 'File not found or expired' });
    }

    // View Once files require valid single-use View Once token & authenticated recipient
    if (file.viewOnce) {
      const auth = await resolveAuthUser(req);
      if (!auth || !auth.user || auth.banned) {
        return res.status(401).json({ error: 'Authentication required to open View Once media' });
      }
      const check = verifyViewOnceMediaToken(req.query.vot, file.id, auth.user.id);
      if (!check.ok) {
        return res.status(check.status || 403).json({ error: check.error });
      }
    }

    if (file.visibility === 'private') {
      const auth = await resolveAuthUser(req);
      if (!auth || !auth.user || auth.banned) {
        return res.status(401).json({ error: 'Authentication required to view this private file' });
      }
      if (!file.userId || String(file.userId) !== String(auth.user.id)) {
        return res.status(403).json({ error: 'Access denied to private file' });
      }
    }

    if (file.visibility === 'admin' || file.resourceType === 'support_evidence') {
      const auth = await resolveAuthUser(req);
      if (!auth || !auth.user || auth.banned) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const isOwner = file.userId && String(file.userId) === String(auth.user.id);
      const isAdmin = isAdminNovaId(auth.user.nova_id, auth.user);
      if (!isOwner && !isAdmin) {
        return res.status(403).json({ error: 'Admin or submitter access required' });
      }
    }

    const isFriendsOnly = file.visibility === 'friends' || file.resourceType === 'status';
    if (isFriendsOnly) {
      const auth = await resolveAuthUser(req);
      if (!auth) {
        return res.status(401).json({ error: 'Authentication required to view this media' });
      }
      if (auth.banned || !auth.user) {
        return res.status(403).json({ error: 'Account unavailable' });
      }
      const allowed = await canViewUserStatus(auth.user.id, file.userId);
      if (!allowed) {
        return res.status(403).json({ error: 'Only accepted friends can view this status media' });
      }
    }

    const buffer = file.buffer || (file.data ? Buffer.from(file.data, 'base64') : Buffer.alloc(0));
    const mimeType = file.mimeType || 'application/octet-stream';
    const totalSize = buffer.length || file.size || 0;
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
    if (file.viewOnce) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Vary', 'Cookie, Authorization');
    } else if (isFriendsOnly || file.visibility === 'admin' || file.visibility === 'private') {
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Vary', 'Cookie, Authorization');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
    if (file.filename) {
      const disp = (!file.viewOnce && req.query.download === '1') ? 'attachment' : 'inline';
      res.setHeader('Content-Disposition', `${disp}; filename="${encodeURIComponent(file.filename)}"`);
    }

    if (req.method === 'HEAD') {
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Length', totalSize);
      return res.end();
    }

    if (range && totalSize > 0) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

      if (start >= totalSize || end >= totalSize || start > end) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }

      const chunkLength = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', chunkLength);
      res.setHeader('Content-Type', mimeType);

      return res.end(buffer.subarray(start, end + 1));
    } else {
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Length', totalSize);
      return res.end(buffer);
    }
  } catch (err) {
    console.error('Storage get error:', err);
    res.status(500).json({ error: 'Failed to retrieve file' });
  }
});

// POST /api/storage/upload { data, mimeType, filename, viewOnce, conversationId }
router.post('/upload', requireAuth, async (req, res) => {
  try {
    const { data, filename, viewOnce = false, conversationId = null } = req.body;
    const mimeType = req.body.mimeType || 'application/octet-stream';
    if (!data || typeof data !== 'string') {
      return res.status(400).json({ error: 'No data provided' });
    }
    if (!ALLOWED_TOP_LEVEL.some((prefix) => mimeType.startsWith(prefix)) || BLOCKED_MIME_EXACT.includes(mimeType.toLowerCase())) {
      return res.status(415).json({ error: `File type ${mimeType} is not allowed` });
    }

    let byteLength;
    try {
      byteLength = base64ByteLength(data);
    } catch {
      return res.status(400).json({ error: 'Malformed file data' });
    }
    if (!byteLength || byteLength <= 0) {
      return res.status(400).json({ error: 'Malformed file data' });
    }
    const category = categoryForMime(mimeType);
    const limit = MAX_BYTES[category] || MAX_BYTES.default;
    if (byteLength > limit) {
      return res.status(413).json({ error: `${category} uploads are limited to ${Math.round(limit / (1024 * 1024))}MB` });
    }

    const ext = safeExtensionFromFilename(filename, mimeType);
    const safeFilename = filename ? String(filename).replace(/[/\\?%*:|"<>]/g, '_').slice(0, 150) : `upload.${ext}`;
    const rawBuffer = decodeBase64ToBuffer(data);
    const malwareReason = scanUploadedBuffer(rawBuffer, safeFilename, mimeType.toLowerCase());
    if (malwareReason) {
      return res.status(400).json({ error: malwareReason });
    }

    const uploaded = await uploadToStorage({
      data,
      mimeType,
      filename: safeFilename,
      userId: req.user.id,
      visibility: viewOnce ? 'view_once' : 'public',
      viewOnce: Boolean(viewOnce),
      conversationId
    });

    res.json(uploaded);
  } catch (err) {
    console.error('Storage upload error:', err);
    res.status(500).json({ error: 'Upload failed' });
  }
});

module.exports = router;
