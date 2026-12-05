// services/aiSandbox.js - File validation, ZIP analysis/export, path confinement, and isolated VM code execution
const path = require('path');
const vm = require('vm');
const JSZip = require('jszip');

const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'dll', 'bat', 'cmd', 'com', 'msi', 'scr', 'pif',
  'vbs', 'vbe', 'ps1', 'psm1', 'hta', 'cpl', 'jar', 'apk',
  'deb', 'rpm', 'app', 'dmg', 'lnk', 'reg', 'inf', 'so', 'dylib'
]);

const TEXT_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'html', 'htm', 'css', 'scss',
  'json', 'md', 'markdown', 'txt', 'csv', 'tsv', 'xml', 'svg', 'yaml', 'yml',
  'sql', 'sh', 'bash', 'php', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs',
  'rb', 'toml', 'ini', 'conf', 'log', 'gitignore', 'dockerfile'
]);

const LANGUAGE_MAP = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'css',
  json: 'json',
  md: 'markdown',
  markdown: 'markdown',
  sql: 'sql',
  sh: 'bash',
  bash: 'bash',
  php: 'php',
  java: 'java',
  cpp: 'cpp',
  c: 'cpp',
  txt: 'plaintext'
};

function getExtension(filename = '') {
  const base = path.posix.basename(String(filename || '').trim());
  const m = /\.([a-zA-Z0-9]{1,12})$/.exec(base);
  if (m) return m[1].toLowerCase();
  if (base.toLowerCase() === 'dockerfile') return 'dockerfile';
  return '';
}

function inferLanguage(filePath, explicitLang = null) {
  if (explicitLang && typeof explicitLang === 'string') return explicitLang.toLowerCase().slice(0, 32);
  const ext = getExtension(filePath);
  return LANGUAGE_MAP[ext] || 'plaintext';
}

function normalizeWorkspacePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('File path is required');
  }
  const cleaned = rawPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\0') || cleaned.length > 180) {
    throw new Error('Invalid file path');
  }
  const stripped = cleaned.replace(/^\/+/, '');
  const normalized = path.posix.normalize(stripped);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error('Path traversal is not permitted');
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') throw new Error('Invalid path segment');
    if (seg === '.git' || seg === 'node_modules' || seg.startsWith('.env')) {
      throw new Error(`Protected path segment "${seg}" is blocked`);
    }
    if (/[<>:"|?*]/.test(seg)) {
      throw new Error('Path contains invalid characters');
    }
  }
  const ext = getExtension(normalized);
  if (ext && DANGEROUS_EXTENSIONS.has(ext)) {
    throw new Error(`Executable file type (.${ext}) is not allowed in workspaces`);
  }
  return normalized;
}

function decodeBase64(data) {
  const str = String(data || '');
  const commaIdx = str.indexOf(',');
  const raw = commaIdx !== -1 && str.slice(0, commaIdx).includes('base64')
    ? str.slice(commaIdx + 1)
    : str;
  return Buffer.from(raw.replace(/\s+/g, ''), 'base64');
}

function hasExecutableMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (buffer[0] === 0x4d && buffer[1] === 0x5a && (buffer[2] === 0x90 || buffer[2] === 0x50 || buffer[3] === 0x00)) return true;
  if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) return true;
  const magic = buffer.readUInt32BE(0);
  return [0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe].includes(magic);
}

function extractReadablePdfText(buffer) {
  const latin = buffer.toString('latin1');
  const matches = [];
  const litRe = /\(([^()\\]{3,200})\)/g;
  let m;
  while ((m = litRe.exec(latin)) !== null && matches.length < 300) {
    const cleaned = m[1].replace(/[^\x20-\x7E\n\r\t]/g, ' ').trim();
    if (cleaned.length >= 3 && /[a-zA-Z0-9]/.test(cleaned)) {
      matches.push(cleaned);
    }
  }
  const joined = matches.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length < 24) return null;
  return joined.slice(0, 12000);
}

