const express = require('express');
const { getChatFoldersForUser, saveChatFoldersForUser, getConversationById } = require('../db/firebase');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const SYSTEM_IDS = new Set(['all', 'personal', 'groups', 'unread']);

// GET /api/folders
router.get('/', async (req, res) => {
  try {
    const folders = await getChatFoldersForUser(req.user.id);
    res.json({ folders });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load folders' });
  }
});

// POST /api/folders { name, conversationIds }
router.post('/', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 32);
    if (!name) return res.status(400).json({ error: 'Folder name is required' });
    const rawIds = Array.isArray(req.body?.conversationIds) ? req.body.conversationIds : [];
    const validIds = [];
    for (const cid of rawIds) {
      const conv = await getConversationById(cid);
      if (conv && (conv.member_ids || []).map(String).includes(String(req.user.id))) {
        validIds.push(String(cid));
      }
    }

    const folders = await getChatFoldersForUser(req.user.id);
    const created = {
      id: 'fld_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      name,
      kind: 'custom',
      order: folders.length,
      conversationIds: Array.from(new Set(validIds))
    };
    const next = await saveChatFoldersForUser(req.user.id, [...folders, created]);
    res.status(201).json({ folder: created, folders: next });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create folder' });
  }
});

// PATCH /api/folders/reorder { order: [id1, id2, ...] }
router.patch('/reorder', async (req, res) => {
  try {
    const order = Array.isArray(req.body?.order) ? req.body.order.map(String) : [];
    const folders = await getChatFoldersForUser(req.user.id);
    const map = new Map(folders.map((f) => [String(f.id), f]));
    const reordered = [];
    for (const id of order) {
      if (map.has(id)) {
        reordered.push(map.get(id));
        map.delete(id);
      }
    }
    for (const rem of map.values()) reordered.push(rem);
    const saved = await saveChatFoldersForUser(req.user.id, reordered);
    res.json({ folders: saved });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reorder folders' });
  }
});

// PUT /api/folders/:id { name?, conversationIds? }
router.put('/:id', async (req, res) => {
  try {
    const folderId = String(req.params.id);
    const folders = await getChatFoldersForUser(req.user.id);
    const idx = folders.findIndex((f) => String(f.id) === folderId);
    if (idx === -1) return res.status(404).json({ error: 'Folder not found' });

    const target = { ...folders[idx] };
    if (req.body?.name !== undefined && target.kind !== 'system') {
      const cleanName = String(req.body.name || '').trim().slice(0, 32);
      if (!cleanName) return res.status(400).json({ error: 'Folder name cannot be empty' });
      target.name = cleanName;
    }
    if (Array.isArray(req.body?.conversationIds)) {
      const validIds = [];
      for (const cid of req.body.conversationIds) {
        const conv = await getConversationById(cid);
        if (conv && (conv.member_ids || []).map(String).includes(String(req.user.id))) {
          validIds.push(String(cid));
        }
      }
      target.conversationIds = Array.from(new Set(validIds));
    }
    folders[idx] = target;
    const saved = await saveChatFoldersForUser(req.user.id, folders);
    res.json({ folder: target, folders: saved });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update folder' });
  }
});

// DELETE /api/folders/:id - removes folder only, never deletes conversations
router.delete('/:id', async (req, res) => {
  try {
    const folderId = String(req.params.id);
    if (SYSTEM_IDS.has(folderId)) {
      return res.status(400).json({ error: 'System folders cannot be deleted' });
    }
    const folders = await getChatFoldersForUser(req.user.id);
    const exists = folders.some((f) => String(f.id) === folderId);
    if (!exists) return res.status(404).json({ error: 'Folder not found' });
    const saved = await saveChatFoldersForUser(
      req.user.id,
      folders.filter((f) => String(f.id) !== folderId)
    );
    res.json({ ok: true, folders: saved });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete folder' });
  }
});

module.exports = router;
