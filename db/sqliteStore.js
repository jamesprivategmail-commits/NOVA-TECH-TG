const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');

function resolveDbPath() {
  if (process.env.SQLITE_DB_PATH) {
    return path.resolve(process.env.SQLITE_DB_PATH);
  }
  const bundledPath = path.join(__dirname, 'darkchat.sqlite');
  if (process.env.VERCEL) {
    const tmpPath = '/tmp/darkchat.sqlite';
    try {
      if (!fs.existsSync(tmpPath) && fs.existsSync(bundledPath)) {
        fs.copyFileSync(bundledPath, tmpPath);
      }
    } catch (err) {
      console.warn('SQLite seed copy to /tmp skipped:', err.message);
    }
    return tmpPath;
  }
  return bundledPath;
}

const DB_PATH = resolveDbPath();
const LEGACY_JSON_PATH = path.join(__dirname, 'data-store.json');

let db;
let activeDbPath = DB_PATH;
try {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
} catch (err) {
  console.error('CRITICAL: SQLite file database unavailable, falling back to in-memory database:', err.message);
  activeDbPath = ':memory:';
  db = new DatabaseSync(':memory:');
}

if (activeDbPath !== ':memory:') {
  try { db.exec('PRAGMA journal_mode = WAL;'); } catch { /* ignore */ }
}

db.exec(`
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    nova_id TEXT,
    email TEXT,
    display_name TEXT,
    is_system INTEGER DEFAULT 0,
    is_banned INTEGER DEFAULT 0,
    is_fake INTEGER DEFAULT 0,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_users_nova_id ON users(nova_id);
  CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    type TEXT,
    invite_code TEXT,
    last_message_at TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_conversations_type ON conversations(type);
  CREATE INDEX IF NOT EXISTS idx_conversations_invite ON conversations(invite_code);

  CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members(user_id);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    sender_id TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversation_id, created_at);

  CREATE TABLE IF NOT EXISTS statuses (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    expires_at TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_statuses_expires ON statuses(expires_at);

  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);

  CREATE TABLE IF NOT EXISTS post_comments (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL,
    user_id TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_comments_post_time ON post_comments(post_id, created_at);

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    read_at TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_user_time ON notifications(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS call_sessions (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    initiator_id TEXT,
    target_user_id TEXT,
    started_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calls_conv ON call_sessions(conversation_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS storage_files (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    mime_type TEXT,
    size INTEGER DEFAULT 0,
    view_once INTEGER DEFAULT 0,
    conversation_id TEXT,
    created_at TEXT,
    meta TEXT NOT NULL,
    data_blob BLOB
  );

  CREATE TABLE IF NOT EXISTS friend_requests (
    id TEXT PRIMARY KEY,
    sender_id TEXT,
    recipient_id TEXT,
    status TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fr_sender ON friend_requests(sender_id);
  CREATE INDEX IF NOT EXISTS idx_fr_recipient ON friend_requests(recipient_id);

  CREATE TABLE IF NOT EXISTS message_requests (
    id TEXT PRIMARY KEY,
    sender_id TEXT,
    recipient_id TEXT,
    status TEXT,
    updated_at TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mr_sender ON message_requests(sender_id);
  CREATE INDEX IF NOT EXISTS idx_mr_recipient ON message_requests(recipient_id);

  CREATE TABLE IF NOT EXISTS support_tickets (
    id TEXT PRIMARY KEY,
    submitter_user_id TEXT,
    status TEXT,
    type TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chat_folders (
    user_id TEXT PRIMARY KEY,
    folders TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS message_reminders (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    remind_at TEXT,
    triggered_at TEXT,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_conversations (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    updated_at TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ai_conv_user ON ai_conversations(user_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS ai_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    user_id TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ai_msg_conv ON ai_messages(conversation_id, created_at);

  CREATE TABLE IF NOT EXISTS ai_workspaces (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    updated_at TEXT,
    created_at TEXT,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ai_ws_user ON ai_workspaces(user_id, updated_at DESC);
`);

function safeParse(jsonStr, fallback = null) {
  if (!jsonStr) return fallback;
  try {
    return JSON.parse(jsonStr);
  } catch {
    return fallback;
  }
}

const stmtMetaGet = db.prepare('SELECT value FROM app_meta WHERE key = ?');
const stmtMetaSet = db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)');

