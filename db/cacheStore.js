const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const STORE_PATH = path.join(__dirname, 'data-store.json');

const defaultStore = {
  users: {
    'u_dark_pair': {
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
    }
  },
  conversations: {},
  messages: {}, // convId -> [messages]
  statuses: {},
  posts: {},
  comments: {}, // postId -> [comments]
  notifications: {}, // userId -> [notifications]
  calls: {},
  storage_files: {},
  friend_requests: {},
  message_requests: {},
  support_tickets: {},
  chat_folders: {}, // userId -> [folders]
  message_reminders: {}, // id -> reminder
  ai_conversations: {}, // convId -> ai conversation
  ai_messages: {}, // convId -> [ai messages]
  ai_workspaces: {} // workspaceId -> workspace
};

let store = defaultStore;

function ensureDefaultAdmin() {
  const users = Object.values(store.users || {});
  const hasAdmin = users.some(u => u && u.is_admin === true);
  if (hasAdmin) return false;

  const now = new Date().toISOString();
  const id = 'u_admin_primary';
  store.users[id] = {
    id,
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
  };
  return true;
}

function loadStore() {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      store = {
        users: { ...defaultStore.users, ...(parsed.users || {}) },
        conversations: { ...defaultStore.conversations, ...(parsed.conversations || {}) },
        messages: { ...defaultStore.messages, ...(parsed.messages || {}) },
        statuses: { ...defaultStore.statuses, ...(parsed.statuses || {}) },
        posts: { ...defaultStore.posts, ...(parsed.posts || {}) },
        comments: { ...defaultStore.comments, ...(parsed.comments || {}) },
        notifications: { ...defaultStore.notifications, ...(parsed.notifications || {}) },
        calls: { ...defaultStore.calls, ...(parsed.calls || {}) },
        storage_files: { ...defaultStore.storage_files, ...(parsed.storage_files || {}) },
        friend_requests: { ...(parsed.friend_requests || {}) },
        message_requests: { ...(parsed.message_requests || {}) },
        support_tickets: { ...(parsed.support_tickets || {}) },
        chat_folders: { ...(parsed.chat_folders || {}) },
        message_reminders: { ...(parsed.message_reminders || {}) },
        ai_conversations: { ...(parsed.ai_conversations || {}) },
        ai_messages: { ...(parsed.ai_messages || {}) },
        ai_workspaces: { ...(parsed.ai_workspaces || {}) }
      };
      if (ensureDefaultAdmin()) {
        saveStoreSync();
      }
    } else {
      ensureDefaultAdmin();
      saveStoreSync();
    }
  } catch (err) {
    console.warn('Could not load data-store.json, using defaults:', err.message);
    ensureDefaultAdmin();
  }
}

let saveTimeout = null;
let storeDirty = false;
let writeInFlight = false;
let writeQueued = false;

function serializeStore() {
  return JSON.stringify(store);
}

function saveStoreSync() {
  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  try {
    const tmpPath = `${STORE_PATH}.tmp`;
    const payload = serializeStore();
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, STORE_PATH);
    storeDirty = false;
  } catch (err) {
    try {
      fs.writeFileSync(STORE_PATH, serializeStore(), 'utf8');
      storeDirty = false;
    } catch (fallbackErr) {
      console.error('Failed to save data-store.json:', fallbackErr.message || err.message);
    }
  }
}

async function runAsyncWrite() {
  if (writeInFlight) {
    writeQueued = true;
    return;
  }
  writeInFlight = true;
  try {
    do {
      writeQueued = false;
      storeDirty = false;
      const tmpPath = `${STORE_PATH}.tmp`;
      const payload = serializeStore();
      await fs.promises.writeFile(tmpPath, payload, 'utf8');
      await fs.promises.rename(tmpPath, STORE_PATH);
    } while (writeQueued || storeDirty);
  } catch (err) {
    try {
      await fs.promises.writeFile(STORE_PATH, serializeStore(), 'utf8');
    } catch (fallbackErr) {
      console.error('Failed to save data-store.json:', fallbackErr.message || err.message);
    }
  } finally {
    writeInFlight = false;
  }
}

function scheduleSave() {
  storeDirty = true;
  if (saveTimeout) return;
  saveTimeout = setTimeout(() => {
    saveTimeout = null;
    void runAsyncWrite();
  }, 350);
  if (typeof saveTimeout.unref === 'function') saveTimeout.unref();
}

function flushSave() {
  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  if (storeDirty || writeInFlight || writeQueued) {
    saveStoreSync();
  }
}

process.once('beforeExit', flushSave);
process.once('exit', flushSave);

loadStore();

