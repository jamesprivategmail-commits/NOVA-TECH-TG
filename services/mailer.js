const nodemailer = require('nodemailer');

const OFFICIAL_SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'mrdarkhexsupport@gmail.com';

function createTransporter() {
  const host = (process.env.SMTP_HOST || '').trim();
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;

  if (!host || !user || !pass) {
    return null;
  }

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass }
  });
}

function escapeHtmlServer(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSupportEmailContent(ticket) {
  const submitterDisplay = ticket.submitter_display_name || 'Guest / Unauthenticated User';
  const submitterNovaId = ticket.submitter_nova_id || 'N/A';
  const submitterEmail = ticket.contact_email || 'Not provided';
  const submittedAt = ticket.created_at || new Date().toISOString();

  const subject = `[DARK CHAT Support · ${ticket.type_label || ticket.category}] ${ticket.subject || 'New Submission'}`;

  const textLines = [
    'DARK CHAT — Support & Reporting Notification',
    '===========================================',
    `Ticket ID: ${ticket.id}`,
    `Submitted At: ${submittedAt}`,
    `Support Type: ${ticket.type_label || ticket.type || 'Support'}`,
    `Category: ${ticket.category || 'General'}`,
    `Priority: ${ticket.priority || 'normal'}`,
    '',
    'Submitter Details:',
    `- Username: ${submitterDisplay}`,
    `- DARK CHAT ID: ${submitterNovaId}`,
    `- Submitter User ID: ${ticket.submitter_user_id || 'N/A'}`,
    `- Registered / Contact Email: ${submitterEmail}`,
    ''
  ];

  if (ticket.reported_user_id || ticket.reported_username || ticket.reported_nova_id) {
    textLines.push('Reported User:');
    textLines.push(`- Username: ${ticket.reported_username || 'Unknown'}`);
    textLines.push(`- DARK CHAT ID: ${ticket.reported_nova_id || 'N/A'}`);
    textLines.push(`- User ID: ${ticket.reported_user_id || 'N/A'}`);
    textLines.push('');
  }

  if (ticket.reported_message_id) {
    textLines.push('Reported Message:');
    textLines.push(`- Message ID: ${ticket.reported_message_id}`);
    textLines.push(`- Conversation ID: ${ticket.reported_conversation_id || 'N/A'}`);
    if (ticket.reported_message_excerpt) {
      textLines.push(`- Excerpt: ${ticket.reported_message_excerpt}`);
    }
    textLines.push('');
  }

  textLines.push('Description / Details:');
  textLines.push(ticket.description || '(No description)');
  textLines.push('');

  if (Array.isArray(ticket.evidence) && ticket.evidence.length > 0) {
    textLines.push(`Attached Evidence / Screenshots (${ticket.evidence.length}):`);
    ticket.evidence.forEach((ev, idx) => {
      textLines.push(`- #${idx + 1}: ${ev.filename || 'screenshot'} (${ev.mimeType || 'image'})`);
    });
  }

  return {
    recipient: OFFICIAL_SUPPORT_EMAIL,
    submitterDisplay,
    submitterNovaId,
    submitterEmail,
    submittedAt,
    subject,
    text: textLines.join('\n')
  };
}

function buildSupportEmailDraft(ticket) {
  const content = buildSupportEmailContent(ticket);
  const urlBody = content.text.length > 1600
    ? content.text.slice(0, 1597) + '...'
    : content.text;
  const mailtoUrl = `mailto:${content.recipient}?subject=${encodeURIComponent(content.subject)}&body=${encodeURIComponent(urlBody)}`;
  const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(content.recipient)}&su=${encodeURIComponent(content.subject)}&body=${encodeURIComponent(urlBody)}`;
  return {
    to: content.recipient,
    subject: content.subject,
    body: content.text,
    mailtoUrl,
    gmailUrl
  };
}

async function sendSupportEmail(ticket, attachments = []) {
  const transporter = createTransporter();
  const {
    recipient,
    submitterDisplay,
    submitterNovaId,
    submitterEmail,
    submittedAt,
    subject,
    text
  } = buildSupportEmailContent(ticket);
  const from = (process.env.SMTP_FROM || process.env.SMTP_USER || 'no-reply@darkchat.local').trim();

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;padding:20px;background:#0f0f13;color:#f4f4f6;border-radius:12px;border:1px solid #26262f">
      <h2 style="margin:0 0 12px;color:#ff3b45">DARK CHAT Support &amp; Safety Report</h2>
      <p style="margin:0 0 14px;color:#b8b8c2;font-size:13px">Ticket ID: <strong>${escapeHtmlServer(ticket.id)}</strong> · Submitted: ${escapeHtmlServer(submittedAt)}</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:14px">
        <tr><td style="padding:6px 0;color:#999">Type</td><td style="padding:6px 0"><strong>${escapeHtmlServer(ticket.type_label || ticket.type)}</strong></td></tr>
        <tr><td style="padding:6px 0;color:#999">Category</td><td style="padding:6px 0">${escapeHtmlServer(ticket.category)}</td></tr>
        <tr><td style="padding:6px 0;color:#999">Submitter</td><td style="padding:6px 0">${escapeHtmlServer(submitterDisplay)} (${escapeHtmlServer(submitterNovaId)})</td></tr>
        <tr><td style="padding:6px 0;color:#999">Contact Email</td><td style="padding:6px 0">${escapeHtmlServer(submitterEmail)}</td></tr>
        ${ticket.reported_user_id ? `<tr><td style="padding:6px 0;color:#999">Reported User</td><td style="padding:6px 0">${escapeHtmlServer(ticket.reported_username || '')} (${escapeHtmlServer(ticket.reported_nova_id || ticket.reported_user_id)})</td></tr>` : ''}
        ${ticket.reported_message_id ? `<tr><td style="padding:6px 0;color:#999">Reported Message ID</td><td style="padding:6px 0"><code>${escapeHtmlServer(ticket.reported_message_id)}</code></td></tr>` : ''}
        ${ticket.reported_message_excerpt ? `<tr><td style="padding:6px 0;color:#999">Message Preview</td><td style="padding:6px 0">${escapeHtmlServer(ticket.reported_message_excerpt)}</td></tr>` : ''}
      </table>
      <div style="background:#18181f;padding:12px 14px;border-radius:8px;border:1px solid #2b2b36;margin-bottom:14px">
        <div style="font-size:11px;text-transform:uppercase;color:#999;margin-bottom:6px">Description</div>
        <div style="white-space:pre-wrap;font-size:13.5px;line-height:1.5">${escapeHtmlServer(ticket.description)}</div>
      </div>
      ${Array.isArray(ticket.evidence) && ticket.evidence.length ? `<div style="font-size:12.5px;color:#b8b8c2">Attached screenshots/evidence: ${ticket.evidence.length} file(s).</div>` : ''}
    </div>
  `;

  if (!transporter) {
    return {
      status: 'client_compose',
      recipient,
      sentAt: null,
      detail: 'Generated email draft for user to send directly from their Gmail or mail app.'
    };
  }

  try {
    const mailAttachments = (attachments || [])
      .filter((a) => a && a.buffer)
      .slice(0, 5)
      .map((a, idx) => ({
        filename: a.filename || `evidence-${idx + 1}.png`,
        content: a.buffer,
        contentType: a.mimeType || 'application/octet-stream'
      }));

    await transporter.sendMail({
      from,
      to: recipient,
      replyTo: ticket.contact_email || undefined,
      subject,
      text,
      html,
      attachments: mailAttachments
    });

    return {
      status: 'sent',
      recipient,
      sentAt: new Date().toISOString(),
      detail: null
    };
  } catch (err) {
    console.warn('Support email delivery error:', err.message);
    return {
      status: 'failed',
      recipient,
      sentAt: null,
      detail: 'Email transport failed; generated email draft for manual Gmail send.'
    };
  }
}

module.exports = {
  OFFICIAL_SUPPORT_EMAIL,
  buildSupportEmailDraft,
  sendSupportEmail
};
