const express = require('express');
const { requireAuth } = require('../middleware/auth');
const {
  getUserByNovaId,
  getUserById,
  getUserStickerPacks,
  addStickerToPack,
  uploadToStorage,
  getConversationsForUser,
  getPosts,
  getActiveStatuses,
  toggleFollowUser,
  getFriendsCount,
  getFriendsList,
  getFriendshipState,
  canUsersChatDirectly
} = require('../db/firebase');
const { updateProfileSettings, getProfileSettings, blockUser, unblockUser, changePassword, deleteUserAccount, toggleStarredMessage } = require('../db/profile');

const router = express.Router();
router.use(requireAuth);

// GET /api/profile/user/:id - public profile view for any user in DARK CHAT
router.get('/user/:id', async (req, res) => {
  try {
    const user = await getUserById(req.params.id);
    if (!user || user.is_banned) return res.status(404).json({ error: 'User not found' });
    const me = await getUserById(req.user.id);
    const isFollowing = (me?.following || []).map(String).includes(String(user.id));
    const isSelf = String(req.user.id) === String(user.id);
    const [friendship, chatAccess] = await Promise.all([
      isSelf
        ? Promise.resolve({
            isFriend: false,
            friendshipStatus: 'self',
            friendRequestId: null,
            incomingRequestId: null,
            outgoingRequestId: null,
            isBlockedByMe: false,
            hasBlockedMe: false,
            isBlocked: false
          })
        : getFriendshipState(req.user.id, user.id),
      canUsersChatDirectly(req.user.id, user.id)
    ]);

    const canSeeFriendsCount = isSelf || friendship.isFriend;
    const profileUser = {
      id: user.id,
      novaId: user.nova_id,
      displayName: user.display_name || 'DARK CHAT User',
      bio: user.bio || '',
      avatarUrl: user.avatar_url || null,
      avatarColor: user.avatar_color || '#0A84FF',
      isVerified: Boolean(user.is_verified),
      lastSeen: user.last_seen || null,
      accountType: user.privacy_settings?.accountType || 'personal',
      isFollowing,
      isSelf,
      isFriend: friendship.isFriend,
      friendshipStatus: friendship.friendshipStatus,
      friendRequestId: friendship.friendRequestId,
      incomingRequestId: friendship.incomingRequestId,
      outgoingRequestId: friendship.outgoingRequestId,
      isBlocked: friendship.isBlocked,
      isBlockedByMe: friendship.isBlockedByMe,
      canSeeFriendsCount,
      canMessageDirectly: Boolean(chatAccess.allowed),
      requiresMessageRequest: Boolean(chatAccess.requiresMessageRequest),
      messageAccessCode: chatAccess.code || null
    };
    if (canSeeFriendsCount) {
      profileUser.friendsCount = await getFriendsCount(user.id);
    }

    res.json({ user: profileUser });
  } catch (err) {
    console.error('Get user profile error:', err);
    res.status(500).json({ error: 'Failed to load user profile' });
  }
});

// POST /api/profile/follow/:userId - toggle follow status
router.post('/follow/:userId', async (req, res) => {
  try {
    const result = await toggleFollowUser(req.user.id, req.params.userId);
    res.json(result);
  } catch (err) {
    console.error('Follow user error:', err);
    res.status(500).json({ error: 'Failed to update follow' });
  }
});

router.get('/settings', async (req, res) => {
  try {
    const settings = await getProfileSettings(req.user.id);
    if (!settings) return res.status(404).json({ error: 'Profile not found' });
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load profile settings' });
  }
});

router.put('/settings', async (req, res) => {
  try {
    const settings = await updateProfileSettings(req.user.id, req.body || {});
    if (req.body?.status !== undefined) {
      const io = req.app.get('io');
      if (io) {
        const friends = await getFriendsList(req.user.id);
        io.to(`user:${req.user.id}`).emit('status:feed-updated', { reason: 'privacy_changed', userId: req.user.id });
        for (const f of friends) {
          io.to(`user:${f.id}`).emit('status:feed-updated', { reason: 'privacy_changed', userId: req.user.id });
        }
      }
    }
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: 'Failed to save profile settings' });
  }
});

router.post('/change-password', async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    await changePassword(req.user.id, currentPassword, newPassword);
    res.json({ ok: true, message: 'Password updated successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to change password' });
  }
});

