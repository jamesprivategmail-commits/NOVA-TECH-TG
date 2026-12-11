const express = require('express');
const {
  getConversationsForUser,
  getConversationById,
  createConversation,
  findDmBetween,
  findNotesForUser,
  updateConversation,
  deleteConversation,
  addConversationMember,
  removeConversationMember,
  getConversationMembers,
  getUserByNovaId,
  getUserById,
  getMessages,
  createMessage,
  getDarkBotCommandReply,
  getDarkPairMenu,
  getMessageById,
  getDarkPairReply,
  updateMessage,
  markConversationRead,
  markConversationUnread,
  searchMessagesFiltered,
  sanitizeMessageForViewer,
  consumeViewOnceMessage,
  createNotification,
  uploadToStorage,
  canUsersChatDirectly,
  formatCompactUser
} = require('../db/firebase');
const { generateInviteCode } = require('../db/idGen');
const { requireAuth } = require('../middleware/auth');
const { isAdminNovaId } = require('../middleware/admin');
const { roleFor, hasPermission, canActOnTarget } = require('../db/conversationPermissions');

const router = express.Router();
router.use(requireAuth);

function auditEntry(actionType, actorId, targetId = null, reason = null) {
  return { action_type: actionType, actor_id: String(actorId), target_id: targetId == null ? null : String(targetId), reason, timestamp: new Date().toISOString() };
}

// GET /api/conversations - list all conversations for current user
router.get('/', async (req, res) => {
  try {
    const list = await getConversationsForUser(req.user.id);
    res.json({ conversations: list });
  } catch (err) {
    console.error('List conversations error:', err);
    res.status(500).json({ error: 'Failed to load conversations' });
  }
});

// GET /api/conversations/search?q=&filter= - global search across all user's chats
router.get('/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const filter = String(req.query.filter || 'all').trim();
    if (!q && filter === 'all') return res.json({ messages: [] });
    const messages = await searchMessagesFiltered({
      userId: req.user.id,
      conversationId: null,
      q,
      filter
    });
    res.json({ messages });
  } catch (err) {
    console.error('Global search error:', err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// POST /api/conversations/dm { novaId }
router.post('/dm', async (req, res) => {
  try {
    const { novaId } = req.body;
    const target = await getUserByNovaId((novaId || '').trim().toUpperCase());
    if (!target) return res.status(404).json({ error: 'No one has that DARK CHAT ID' });

    // Notes to self / Saved Messages
    if (target.id === req.user.id) {
      const existingNotes = await findNotesForUser(req.user.id);
      if (existingNotes) {
        return res.json({ conversationId: existingNotes.id, existed: true, notes: true });
      }
      const now = new Date().toISOString();
      const notes = await createConversation({
        type: 'notes',
        name: 'Saved Messages',
        ownerId: req.user.id,
        memberIds: [req.user.id],
        members: {
          [req.user.id]: { role: 'owner', joined_at: now }
        }
      });
      return res.json({ conversationId: notes.id, existed: false, notes: true });
    }

    // Enforce friendship / privacy / existing DM / block rules server-side
    const access = await canUsersChatDirectly(req.user.id, target.id);
    if (access.conversation) {
      return res.json({ conversationId: access.conversation.id, existed: true });
    }
    if (!access.allowed) {
      return res.status(403).json({
        error: access.reason || 'Cannot start a direct message with this user',
        requiresMessageRequest: Boolean(access.requiresMessageRequest),
        code: access.code || 'DM_NOT_ALLOWED',
        targetUser: formatCompactUser(target)
      });
    }

    const now = new Date().toISOString();
    const conv = await createConversation({
      type: 'dm',
      ownerId: req.user.id,
      memberIds: [req.user.id, target.id],
      members: {
        [req.user.id]: { role: 'member', joined_at: now },
        [target.id]: { role: 'member', joined_at: now }
      }
    });

    res.json({ conversationId: conv.id, existed: false });
  } catch (err) {
    console.error('Create DM error:', err);
    res.status(500).json({ error: 'Failed to start chat' });
  }
});

// POST /api/conversations/group { name, memberNovaIds: [], memberIds: [], avatarData?, avatarUrl?, description?, whoCanPin? }
router.post('/group', async (req, res) => {
  try {
    const { name, memberNovaIds = [], memberIds: selectedIds = [], avatarData = null, avatarUrl = null, description = '', whoCanPin = 'all' } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'Group name is required' });

    const now = new Date().toISOString();
    const memberIds = [String(req.user.id)];
    const members = {
      [String(req.user.id)]: { role: 'owner', joined_at: now }
    };

    for (const uid of (Array.isArray(selectedIds) ? selectedIds : [])) {
      const u = await getUserById(String(uid));
      if (u && !u.is_banned && String(u.id) !== String(req.user.id) && !memberIds.includes(String(u.id))) {
        const privacy = u.privacy_settings || {};
        if (privacy.whoCanAddToGroups === 'nobody') continue;
        memberIds.push(String(u.id));
        members[String(u.id)] = { role: 'member', joined_at: now };
      }
    }

    for (const nid of (Array.isArray(memberNovaIds) ? memberNovaIds : [])) {
      const u = await getUserByNovaId(String(nid).trim().toUpperCase());
      if (u && !u.is_banned && String(u.id) !== String(req.user.id) && !memberIds.includes(String(u.id))) {
        const privacy = u.privacy_settings || {};
        if (privacy.whoCanAddToGroups === 'nobody') continue;
        memberIds.push(String(u.id));
        members[String(u.id)] = { role: 'member', joined_at: now };
      }
    }

    let finalAvatarUrl = avatarUrl ? String(avatarUrl).slice(0, 500) : null;
    if (avatarData && typeof avatarData === 'string') {
      const uploaded = await uploadToStorage({
        data: avatarData,
        mimeType: 'image/jpeg',
        filename: `group_avatar_${Date.now()}.jpg`,
        userId: req.user.id
      });
      finalAvatarUrl = uploaded.url;
    }

    const conv = await createConversation({
      type: 'group',
      name: name.trim().slice(0, 120),
      description: String(description || '').trim().slice(0, 1000),
      avatarUrl: finalAvatarUrl,
      ownerId: req.user.id,
      inviteCode: generateInviteCode(),
      memberIds,
      members,
      settings: {
        who_can_pin: whoCanPin === 'admins' ? 'admins' : 'all'
      }
    });

    const io = req.app.get('io');
    if (io) {
      for (const mid of memberIds) {
        io.to(`user:${mid}`).emit('conversations:refresh');
      }
    }

    res.json({ conversation: conv });
  } catch (err) {
    console.error('Create group error:', err);
    res.status(500).json({ error: 'Failed to create group' });
  }
});

