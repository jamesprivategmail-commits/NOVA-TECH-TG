const express = require('express');
const {
  createStatus,
  getActiveStatuses,
  markStatusViewed,
  deleteStatus,
  reactToStatus,
  uploadToStorage,
  canViewStatus,
  getFriendsList
} = require('../db/firebase');
const { requireAuth } = require('../middleware/auth');
const { isAdminNovaId } = require('../middleware/admin');

const router = express.Router();
router.use(requireAuth);

// POST /api/status { content, bgColor }
router.post('/', async (req, res) => {
  try {
    const { content, bgColor, mediaData, mediaMime, mediaType } = req.body || {};
    if ((!content || !content.trim()) && !mediaData) return res.status(400).json({ error: 'Status text or photo/video is required' });
    let mediaUrl = null;
    let normalizedMediaType = null;
    if (mediaData) {
      if (!/^(image|video)\//i.test(String(mediaMime || ''))) {
        return res.status(400).json({ error: 'Statuses support image and video files only' });
      }
      normalizedMediaType = String(mediaMime).toLowerCase().startsWith('video/') ? 'video' : 'image';
      try {
        const uploaded = await uploadToStorage({
          data: mediaData,
          mimeType: mediaMime || (normalizedMediaType === 'video' ? 'video/mp4' : 'image/jpeg'),
          filename: `status_${Date.now()}.${(mediaMime || 'image/jpeg').split('/')[1]?.split(';')[0] || (normalizedMediaType === 'video' ? 'mp4' : 'jpg')}`,
          userId: req.user.id,
          visibility: 'friends',
          resourceType: 'status'
        });
        mediaUrl = uploaded.url;
      } catch (uploadErr) {
        console.error('Status media upload failed:', uploadErr);
        return res.status(500).json({
          error: 'Failed to process media upload: ' + (uploadErr.message || 'unknown error')
        });
      }
    }

    const status = await createStatus({
      userId: req.user.id,
      content: String(content || '').trim().slice(0, 300),
      bgColor: bgColor || '#0A84FF',
      mediaUrl,
      mediaType: normalizedMediaType || mediaType || null,
      mediaMime: mediaMime || null
    });

    const io = req.app.get('io');
    if (io) {
      const friends = await getFriendsList(req.user.id);
      io.to(`user:${req.user.id}`).emit('status:feed-updated', { newStatus: status });
      for (const f of friends) {
        io.to(`user:${f.id}`).emit('status:feed-updated', { newStatus: status });
      }
    }
    res.json({ status });
  } catch (err) {
    console.error('Create status error:', err);
    res.status(500).json({ error: err.message || 'Failed to post status' });
  }
});

// GET /api/status/feed - active statuses from accepted friends and self only
router.get('/feed', async (req, res) => {
  try {
    const statuses = await getActiveStatuses(req.user.id);
    res.json({ statuses });
  } catch (err) {
    console.error('Get status feed error:', err);
    res.status(500).json({ error: 'Failed to load status updates' });
  }
});

// POST /api/status/:id/view
router.post('/:id/view', async (req, res) => {
  try {
    if (!(await canViewStatus(req.params.id, req.user.id))) {
      return res.status(403).json({ error: 'Only accepted friends can view this status' });
    }
    await markStatusViewed(req.params.id, req.user.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('View status error:', err);
    res.status(500).json({ error: 'Failed to mark viewed' });
  }
});

// POST /api/status/:id/react { emoji }
router.post('/:id/react', async (req, res) => {
  try {
    if (!(await canViewStatus(req.params.id, req.user.id))) {
      return res.status(403).json({ error: 'Only accepted friends can react to this status' });
    }
    const emoji = (req.body?.emoji || req.body?.reaction || '').trim();
    if (!emoji) return res.status(400).json({ error: 'Emoji is required' });
    const result = await reactToStatus(req.params.id, req.user.id, emoji);
    if (!result) return res.status(404).json({ error: 'Status not found' });
    res.json(result);
  } catch (err) {
    console.error('React status error:', err);
    res.status(500).json({ error: 'Failed to react' });
  }
});

// DELETE /api/status/:id
router.delete('/:id', async (req, res) => {
  try {
    const isAdmin = isAdminNovaId(req.user.novaId, req.authUser);
    const ok = await deleteStatus(req.params.id, req.user.id, isAdmin);
    if (!ok) return res.status(404).json({ error: 'Status not found or unauthorized' });
    const io = req.app.get('io');
    if (io) {
      const friends = await getFriendsList(req.user.id);
      io.to(`user:${req.user.id}`).emit('status:feed-updated', { deletedId: req.params.id });
      for (const f of friends) {
        io.to(`user:${f.id}`).emit('status:feed-updated', { deletedId: req.params.id });
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete status error:', err);
    res.status(500).json({ error: 'Failed to delete status' });
  }
});

module.exports = router;