const stmtUpsertUser = db.prepare(`
  INSERT OR REPLACE INTO users (id, nova_id, email, display_name, is_system, is_banned, is_fake, created_at, data)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtGetUserById = db.prepare('SELECT data FROM users WHERE id = ?');
const stmtGetUserByNovaExact = db.prepare('SELECT data FROM users WHERE UPPER(nova_id) = ? LIMIT 1');
const stmtGetUserByEmailExact = db.prepare('SELECT data FROM users WHERE LOWER(email) = ? LIMIT 1');
const stmtAllRealUsers = db.prepare('SELECT data FROM users WHERE is_fake = 0');
const stmtCountActiveUsers = db.prepare('SELECT COUNT(*) AS cnt FROM users WHERE is_banned = 0 AND is_system = 0 AND is_fake = 0');
const stmtDeleteUser = db.prepare('DELETE FROM users WHERE id = ?');

const stmtUpsertConv = db.prepare(`
  INSERT OR REPLACE INTO conversations (id, type, invite_code, last_message_at, created_at, data)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const stmtGetConvById = db.prepare('SELECT data FROM conversations WHERE id = ?');
const stmtAllConvs = db.prepare('SELECT data FROM conversations');
const stmtConvsByMember = db.prepare(`
  SELECT c.data FROM conversations c
  INNER JOIN conversation_members cm ON cm.conversation_id = c.id
  WHERE cm.user_id = ?
`);
const stmtConvByInvite = db.prepare('SELECT data FROM conversations WHERE UPPER(invite_code) = ? LIMIT 1');
const stmtConvsByType = db.prepare('SELECT data FROM conversations WHERE type = ?');
const stmtDeleteConv = db.prepare('DELETE FROM conversations WHERE id = ?');
const stmtClearConvMembers = db.prepare('DELETE FROM conversation_members WHERE conversation_id = ?');
const stmtInsertConvMember = db.prepare('INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)');
const stmtDeleteConvMessages = db.prepare('DELETE FROM messages WHERE conversation_id = ?');

const stmtUpsertMsg = db.prepare(`
  INSERT OR REPLACE INTO messages (id, conversation_id, sender_id, created_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetMsgsByConv = db.prepare('SELECT data FROM messages WHERE conversation_id = ? ORDER BY created_at ASC');
const stmtGetMsgByIdInConv = db.prepare('SELECT data FROM messages WHERE conversation_id = ? AND id = ? LIMIT 1');
const stmtGetMsgByIdAny = db.prepare('SELECT data FROM messages WHERE id = ? LIMIT 1');

const stmtUpsertStatus = db.prepare(`
  INSERT OR REPLACE INTO statuses (id, user_id, expires_at, created_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetStatusById = db.prepare('SELECT data FROM statuses WHERE id = ?');
const stmtAllStatuses = db.prepare('SELECT data FROM statuses ORDER BY created_at DESC');
const stmtDeleteStatus = db.prepare('DELETE FROM statuses WHERE id = ?');

const stmtUpsertPost = db.prepare(`
  INSERT OR REPLACE INTO posts (id, user_id, created_at, data)
  VALUES (?, ?, ?, ?)
`);
const stmtGetPostById = db.prepare('SELECT data FROM posts WHERE id = ?');
const stmtAllPosts = db.prepare('SELECT data FROM posts ORDER BY created_at DESC');
const stmtDeletePost = db.prepare('DELETE FROM posts WHERE id = ?');
const stmtDeletePostComments = db.prepare('DELETE FROM post_comments WHERE post_id = ?');

const stmtUpsertComment = db.prepare(`
  INSERT OR REPLACE INTO post_comments (id, post_id, user_id, created_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetCommentsByPost = db.prepare('SELECT data FROM post_comments WHERE post_id = ? ORDER BY created_at ASC');

const stmtUpsertNotif = db.prepare(`
  INSERT OR REPLACE INTO notifications (id, user_id, read_at, created_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetNotifsByUser = db.prepare('SELECT data FROM notifications WHERE user_id = ? ORDER BY created_at DESC');
const stmtGetNotifById = db.prepare('SELECT data FROM notifications WHERE user_id = ? AND id = ?');
const stmtMarkAllNotifsRead = db.prepare('SELECT id, data FROM notifications WHERE user_id = ? AND (read_at IS NULL OR read_at = \'\')');

const stmtUpsertCall = db.prepare(`
  INSERT OR REPLACE INTO call_sessions (id, conversation_id, initiator_id, target_user_id, started_at, data)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const stmtGetCallById = db.prepare('SELECT data FROM call_sessions WHERE id = ?');
const stmtGetCallsByConv = db.prepare('SELECT data FROM call_sessions WHERE conversation_id = ? ORDER BY started_at DESC');
const stmtAllCalls = db.prepare('SELECT data FROM call_sessions ORDER BY started_at DESC');

const stmtUpsertStorage = db.prepare(`
  INSERT OR REPLACE INTO storage_files (id, user_id, mime_type, size, view_once, conversation_id, created_at, meta, data_blob)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtGetStorage = db.prepare('SELECT meta, data_blob FROM storage_files WHERE id = ?');
const stmtDeleteStorage = db.prepare('DELETE FROM storage_files WHERE id = ?');

const stmtUpsertFr = db.prepare(`
  INSERT OR REPLACE INTO friend_requests (id, sender_id, recipient_id, status, created_at, data)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const stmtGetFrById = db.prepare('SELECT data FROM friend_requests WHERE id = ?');
const stmtAllFr = db.prepare('SELECT data FROM friend_requests');
const stmtDeleteFr = db.prepare('DELETE FROM friend_requests WHERE id = ?');

const stmtUpsertMr = db.prepare(`
  INSERT OR REPLACE INTO message_requests (id, sender_id, recipient_id, status, updated_at, created_at, data)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const stmtGetMrById = db.prepare('SELECT data FROM message_requests WHERE id = ?');
const stmtAllMr = db.prepare('SELECT data FROM message_requests');
const stmtDeleteMr = db.prepare('DELETE FROM message_requests WHERE id = ?');

const stmtUpsertTicket = db.prepare(`
  INSERT OR REPLACE INTO support_tickets (id, submitter_user_id, status, type, created_at, data)
  VALUES (?, ?, ?, ?, ?, ?)
`);
const stmtGetTicketById = db.prepare('SELECT data FROM support_tickets WHERE id = ?');
const stmtAllTickets = db.prepare('SELECT data FROM support_tickets ORDER BY created_at DESC');

const stmtGetFolders = db.prepare('SELECT folders FROM chat_folders WHERE user_id = ?');
const stmtSetFolders = db.prepare('INSERT OR REPLACE INTO chat_folders (user_id, folders, updated_at) VALUES (?, ?, ?)');

const stmtUpsertReminder = db.prepare(`
  INSERT OR REPLACE INTO message_reminders (id, user_id, remind_at, triggered_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetReminderById = db.prepare('SELECT data FROM message_reminders WHERE id = ?');
const stmtAllReminders = db.prepare('SELECT data FROM message_reminders');
const stmtDeleteReminder = db.prepare('DELETE FROM message_reminders WHERE id = ?');

const stmtUpsertAiConv = db.prepare(`
  INSERT OR REPLACE INTO ai_conversations (id, user_id, updated_at, created_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetAiConvById = db.prepare('SELECT data FROM ai_conversations WHERE id = ?');
const stmtGetAiConvsByUser = db.prepare('SELECT data FROM ai_conversations WHERE user_id = ? ORDER BY COALESCE(updated_at, created_at) DESC');
const stmtDeleteAiConv = db.prepare('DELETE FROM ai_conversations WHERE id = ?');
const stmtDeleteAiMsgsByConv = db.prepare('DELETE FROM ai_messages WHERE conversation_id = ?');

const stmtUpsertAiMsg = db.prepare(`
  INSERT OR REPLACE INTO ai_messages (id, conversation_id, user_id, created_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetAiMsgsByConv = db.prepare('SELECT data FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC');
const stmtDeleteAiMsg = db.prepare('DELETE FROM ai_messages WHERE id = ?');

const stmtUpsertAiWs = db.prepare(`
  INSERT OR REPLACE INTO ai_workspaces (id, user_id, updated_at, created_at, data)
  VALUES (?, ?, ?, ?, ?)
`);
const stmtGetAiWsById = db.prepare('SELECT data FROM ai_workspaces WHERE id = ?');
const stmtGetAiWsByUser = db.prepare('SELECT data FROM ai_workspaces WHERE user_id = ? ORDER BY COALESCE(updated_at, created_at) DESC');
const stmtDeleteAiWs = db.prepare('DELETE FROM ai_workspaces WHERE id = ?');

function syncConversationMembers(conv) {
  if (!conv || !conv.id) return;
  const cid = String(conv.id);
  stmtClearConvMembers.run(cid);
  const memberSet = new Set();
  if (Array.isArray(conv.member_ids)) {
    for (const m of conv.member_ids) if (m) memberSet.add(String(m));
  }
  if (conv.members && typeof conv.members === 'object') {
    for (const m of Object.keys(conv.members)) if (m) memberSet.add(String(m));
  }
  if (conv.owner_id) memberSet.add(String(conv.owner_id));
  for (const uid of memberSet) {
    stmtInsertConvMember.run(cid, uid);
  }
}

function flushWalQuick() {
  if (activeDbPath === ':memory:') return;
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch { /* ignore */ }
}

function upsertUserRow(u) {
  if (!u || !u.id) return;
  stmtUpsertUser.run(
    String(u.id),
    u.nova_id ? String(u.nova_id) : null,
    u.email ? String(u.email) : null,
    u.display_name ? String(u.display_name) : null,
    u.is_system ? 1 : 0,
    u.is_banned ? 1 : 0,
    u.is_fake ? 1 : 0,
    u.created_at || new Date().toISOString(),
    JSON.stringify(u)
  );
  flushWalQuick();
}

function upsertConversationRow(c) {
  if (!c || !c.id) return;
  stmtUpsertConv.run(
    String(c.id),
    c.type || null,
    c.invite_code ? String(c.invite_code) : null,
    c.last_message_at || null,
    c.created_at || new Date().toISOString(),
    JSON.stringify(c)
  );
  syncConversationMembers(c);
}

function upsertMessageRow(convId, m) {
  if (!m || !m.id) return;
  const cid = String(convId || m.conversation_id);
  const normalized = m.conversation_id ? m : { ...m, conversation_id: cid };
  stmtUpsertMsg.run(
    String(normalized.id),
    cid,
    normalized.sender_id ? String(normalized.sender_id) : null,
    normalized.created_at || new Date().toISOString(),
    JSON.stringify(normalized)
  );
}

function upsertStorageRow(fileId, fileObj) {
  if (!fileId || !fileObj) return;
  let buf = null;
  if (Buffer.isBuffer(fileObj.buffer)) {
    buf = fileObj.buffer;
  } else if (typeof fileObj.data === 'string' && fileObj.data.length > 0) {
    buf = Buffer.from(fileObj.data, 'base64');
  }
  const meta = {
    id: String(fileId),
    filename: fileObj.filename || 'upload.bin',
    mimeType: fileObj.mimeType || 'application/octet-stream',
    size: fileObj.size || (buf ? buf.length : 0),
    userId: fileObj.userId ? String(fileObj.userId) : null,
    visibility: fileObj.visibility || 'public',
    resourceType: fileObj.resourceType || null,
    viewOnce: Boolean(fileObj.viewOnce),
    conversationId: fileObj.conversationId ? String(fileObj.conversationId) : null,
    createdAt: fileObj.createdAt || new Date().toISOString()
  };
  stmtUpsertStorage.run(
    String(fileId),
    meta.userId,
    meta.mimeType,
    meta.size,
    meta.viewOnce ? 1 : 0,
    meta.conversationId,
    meta.createdAt,
    JSON.stringify(meta),
    buf
  );
}

function seedSystemAndMigrateOnce() {
  const alreadySeeded = stmtMetaGet.get('initialized_v1');
  if (!alreadySeeded) {
    db.exec('BEGIN');
    try {
      // Import real (non-fake) data from legacy data-store.json if present
      if (fs.existsSync(LEGACY_JSON_PATH)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(LEGACY_JSON_PATH, 'utf8'));
          for (const u of Object.values(parsed.users || {})) {
            if (u && u.id && !u.is_fake) upsertUserRow(u);
          }
          for (const c of Object.values(parsed.conversations || {})) {
            if (c && c.id) upsertConversationRow(c);
          }
          for (const [cid, list] of Object.entries(parsed.messages || {})) {
            if (Array.isArray(list)) {
              for (const m of list) upsertMessageRow(cid, m);
            }
          }
          for (const s of Object.values(parsed.statuses || {})) {
            if (s && s.id) {
              stmtUpsertStatus.run(String(s.id), s.user_id || null, s.expires_at || null, s.created_at || null, JSON.stringify(s));
            }
          }
          for (const p of Object.values(parsed.posts || {})) {
            if (p && p.id) {
              stmtUpsertPost.run(String(p.id), p.user_id || null, p.created_at || null, JSON.stringify(p));
            }
          }
          for (const [pid, list] of Object.entries(parsed.comments || {})) {
            if (Array.isArray(list)) {
              for (const c of list) {
                if (c && c.id) stmtUpsertComment.run(String(c.id), String(pid), c.user_id || null, c.created_at || null, JSON.stringify(c));
              }
            }
          }
          for (const [uid, list] of Object.entries(parsed.notifications || {})) {
            if (Array.isArray(list)) {
              for (const n of list) {
                if (n && n.id) stmtUpsertNotif.run(String(n.id), String(uid), n.read_at || null, n.created_at || null, JSON.stringify(n));
              }
            }
          }
          for (const call of Object.values(parsed.calls || {})) {
            if (call && call.id) {
              stmtUpsertCall.run(String(call.id), call.conversation_id || null, call.initiator_id || null, call.target_user_id || null, call.started_at || null, JSON.stringify(call));
            }
          }
          for (const [fid, f] of Object.entries(parsed.storage_files || {})) {
            if (f) upsertStorageRow(fid, f);
          }
          for (const fr of Object.values(parsed.friend_requests || {})) {
            if (fr && fr.id) stmtUpsertFr.run(String(fr.id), fr.sender_id || null, fr.recipient_id || null, fr.status || null, fr.created_at || null, JSON.stringify(fr));
          }
          for (const mr of Object.values(parsed.message_requests || {})) {
            if (mr && mr.id) stmtUpsertMr.run(String(mr.id), mr.sender_id || null, mr.recipient_id || null, mr.status || null, mr.updated_at || null, mr.created_at || null, JSON.stringify(mr));
          }
          for (const t of Object.values(parsed.support_tickets || {})) {
            if (t && t.id) stmtUpsertTicket.run(String(t.id), t.submitter_user_id || null, t.status || null, t.type || null, t.created_at || null, JSON.stringify(t));
          }
          for (const [uid, folders] of Object.entries(parsed.chat_folders || {})) {
            if (Array.isArray(folders)) stmtSetFolders.run(String(uid), JSON.stringify(folders), new Date().toISOString());
          }
          for (const rem of Object.values(parsed.message_reminders || {})) {
            if (rem && rem.id) stmtUpsertReminder.run(String(rem.id), rem.user_id || null, rem.remind_at || null, rem.triggered_at || null, JSON.stringify(rem));
          }
          for (const ac of Object.values(parsed.ai_conversations || {})) {
            if (ac && ac.id) stmtUpsertAiConv.run(String(ac.id), ac.user_id || null, ac.updated_at || null, ac.created_at || null, JSON.stringify(ac));
          }
          for (const [cid, list] of Object.entries(parsed.ai_messages || {})) {
            if (Array.isArray(list)) {
              for (const am of list) {
                if (am && am.id) stmtUpsertAiMsg.run(String(am.id), String(cid), am.user_id || null, am.created_at || null, JSON.stringify(am));
              }
            }
          }
          for (const aw of Object.values(parsed.ai_workspaces || {})) {
            if (aw && aw.id) stmtUpsertAiWs.run(String(aw.id), aw.user_id || null, aw.updated_at || null, aw.created_at || null, JSON.stringify(aw));
          }
        } catch (err) {
          console.warn('Legacy data-store.json import skipped:', err.message);
        }
      }

      // Ensure DARK PAIR system account exists
      if (!stmtGetUserById.get('u_dark_pair')) {
        upsertUserRow({
          id: 'u_dark_pair',
          nova_id: 'DARK-PAIR',
          display_name: 'DARK PAIR',
          password_hash: null,
          avatar_color: '#7C3AED',
          avatar_url: '/assets/logo.jpg',
          bio: 'DARK CHAT quick assistant. Send /start to see the menu.',
          is_verified: true,
          is_system: true,
          is_banned: false,
          friends: [],
          created_at: '2026-09-20T23:33:30.096Z',
          last_seen: '2026-09-20T23:33:30.096Z'
        });
      }

      // Ensure an admin account exists
      const hasAdmin = stmtAllRealUsers.all().some((row) => safeParse(row.data)?.is_admin === true);
      if (!hasAdmin) {
        const now = new Date().toISOString();
        upsertUserRow({
          id: 'u_admin_primary',
          nova_id: '+44 7700 900123',
          display_name: 'Admin',
          email: null,
          password_hash: bcrypt.hashSync('21272127', 10),
          avatar_color: '#ff3131',
          avatar_url: null,
          avatar_data: null,
          avatar_mime: null,
          bio: '',
          friends: [],
          following: [],
          blocked_user_ids: [],
          privacy_settings: {},
          is_verified: true,
          is_admin: true,
          number_locked: true,
          is_banned: false,
          ban_reason: null,
          created_at: now,
          updated_at: now,
          last_seen: now
        });
      }

      stmtMetaSet.run('initialized_v1', new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

seedSystemAndMigrateOnce();

function checkpoint() {
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch { /* ignore */ }
}

process.once('beforeExit', checkpoint);
process.once('exit', checkpoint);

module.exports = {
  db,
  DB_PATH,
  checkpoint,
  scheduleSave: () => {},
  saveStoreSync: checkpoint,
  flushSave: checkpoint,

  // Users
  getUserById(id) {
    if (!id) return null;
    const row = stmtGetUserById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getUserByNovaId(novaId) {
    if (!novaId) return null;
    const clean = String(novaId).replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toUpperCase();
    const exact = stmtGetUserByNovaExact.get(clean);
    if (exact) return safeParse(exact.data);

    const normalized = clean.replace(/[\s()-]/g, '');
    const strippedPlus = normalized.replace(/^\+/, '');
    const digitsOnly = normalized.replace(/\D/g, '').replace(/^0+/, '');
    const rows = stmtAllRealUsers.all();
    const allUsers = rows.map((r) => safeParse(r.data)).filter(Boolean);

    for (const u of allUsers) {
      if (u.nova_id) {
        const uClean = String(u.nova_id).trim().toUpperCase();
        const uNorm = uClean.replace(/[\s()-]/g, '');
        const uStripped = uNorm.replace(/^\+/, '');
        if (uClean === clean || uNorm === normalized || (strippedPlus.length >= 6 && uStripped === strippedPlus)) {
          return u;
        }
      }
    }
    if (digitsOnly.length >= 8) {
      const suffixMatches = allUsers.filter((u) => {
        if (!u.nova_id) return false;
        const uDigits = String(u.nova_id).replace(/\D/g, '');
        return uDigits === digitsOnly || uDigits.endsWith(digitsOnly);
      });
      if (suffixMatches.length === 1) return suffixMatches[0];
    }
    return null;
  },

  getUserByEmail(email) {
    if (!email) return null;
    const target = String(email).trim().toLowerCase();
    if (!target) return null;
    const row = stmtGetUserByEmailExact.get(target);
    return row ? safeParse(row.data) : null;
  },

  findLoginCandidates(identifier) {
    const raw = String(identifier || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!raw) return [];
    const seen = new Set();
    const results = [];
    const pushUser = (u) => {
      if (!u || !u.id || u.is_system) return;
      const key = String(u.id);
      if (seen.has(key)) return;
      seen.add(key);
      results.push(u);
    };

    if (raw.includes('@')) {
      const byEmail = this.getUserByEmail(raw);
      if (byEmail) pushUser(byEmail);
    }

    const byNova = this.getUserByNovaId(raw);
    if (byNova) pushUser(byNova);

    const digitsOnly = raw.replace(/\D/g, '').replace(/^0+/, '');
    const lowerRaw = raw.toLowerCase();
    const cleanUpper = raw.toUpperCase();
    const allUsers = stmtAllRealUsers.all().map((r) => safeParse(r.data)).filter(Boolean);

    for (const u of allUsers) {
      if (!u || !u.id || u.is_system) continue;
      if (u.nova_id && String(u.nova_id).trim().toUpperCase() === cleanUpper) {
        pushUser(u);
      }
      if (digitsOnly.length >= 7 && u.nova_id) {
        const uDigits = String(u.nova_id).replace(/\D/g, '');
        if (uDigits === digitsOnly || uDigits.endsWith(digitsOnly)) {
          pushUser(u);
        }
      }
      if (u.email && String(u.email).trim().toLowerCase() === lowerRaw) {
        pushUser(u);
      }
      if (u.display_name && String(u.display_name).trim().toLowerCase() === lowerRaw) {
        pushUser(u);
      }
    }
    return results;
  },

  setUser(user) {
    if (!user || !user.id) return;
    upsertUserRow(user);
  },

  updateUser(id, updates) {
    const existing = this.getUserById(id);
    if (!existing) return null;
    const next = { ...existing, ...updates };
    upsertUserRow(next);
    return next;
  },

  deleteUser(id) {
    if (!id) return;
    stmtDeleteUser.run(String(id));
    flushWalQuick();
  },

  getAllUsers(search = '', limitCount = 100) {
    let list = stmtAllRealUsers.all().map((r) => safeParse(r.data)).filter(Boolean);
    if (search) {
      const s = String(search).toLowerCase();
      list = list.filter((u) =>
        (u.nova_id && u.nova_id.toLowerCase().includes(s)) ||
        (u.display_name && u.display_name.toLowerCase().includes(s)) ||
        (u.email && u.email.toLowerCase().includes(s))
      );
    }
    list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    return list.slice(0, limitCount);
  },

  getUserCount() {
    const row = stmtCountActiveUsers.get();
    return Number(row?.cnt || 0);
  },

  // Conversations
  getConversationById(id) {
    if (!id) return null;
    const row = stmtGetConvById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getConversationsByUser(userId) {
    if (!userId) return [];
    return stmtConvsByMember.all(String(userId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  getConversationByInviteCode(code) {
    if (!code) return null;
    const row = stmtConvByInvite.get(String(code).trim().toUpperCase());
    return row ? safeParse(row.data) : null;
  },

  getChannels() {
    return stmtConvsByType.all('channel').map((r) => safeParse(r.data)).filter(Boolean);
  },

  setConversation(conv) {
    if (!conv || !conv.id) return;
    upsertConversationRow(conv);
  },

  updateConversation(id, updates) {
    const existing = this.getConversationById(id);
    if (!existing) return null;
    const updated = { ...existing };
    for (const [k, v] of Object.entries(updates)) {
      if (k.startsWith('members.') && typeof v === 'object') {
        const mid = k.slice(8);
        updated.members = { ...(updated.members || {}), [mid]: v };
      } else {
        updated[k] = v;
      }
    }
    upsertConversationRow(updated);
    return updated;
  },

  deleteConversation(id) {
    if (!id) return;
    const cid = String(id);
    stmtClearConvMembers.run(cid);
    stmtDeleteConvMessages.run(cid);
    stmtDeleteConv.run(cid);
  },

  getAllConversations() {
    return stmtAllConvs.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  // Messages
  addMessage(convId, message) {
    if (!message || !message.id) return;
    const existing = this.getMessageById(convId, message.id);
    const merged = existing ? { ...existing, ...message } : { ...message };
    upsertMessageRow(convId, merged);
  },

  getMessages(convId) {
    if (!convId) return [];
    return stmtGetMsgsByConv.all(String(convId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  getMessageById(convId, msgId) {
    if (!msgId) return null;
    const targetId = String(msgId).trim();
    if (convId) {
      const row = stmtGetMsgByIdInConv.get(String(convId), targetId);
      if (row) return safeParse(row.data);
    }
    const anyRow = stmtGetMsgByIdAny.get(targetId);
    return anyRow ? safeParse(anyRow.data) : null;
  },

  updateMessage(convId, msgId, updates) {
    if (!msgId) return null;
    const msg = this.getMessageById(convId, msgId);
    if (!msg) return null;
    const next = { ...msg, ...updates };
    upsertMessageRow(msg.conversation_id || convId, next);
    return next;
  },

  // Statuses
  addStatus(status) {
    if (!status || !status.id) return;
    stmtUpsertStatus.run(
      String(status.id),
      status.user_id ? String(status.user_id) : null,
      status.expires_at || null,
      status.created_at || new Date().toISOString(),
      JSON.stringify(status)
    );
  },

  getStatuses() {
    return stmtAllStatuses.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  getStatusById(id) {
    if (!id) return null;
    const row = stmtGetStatusById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  updateStatus(id, updates) {
    const existing = this.getStatusById(id);
    if (!existing) return null;
    const next = { ...existing, ...updates };
    this.addStatus(next);
    return next;
  },

  deleteStatus(id) {
    if (!id) return;
    stmtDeleteStatus.run(String(id));
  },

  // Posts
  addPost(post) {
    if (!post || !post.id) return;
    stmtUpsertPost.run(
      String(post.id),
      post.user_id ? String(post.user_id) : null,
      post.created_at || new Date().toISOString(),
      JSON.stringify(post)
    );
  },

  getPosts() {
    return stmtAllPosts.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  getPostById(id) {
    if (!id) return null;
    const row = stmtGetPostById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  updatePost(id, updates) {
    const existing = this.getPostById(id);
    if (!existing) return null;
    const next = { ...existing, ...updates };
    this.addPost(next);
    return next;
  },

  deletePost(id) {
    if (!id) return;
    stmtDeletePostComments.run(String(id));
    stmtDeletePost.run(String(id));
  },

  // Comments
  addComment(postId, comment) {
    if (!comment || !comment.id) return;
    stmtUpsertComment.run(
      String(comment.id),
      String(postId),
      comment.user_id ? String(comment.user_id) : null,
      comment.created_at || new Date().toISOString(),
      JSON.stringify(comment)
    );
  },

  getComments(postId) {
    if (!postId) return [];
    return stmtGetCommentsByPost.all(String(postId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  // Notifications
  addNotification(notif) {
    if (!notif || !notif.id) return;
    stmtUpsertNotif.run(
      String(notif.id),
      String(notif.user_id),
      notif.read_at || null,
      notif.created_at || new Date().toISOString(),
      JSON.stringify(notif)
    );
  },

  getNotifications(userId) {
    if (!userId) return [];
    return stmtGetNotifsByUser.all(String(userId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  updateNotification(userId, notifId, updates) {
    const row = stmtGetNotifById.get(String(userId), String(notifId));
    if (!row) return;
    const existing = safeParse(row.data);
    if (!existing) return;
    const next = { ...existing, ...updates };
    this.addNotification(next);
  },

  markAllNotificationsRead(userId, readAt) {
    const rows = stmtMarkAllNotifsRead.all(String(userId));
    for (const row of rows) {
      const n = safeParse(row.data);
      if (n) this.addNotification({ ...n, read_at: readAt });
    }
  },

  // Calls
  addCallSession(call) {
    if (!call || !call.id) return;
    stmtUpsertCall.run(
      String(call.id),
      call.conversation_id ? String(call.conversation_id) : null,
      call.initiator_id ? String(call.initiator_id) : null,
      call.target_user_id ? String(call.target_user_id) : null,
      call.started_at || new Date().toISOString(),
      JSON.stringify(call)
    );
  },

  getCallSession(callId) {
    if (!callId) return null;
    const row = stmtGetCallById.get(String(callId));
    return row ? safeParse(row.data) : null;
  },

  updateCallSession(callId, updates) {
    const existing = this.getCallSession(callId);
    if (!existing) return null;
    const next = { ...existing, ...updates };
    this.addCallSession(next);
    return next;
  },

  getCallHistory(convId) {
    if (!convId) return [];
    return stmtGetCallsByConv.all(String(convId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  getAllCalls() {
    return stmtAllCalls.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  // Storage (binary BLOB + metadata)
  setStorageFile(fileId, data) {
    upsertStorageRow(fileId, data);
  },

  getStorageFile(fileId) {
    if (!fileId) return null;
    const row = stmtGetStorage.get(String(fileId));
    if (!row) return null;
    const meta = safeParse(row.meta, {});
    const buf = row.data_blob ? Buffer.from(row.data_blob) : Buffer.alloc(0);
    return {
      ...meta,
      buffer: buf
    };
  },

  deleteStorageFile(fileId) {
    if (!fileId) return;
    stmtDeleteStorage.run(String(fileId));
  },

  // Friend Requests
  setFriendRequest(reqObj) {
    if (!reqObj || !reqObj.id) return;
    stmtUpsertFr.run(
      String(reqObj.id),
      reqObj.sender_id ? String(reqObj.sender_id) : null,
      reqObj.recipient_id ? String(reqObj.recipient_id) : null,
      reqObj.status || null,
      reqObj.created_at || new Date().toISOString(),
      JSON.stringify(reqObj)
    );
  },

  getFriendRequestById(id) {
    if (!id) return null;
    const row = stmtGetFrById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getAllFriendRequests() {
    return stmtAllFr.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  deleteFriendRequest(id) {
    if (!id) return;
    stmtDeleteFr.run(String(id));
  },

  // Message Requests
  setMessageRequest(reqObj) {
    if (!reqObj || !reqObj.id) return;
    stmtUpsertMr.run(
      String(reqObj.id),
      reqObj.sender_id ? String(reqObj.sender_id) : null,
      reqObj.recipient_id ? String(reqObj.recipient_id) : null,
      reqObj.status || null,
      reqObj.updated_at || null,
      reqObj.created_at || new Date().toISOString(),
      JSON.stringify(reqObj)
    );
  },

  getMessageRequestById(id) {
    if (!id) return null;
    const row = stmtGetMrById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getAllMessageRequests() {
    return stmtAllMr.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  deleteMessageRequest(id) {
    if (!id) return;
    stmtDeleteMr.run(String(id));
  },

  // Support Tickets
  setSupportTicket(ticket) {
    if (!ticket || !ticket.id) return;
    stmtUpsertTicket.run(
      String(ticket.id),
      ticket.submitter_user_id ? String(ticket.submitter_user_id) : null,
      ticket.status || null,
      ticket.type || null,
      ticket.created_at || new Date().toISOString(),
      JSON.stringify(ticket)
    );
  },

  getSupportTicketById(id) {
    if (!id) return null;
    const row = stmtGetTicketById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getAllSupportTickets() {
    return stmtAllTickets.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  // Chat Folders (per userId)
  getChatFolders(userId) {
    if (!userId) return null;
    const row = stmtGetFolders.get(String(userId));
    if (!row) return null;
    const list = safeParse(row.folders, null);
    return Array.isArray(list) ? list.map((f) => ({ ...f, conversationIds: [...(f.conversationIds || [])] })) : null;
  },

  setChatFolders(userId, folders) {
    const normalized = Array.isArray(folders) ? folders : [];
    stmtSetFolders.run(String(userId), JSON.stringify(normalized), new Date().toISOString());
    return normalized;
  },

  // Message Reminders
  setMessageReminder(rem) {
    if (!rem || !rem.id) return;
    stmtUpsertReminder.run(
      String(rem.id),
      rem.user_id ? String(rem.user_id) : null,
      rem.remind_at || null,
      rem.triggered_at || null,
      JSON.stringify(rem)
    );
  },

  getMessageReminderById(id) {
    if (!id) return null;
    const row = stmtGetReminderById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getAllMessageReminders() {
    return stmtAllReminders.all().map((r) => safeParse(r.data)).filter(Boolean);
  },

  deleteMessageReminder(id) {
    if (!id) return;
    stmtDeleteReminder.run(String(id));
  },

  // AI Conversations
  getAiConversationById(id) {
    if (!id) return null;
    const row = stmtGetAiConvById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getAiConversationsByUser(userId) {
    if (!userId) return [];
    return stmtGetAiConvsByUser.all(String(userId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  setAiConversation(conv) {
    if (!conv || !conv.id) return;
    stmtUpsertAiConv.run(
      String(conv.id),
      conv.user_id ? String(conv.user_id) : null,
      conv.updated_at || null,
      conv.created_at || new Date().toISOString(),
      JSON.stringify(conv)
    );
  },

  updateAiConversation(id, updates) {
    const existing = this.getAiConversationById(id);
    if (!existing) return null;
    const next = { ...existing, ...updates };
    this.setAiConversation(next);
    return next;
  },

  deleteAiConversation(id) {
    if (!id) return;
    const cid = String(id);
    stmtDeleteAiMsgsByConv.run(cid);
    stmtDeleteAiConv.run(cid);
  },

  clearAiConversationsForUser(userId) {
    const convs = this.getAiConversationsByUser(userId);
    const removedIds = [];
    for (const conv of convs) {
      this.deleteAiConversation(conv.id);
      removedIds.push(conv.id);
    }
    return removedIds;
  },

  // AI Messages
  getAiMessages(convId) {
    if (!convId) return [];
    return stmtGetAiMsgsByConv.all(String(convId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  setAiMessages(convId, messages) {
    const cid = String(convId);
    stmtDeleteAiMsgsByConv.run(cid);
    const list = Array.isArray(messages) ? messages : [];
    for (const m of list) {
      if (m && m.id) {
        stmtUpsertAiMsg.run(String(m.id), cid, m.user_id || null, m.created_at || new Date().toISOString(), JSON.stringify(m));
      }
    }
    return list;
  },

  addAiMessage(convId, message) {
    if (!message || !message.id) return message;
    const cid = String(convId);
    stmtUpsertAiMsg.run(String(message.id), cid, message.user_id || null, message.created_at || new Date().toISOString(), JSON.stringify(message));
    return message;
  },

  updateAiMessage(convId, msgId, updates) {
    const list = this.getAiMessages(convId);
    const existing = list.find((m) => String(m.id) === String(msgId));
    if (!existing) return null;
    const next = { ...existing, ...updates };
    this.addAiMessage(convId, next);
    return next;
  },

  deleteAiMessagesFrom(convId, fromMsgId) {
    const list = this.getAiMessages(convId);
    const idx = list.findIndex((m) => String(m.id) === String(fromMsgId));
    if (idx === -1) return [];
    const removed = list.slice(idx);
    for (const m of removed) {
      stmtDeleteAiMsg.run(String(m.id));
    }
    return removed;
  },

  // AI Workspaces
  getAiWorkspaceById(id) {
    if (!id) return null;
    const row = stmtGetAiWsById.get(String(id));
    return row ? safeParse(row.data) : null;
  },

  getAiWorkspacesByUser(userId) {
    if (!userId) return [];
    return stmtGetAiWsByUser.all(String(userId)).map((r) => safeParse(r.data)).filter(Boolean);
  },

  setAiWorkspace(ws) {
    if (!ws || !ws.id) return;
    stmtUpsertAiWs.run(
      String(ws.id),
      ws.user_id ? String(ws.user_id) : null,
      ws.updated_at || null,
      ws.created_at || new Date().toISOString(),
      JSON.stringify(ws)
    );
  },

  deleteAiWorkspace(id) {
    if (!id) return;
    stmtDeleteAiWs.run(String(id));
  }
};