async function analyzeZipBuffer(buffer, { maxFiles = 150, maxUncompressedBytes = 10 * 1024 * 1024 } = {}) {
  const zip = await JSZip.loadAsync(buffer);
  const entries = [];
  const extractedTextFiles = [];
  const warnings = [];
  let totalBytes = 0;

  const names = Object.keys(zip.files);
  if (names.length > maxFiles) {
    warnings.push(`Archive contains ${names.length} entries; inspected the first ${maxFiles}.`);
  }

  for (const entryKey of names.slice(0, maxFiles)) {
    const entry = zip.files[entryKey];
    if (!entry || entry.dir) continue;

    let safePath;
    try {
      safePath = normalizeWorkspacePath(entry.name);
    } catch (err) {
      warnings.push(`Skipped blocked entry "${entry.name}": ${err.message}`);
      continue;
    }

    const fileBuf = await entry.async('nodebuffer');
    totalBytes += fileBuf.length;
    if (totalBytes > maxUncompressedBytes) {
      throw new Error('ZIP uncompressed contents exceed 10MB safety limit');
    }
    if (hasExecutableMagicBytes(fileBuf)) {
      throw new Error(`ZIP contains blocked executable binary: ${safePath}`);
    }

    const ext = getExtension(safePath);
    const isText = TEXT_EXTENSIONS.has(ext) || (!ext && fileBuf.length < 32768);
    entries.push({
      path: safePath,
      size: fileBuf.length,
      isText
    });

    if (isText && fileBuf.length <= 128 * 1024 && extractedTextFiles.length < 40) {
      const content = fileBuf.toString('utf8');
      if (!content.includes('\u0000')) {
        extractedTextFiles.push({
          path: safePath,
          language: inferLanguage(safePath),
          size: fileBuf.length,
          content: content.slice(0, 24000)
        });
      }
    }
  }

  return {
    fileCount: entries.length,
    totalBytes,
    entries,
    textFiles: extractedTextFiles,
    warnings
  };
}

async function inspectUploadedAttachment({ data, mimeType = 'application/octet-stream', filename = 'file.txt', storageUrl = null }) {
  const safeName = String(filename || 'upload.bin').replace(/[/\\?%*:|"<>]/g, '_').slice(0, 140);
  const ext = getExtension(safeName);
  const lowerMime = String(mimeType || 'application/octet-stream').toLowerCase();

  if (DANGEROUS_EXTENSIONS.has(ext)) {
    throw new Error(`File type .${ext} is blocked for security reasons`);
  }

  const buf = decodeBase64(data);
  if (!buf || buf.length === 0) {
    throw new Error('Uploaded file is empty');
  }
  if (buf.length > 15 * 1024 * 1024) {
    throw new Error('AI attachments are limited to 15MB per file');
  }
  if (hasExecutableMagicBytes(buf)) {
    throw new Error('Executable binary payloads are blocked for security reasons');
  }

  if (lowerMime.startsWith('image/') && !lowerMime.includes('svg')) {
    const dataUrl = typeof data === 'string' && data.startsWith('data:')
      ? data
      : `data:${lowerMime};base64,${buf.toString('base64')}`;
    return {
      kind: 'image',
      filename: safeName,
      mimeType: lowerMime,
      size: buf.length,
      url: storageUrl,
      dataUrl
    };
  }

  if (ext === 'zip' || lowerMime === 'application/zip' || lowerMime === 'application/x-zip-compressed') {
    const analysis = await analyzeZipBuffer(buf);
    return {
      kind: 'zip',
      filename: safeName,
      mimeType: lowerMime,
      size: buf.length,
      url: storageUrl,
      zipAnalysis: analysis
    };
  }

  if (ext === 'pdf' || lowerMime === 'application/pdf') {
    const extracted = extractReadablePdfText(buf);
    return {
      kind: 'document',
      filename: safeName,
      mimeType: lowerMime,
      size: buf.length,
      url: storageUrl,
      extractedText: extracted || null,
      note: extracted
        ? 'Extracted uncompressed text from PDF.'
        : 'PDF uses compressed or scanned streams; plain text extraction was unavailable.'
    };
  }

  if (lowerMime.includes('svg') || ext === 'svg') {
    const text = buf.toString('utf8');
    if (/<script\b|on\w+\s*=|javascript:/i.test(text)) {
      throw new Error('SVG files with scripts or event handlers are blocked');
    }
  }

  if (lowerMime.startsWith('text/') || TEXT_EXTENSIONS.has(ext) || lowerMime.includes('json') || lowerMime.includes('xml') || lowerMime.includes('javascript')) {
    const text = buf.toString('utf8');
    return {
      kind: 'code_or_text',
      filename: safeName,
      mimeType: lowerMime,
      language: inferLanguage(safeName),
      size: buf.length,
      url: storageUrl,
      extractedText: text.slice(0, 48000),
      truncated: text.length > 48000
    };
  }

  return {
    kind: 'binary',
    filename: safeName,
    mimeType: lowerMime,
    size: buf.length,
    url: storageUrl,
    extractedText: null,
    note: `Binary document (${lowerMime}, ${buf.length} bytes) cannot be decoded as UTF-8 text.`
  };
}

function buildDiffPreview(oldContent = '', newContent = '') {
  const oldLines = String(oldContent || '').split('\n');
  const newLines = String(newContent || '').split('\n');
  const maxLines = Math.max(oldLines.length, newLines.length);
  const diffLines = [];
  let changes = 0;

  for (let i = 0; i < Math.min(maxLines, 160); i++) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n) {
      if (o !== undefined && diffLines.length < 40) diffLines.push(`  ${o}`);
    } else {
      changes++;
      if (o !== undefined) diffLines.push(`- ${o}`);
      if (n !== undefined) diffLines.push(`+ ${n}`);
    }
  }
  if (maxLines > 160) {
    diffLines.push(`... (${maxLines - 160} more lines truncated in preview)`);
  }
  return {
    changedLines: changes,
    oldLines: oldLines.length,
    newLines: newLines.length,
    preview: diffLines.join('\n').slice(0, 4000)
  };
}