// POST /api/conversations/channel { name }
router.post('/channel', async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Channel name is required' });

    const inviteCode = generateInviteCode();
    const now = new Date().toISOString();
    const conv = await createConversation({
      type: 'channel',
      name: name.trim(),
      ownerId: req.user.id,
      inviteCode,
      memberIds: [req.user.id],
      members: {
        [req.user.id]: { role: 'owner', joined_at: now }
      }
    });

    res.json({ conversation: conv });
  } catch (err) {
    console.error('Create channel error:', err);
    res.status(500).json({ error: 'Failed to create channel' });
  }
});

// POST /api/conversations/join { inviteCode }
router.post('/join', async (req, res) => {
  try {
    const { inviteCode } = req.body;
    if (!inviteCode) return res.status(400).json({ error: 'Invite code is required' });

    const normalizedCode = inviteCode.trim().toUpperCase();
    const cacheStore = require('../db/cacheStore');
    let conv = cacheStore.getAllConversations().find(
      (c) => String(c.invite_code || '').toUpperCase() === normalizedCode
    ) || null;

    if (!conv) {
      const { collection, query, where, getDocs } = require('firebase/firestore');
      const { ensureInit } = require('../db/firebase');
      const db = await ensureInit();
      if (db) {
        const q = query(
          collection(db, 'conversations'),
          where('invite_code', '==', normalizedCode)
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
          conv = snap.docs[0].data();
        }
      }
    }
    if (!conv) return res.status(404).json({ error: 'Invalid invite code' });

    await addConversationMember(conv.id, req.user.id, 'member');
    res.json({ conversation: conv });
  } catch (err) {
    console.error('Join conversation error:', err);
    res.status(500).json({ error: 'Failed to join' });
  }
});

// GET /api/conversations/:id/members
router.get('/:id/members', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    if (conv.type !== 'channel' && !(conv.member_ids || []).includes(req.user.id)) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }

    const members = await getConversationMembers(req.params.id);
    res.json({ members });
  } catch (err) {
    console.error('Get members error:', err);
    res.status(500).json({ error: 'Failed to get members' });
  }
});

// POST /api/conversations/:id/members { novaId }
router.post('/:id/members', async (req, res) => {
  try {
    const convId = req.params.id;
    const { novaId, novaIds = [] } = req.body;
    const conv = await getConversationById(convId);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });

    if (!hasPermission(conv, req.user.id, conv.type === 'channel' ? 'can_add_subscribers' : 'can_add_members')) return res.status(403).json({ error: 'You do not have permission to add members' });
    if (conv.type !== 'group') {
      return res.status(400).json({ error: 'Can only add members to groups' });
    }

    const requested = Array.from(new Set([...(Array.isArray(novaIds) ? novaIds : []), ...(novaId ? [novaId] : [])]))
      .map((value) => String(value).trim().toUpperCase()).filter(Boolean);
    const added = [];
    for (const requestedId of requested) {
      const target = await getUserByNovaId(requestedId);
      if (target && !(conv.banned_user_ids || []).includes(String(target.id)) && !(conv.member_ids || []).includes(target.id)) {
        await addConversationMember(convId, target.id, 'member');
        added.push({ id: target.id, display_name: target.display_name, avatar_color: target.avatar_color, role: 'member' });
      }
    }
    if (!added.length) return res.status(404).json({ error: 'No new users were selected' });
    await updateConversation(convId, { audit_log: [...(conv.audit_log || []), ...added.map((member) => auditEntry('member_added', req.user.id, member.id))].slice(-200) });
    res.json({ members: added, member: added[0] });
  } catch (err) {
    console.error('Add member error:', err);
    res.status(500).json({ error: 'Failed to add member' });
  }
});

// DELETE /api/conversations/:id/members/:userId
router.delete('/:id/members/:userId', async (req, res) => {
  try {
    const convId = req.params.id;
    const targetUserId = req.params.userId;
    const conv = await getConversationById(convId);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });

    const isSelf = String(req.user.id) === targetUserId;
    if (!isSelf && !canActOnTarget(conv, req.user.id, targetUserId, conv.type === 'channel' ? 'can_ban_subscribers' : 'can_kick')) return res.status(403).json({ error: 'You do not have permission to remove that member' });
    const actorRole = roleFor(conv, req.user.id);
    const targetRole = conv.members?.[targetUserId]?.role || (conv.owner_id === targetUserId ? 'owner' : 'member');
    if (targetRole === 'owner' && isSelf) return res.status(400).json({ error: 'Transfer ownership before leaving' });
    if (targetRole === 'owner' && actorRole !== 'owner') return res.status(403).json({ error: 'Admins cannot remove the owner' });
    if (targetRole === 'owner') {
      const successor = Object.entries(conv.members || {})
        .filter(([id, member]) => id !== targetUserId && ['admin', 'member'].includes(member.role) && (conv.member_ids || []).includes(id))
        .sort((a, b) => new Date(a[1].joined_at || 0) - new Date(b[1].joined_at || 0))[0];
      if (!successor) return res.status(400).json({ error: 'Add another member before leaving' });
      await updateConversation(convId, { owner_id: successor[0], members: { ...conv.members, [successor[0]]: { ...successor[1], role: 'owner' } } });
    }
    await removeConversationMember(convId, targetUserId);
    await updateConversation(convId, { audit_log: [...(conv.audit_log || []), auditEntry(isSelf ? 'member_left' : 'member_removed', req.user.id, targetUserId)].slice(-200) });
    res.json({ ok: true });
  } catch (err) {
    console.error('Remove member error:', err);
    res.status(500).json({ error: 'Failed to remove member' });
  }
});

