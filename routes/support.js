const express = require('express');
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/secrets');
const {
  getUserById,
  getUserByNovaId,
  getConversationById,
  getMessageById,
  uploadToStorage,
  createSupportTicket,
  updateSupportTicket,
  getSupportTicketsForUser,
  getAllSupportTickets,
  createNotification
} = require('../db/firebase');
const { requireAuth, getTokenFromRequest } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/admin');
const { buildSupportEmailDraft, sendSupportEmail } = require('../services/mailer');

const router = express.Router();

const CONFIRMATION_MESSAGE = 'Your report was saved and your email message is ready. Open your Gmail or Email app to send it.';

async function resolveOptionalAuth(req) {
  const token = getTokenFromRequest(req);
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await getUserById(decoded.id);
    if (!user || user.is_banned) return null;
    return user;
  } catch {
    return null;
  }
}

const TYPE_LABELS = {
  contact_support: 'Contact Support',
  report_user: 'Report User',
  report_message: 'Report Message',
  report_bug: 'Report a Bug',
  account_security: 'Account & Security Support'
};

// POST /api/support - open to authenticated users and login/account-recovery requests
router.post('/', async (req, res) => {
  try {
    const submitter = await resolveOptionalAuth(req);
    const {
      type = 'contact_support',
      category = 'General Enquiry',
      subject = '',
      description = '',
      contactEmail = '',
      accountNovaId = '',
      reportedUserId = null,
      reportedNovaId = null,
      reportedMessageId = null,
      reportedConversationId = null,
      priority = 'normal',
      evidence = []
    } = req.body || {};

    const cleanDesc = String(description || '').trim();
    if (!cleanDesc || cleanDesc.length < 5) {
      return res.status(400).json({ error: 'Please provide a clear description (at least 5 characters).' });
    }

    const cleanEmail = String(contactEmail || '').trim();
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid contact email address.' });
    }

    const normalizedType = TYPE_LABELS[type] ? type : 'contact_support';
    if (!submitter && !['account_security', 'contact_support', 'report_bug'].includes(normalizedType)) {
      return res.status(401).json({ error: 'Authentication required to submit this report.' });
    }

    // Resolve submitter fallback for unauthenticated Account & Security reports
    let effectiveSubmitter = submitter;
    if (!effectiveSubmitter && accountNovaId) {
      const found = await getUserByNovaId(String(accountNovaId).trim().toUpperCase());
      if (found) {
        effectiveSubmitter = {
          id: found.id,
          nova_id: found.nova_id,
          display_name: found.display_name,
          email: found.email || null
        };
      } else {
        effectiveSubmitter = {
          id: null,
          nova_id: String(accountNovaId).trim().toUpperCase(),
          display_name: 'Unauthenticated Account Lookup',
          email: cleanEmail || null
        };
      }
    }

    // Resolve reported user
    let reportedUser = null;
    if (reportedUserId) {
      reportedUser = await getUserById(reportedUserId);
    } else if (reportedNovaId) {
      reportedUser = await getUserByNovaId(String(reportedNovaId).trim().toUpperCase());
    }

    // Resolve reported message (must be a member if authenticated)
    let reportedMessage = null;
    if (reportedMessageId && reportedConversationId) {
      const conv = await getConversationById(reportedConversationId);
      if (!conv) return res.status(404).json({ error: 'Reported conversation not found' });
      if (submitter && !(conv.member_ids || []).map(String).includes(String(submitter.id))) {
        return res.status(403).json({ error: 'Not a member of this conversation' });
      }
      const msg = await getMessageById(reportedConversationId, reportedMessageId);
      if (!msg) return res.status(404).json({ error: 'Reported message not found' });
      if (!reportedUser && msg.sender_id) {
        reportedUser = await getUserById(msg.sender_id);
      }
      const excerpt = msg.view_once
        ? '[View Once message]'
        : (msg.content || (msg.code_snippet ? `[Code: ${msg.code_snippet.language}]` : (msg.file_name || msg.media_type || '[Media]')));
      reportedMessage = {
        id: msg.id,
        conversation_id: String(reportedConversationId),
        excerpt
      };
    }

    // Process up to 4 screenshot/evidence attachments
    const storedEvidence = [];
    const mailAttachments = [];
    const items = Array.isArray(evidence) ? evidence.slice(0, 4) : [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item.data !== 'string' || !item.data.trim()) continue;
      const mimeType = String(item.mimeType || 'image/png').toLowerCase();
      if (!mimeType.startsWith('image/')) {
        return res.status(400).json({ error: 'Screenshots and evidence files must be images (PNG, JPG, WEBP, GIF).' });
      }
      const base64Part = item.data.includes(',') ? item.data.split(',')[1] : item.data;
      const buf = Buffer.from(base64Part.replace(/\s+/g, ''), 'base64');
      if (buf.length > 5 * 1024 * 1024) {
        return res.status(400).json({ error: 'Each screenshot must be under 5MB.' });
      }
      const safeName = String(item.filename || `screenshot-${i + 1}.png`).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
      const uploaded = await uploadToStorage({
        data: item.data,
        mimeType,
        filename: safeName,
        userId: submitter?.id || null,
        visibility: 'admin',
        resourceType: 'support_evidence'
      });
      storedEvidence.push({
        fileId: uploaded.fileId,
        url: uploaded.url,
        filename: safeName,
        mimeType,
        size: buf.length
      });
      mailAttachments.push({ filename: safeName, mimeType, buffer: buf });
    }

    const ticket = await createSupportTicket({
      type: normalizedType,
      typeLabel: TYPE_LABELS[normalizedType],
      category,
      subject,
      description: cleanDesc,
      contactEmail: cleanEmail || submitter?.email || null,
      submitterUser: effectiveSubmitter,
      reportedUser,
      reportedMessage,
      evidence: storedEvidence,
      priority: normalizedType === 'account_security' ? 'high' : priority
    });

    const emailDraft = buildSupportEmailDraft(ticket);
    const emailResult = await sendSupportEmail(ticket, mailAttachments);
    const finalized = await updateSupportTicket(ticket.id, {
      email_delivery_status: emailResult.status,
      email_sent_at: emailResult.sentAt,
      email_recipient: emailResult.recipient,
      email_delivery_note: emailResult.detail || null
    });

    const requiresClientEmail = emailResult.status !== 'sent';
    const responseMessage = requiresClientEmail
      ? CONFIRMATION_MESSAGE
      : 'Your report has been submitted and emailed to our support team.';

    res.status(201).json({
      ok: true,
      message: responseMessage,
      requiresClientEmail,
      emailDraft,
      ticket: finalized || ticket
    });
  } catch (err) {
    console.error('Support submit error:', err);
    res.status(500).json({ error: err.message || 'Could not submit support request' });
  }
});