function validateCodeSyntax({ code = '', language = 'javascript' }) {
  const src = String(code || '');
  const lang = String(language || 'javascript').toLowerCase();

  if (lang === 'javascript' || lang === 'js') {
    try {
      new vm.Script(src, { filename: 'sandbox-check.js' });
      return { valid: true, language: 'javascript', message: 'JavaScript syntax is valid.' };
    } catch (err) {
      return { valid: false, language: 'javascript', message: err.message };
    }
  }

  if (lang === 'json') {
    try {
      JSON.parse(src);
      return { valid: true, language: 'json', message: 'JSON syntax is valid.' };
    } catch (err) {
      return { valid: false, language: 'json', message: err.message };
    }
  }

  // Structural delimiter check for CSS/TS/Python/HTML
  const stack = [];
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const closeToOpen = { ')': '(', ']': '[', '}': '{' };
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const prev = src[i - 1];
    if (ch === "'" && !inDouble && prev !== '\\') inSingle = !inSingle;
    else if (ch === '"' && !inSingle && prev !== '\\') inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (pairs[ch]) stack.push(ch);
      else if (closeToOpen[ch]) {
        if (stack.pop() !== closeToOpen[ch]) {
          return { valid: false, language: lang, message: `Unmatched closing "${ch}" at index ${i}` };
        }
      }
    }
  }
  if (stack.length > 0) {
    return { valid: false, language: lang, message: `Unclosed "${stack[stack.length - 1]}" delimiter` };
  }
  return {
    valid: true,
    language: lang,
    message: `Structural syntax check passed for ${lang}.`
  };
}

function executeSandboxedJs({ code = '', workspaceFiles = {} }) {
  const src = String(code || '').slice(0, 64000);
  if (!src.trim()) {
    return { ok: false, error: 'No JavaScript code provided', logs: [] };
  }

  const logs = [];
  let totalOut = 0;
  const pushLog = (level, args) => {
    if (totalOut > 16384) return;
    const formatted = args.map((a) => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    totalOut += formatted.length;
    logs.push({ level, text: formatted.slice(0, 4000) });
  };

  // Read-only snapshot of workspace text files
  const filesSnapshot = Object.create(null);
  for (const [k, v] of Object.entries(workspaceFiles || {})) {
    if (v && typeof v.content === 'string') {
      filesSnapshot[k] = v.content;
    }
  }
  Object.freeze(filesSnapshot);

  const sandbox = {
    console: {
      log: (...a) => pushLog('log', a),
      info: (...a) => pushLog('info', a),
      warn: (...a) => pushLog('warn', a),
      error: (...a) => pushLog('error', a)
    },
    WORKSPACE_FILES: filesSnapshot,
    JSON,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    parseInt,
    parseFloat,
    isNaN,
    isFinite
  };

  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });

  const startedAt = Date.now();
  try {
    const script = new vm.Script(`"use strict";\n${src}`, { filename: 'ai-sandbox.js' });
    const result = script.runInContext(context, { timeout: 1500 });
    let resultPreview = null;
    if (result !== undefined) {
      try { resultPreview = JSON.stringify(result, null, 2); } catch { resultPreview = String(result); }
    }
    return {
      ok: true,
      durationMs: Date.now() - startedAt,
      logs,
      result: resultPreview ? String(resultPreview).slice(0, 4000) : null
    };
  } catch (err) {
    return {
      ok: false,
      durationMs: Date.now() - startedAt,
      error: err.message || 'Sandbox execution failed',
      logs
    };
  }
}

async function buildWorkspaceZipBuffer(workspace) {
  const zip = new JSZip();
  const files = workspace?.files || {};
  const entries = Object.values(files);
  if (entries.length === 0) {
    zip.file('README.txt', `Workspace "${workspace?.name || 'Project'}" currently has no files.\n`);
  } else {
    for (const f of entries) {
      if (f && f.path && typeof f.content === 'string') {
        zip.file(f.path, f.content);
      }
    }
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

module.exports = {
  normalizeWorkspacePath,
  inferLanguage,
  inspectUploadedAttachment,
  analyzeZipBuffer,
  buildDiffPreview,
  validateCodeSyntax,
  executeSandboxedJs,
  buildWorkspaceZipBuffer
};
