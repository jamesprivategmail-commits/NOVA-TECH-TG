const express = require('express');
const {
  getUserById,
  getUserByNovaId,
  getFriendRequestsForUser,
  sendFriendRequest,
  acceptFriendRequest,
  declineFriendRequest,
  cancelFriendRequest,
  deleteFriendRequest,
  removeFriend,
  formatCompactUser
} = require('../db/firebase');
const { blockUser } = require('../db/profile');
const cacheStore = require('../db/cacheStore');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// GET /api/friends - incoming requests, sent requests, accepted friends, counts
router.get('/', async (req, res) => {
  try {
    const data = await getFriendRequestsForUser(req.user.id);
    res.json(data);
  } catch (err) {
    console.error('Get friends data error:', err);
    res.status(500).json({ error: 'Failed to load friend requests' });
  }
});

// POST /api/friends/request { targetUserId?, novaId? }
router.post('/request', async (req, res) => {
  try {
    let targetId = req.body?.targetUserId ? String(req.body.targetUserId).trim() : null;
    if (!targetId && req.body?.novaId) {
      const targetUser = await getUserByNovaId(String(req.body.novaId).trim().toUpperCase());
      if (!targetUser) return res.status(404).json({ error: 'No one has that DARK CHAT ID' });
      targetId = targetUser.id;
    }
    if (!targetId) return res.status(400).json({ error: 'Target user or DARK CHAT ID is required' });

    const result = await sendFriendRequest(req.user.id, targetId);

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${targetId}`).emit('friend:request', {
        request: {
          ...result.request,
          user: formatCompactUser(result.sender)
        }
      });
      io.to(`user:${targetId}`).emit('notification:new', result.notification);
    }

    res.status(201).json({
      ok: true,
      request: result.request
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({
      error: err.message || 'Failed to send friend request',
      code: err.code || undefined,
      reverseRequestId: err.reverseRequestId || undefined
    });
  }
});

// POST /api/friends/requests/:id/accept
router.post('/requests/:id/accept', async (req, res) => {
  try {
    const result = await acceptFriendRequest(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${result.sender.id}`).emit('friend:accepted', {
        requestId: result.request.id,
        friend: formatCompactUser(result.recipient),
        friendsCount: result.senderFriendsCount
      });
      io.to(`user:${result.recipient.id}`).emit('friend:accepted', {
        requestId: result.request.id,
        friend: formatCompactUser(result.sender),
        friendsCount: result.recipientFriendsCount
      });
      io.to(`user:${result.sender.id}`).emit('notification:new', result.notification);
      io.to(`user:${result.sender.id}`).emit('status:feed-updated', { reason: 'friend_accepted', userId: result.recipient.id });
      io.to(`user:${result.recipient.id}`).emit('status:feed-updated', { reason: 'friend_accepted', userId: result.sender.id });
    }
    res.json({
      ok: true,
      request: result.request,
      friend: formatCompactUser(result.sender),
      friendsCount: result.recipientFriendsCount
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to accept friend request' });
  }
});

// POST /api/friends/requests/:id/decline
router.post('/requests/:id/decline', async (req, res) => {
  try {
    const updated = await declineFriendRequest(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${updated.sender_id}`).emit('friend:declined', { requestId: updated.id, userId: req.user.id });
      io.to(`user:${req.user.id}`).emit('friend:updated', { requestId: updated.id });
    }
    res.json({ ok: true, request: updated });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to decline friend request' });
  }
});

// POST /api/friends/requests/:id/cancel
router.post('/requests/:id/cancel', async (req, res) => {
  try {
    const removed = await cancelFriendRequest(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${removed.recipient_id}`).emit('friend:cancelled', { requestId: removed.id, senderId: req.user.id });
      io.to(`user:${req.user.id}`).emit('friend:updated', { requestId: removed.id });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to cancel friend request' });
  }
});

// DELETE /api/friends/requests/:id
router.delete('/requests/:id', async (req, res) => {
  try {
    const removed = await deleteFriendRequest(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${removed.sender_id}`).emit('friend:updated', { requestId: removed.id });
      io.to(`user:${removed.recipient_id}`).emit('friend:updated', { requestId: removed.id });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to delete friend request' });
  }
});

// POST /api/friends/requests/:id/block
router.post('/requests/:id/block', async (req, res) => {
  try {
    const reqObj = cacheStore.getFriendRequestById(req.params.id);
    if (!reqObj) return res.status(404).json({ error: 'Friend request not found' });
    if (String(reqObj.recipient_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'You can only block senders of requests addressed to your account' });
    }
    const targetId = String(reqObj.sender_id);
    const blocked = await blockUser(req.user.id, targetId);
    if (!blocked) return res.status(400).json({ error: 'Unable to block user' });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${req.user.id}`).emit('friend:removed', { userId: targetId });
      io.to(`user:${targetId}`).emit('friend:removed', { userId: req.user.id });
      io.to(`user:${req.user.id}`).emit('status:feed-updated', { reason: 'blocked', userId: targetId });
      io.to(`user:${targetId}`).emit('status:feed-updated', { reason: 'blocked', userId: req.user.id });
    }
    res.json({ ok: true, blockedUserId: targetId });
  } catch (err) {
    console.error('Block friend request sender error:', err);
    res.status(500).json({ error: 'Failed to block user' });
  }
});

// DELETE /api/friends/:userId - remove an existing accepted friend
router.delete('/:userId', async (req, res) => {
  try {
    const targetId = String(req.params.userId);
    const target = await getUserById(targetId);
    if (!target) return res.status(404).json({ error: 'User not found' });
    const result = await removeFriend(req.user.id, targetId);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${req.user.id}`).emit('friend:removed', {
        userId: targetId,
        friendsCount: result.userFriendsCount
      });
      io.to(`user:${targetId}`).emit('friend:removed', {
        userId: req.user.id,
        friendsCount: result.friendFriendsCount
      });
      io.to(`user:${req.user.id}`).emit('status:feed-updated', { reason: 'friend_removed', userId: targetId });
      io.to(`user:${targetId}`).emit('status:feed-updated', { reason: 'friend_removed', userId: req.user.id });
    }
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to remove friend' });
  }
});

module.exports = router;