// POST /api/conversations/:id/ownership { userId }
router.post('/:id/ownership', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv || !['group', 'channel'].includes(conv.type)) return res.status(404).json({ error: 'Group or channel not found' });
    if (String(conv.owner_id) !== String(req.user.id)) return res.status(403).json({ error: 'Only the owner can transfer ownership' });
    const targetId = String(req.body?.userId || '');
    if (!targetId || !(conv.member_ids || []).includes(targetId)) return res.status(404).json({ error: 'New owner must be a member' });
    if (targetId === String(req.user.id)) return res.status(400).json({ error: 'You are already the owner' });
    const members = { ...(conv.members || {}) };
    members[String(req.user.id)] = { ...(members[String(req.user.id)] || {}), role: 'admin' };
    members[targetId] = { ...(members[targetId] || {}), role: 'owner' };
    const updated = await updateConversation(conv.id, { owner_id: targetId, members, audit_log: [...(conv.audit_log || []), auditEntry('ownership_transferred', req.user.id, targetId)].slice(-200) });
    res.json({ conversation: updated });
  } catch (err) {
    console.error('Transfer ownership error:', err);
    res.status(500).json({ error: 'Failed to transfer ownership' });
  }
});

// PATCH /api/conversations/:id/members/:userId/moderation { action: mute|unmute|ban|unban, durationSeconds }
router.patch('/:id/members/:userId/moderation', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv || !['group', 'channel'].includes(conv.type)) return res.status(404).json({ error: 'Group or channel not found' });
    const targetId = String(req.params.userId);
    const action = String(req.body?.action || '').toLowerCase();
    if (!['mute', 'unmute', 'ban', 'unban'].includes(action)) return res.status(400).json({ error: 'Invalid moderation action' });
    if (targetId === String(conv.owner_id)) return res.status(403).json({ error: 'The owner is protected from moderation actions' });
    const permission = conv.type === 'channel' ? 'can_ban_subscribers' : action.startsWith('ban') ? 'can_ban' : 'can_mute';
    if (!hasPermission(conv, req.user.id, permission)) return res.status(403).json({ error: 'You do not have permission to moderate members' });
    const members = { ...(conv.members || {}) };
    const banned = new Set((conv.banned_user_ids || []).map(String));
    if (action === 'mute' || action === 'unmute') {
      if (!members[targetId]) return res.status(404).json({ error: 'Member not found' });
      const duration = Math.max(0, Number(req.body?.durationSeconds) || 0);
      members[targetId] = { ...members[targetId], muted_until: action === 'mute' ? (duration ? new Date(Date.now() + duration * 1000).toISOString() : '9999-12-31T23:59:59.999Z') : null };
    } else if (action === 'ban') {
      banned.add(targetId);
      delete members[targetId];
    } else {
      banned.delete(targetId);
    }
    const updates = {
      members,
      member_ids: action === 'ban' ? (conv.member_ids || []).filter((id) => String(id) !== targetId) : (conv.member_ids || []),
      banned_user_ids: Array.from(banned),
      audit_log: [...(conv.audit_log || []), auditEntry(`member_${action}`, req.user.id, targetId)].slice(-200)
    };
    res.json({ conversation: await updateConversation(conv.id, updates) });
  } catch (err) {
    console.error('Moderation error:', err);
    res.status(500).json({ error: 'Failed to update member moderation' });
  }
});

// PATCH /api/conversations/:id/members/:userId/role
router.patch('/:id/members/:userId/role', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv || !['group', 'channel'].includes(conv.type)) return res.status(404).json({ error: 'Group or channel not found' });
    const actorRole = roleFor(conv, req.user.id);
    if (actorRole !== 'owner') return res.status(403).json({ error: 'Only the owner can change admin roles' });
    const targetId = String(req.params.userId);
    if (targetId === String(conv.owner_id)) return res.status(400).json({ error: 'The owner role cannot be changed' });
    if (!['admin', 'member'].includes(req.body.role)) return res.status(400).json({ error: 'Role must be admin or member' });
    const members = { ...(conv.members || {}) };
    if (!members[targetId]) return res.status(404).json({ error: 'Member not found' });
    members[targetId] = { ...members[targetId], role: req.body.role };
    const updated = await updateConversation(conv.id, { members, audit_log: [...(conv.audit_log || []), auditEntry(req.body.role === 'admin' ? 'member_promoted' : 'admin_demoted', req.user.id, targetId)].slice(-200) });
    res.json({ conversation: updated });
  } catch (err) {
    console.error('Update member role error:', err);
    res.status(500).json({ error: 'Failed to update member role' });
  }
});

