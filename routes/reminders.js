const express = require('express');
const { createMessageReminder, getRemindersForUser, deleteMessageReminder } = require('../db/firebase');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// GET /api/reminders
router.get('/', async (req, res) => {
  try {
    const reminders = await getRemindersForUser(req.user.id);
    res.json({ reminders });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load reminders' });
  }
});

// POST /api/reminders { conversationId, remindAt, note? }
router.post('/', async (req, res) => {
  try {
    const { conversationId, remindAt, note } = req.body || {};
    if (!conversationId || !remindAt) {
      return res.status(400).json({ error: 'conversationId and remindAt are required' });
    }
    const reminder = await createMessageReminder({
      userId: req.user.id,
      conversationId,
      remindAt,
      note
    });
    res.status(201).json({ reminder });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to schedule reminder' });
  }
});

// DELETE /api/reminders/:id
router.delete('/:id', async (req, res) => {
  try {
    await deleteMessageReminder(req.params.id, req.user.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to cancel reminder' });
  }
});

module.exports = router;