module.exports = {
  getStore: () => store,
  scheduleSave,
  saveStoreSync,
  flushSave,

  // Users
  getUserById(id) {
    if (!id) return null;
    return store.users[String(id)] || null;
  },

  getUserByNovaId(novaId) {
    if (!novaId) return null;
    const clean = String(novaId).replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toUpperCase();
    const normalized = clean.replace(/[\s()-]/g, '');
    const strippedPlus = normalized.replace(/^\+/, '');
    const digitsOnly = normalized.replace(/\D/g, '').replace(/^0+/, '');
    for (const u of Object.values(store.users)) {
      if (u && u.nova_id) {
        const uClean = String(u.nova_id).trim().toUpperCase();
        const uNorm = uClean.replace(/[\s()-]/g, '');
        const uStripped = uNorm.replace(/^\+/, '');
        if (uClean === clean || uNorm === normalized || (strippedPlus.length >= 6 && uStripped === strippedPlus)) {
          return u;
        }
      }
    }
    if (digitsOnly.length >= 8) {
      const suffixMatches = Object.values(store.users).filter((u) => {
        if (!u || !u.nova_id) return false;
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
    for (const u of Object.values(store.users)) {
      if (u && u.email && String(u.email).trim().toLowerCase() === target) {
        return u;
      }
    }
    return null;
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

    for (const u of Object.values(store.users)) {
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
    store.users[String(user.id)] = { ...user };
    scheduleSave();
  },

  updateUser(id, updates) {
    const existing = store.users[String(id)];
    if (!existing) return null;
    store.users[String(id)] = { ...existing, ...updates };
    scheduleSave();
    return store.users[String(id)];
  },

  deleteUser(id) {
    delete store.users[String(id)];
    scheduleSave();
  },

  getAllUsers(search = '', limitCount = 100) {
    let list = Object.values(store.users);
    if (search) {
      const s = search.toLowerCase();
      list = list.filter(u =>
        (u.nova_id && u.nova_id.toLowerCase().includes(s)) ||
        (u.display_name && u.display_name.toLowerCase().includes(s)) ||
        (u.email && u.email.toLowerCase().includes(s))
      );
    }
    list.sort((a, b) => {
      const aFake = Boolean(a?.is_fake);
      const bFake = Boolean(b?.is_fake);
      if (aFake !== bFake) return aFake ? 1 : -1;
      return new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
    return list.slice(0, limitCount);
  },

  getUserCount() {
    return Object.values(store.users).filter(u => !u?.is_banned && !u?.is_system).length;
  },

  // Conversations
  getConversationById(id) {
    if (!id) return null;
    return store.conversations[String(id)] || null;
  },

  setConversation(conv) {
    if (!conv || !conv.id) return;
    store.conversations[String(conv.id)] = { ...conv };
    scheduleSave();
  },

  updateConversation(id, updates) {
    const existing = store.conversations[String(id)];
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
    store.conversations[String(id)] = updated;
    scheduleSave();
    return updated;
  },

  deleteConversation(id) {
    delete store.conversations[String(id)];
    delete store.messages[String(id)];
    scheduleSave();
  },

  getAllConversations() {
    return Object.values(store.conversations);
  },

  // Messages
  addMessage(convId, message) {
    const cid = String(convId);
    if (!store.messages[cid]) store.messages[cid] = [];
    const list = store.messages[cid];
    const idx = list.findIndex(m => m.id === message.id);
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...message };
    } else {
      list.push(message);
    }
    scheduleSave();
  },

  getMessages(convId) {
    const cid = String(convId);
    return store.messages[cid] ? [...store.messages[cid]] : [];
  },

  getMessageById(convId, msgId) {
    if (!msgId) return null;
    const cid = String(convId);
    const targetId = String(msgId).trim();
    const msgs = store.messages[cid] || [];
    let msg = msgs.find(m => String(m.id).trim() === targetId);
    if (msg) return msg;
    for (const list of Object.values(store.messages)) {
      msg = list.find(m => String(m.id).trim() === targetId);
      if (msg) return msg;
    }
    return null;
  },

  updateMessage(convId, msgId, updates) {
    if (!msgId) return null;
    const cid = String(convId);
    const targetId = String(msgId).trim();
    const msgs = store.messages[cid] || [];
    let msg = msgs.find(m => String(m.id).trim() === targetId);
    if (!msg) {
      for (const list of Object.values(store.messages)) {
        msg = list.find(m => String(m.id).trim() === targetId);
        if (msg) break;
      }
    }
    if (!msg) return null;
    Object.assign(msg, updates);
    scheduleSave();
    return { ...msg };
  },

  // Statuses
  addStatus(status) {
    store.statuses[String(status.id)] = { ...status };
    scheduleSave();
  },

  getStatuses() {
    return Object.values(store.statuses);
  },

  getStatusById(id) {
    return store.statuses[String(id)] || null;
  },

  updateStatus(id, updates) {
    const s = store.statuses[String(id)];
    if (!s) return null;
    Object.assign(s, updates);
    scheduleSave();
    return { ...s };
  },

  deleteStatus(id) {
    delete store.statuses[String(id)];
    scheduleSave();
  },

  // Posts
  addPost(post) {
    store.posts[String(post.id)] = { ...post };
    scheduleSave();
  },

  getPosts() {
    return Object.values(store.posts);
  },

  getPostById(id) {
    return store.posts[String(id)] || null;
  },

  updatePost(id, updates) {
    const p = store.posts[String(id)];
    if (!p) return null;
    Object.assign(p, updates);
    scheduleSave();
    return { ...p };
  },

  deletePost(id) {
    delete store.posts[String(id)];
    delete store.comments[String(id)];
    scheduleSave();
  },

  // Comments
  addComment(postId, comment) {
    if (!comment || !comment.id) return;
    const pid = String(postId);
    if (!store.comments[pid]) store.comments[pid] = [];
    const idx = store.comments[pid].findIndex(c => c.id === comment.id);
    if (idx !== -1) {
      store.comments[pid][idx] = { ...store.comments[pid][idx], ...comment };
    } else {
      store.comments[pid].push(comment);
    }
    scheduleSave();
  },

  getComments(postId) {
    return store.comments[String(postId)] ? [...store.comments[String(postId)]] : [];
  },

  // Notifications
  addNotification(notif) {
    const uid = String(notif.user_id);
    if (!store.notifications[uid]) store.notifications[uid] = [];
    store.notifications[uid].unshift(notif);
    scheduleSave();
  },

  getNotifications(userId) {
    return store.notifications[String(userId)] ? [...store.notifications[String(userId)]] : [];
  },

  updateNotification(userId, notifId, updates) {
    const list = store.notifications[String(userId)] || [];
    const n = list.find(item => item.id === String(notifId));
    if (n) {
      Object.assign(n, updates);
      scheduleSave();
    }
  },

  // Calls
  addCallSession(call) {
    store.calls[String(call.id)] = { ...call };
    scheduleSave();
  },

  getCallSession(callId) {
    return store.calls[String(callId)] || null;
  },

  updateCallSession(callId, updates) {
    const c = store.calls[String(callId)];
    if (!c) return null;
    Object.assign(c, updates);
    scheduleSave();
    return { ...c };
  },

  getCallHistory(convId) {
    return Object.values(store.calls).filter(c => String(c.conversation_id) === String(convId));
  },

  getAllCalls() {
    return Object.values(store.calls || {}).map(c => ({ ...c }));
  },

  // Storage
  setStorageFile(fileId, data) {
    store.storage_files[String(fileId)] = { ...data };
    scheduleSave();
  },

  getStorageFile(fileId) {
    return store.storage_files[String(fileId)] || null;
  },

  deleteStorageFile(fileId) {
    delete store.storage_files[String(fileId)];
    scheduleSave();
  },

  // Friend Requests
  setFriendRequest(reqObj) {
    if (!reqObj || !reqObj.id) return;
    store.friend_requests[String(reqObj.id)] = { ...reqObj };
    scheduleSave();
  },

  getFriendRequestById(id) {
    if (!id) return null;
    return store.friend_requests[String(id)] || null;
  },

  getAllFriendRequests() {
    return Object.values(store.friend_requests);
  },

  deleteFriendRequest(id) {
    delete store.friend_requests[String(id)];
    scheduleSave();
  },

  // Message Requests
  setMessageRequest(reqObj) {
    if (!reqObj || !reqObj.id) return;
    store.message_requests[String(reqObj.id)] = { ...reqObj };
    scheduleSave();
  },

  getMessageRequestById(id) {
    if (!id) return null;
    return store.message_requests[String(id)] || null;
  },

  getAllMessageRequests() {
    return Object.values(store.message_requests);
  },

  deleteMessageRequest(id) {
    delete store.message_requests[String(id)];
    scheduleSave();
  },

  // Support Tickets
  setSupportTicket(ticket) {
    if (!ticket || !ticket.id) return;
    store.support_tickets[String(ticket.id)] = { ...ticket };
    scheduleSave();
  },

  getSupportTicketById(id) {
    if (!id) return null;
    return store.support_tickets[String(id)] || null;
  },

  getAllSupportTickets() {
    return Object.values(store.support_tickets);
  },

  // Chat Folders (per userId)
  getChatFolders(userId) {
    const list = store.chat_folders[String(userId)];
    return Array.isArray(list) ? list.map((f) => ({ ...f, conversationIds: [...(f.conversationIds || [])] })) : null;
  },

  setChatFolders(userId, folders) {
    store.chat_folders[String(userId)] = Array.isArray(folders) ? folders : [];
    scheduleSave();
    return store.chat_folders[String(userId)];
  },

  // Message Reminders
  setMessageReminder(rem) {
    if (!rem || !rem.id) return;
    store.message_reminders[String(rem.id)] = { ...rem };
    scheduleSave();
  },

  getMessageReminderById(id) {
    if (!id) return null;
    return store.message_reminders[String(id)] || null;
  },

  getAllMessageReminders() {
    return Object.values(store.message_reminders);
  },

  deleteMessageReminder(id) {
    delete store.message_reminders[String(id)];
    scheduleSave();
  },

  // AI Conversations
  getAiConversationById(id) {
    if (!id) return null;
    return store.ai_conversations[String(id)] || null;
  },

  getAiConversationsByUser(userId) {
    const uid = String(userId);
    return Object.values(store.ai_conversations || {})
      .filter((c) => c && String(c.user_id) === uid)
      .sort((a, b) => new Date(b.updated_at || b.created_at || 0).getTime() - new Date(a.updated_at || a.created_at || 0).getTime());
  },

  setAiConversation(conv) {
    if (!conv || !conv.id) return;
    store.ai_conversations[String(conv.id)] = { ...conv };
    scheduleSave();
  },

  updateAiConversation(id, updates) {
    const existing = store.ai_conversations[String(id)];
    if (!existing) return null;
    store.ai_conversations[String(id)] = { ...existing, ...updates };
    scheduleSave();
    return store.ai_conversations[String(id)];
  },

  deleteAiConversation(id) {
    delete store.ai_conversations[String(id)];
    delete store.ai_messages[String(id)];
    scheduleSave();
  },

  clearAiConversationsForUser(userId) {
    const uid = String(userId);
    const removedIds = [];
    for (const [cid, conv] of Object.entries(store.ai_conversations || {})) {
      if (conv && String(conv.user_id) === uid) {
        delete store.ai_conversations[cid];
        delete store.ai_messages[cid];
        removedIds.push(cid);
      }
    }
    scheduleSave();
    return removedIds;
  },

  // AI Messages
  getAiMessages(convId) {
    const cid = String(convId);
    return Array.isArray(store.ai_messages[cid]) ? store.ai_messages[cid].map((m) => ({ ...m })) : [];
  },

  setAiMessages(convId, messages) {
    const cid = String(convId);
    store.ai_messages[cid] = Array.isArray(messages) ? messages : [];
    scheduleSave();
    return store.ai_messages[cid];
  },

  addAiMessage(convId, message) {
    const cid = String(convId);
    if (!Array.isArray(store.ai_messages[cid])) store.ai_messages[cid] = [];
    const idx = store.ai_messages[cid].findIndex((m) => String(m.id) === String(message.id));
    if (idx !== -1) {
      store.ai_messages[cid][idx] = { ...store.ai_messages[cid][idx], ...message };
    } else {
      store.ai_messages[cid].push(message);
    }
    scheduleSave();
    return message;
  },

  updateAiMessage(convId, msgId, updates) {
    const cid = String(convId);
    const list = store.ai_messages[cid];
    if (!Array.isArray(list)) return null;
    const idx = list.findIndex((m) => String(m.id) === String(msgId));
    if (idx === -1) return null;
    list[idx] = { ...list[idx], ...updates };
    scheduleSave();
    return { ...list[idx] };
  },

  deleteAiMessagesFrom(convId, fromMsgId) {
    const cid = String(convId);
    const list = store.ai_messages[cid];
    if (!Array.isArray(list)) return [];
    const idx = list.findIndex((m) => String(m.id) === String(fromMsgId));
    if (idx === -1) return [];
    const removed = list.splice(idx);
    scheduleSave();
    return removed;
  },

  // AI Workspaces
  getAiWorkspaceById(id) {
    if (!id) return null;
    return store.ai_workspaces[String(id)] || null;
  },

  getAiWorkspacesByUser(userId) {
    const uid = String(userId);
    return Object.values(store.ai_workspaces || {})
      .filter((w) => w && String(w.user_id) === uid)
      .sort((a, b) => new Date(b.updated_at || b.created_at || 0).getTime() - new Date(a.updated_at || a.created_at || 0).getTime());
  },

  setAiWorkspace(ws) {
    if (!ws || !ws.id) return;
    store.ai_workspaces[String(ws.id)] = { ...ws };
    scheduleSave();
  },

  deleteAiWorkspace(id) {
    delete store.ai_workspaces[String(id)];
    scheduleSave();
  }
};