// PUT /api/conversations/:id { name, pinned, archived, muted, wallpaper, settings } - update chat settings
router.put('/:id', async (req, res) => {
  try {
    const convId = req.params.id;
    const { name, description, visibility, pinned, archived, muted, wallpaper, avatarUrl, avatarData, inviteCode, isLocked, lockedPermissions, adminPermissions, slowModeSeconds, settings: settingsPatch } = req.body || {};

    const conv = await getConversationById(convId);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    if (!(conv.member_ids || []).map(String).includes(String(req.user.id))) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }

    const updates = {};
    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ error: 'Name is required' });
      const canEditName = String(conv.owner_id) === String(req.user.id) || hasPermission(conv, req.user.id, 'can_edit_group_info');
      if (!canEditName) return res.status(403).json({ error: 'Only the owner or admins can rename this' });
      updates.name = String(name).trim().slice(0, 120);
    }
    if (description !== undefined || visibility !== undefined) {
      if (!hasPermission(conv, req.user.id, conv.type === 'channel' ? 'can_edit_channel_info' : 'can_edit_group_info')) return res.status(403).json({ error: 'You do not have permission to edit this information' });
      if (description !== undefined) updates.description = String(description).slice(0, 1000);
      if (visibility !== undefined) {
        if (!['public', 'private'].includes(String(visibility))) return res.status(400).json({ error: 'Visibility must be public or private' });
        updates.visibility = String(visibility);
        updates.settings = { ...(conv.settings || {}), public: String(visibility) === 'public' };
      }
    }
    if (settingsPatch && typeof settingsPatch === 'object') {
      if (!['group', 'channel'].includes(conv.type)) return res.status(400).json({ error: 'Only groups and channels have group settings' });
      if (!hasPermission(conv, req.user.id, 'can_edit_group_info')) {
        return res.status(403).json({ error: 'You do not have permission to change group settings' });
      }
      const nextSettings = { ...(conv.settings || {}), ...(updates.settings || {}) };
      if (settingsPatch.who_can_pin && ['all', 'admins'].includes(settingsPatch.who_can_pin)) {
        nextSettings.who_can_pin = settingsPatch.who_can_pin;
      }
      if (settingsPatch.who_can_edit_info && ['all', 'admin'].includes(settingsPatch.who_can_edit_info)) {
        nextSettings.who_can_edit_info = settingsPatch.who_can_edit_info;
      }
      if (settingsPatch.who_can_add_members && ['all', 'admin'].includes(settingsPatch.who_can_add_members)) {
        nextSettings.who_can_add_members = settingsPatch.who_can_add_members;
      }
      updates.settings = nextSettings;
    }
    if (avatarData && typeof avatarData === 'string') {
      if (!['group', 'channel'].includes(conv.type)) return res.status(400).json({ error: 'Only groups and channels have profile pictures' });
      const role = roleFor(conv, req.user.id);
      const isAppAdmin = isAdminNovaId(req.user.novaId, req.authUser);
      if (!['owner', 'admin'].includes(role) && !isAppAdmin) return res.status(403).json({ error: 'Only the owner or admins can change the profile picture' });
      const uploaded = await uploadToStorage({
        data: avatarData,
        mimeType: 'image/jpeg',
        filename: `group_${convId}_${Date.now()}.jpg`,
        userId: req.user.id
      });
      updates.avatar_url = uploaded.url;
    } else if (avatarUrl !== undefined) {
      if (!['group', 'channel'].includes(conv.type)) return res.status(400).json({ error: 'Only groups and channels have profile pictures' });
      const role = roleFor(conv, req.user.id);
      const isAppAdmin = isAdminNovaId(req.user.novaId, req.authUser);
      if (!['owner', 'admin'].includes(role) && !isAppAdmin) return res.status(403).json({ error: 'Only the owner or admins can change the profile picture' });
      updates.avatar_url = avatarUrl ? String(avatarUrl).slice(0, 500) : null;
    }
    if (inviteCode !== undefined) {
      if (!['group', 'channel'].includes(conv.type)) return res.status(400).json({ error: 'Only groups and channels have invite links' });
      if (conv.owner_id !== req.user.id) return res.status(403).json({ error: 'Only the owner can change the invite link' });
      const normalized = String(inviteCode).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
      if (normalized.length < 6) return res.status(400).json({ error: 'Invite link must be at least 6 characters' });
      updates.invite_code = normalized;
    }
    if (isLocked !== undefined) {
      if (conv.type === 'dm') return res.status(400).json({ error: 'Direct messages cannot be locked' });
      if (!hasPermission(conv, req.user.id, 'can_lock_group')) return res.status(403).json({ error: 'You do not have permission to lock this conversation' });
      updates.is_locked = Boolean(isLocked);
      updates.locked_by = Boolean(isLocked) ? String(req.user.id) : null;
      updates.locked_at = Boolean(isLocked) ? new Date().toISOString() : null;
      updates.audit_log = [...(conv.audit_log || []), auditEntry(Boolean(isLocked) ? 'conversation_locked' : 'conversation_unlocked', req.user.id)].slice(-200);
    }
    if (lockedPermissions !== undefined) {
      if (!hasPermission(conv, req.user.id, 'can_lock_group')) return res.status(403).json({ error: 'You do not have permission to change lock settings' });
      updates.locked_permissions = { ...(conv.locked_permissions || {}), ...(lockedPermissions || {}) };
    }
    if (adminPermissions !== undefined) {
      if (roleFor(conv, req.user.id) !== 'owner') return res.status(403).json({ error: 'Only the owner can change admin permissions' });
      updates.admin_permissions = { ...(conv.admin_permissions || {}), ...(adminPermissions || {}) };
    }
    if (slowModeSeconds !== undefined) {
      if (!hasPermission(conv, req.user.id, 'can_edit_group_info')) return res.status(403).json({ error: 'You do not have permission to change slow mode' });
      updates.slow_mode_seconds = Math.max(0, Math.min(86400, Number(slowModeSeconds) || 0));
    }
    for (const [key, value] of Object.entries({ pinned, archived, muted, wallpaper })) {
      if (value !== undefined) updates[key] = key === 'wallpaper' ? (value ? String(value) : null) : Boolean(value);
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to update' });
    const updated = await updateConversation(convId, updates);
    const io = req.app.get('io');
    if (io) {
      io.to(`conv:${convId}`).emit('conversation:updated', { conversation: updated });
    }
    res.json({ conversation: updated });
  } catch (err) {
    console.error('Rename conversation error:', err);
    res.status(500).json({ error: 'Failed to update conversation' });
  }
});

// DELETE /api/conversations/:id - delete conversation
router.delete('/:id', async (req, res) => {
  try {
    const convId = req.params.id;
    const conv = await getConversationById(convId);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });

    if (conv.type === 'dm') {
      if (!(conv.member_ids || []).includes(req.user.id)) {
        return res.status(403).json({ error: 'Not a member of this conversation' });
      }
    } else if (conv.owner_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the owner can delete this' });
    }

    await deleteConversation(convId);
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete conversation error:', err);
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
});

// GET /api/conversations/:id/messages
router.get('/:id/messages', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    const uid = String(req.user.id);
    const isMember = (conv.member_ids || []).map(String).includes(uid) ||
                     (conv.members && conv.members[uid]) ||
                     String(conv.owner_id) === uid ||
                     conv.type === 'notes';
    if (conv.type !== 'channel' && !isMember) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }

    const before = req.query.before || null;
    const messages = await getMessages(req.params.id, {
      limitCount: 50,
      beforeTime: before,
      userId: req.user.id
    });
    res.json({ messages });
  } catch (err) {
    console.error('Get messages error:', err);
    res.status(500).json({ error: 'Failed to load messages' });
  }
});

