const express = require('express');
const {
  getUserByNovaId,
  getMessageRequestsForUser,
  sendMessageRequest,
  acceptMessageRequest,
  declineMessageRequest,
  deleteMessageRequest,
  formatCompactUser
} = require('../db/firebase');
const { blockUser } = require('../db/profile');
const cacheStore = require('../db/cacheStore');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// GET /api/message-requests
router.get('/', async (req, res) => {
  try {
    const data = await getMessageRequestsForUser(req.user.id);
    res.json(data);
  } catch (err) {
    console.error('Get message requests error:', err);
    res.status(500).json({ error: 'Failed to load message requests' });
  }
});

// POST /api/message-requests { targetUserId?, novaId?, content, media? }
router.post('/', async (req, res) => {
  try {
    let targetId = req.body?.targetUserId ? String(req.body.targetUserId).trim() : null;
    if (!targetId && req.body?.novaId) {
      const targetUser = await getUserByNovaId(String(req.body.novaId).trim().toUpperCase());
      if (!targetUser) return res.status(404).json({ error: 'No one has that DARK CHAT ID' });
      targetId = targetUser.id;
    }
    if (!targetId) return res.status(400).json({ error: 'Recipient is required' });

    const result = await sendMessageRequest({
      senderId: req.user.id,
      recipientId: targetId,
      content: req.body?.content || '',
      media: req.body?.media || null
    });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${targetId}`).emit('message_request:new', {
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
      error: err.message || 'Failed to send message request',
      code: err.code || undefined,
      conversationId: err.conversationId || undefined,
      reverseRequestId: err.reverseRequestId || undefined
    });
  }
});

// POST /api/message-requests/:id/accept
router.post('/:id/accept', async (req, res) => {
  try {
    const result = await acceptMessageRequest(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${result.sender.id}`).emit('message_request:accepted', {
        requestId: result.request.id,
        conversationId: result.conversationId,
        byUser: formatCompactUser(result.recipient)
      });
      io.to(`user:${result.recipient.id}`).emit('message_request:accepted', {
        requestId: result.request.id,
        conversationId: result.conversationId,
        byUser: formatCompactUser(result.sender)
      });
      for (const m of result.messages) {
        io.to(`user:${result.sender.id}`).emit('message:new', m);
        io.to(`user:${result.recipient.id}`).emit('message:new', m);
      }
      io.to(`user:${result.sender.id}`).emit('notification:new', result.notification);
    }
    res.json({
      ok: true,
      conversationId: result.conversationId,
      request: result.request
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to accept message request' });
  }
});

// POST /api/message-requests/:id/decline
router.post('/:id/decline', async (req, res) => {
  try {
    const updated = await declineMessageRequest(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${updated.sender_id}`).emit('message_request:updated', { requestId: updated.id, status: 'declined' });
      io.to(`user:${req.user.id}`).emit('message_request:updated', { requestId: updated.id, status: 'declined' });
    }
    res.json({ ok: true, request: updated });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to decline message request' });
  }
});

// DELETE /api/message-requests/:id
router.delete('/:id', async (req, res) => {
  try {
    const removed = await deleteMessageRequest(req.params.id, req.user.id);
    const io = req.app.get('io');
    if (io) {
      io.to(`user:${removed.sender_id}`).emit('message_request:updated', { requestId: removed.id, deleted: true });
      io.to(`user:${removed.recipient_id}`).emit('message_request:updated', { requestId: removed.id, deleted: true });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to delete message request' });
  }
});

// POST /api/message-requests/:id/block
router.post('/:id/block', async (req, res) => {
  try {
    const mrObj = cacheStore.getMessageRequestById(req.params.id);
    if (!mrObj) return res.status(404).json({ error: 'Message request not found' });
    if (String(mrObj.recipient_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'You can only block senders of message requests addressed to your account' });
    }
    const targetId = String(mrObj.sender_id);
    const blocked = await blockUser(req.user.id, targetId);
    if (!blocked) return res.status(400).json({ error: 'Unable to block user' });

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${req.user.id}`).emit('message_request:updated', { requestId: mrObj.id, deleted: true, blockedUserId: targetId });
      io.to(`user:${targetId}`).emit('message_request:updated', { requestId: mrObj.id, deleted: true });
      io.to(`user:${req.user.id}`).emit('friend:removed', { userId: targetId });
      io.to(`user:${targetId}`).emit('friend:removed', { userId: req.user.id });
    }
    res.json({ ok: true, blockedUserId: targetId });
  } catch (err) {
    console.error('Block message request sender error:', err);
    res.status(500).json({ error: 'Failed to block sender' });
  }
});

module.exports = router;