// GET /api/support/mine
router.get('/mine', requireAuth, async (req, res) => {
  try {
    const tickets = await getSupportTicketsForUser(req.user.id);
    res.json({ tickets });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load your support requests' });
  }
});

// GET /api/support/admin
router.get('/admin', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { status = 'all', type = 'all' } = req.query;
    const tickets = await getAllSupportTickets({ status: String(status), type: String(type) });
    res.json({ tickets });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load support tickets' });
  }
});

// PATCH /api/support/admin/:id
router.patch('/admin/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { status, adminNotes, priority } = req.body || {};
    const allowedStatuses = new Set(['open', 'investigating', 'resolved', 'dismissed']);
    const updates = { assigned_admin_id: req.user.id };
    if (status) {
      if (!allowedStatuses.has(status)) return res.status(400).json({ error: 'Invalid ticket status' });
      updates.status = status;
    }
    if (adminNotes !== undefined) {
      updates.admin_notes = String(adminNotes || '').slice(0, 2000);
    }
    if (priority && ['low', 'normal', 'high', 'urgent'].includes(priority)) {
      updates.priority = priority;
    }

    const updated = await updateSupportTicket(req.params.id, updates);
    if (!updated) return res.status(404).json({ error: 'Support ticket not found' });

    if (updated.submitter_user_id && status) {
      const notif = await createNotification({
        userId: updated.submitter_user_id,
        actorId: req.user.id,
        type: 'support_update',
        payload: {
          ticketId: updated.id,
          status: updated.status,
          text: `Your support request (${updated.category}) status changed to ${updated.status}`
        }
      });
      req.app.get('io')?.to(`user:${updated.submitter_user_id}`).emit('notification:new', {
        ...notif,
        actor_name: 'Support Team'
      });
    }

    res.json({ ok: true, ticket: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update support ticket' });
  }
});

module.exports = router;