// POST /api/conversations/:id/messages - HTTP fallback for serverless deployments
router.post('/:id/messages', async (req, res) => {
  try {
    const startedAt = process.hrtime.bigint();
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    const uid = String(req.user.id);
    const isMember = (conv.member_ids || []).map(String).includes(uid) ||
                     (conv.members && conv.members[uid]) ||
                     String(conv.owner_id) === uid ||
                     conv.type === 'notes';
    if (conv.type !== 'channel' && !isMember) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }
    if (conv.type === 'dm') {
      const otherId = (conv.member_ids || []).find((id) => String(id) !== String(req.user.id));
      const senderUser = await getUserById(req.user.id);
      const otherUser = otherId ? await getUserById(otherId) : null;
      if (senderUser?.blocked_user_ids?.includes(String(otherId)) || otherUser?.blocked_user_ids?.includes(String(req.user.id))) {
        return res.status(403).json({ error: 'Messaging is unavailable because this user is blocked.' });
      }
    }
    const role = conv.members?.[req.user.id]?.role || (conv.owner_id === req.user.id ? 'owner' : null);
    if ((conv.banned_user_ids || []).includes(String(req.user.id))) return res.status(403).json({ error: 'You are banned from this conversation' });
    if (conv.members?.[req.user.id]?.muted_until && new Date(conv.members[req.user.id].muted_until).getTime() > Date.now()) return res.status(403).json({ error: 'You are muted in this conversation' });
    if (conv.type === 'channel' && conv.is_locked) return res.status(403).json({ error: 'This channel is currently paused by the owner' });
    if (conv.type === 'group' && conv.is_locked && !['owner', 'admin'].includes(role)) return res.status(403).json({ error: 'This group is locked — only admins can send messages' });
    if (conv.type === 'channel' && !['owner', 'admin'].includes(role)) {
      return res.status(403).json({ error: 'Only channel admins can post here' });
    }
    const content = String(req.body?.content || '').trim();
    const media = req.body?.media || null;
    const viewOnce = Boolean(req.body?.viewOnce);
    const codeSnippet = req.body?.codeSnippet || null;
    const location = req.body?.location || null;
    const sharedContact = req.body?.sharedContact || null;
    let mediaUrl = req.body?.mediaUrl || media?.url || null;
    let mediaMime = req.body?.mediaMime || media?.mime || null;
    let mediaType = req.body?.mediaType || media?.type || null;
    let fileName = req.body?.fileName || media?.name || null;
    let fileSize = req.body?.fileSize || media?.size || null;

    if (
      mediaType === 'call'
      || media?.type === 'call'
      || req.body?.callLog
      || req.body?.call_log
      || req.body?.systemGenerated
      || req.body?.system_generated
    ) {
      return res.status(400).json({ error: 'System call events cannot be sent manually' });
    }

    if (!content && !media && !mediaUrl && !codeSnippet && !location && !sharedContact) {
      return res.status(400).json({ error: 'Message text, code snippet, or attachment is required' });
    }

    if (media && media.data && !mediaUrl) {
      const fallbackMime = media.type === 'voice' ? 'audio/webm' : media.type === 'video' ? 'video/mp4' : media.type === 'audio' ? 'audio/mpeg' : 'application/octet-stream';
      const ext = (media.mime || fallbackMime).split('/')[1]?.split(';')[0] || 'bin';
      const uploaded = await uploadToStorage({
        data: media.data,
        mimeType: media.mime || fallbackMime,
        filename: fileName || `${media.type || 'file'}_${Date.now()}.${ext}`,
        userId: req.user.id,
        visibility: viewOnce ? 'view_once' : 'public',
        viewOnce,
        conversationId: req.params.id
      });
      mediaUrl = uploaded.url;
      mediaMime = uploaded.mimeType;
      mediaType = media.type;
      fileSize = fileSize || uploaded.size;
    }

    const clientMsgId = req.body?.clientMessageId;
    const permanentId = clientMsgId && !String(clientMsgId).startsWith('temp_') ? String(clientMsgId) : undefined;
    const message = await createMessage(req.params.id, {
      id: permanentId,
      senderId: req.user.id,
      content: content ? content.slice(0, 4000) : null,
      mediaType: mediaType || (media ? media.type : (codeSnippet ? 'code' : (location ? 'location' : (sharedContact ? 'contact' : null)))),
      mediaUrl: mediaUrl || null,
      mediaData: mediaUrl || null,
      mediaMime: mediaMime || (media ? media.mime : null),
      mediaDuration: media?.duration || req.body?.mediaDuration || null,
      fileName: fileName ? String(fileName).slice(0, 150) : null,
      fileSize: fileSize ? Number(fileSize) : null,
      codeSnippet,
      location,
      sharedContact,
      viewOnce,
      waveform: media?.waveform || req.body?.waveform || null,
      replyToId: req.body?.replyToId || null,
      statusReply: req.body?.statusReply || null
    });
    const sender = await getUserById(req.user.id);
    const recipients = (conv.member_ids || []).filter((id) => String(id) !== String(req.user.id));
    const createdNotifs = await Promise.all(recipients.map((recipientId) => createNotification({
      userId: recipientId,
      actorId: req.user.id,
      type: 'message',
      payload: {
        conversationId: String(req.params.id),
        messageId: message.id,
        preview: viewOnce ? 'View once message' : (content.slice(0, 120) || fileName || 'Attachment')
      }
    })));
    const basePayload = {
      ...message,
      display_name: sender?.display_name || 'User',
      avatar_color: sender?.avatar_color || '#0A84FF',
      avatar_url: sender?.avatar_url || null,
      is_verified: sender?.is_verified || false
    };
    const senderPayload = sanitizeMessageForViewer(basePayload, req.user.id);

    let assistantMessage = null;
    const isDarkPairConversation = (conv.member_ids || []).includes('u_dark_pair') || String(req.params.id).startsWith('dm_dark_pair_');
    const commandText = content.toLowerCase();
    let assistantReply = null;
    if (isDarkPairConversation && (commandText.startsWith('/') || /^\d{6}$/.test(commandText))) {
      assistantReply = await getDarkPairReply(content, req.user.id);
    } else if (sender?.dark_pair_linked && commandText === '.ping') {
      const latencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      assistantReply = [
        '╭━━〔 DARK BOT 〕━━┈⊷',
        '┃ ⚡ *Speed Test Completed!*',
        '┃',
        `┃ 📡 *Latency:* ${latencyMs.toFixed(4)} ms`,
        '┃ 🟢 Status: Stable & Responsive',
        '╰━━━━━━━━━━━━━━'
      ].join('\n');
    } else if (sender?.dark_pair_linked && commandText === '.menu') {
      assistantReply = getDarkPairMenu();
    } else if (sender?.dark_pair_linked && commandText.startsWith('.')) {
      assistantReply = await getDarkBotCommandReply(content, req.user.id, req.params.id);
      if (assistantReply === null) assistantReply = `Unknown command: ${content}. Send .menu to see available commands.`;
    }
    if (assistantReply) {
      const savedReply = await createMessage(req.params.id, {
        senderId: req.user.id,
        content: assistantReply
      });
      assistantMessage = {
        ...savedReply,
        display_name: sender?.display_name || 'User',
        avatar_color: sender?.avatar_color || '#0A84FF',
        avatar_url: sender?.avatar_url || null,
        is_verified: sender?.is_verified || false
      };
    }

    const io = req.app.get('io');
    if (io) {
      if (viewOnce) {
        for (const mid of (conv.member_ids || [])) {
          io.to(`user:${mid}`).emit('message:new', sanitizeMessageForViewer(basePayload, mid));
        }
      } else {
        io.to(`conv:${req.params.id}`).emit('message:new', basePayload);
        for (const mid of (conv.member_ids || [])) {
          io.to(`user:${mid}`).emit('message:new', basePayload);
        }
      }
      for (let i = 0; i < recipients.length; i++) {
        if (createdNotifs[i]) {
          io.to(`user:${recipients[i]}`).emit('notification:new', {
            ...createdNotifs[i],
            actor_name: sender?.display_name || 'Someone'
          });
        }
      }
      if (assistantMessage) {
        io.to(`conv:${req.params.id}`).emit('message:new', assistantMessage);
        for (const mid of (conv.member_ids || [])) {
          io.to(`user:${mid}`).emit('message:new', assistantMessage);
        }
      }
    }

    res.json({ message: senderPayload, assistantMessage });
  } catch (err) {
    console.error('HTTP send message error:', err);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// POST /api/conversations/:id/messages/:messageId/consume-view-once
router.post('/:id/messages/:messageId/consume-view-once', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });

    const result = await consumeViewOnceMessage(req.params.id, req.params.messageId, req.user.id);
    const io = req.app.get('io');
    if (io) {
      const eventPayload = {
        conversationId: String(req.params.id),
        messageId: String(req.params.messageId),
        consumedByUserId: String(req.user.id),
        consumedBy: result.consumedBy,
        allConsumed: result.allConsumed,
        consumedAt: result.consumedAt
      };
      for (const mid of (conv.member_ids || [])) {
        io.to(`user:${mid}`).emit('message:view-once-consumed', eventPayload);
      }
    }

    res.json({
      ok: true,
      revealed: result.revealed,
      allConsumed: result.allConsumed,
      consumedAt: result.consumedAt
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Could not open View Once message' });
  }
});