router.post('/delete-account', async (req, res) => {
  try {
    const { password } = req.body || {};
    await deleteUserAccount(req.user.id, password);
    res.json({ ok: true, message: 'Account deleted' });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to delete account' });
  }
});

router.post('/starred/:messageId', async (req, res) => {
  try {
    const updated = await toggleStarredMessage(req.user.id, req.params.messageId);
    res.json({ ok: true, starredMessageIds: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update starred message' });
  }
});

router.get('/backup', async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    const convs = await getConversationsForUser(req.user.id);
    const posts = await getPosts(req.user.id);
    const settings = await getProfileSettings(req.user.id);
    const backupData = {
      exportDate: new Date().toISOString(),
      app: 'DARK CHAT',
      version: '2.4.0',
      user: {
        id: user.id,
        novaId: user.nova_id,
        displayName: user.display_name,
        bio: user.bio,
        isVerified: user.is_verified,
        createdAt: user.created_at
      },
      settings,
      conversationsSummary: convs.map(c => ({ id: c.id, type: c.type, name: c.name, lastMessageAt: c.last_message_at })),
      postsCount: posts.length
    };
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="darkchat_backup_${user.nova_id}.json"`);
    res.json(backupData);
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate account backup' });
  }
});

router.post('/block', async (req, res) => {
  try {
    let target = null;
    if (req.body?.userId) {
      target = await getUserById(String(req.body.userId).trim());
    } else if (req.body?.novaId) {
      target = await getUserByNovaId(String(req.body.novaId).trim().toUpperCase());
    }
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (!(await blockUser(req.user.id, target.id))) return res.status(400).json({ error: 'Unable to block user' });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${req.user.id}`).emit('friend:removed', { userId: target.id });
      io.to(`user:${target.id}`).emit('friend:removed', { userId: req.user.id });
      io.to(`user:${req.user.id}`).emit('status:feed-updated', { reason: 'blocked', userId: target.id });
      io.to(`user:${target.id}`).emit('status:feed-updated', { reason: 'blocked', userId: req.user.id });
      io.to(`user:${req.user.id}`).emit('message_request:updated', { blockedUserId: target.id });
      io.to(`user:${target.id}`).emit('message_request:updated', { blockedUserId: req.user.id });
    }
    res.json({ ok: true, blockedUserId: target.id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to block user' });
  }
});

router.post('/unblock', async (req, res) => {
  try {
    const targetId = String(req.body?.userId || '').trim();
    if (!targetId) return res.status(400).json({ error: 'userId is required' });
    await unblockUser(req.user.id, targetId);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${req.user.id}`).emit('friend:updated', { userId: targetId });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to unblock user' });
  }
});

// GET /api/profile/stickers — list named packs
router.get('/stickers', async (req, res) => {
  try {
    const packs = await getUserStickerPacks(req.user.id);
    res.json({ packs });
  } catch (err) {
    console.error('List stickers error:', err);
    res.status(500).json({ error: 'Failed to load stickers' });
  }
});

// POST /api/profile/stickers — add sticker to a named pack
// body: { packName, packId?, data, mimeType, type: 'image'|'video' } OR { packName, url, mime, type }
router.post('/stickers', async (req, res) => {
  try {
    const { packName, packId, data, mimeType, type, url, mime } = req.body || {};
    let stickerUrl = url || null;
    let stickerMime = mime || mimeType || 'image/png';
    let stickerType = type || (String(stickerMime).startsWith('video/') ? 'video' : 'image');

    if (!stickerUrl && data) {
      const uploaded = await uploadToStorage({
        data,
        mimeType: stickerMime,
        filename: `sticker_${Date.now()}.${(stickerMime.split('/')[1] || 'png').split(';')[0]}`,
        userId: req.user.id
      });
      stickerUrl = uploaded.url;
      stickerMime = uploaded.mimeType || stickerMime;
    }
    if (!stickerUrl) return res.status(400).json({ error: 'Sticker data or url is required' });

    const result = await addStickerToPack(req.user.id, {
      packId,
      packName: packName || 'My stickers',
      sticker: { url: stickerUrl, mime: stickerMime, type: stickerType }
    });
    res.json(result);
  } catch (err) {
    console.error('Add sticker error:', err);
    res.status(500).json({ error: err.message || 'Failed to save sticker' });
  }
});

module.exports = router;