// POST /api/conversations/:id/forward { messageId, targetConversationIds: [] }
router.post('/:id/forward', async (req, res) => {
  try {
    const sourceConv = await getConversationById(req.params.id);
    if (!sourceConv) return res.status(404).json({ error: 'Source conversation not found' });
    const uid = String(req.user.id);
    if (sourceConv.type !== 'channel' && !(sourceConv.member_ids || []).map(String).includes(uid)) {
      return res.status(403).json({ error: 'Not a member of source conversation' });
    }

    const { messageId, targetConversationIds = [] } = req.body || {};
    if (!messageId || !Array.isArray(targetConversationIds) || !targetConversationIds.length) {
      return res.status(400).json({ error: 'Select at least one conversation to forward to' });
    }

    const orig = await getMessageById(req.params.id, messageId);
    if (!orig || orig.deleted_for_everyone) {
      return res.status(404).json({ error: 'Original message not found' });
    }
    if (orig.view_once) {
      return res.status(403).json({ error: 'View Once messages cannot be forwarded' });
    }

    const origSender = orig.sender_id ? await getUserById(orig.sender_id) : null;
    const sender = await getUserById(uid);
    const forwardedResults = [];
    const io = req.app.get('io');

    for (const targetId of Array.from(new Set(targetConversationIds.map(String))).slice(0, 20)) {
      const targetConv = await getConversationById(targetId);
      if (!targetConv) continue;
      if (!(targetConv.member_ids || []).map(String).includes(uid) && targetConv.type !== 'notes') continue;
      if ((targetConv.banned_user_ids || []).map(String).includes(uid)) continue;
      const tRole = roleFor(targetConv, uid);
      if (targetConv.type === 'channel' && (targetConv.is_locked || !['owner', 'admin'].includes(tRole))) continue;
      if (targetConv.type === 'group' && targetConv.is_locked && !['owner', 'admin'].includes(tRole)) continue;
      if (targetConv.type === 'dm') {
        const otherId = (targetConv.member_ids || []).find((m) => String(m) !== uid);
        const otherUser = otherId ? await getUserById(otherId) : null;
        if (sender?.blocked_user_ids?.includes(String(otherId)) || otherUser?.blocked_user_ids?.includes(uid)) continue;
      }

      const saved = await createMessage(targetId, {
        senderId: uid,
        content: orig.content || null,
        mediaType: orig.media_type || null,
        mediaUrl: orig.media_url || orig.media_data || null,
        mediaData: orig.media_data || orig.media_url || null,
        mediaMime: orig.media_mime || null,
        mediaDuration: orig.media_duration || null,
        fileName: orig.file_name || null,
        fileSize: orig.file_size || null,
        codeSnippet: orig.code_snippet || null,
        waveform: orig.waveform || null,
        forwardedFromId: orig.id,
        forwardedFromMeta: {
          sender_name: origSender?.display_name || 'User',
          original_created_at: orig.created_at
        }
      });

      const payload = {
        ...saved,
        display_name: sender?.display_name || 'User',
        avatar_color: sender?.avatar_color || '#0A84FF',
        avatar_url: sender?.avatar_url || null,
        is_verified: Boolean(sender?.is_verified)
      };
      forwardedResults.push(payload);

      if (io) {
        io.to(`conv:${targetId}`).emit('message:new', payload);
        for (const mid of (targetConv.member_ids || [])) {
          io.to(`user:${mid}`).emit('message:new', payload);
        }
      }
      const recipients = (targetConv.member_ids || []).filter((id) => String(id) !== uid);
      for (const recipientId of recipients) {
        const notif = await createNotification({
          userId: recipientId,
          actorId: uid,
          type: 'message',
          payload: {
            conversationId: String(targetId),
            messageId: saved.id,
            preview: saved.content || saved.file_name || 'Forwarded message'
          }
        });
        io?.to(`user:${recipientId}`).emit('notification:new', {
          ...notif,
          actor_name: sender?.display_name || 'Someone'
        });
      }
    }

    if (!forwardedResults.length) {
      return res.status(403).json({ error: 'Could not forward to the selected conversations' });
    }

    res.json({ ok: true, count: forwardedResults.length, messages: forwardedResults });
  } catch (err) {
    console.error('Forward error:', err);
    res.status(500).json({ error: 'Failed to forward message' });
  }
});

// POST /api/conversations/:id/read - mark messages from other people as read
router.post('/:id/read', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    if (conv.type !== 'channel' && !(conv.member_ids || []).includes(req.user.id)) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }
    const result = await markConversationRead(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io && result.messageIds?.length) {
      io.to(`conv:${req.params.id}`).emit('messages:read', {
        conversationId: req.params.id,
        messageIds: result.messageIds,
        readAt: result.readAt,
        readerId: req.user.id
      });
      for (const mid of (conv.member_ids || [])) {
        io.to(`user:${mid}`).emit('messages:read', {
          conversationId: req.params.id,
          messageIds: result.messageIds,
          readAt: result.readAt,
          readerId: req.user.id
        });
      }
    }
    res.json(result);
  } catch (err) {
    console.error('Mark conversation read error:', err);
    res.status(500).json({ error: 'Failed to mark messages read' });
  }
});

// POST /api/conversations/:id/unread - mark conversation as unread
router.post('/:id/unread', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    if (conv.type !== 'channel' && !(conv.member_ids || []).includes(req.user.id)) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }
    const result = await markConversationUnread(req.params.id, req.user.id);
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Mark unread error:', err);
    res.status(500).json({ error: 'Failed to mark unread' });
  }
});

// GET /api/conversations/:id/search?q=&filter=
router.get('/:id/search', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    if (conv.type !== 'channel' && !(conv.member_ids || []).map(String).includes(String(req.user.id))) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }
    const q = String(req.query.q || '').trim();
    const filter = String(req.query.filter || 'all').trim();
    if (!q && filter === 'all') return res.json({ messages: [] });
    const messages = await searchMessagesFiltered({
      userId: req.user.id,
      conversationId: req.params.id,
      q,
      filter
    });
    res.json({ messages });
  } catch (err) {
    console.error('Search messages error:', err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// PATCH /api/conversations/:id/messages/:messageId
router.patch('/:id/messages/:messageId', async (req, res) => {
  try {
    const msg = await getMessageById(req.params.id, req.params.messageId);
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    if (msg.view_once) {
      return res.status(403).json({ error: 'View Once messages cannot be edited' });
    }
    if (msg.sender_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the sender can edit this message' });
    }

    const content = String(req.body.content || '').trim();
    if (!content) return res.status(400).json({ error: 'Message content is required' });

    const updated = await updateMessage(req.params.id, req.params.messageId, {
      content: content.slice(0, 4000),
      edited_at: new Date().toISOString()
    });
    res.json({ message: updated });
  } catch (err) {
    console.error('Edit message error:', err);
    res.status(500).json({ error: 'Failed to edit message' });
  }
});

// DELETE /api/conversations/:id/messages/:messageId
router.delete('/:id/messages/:messageId', async (req, res) => {
  try {
    const msg = await getMessageById(req.params.id, req.params.messageId);
    if (!msg) return res.status(404).json({ error: 'Message not found' });

    const scope = req.body?.scope === 'everyone' ? 'everyone' : 'me';
    if (scope === 'everyone' && msg.sender_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the sender can delete for everyone' });
    }

    if (scope === 'everyone') {
      await updateMessage(req.params.id, req.params.messageId, {
        content: null,
        media_data: null,
        media_url: null,
        deleted_for_everyone: true,
        deleted_at: new Date().toISOString()
      });
    } else {
      const hidden = msg.hidden_by || [];
      if (!hidden.includes(req.user.id)) hidden.push(req.user.id);
      await updateMessage(req.params.id, req.params.messageId, { hidden_by: hidden });
    }

    res.json({ ok: true, scope });
  } catch (err) {
    console.error('Delete message error:', err);
    res.status(500).json({ error: 'Failed to delete message' });
  }
});

// POST /api/conversations/:id/messages/:messageId/reactions
router.post('/:id/messages/:messageId/reactions', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    const uid = String(req.user.id);
    const isMember = (conv.member_ids || []).map(String).includes(uid) ||
                     (conv.members && conv.members[uid]) ||
                     String(conv.owner_id) === uid ||
                     conv.type === 'notes';
    // Channels allow all authenticated participants to react; DMs/groups/private chats verify membership
    if (conv.type !== 'channel' && !isMember) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }
    const messageId = decodeURIComponent(String(req.params.messageId || '')).trim();
    let msg = await getMessageById(req.params.id, messageId);
    if (!msg) {
      const cacheStore = require('../db/cacheStore');
      msg = cacheStore.getMessageById(req.params.id, messageId);
    }
    if (!msg) return res.status(404).json({ error: 'Message not found' });

    const reaction = String(req.body.reaction || '').trim().slice(0, 32);
    if (!reaction) return res.status(400).json({ error: 'Reaction is required' });

    const userId = String(req.user.id);
    let reactions = (Array.isArray(msg.reactions) ? msg.reactions : [])
      .filter((r) => r && r.reaction)
      .map((r) => ({ user_id: String(r.user_id), reaction: String(r.reaction).slice(0, 32) }));
    const existingIndex = reactions.findIndex(r => String(r.user_id) === userId && r.reaction === reaction);
    if (existingIndex > -1) {
      reactions.splice(existingIndex, 1);
    } else {
      reactions.push({ user_id: userId, reaction });
    }

    await updateMessage(req.params.id, req.params.messageId, { reactions });

    // Format reaction aggregates
    const countMap = {};
    for (const r of reactions) {
      countMap[r.reaction] = (countMap[r.reaction] || 0) + 1;
    }
    const result = Object.entries(countMap).map(([k, v]) => ({ reaction: k, count: v }));

    const io = req.app.get('io');
    if (io) {
      const payload = {
        conversationId: String(req.params.id),
        messageId: String(req.params.messageId),
        reactions,
        entries: reactions,
        aggregates: result
      };
      io.to(`conv:${req.params.id}`).emit('message:reaction', payload);
      for (const mid of (conv.member_ids || [])) {
        io.to(`user:${mid}`).emit('message:reaction', payload);
      }
    }

    res.json({
      reactions: result,
      entries: reactions,
      my_reactions: reactions.filter((r) => String(r.user_id) === userId).map((r) => r.reaction)
    });
  } catch (err) {
    console.error('Reactions error:', err);
    res.status(500).json({ error: 'Failed to update reaction' });
  }
});

// POST /api/conversations/:id/messages/:messageId/save
router.post('/:id/messages/:messageId/save', async (req, res) => {
  try {
    const msg = await getMessageById(req.params.id, req.params.messageId);
    if (!msg) return res.status(404).json({ error: 'Message not found' });

    let savedBy = msg.saved_by || [];
    const index = savedBy.indexOf(req.user.id);
    let saved = false;
    if (index > -1) {
      savedBy.splice(index, 1);
      saved = false;
    } else {
      savedBy.push(req.user.id);
      saved = true;
    }

    await updateMessage(req.params.id, req.params.messageId, { saved_by: savedBy });
    res.json({ saved });
  } catch (err) {
    console.error('Save message error:', err);
    res.status(500).json({ error: 'Failed to save message' });
  }
});

// POST /api/conversations/:id/messages/:messageId/pin
router.post('/:id/messages/:messageId/pin', async (req, res) => {
  try {
    const msg = await getMessageById(req.params.id, req.params.messageId);
    if (!msg) return res.status(404).json({ error: 'Message not found' });

    const conv = await getConversationById(req.params.id);
    if (!conv || !(conv.member_ids || []).map(String).includes(String(req.user.id))) {
      return res.status(403).json({ error: 'Not a member of this conversation' });
    }

    const role = roleFor(conv, req.user.id);
    const whoCanPin = conv?.settings?.who_can_pin || 'all';
    if (['group', 'channel'].includes(conv.type) && whoCanPin === 'admins' && !['owner', 'admin'].includes(role)) {
      return res.status(403).json({ error: 'Only group admins or owner can pin messages in this group' });
    }

    const pinned = !msg.pinned_at;
    const pinnedAt = pinned ? new Date().toISOString() : null;
    const pinnedBy = pinned ? req.user.id : null;
    await updateMessage(req.params.id, req.params.messageId, {
      pinned_at: pinnedAt,
      pinned_by: pinnedBy
    });

    const io = req.app.get('io');
    if (io) {
      const payload = {
        conversationId: String(req.params.id),
        messageId: String(req.params.messageId),
        pinned,
        pinned_at: pinnedAt,
        pinned_by: pinnedBy
      };
      io.to(`conv:${req.params.id}`).emit('message:pinned', payload);
      for (const mid of (conv.member_ids || [])) {
        io.to(`user:${mid}`).emit('message:pinned', payload);
      }
    }

    res.json({ pinned, pinned_at: pinnedAt, pinned_by: pinnedBy });
  } catch (err) {
    console.error('Pin message error:', err);
    res.status(500).json({ error: 'Failed to pin message' });
  }
});

// POST /api/conversations/community { name, description }
router.post('/community', async (req, res) => {
  try {
    const { name, description } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'Community name is required' });

    const now = new Date().toISOString();
    const conv = await createConversation({
      type: 'community',
      name: name.trim(),
      description: description ? description.trim() : 'Community hub',
      ownerId: req.user.id,
      inviteCode: generateInviteCode(),
      memberIds: [req.user.id],
      members: {
        [req.user.id]: { role: 'owner', joined_at: now }
      }
    });

    res.json({ conversation: conv });
  } catch (err) {
    console.error('Create community error:', err);
    res.status(500).json({ error: 'Failed to create community' });
  }
});

// GET /api/conversations/:id/export - download clean text transcript
router.get('/:id/export', async (req, res) => {
  try {
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    if (conv.type !== 'channel' && !(conv.member_ids || []).includes(req.user.id)) {
      return res.status(403).json({ error: 'Not a member' });
    }

    const messages = await getMessages(req.params.id, { limitCount: 500, userId: req.user.id });
    const sorted = [...messages].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

    let transcript = `==================================================\n`;
    transcript += `DARK CHAT TRANSCRIPT: ${conv.name || 'Conversation'}\n`;
    transcript += `Exported: ${new Date().toUTCString()}\n`;
    transcript += `==================================================\n\n`;

    for (const m of sorted) {
      const time = new Date(m.created_at).toLocaleString();
      const sender = m.display_name || m.sender_id || 'User';
      const content = m.deleted_for_everyone ? '[Message deleted]' : (m.content || `[Attachment: ${m.media_type || 'file'}]`);
      transcript += `[${time}] ${sender}: ${content}\n`;
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="darkchat_transcript_${conv.id}.txt"`);
    res.send(transcript);
  } catch (err) {
    console.error('Export error:', err);
    res.status(500).json({ error: 'Failed to export conversation' });
  }
});

// POST /api/conversations/:id/disappearing { seconds }
router.post('/:id/disappearing', async (req, res) => {
  try {
    const { seconds } = req.body || {};
    const conv = await getConversationById(req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    const timer = Math.max(0, parseInt(seconds, 10) || 0);
    await updateConversation(req.params.id, { disappearing_timer: timer });
    res.json({ ok: true, disappearingTimer: timer });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update disappearing timer' });
  }
});

module.exports = router;
