// support.js - Complete Support, Help & Reporting System (Contact Support, Report User, Report Message, Report Bug, Account & Security)
import { api, ApiError, mediaSrc } from './api.js';
import { state } from './state.js';
import {
  $, icon, escapeHtml, timeAgo, toast, openSheet, closeSheet, setBusy, fileToDataUrl
} from './ui.js';

const CONFIRMATION_TEXT = 'Your report was saved and your email message is ready. Open your Gmail or Email app to send it.';
const SUPPORT_EMAIL = 'mrdarkhexsupport@gmail.com';

const STATUS_BADGE = {
  open: { label: 'Open', cls: 'status-open' },
  investigating: { label: 'Investigating', cls: 'status-investigating' },
  resolved: { label: 'Resolved', cls: 'status-resolved' },
  dismissed: { label: 'Dismissed', cls: 'status-dismissed' }
};

function buildFallbackEmailDraft(ticket) {
  const to = SUPPORT_EMAIL;
  const subject = `[DARK CHAT Support · ${ticket?.type_label || ticket?.category || 'Support'}] ${ticket?.subject || 'New Submission'}`;
  const body = [
    'DARK CHAT — Support & Reporting Notification',
    '===========================================',
    `Ticket ID: ${ticket?.id || 'N/A'}`,
    `Type: ${ticket?.type_label || ticket?.type || 'Support'}`,
    `Category: ${ticket?.category || 'General'}`,
    `DARK CHAT ID: ${ticket?.submitter_nova_id || state.me?.novaId || 'N/A'}`,
    `Contact Email: ${ticket?.contact_email || state.me?.email || 'Not provided'}`,
    '',
    'Description / Details:',
    ticket?.description || ''
  ].join('\n');
  const urlBody = body.length > 1600 ? body.slice(0, 1597) + '...' : body;
  return {
    to,
    subject,
    body,
    mailtoUrl: `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(urlBody)}`,
    gmailUrl: `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(urlBody)}`
  };
}

function showSupportConfirmation(payload = {}) {
  const opts = typeof payload === 'string' ? { message: payload } : (payload || {});
  const message = opts.message || CONFIRMATION_TEXT;
  const ticket = opts.ticket || null;
  const draft = opts.emailDraft || buildFallbackEmailDraft(ticket);
  const needsClientSend = opts.requiresClientEmail !== false;
  const evidenceCount = Array.isArray(ticket?.evidence) ? ticket.evidence.length : 0;

  toast(needsClientSend ? 'Support message generated — tap Open Gmail / Email App to send' : message, 'success');
  openSheet({
    title: needsClientSend ? 'Send via Your Gmail / Email App' : 'Report Submitted',
    body: `<div class="sheet-pad stack" style="gap:12px">
      <div class="support-intro-card" style="display:flex;gap:10px;align-items:flex-start">
        <div style="width:36px;height:36px;flex:0 0 36px;border-radius:50%;background:rgba(48,209,88,0.16);color:#30d158;display:grid;place-items:center">
          ${icon(needsClientSend ? 'send' : 'check-check')}
        </div>
        <div class="stack" style="gap:3px">
          <b style="color:var(--text)">${escapeHtml(needsClientSend ? 'Ready to send to Support' : 'Sent & logged')}</b>
          <span style="font-size:12.5px;line-height:1.45">${escapeHtml(message)}</span>
        </div>
      </div>
      <div class="support-ticket-card" style="gap:8px">
        <div class="row" style="justify-content:space-between;align-items:center;gap:8px">
          <span class="field-label" style="margin:0">Generated Email Message</span>
          <button type="button" class="btn btn-ghost btn-sm" id="sup-copy-email">${icon('copy')} Copy Message</button>
        </div>
        <div style="font-size:12px;color:var(--muted)"><b>To:</b> ${escapeHtml(draft.to)}</div>
        <div style="font-size:12px;color:var(--muted);word-break:break-word"><b>Subject:</b> ${escapeHtml(draft.subject)}</div>
        <textarea class="textarea" id="sup-generated-body" rows="7" readonly style="font-size:12px;line-height:1.45">${escapeHtml(draft.body)}</textarea>
        ${evidenceCount > 0 ? `<div style="font-size:11.5px;color:var(--muted)">Note: ${evidenceCount} screenshot(s) were saved to ticket #${escapeHtml(ticket.id)}. Attach them in your Gmail compose window if needed.</div>` : ''}
      </div>
      <div class="stack" style="gap:8px">
        <a class="btn btn-primary btn-block" id="sup-open-mailto" href="${escapeHtml(draft.mailtoUrl)}" style="text-decoration:none">${icon('send')} Open Gmail / Email App</a>
        <div class="row" style="gap:8px">
          <a class="btn btn-ghost grow" id="sup-open-gmail-web" href="${escapeHtml(draft.gmailUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">Open Gmail Web</a>
          <button type="button" class="btn btn-ghost grow" id="sup-copy-to">Copy Support Email</button>
        </div>
      </div>
    </div>`,
    footer: `<div class="sheet-pad"><button type="button" class="btn btn-ghost btn-block" id="support-ok-close">Done</button></div>`,
    onMount(sheet) {
      sheet.querySelector('#support-ok-close')?.addEventListener('click', closeSheet);
      sheet.querySelector('#sup-copy-email')?.addEventListener('click', async () => {
        const fullText = `To: ${draft.to}\nSubject: ${draft.subject}\n\n${draft.body}`;
        try {
          await navigator.clipboard.writeText(fullText);
          toast('Generated support message copied', 'success');
        } catch {
          const box = sheet.querySelector('#sup-generated-body');
          box?.focus();
          box?.select();
          toast('Select and copy the message text above');
        }
      });
      sheet.querySelector('#sup-copy-to')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(draft.to);
          toast(`Copied ${draft.to}`, 'success');
        } catch {
          toast(draft.to);
        }
      });
    }
  });
}

export function openSupportHub({ defaultTab = 'contact_support', guestMode = false, prefillAccountId = '' } = {}) {
  const isSignedIn = Boolean(state.token && state.me && !guestMode);
  let activeTab = defaultTab || (isSignedIn ? 'contact_support' : 'account_security');
  let screenshots = []; // [{ data, mime, name }]

  openSheet({
    title: 'Help & Support',
    body: `
      <div class="tabs req-subtabs" id="support-hub-tabs" style="flex-wrap:wrap">
        <button type="button" data-sup-tab="contact_support">Contact</button>
        <button type="button" data-sup-tab="report_bug">Report Bug</button>
        <button type="button" data-sup-tab="account_security">Security</button>
        ${isSignedIn ? '<button type="button" data-sup-tab="mine">My Reports</button>' : ''}
      </div>
      <div class="sheet-pad stack" id="support-hub-body" style="gap:12px"></div>
    `,
    onMount(sheet) {
      const tabsEl = sheet.querySelector('#support-hub-tabs');
      const bodyEl = sheet.querySelector('#support-hub-body');

      const syncTabButtons = () => {
        tabsEl?.querySelectorAll('[data-sup-tab]').forEach((b) => {
          b.classList.toggle('active', b.dataset.supTab === activeTab);
        });
      };

      const renderForm = () => {
        syncTabButtons();
        if (activeTab === 'mine') {
          renderMyTickets(bodyEl);
          return;
        }

        const categoryOptions = activeTab === 'report_bug'
          ? ['UI / Display Bug', 'Messaging / Media Failure', 'Voice / Video Call Issue', 'Crash / Freeze', 'Performance / Sync Issue', 'Other Technical Bug']
          : activeTab === 'account_security'
            ? ['Hacked Account', 'Suspicious Activity', 'Login / Password Issue', 'Two-Step Verification Issue', 'Account Ban Appeal', 'Unauthorized Access']
            : ['Technical Issue', 'Complaint', 'Question / General Enquiry', 'Privacy Concern', 'Feature Feedback'];

        const titleText = activeTab === 'report_bug'
          ? 'Report a Bug'
          : activeTab === 'account_security'
            ? 'Account & Security Support'
            : 'Contact Support';

        const descHint = activeTab === 'report_bug'
          ? 'Describe the bug, steps to reproduce, and what happened...'
          : activeTab === 'account_security'
            ? 'Describe the security issue, login problem, or suspicious activity...'
            : 'Tell us how our support team can help you...';

        bodyEl.innerHTML = `
          <div id="support-form-error" class="alert alert-error hidden"></div>
          <div class="support-intro-card">
            <b>${escapeHtml(titleText)}</b>
            <small>Generates a ready-to-send message for <b>${escapeHtml(SUPPORT_EMAIL)}</b> so you can send it straight from your Gmail or email app.</small>
          </div>
          ${!isSignedIn || activeTab === 'account_security' ? `
            <label class="field">
              <span class="field-label">DARK CHAT ID ${isSignedIn ? '(Pre-filled)' : '(if applicable)'}</span>
              <input class="input" id="sup-account-id" value="${escapeHtml(prefillAccountId || state.me?.novaId || '')}" placeholder="e.g. DC-XXXX-XXXX" autocomplete="off">
            </label>
          ` : ''}
          <label class="field">
            <span class="field-label">Contact Email (optional — for reply)</span>
            <input class="input" type="email" id="sup-contact-email" value="${escapeHtml(state.me?.email || '')}" placeholder="you@example.com" autocomplete="email">
          </label>
          <label class="field">
            <span class="field-label">Category</span>
            <select class="input" id="sup-category">
              ${categoryOptions.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
            </select>
          </label>
          <label class="field">
            <span class="field-label">Subject (optional)</span>
            <input class="input" id="sup-subject" maxlength="140" placeholder="Brief summary">
          </label>
          <label class="field">
            <span class="field-label">Description</span>
            <textarea class="textarea" id="sup-description" rows="4" maxlength="4000" placeholder="${escapeHtml(descHint)}" required></textarea>
          </label>
          ${activeTab === 'report_bug' || activeTab === 'account_security' ? `
            <div class="stack" style="gap:8px">
              <div class="row" style="justify-content:space-between;align-items:center">
                <span class="field-label">Screenshots / Evidence (up to 4)</span>
                <button type="button" class="btn btn-ghost btn-sm" id="sup-add-shot-btn">${icon('image')} Attach Screenshot</button>
              </div>
              <input type="file" id="sup-shot-input" accept="image/*" multiple class="hidden">
              <div id="sup-shots-preview" class="support-shots-grid"></div>
            </div>
          ` : ''}
          <button type="button" class="btn btn-primary btn-block" id="sup-submit-btn">${icon('send')} Generate Support Email</button>
        `;

        const shotInput = bodyEl.querySelector('#sup-shot-input');
        const shotsPreview = bodyEl.querySelector('#sup-shots-preview');
        const renderShots = () => {
          if (!shotsPreview) return;
          if (!screenshots.length) {
            shotsPreview.innerHTML = '';
            return;
          }
          shotsPreview.innerHTML = screenshots.map((s, idx) => `
            <div class="support-shot-item">
              <img src="${escapeHtml(s.data)}" alt="${escapeHtml(s.name)}">
              <button type="button" class="support-shot-remove" data-rm-shot="${idx}" aria-label="Remove screenshot">${icon('x')}</button>
            </div>
          `).join('');
          shotsPreview.querySelectorAll('[data-rm-shot]').forEach((btn) => {
            btn.addEventListener('click', () => {
              screenshots.splice(Number(btn.dataset.rmShot), 1);
              renderShots();
            });
          });
        };
        renderShots();

        bodyEl.querySelector('#sup-add-shot-btn')?.addEventListener('click', () => shotInput?.click());
        shotInput?.addEventListener('change', async (e) => {
          const files = Array.from(e.target.files || []);
          for (const file of files) {
            if (screenshots.length >= 4) {
              toast('Maximum 4 screenshots per report');
              break;
            }
            if (!file.type.startsWith('image/')) continue;
            if (file.size > 6 * 1024 * 1024) {
              toast(`${file.name} exceeds 6MB limit`);
              continue;
            }
            const data = await fileToDataUrl(file);
            screenshots.push({ data, mime: file.type, name: file.name });
          }
          shotInput.value = '';
          renderShots();
        });

        bodyEl.querySelector('#sup-submit-btn')?.addEventListener('click', async (e) => {
          const errBox = bodyEl.querySelector('#support-form-error');
          errBox.classList.add('hidden');
          const description = bodyEl.querySelector('#sup-description')?.value.trim() || '';
          const category = bodyEl.querySelector('#sup-category')?.value || 'General Enquiry';
          const subject = bodyEl.querySelector('#sup-subject')?.value.trim() || '';
          const contactEmail = bodyEl.querySelector('#sup-contact-email')?.value.trim() || '';
          const accountNovaId = bodyEl.querySelector('#sup-account-id')?.value.trim() || '';

          if (description.length < 5) {
            errBox.textContent = 'Please enter at least 5 characters describing the issue.';
            errBox.classList.remove('hidden');
            return;
          }

          const btn = e.currentTarget;
          setBusy(btn, true, 'Submitting...');
          try {
            const res = await api.submitSupport({
              type: activeTab,
              category,
              subject,
              description,
              contactEmail,
              accountNovaId,
              evidence: screenshots
            });
            closeSheet();
            showSupportConfirmation(res);
          } catch (err) {
            errBox.textContent = err instanceof ApiError ? err.message : 'Could not submit report. Please try again.';
            errBox.classList.remove('hidden');
            setBusy(btn, false);
          }
        });
      };

      tabsEl?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-sup-tab]');
        if (!btn) return;
        activeTab = btn.dataset.supTab;
        screenshots = [];
        renderForm();
      });

      renderForm();
    }
  });
}

async function renderMyTickets(container) {
  container.innerHTML = `<div class="muted" style="text-align:center;padding:24px">Loading your support requests...</div>`;
  try {
    const res = await api.mySupportTickets();
    const tickets = res.tickets || [];
    if (!tickets.length) {
      container.innerHTML = `<div class="empty">
        <div class="empty-icon">${icon('help')}</div>
        <div class="title">No reports submitted</div>
        <div class="subtitle">Your complaints, bug reports, and security inquiries will appear here.</div>
      </div>`;
      return;
    }
    container.innerHTML = tickets.map((t) => {
      const badge = STATUS_BADGE[t.status] || STATUS_BADGE.open;
      return `<div class="support-ticket-card">
        <div class="support-ticket-top">
          <b>${escapeHtml(t.category || t.type)}</b>
          <span class="support-status-pill ${badge.cls}">${escapeHtml(badge.label)}</span>
        </div>
        ${t.subject ? `<div class="support-ticket-subj">${escapeHtml(t.subject)}</div>` : ''}
        <div class="support-ticket-desc">${escapeHtml(t.description)}</div>
        ${t.admin_notes ? `<div class="support-admin-note"><b>Support update:</b> ${escapeHtml(t.admin_notes)}</div>` : ''}
        <div class="support-ticket-meta">
          <span>#${escapeHtml(t.id)}</span>
          <span>${escapeHtml(timeAgo(t.created_at))}</span>
        </div>
      </div>`;
    }).join('');
  } catch (err) {
    container.innerHTML = `<div class="alert alert-error">${escapeHtml(err.message || 'Could not load reports')}</div>`;
  }
}

export function openReportUserSheet(targetUser) {
  if (!targetUser) return;
  const displayName = targetUser.displayName || targetUser.display_name || 'this user';
  const targetId = targetUser.id;
  const targetNovaId = targetUser.novaId || targetUser.nova_id || '';
  let evidence = [];

  openSheet({
    title: `Report ${escapeHtml(displayName)}`,
    body: `
      <div class="sheet-pad stack" style="gap:12px">
        <div id="rep-user-err" class="alert alert-error hidden"></div>
        <div class="support-intro-card">
          <b>Reporting ${escapeHtml(displayName)} ${targetNovaId ? `(${escapeHtml(targetNovaId)})` : ''}</b>
          <small>Generates a formatted report email for ${escapeHtml(SUPPORT_EMAIL)} to send from your Gmail or email app.</small>
        </div>
        <label class="field">
          <span class="field-label">Reason</span>
          <select class="input" id="rep-user-reason">
            <option value="Harassment or Bullying">Harassment or Bullying</option>
            <option value="Scam or Fraud">Scam or Fraud</option>
            <option value="Spam or Unwanted Solicitation">Spam or Unwanted Solicitation</option>
            <option value="Impersonation">Impersonation</option>
            <option value="Inappropriate or Harmful Behavior">Inappropriate or Harmful Behavior</option>
            <option value="Threats or Hate Speech">Threats or Hate Speech</option>
            <option value="Other Violation">Other Violation</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">Additional Details</span>
          <textarea class="textarea" id="rep-user-desc" rows="4" maxlength="4000" placeholder="Explain what happened so our moderation team can investigate..."></textarea>
        </label>
        <div class="stack" style="gap:8px">
          <div class="row" style="justify-content:space-between;align-items:center">
            <span class="field-label">Evidence Screenshots (optional)</span>
            <button type="button" class="btn btn-ghost btn-sm" id="rep-user-add-shot">${icon('image')} Attach</button>
          </div>
          <input type="file" id="rep-user-shot-input" accept="image/*" multiple class="hidden">
          <div id="rep-user-shots" class="support-shots-grid"></div>
        </div>
      </div>
    `,
    footer: `
      <div class="sheet-pad row" style="gap:10px">
        <button type="button" class="btn btn-ghost grow" id="rep-user-cancel">Cancel</button>
        <button type="button" class="btn btn-danger grow" id="rep-user-submit">${icon('flag')} Submit Report</button>
      </div>
    `,
    onMount(sheet) {
      const shotInput = sheet.querySelector('#rep-user-shot-input');
      const shotsWrap = sheet.querySelector('#rep-user-shots');
      const renderShots = () => {
        if (!shotsWrap) return;
        shotsWrap.innerHTML = evidence.map((s, idx) => `
          <div class="support-shot-item">
            <img src="${escapeHtml(s.data)}" alt="">
            <button type="button" class="support-shot-remove" data-rm="${idx}">${icon('x')}</button>
          </div>
        `).join('');
        shotsWrap.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => {
          evidence.splice(Number(b.dataset.rm), 1);
          renderShots();
        }));
      };
      sheet.querySelector('#rep-user-add-shot')?.addEventListener('click', () => shotInput?.click());
      shotInput?.addEventListener('change', async (e) => {
        for (const f of Array.from(e.target.files || [])) {
          if (evidence.length >= 4) break;
          if (!f.type.startsWith('image/') || f.size > 6 * 1024 * 1024) continue;
          const data = await fileToDataUrl(f);
          evidence.push({ data, mime: f.type, name: f.name });
        }
        shotInput.value = '';
        renderShots();
      });
      sheet.querySelector('#rep-user-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#rep-user-submit')?.addEventListener('click', async (e) => {
        const errBox = sheet.querySelector('#rep-user-err');
        errBox.classList.add('hidden');
        const reason = sheet.querySelector('#rep-user-reason')?.value || 'Harassment or Bullying';
        const desc = sheet.querySelector('#rep-user-desc')?.value.trim() || '';
        if (desc.length < 5) {
          errBox.textContent = 'Please provide a brief description (at least 5 characters).';
          errBox.classList.remove('hidden');
          return;
        }
        const btn = e.currentTarget;
        setBusy(btn, true, 'Submitting...');
        try {
          const res = await api.submitSupport({
            type: 'report_user',
            category: reason,
            subject: `User Report: ${displayName}`,
            description: desc,
            reportedUserId: targetId,
            reportedNovaId: targetNovaId,
            contactEmail: state.me?.email || '',
            evidence
          });
          closeSheet();
          showSupportConfirmation(res);
        } catch (err) {
          errBox.textContent = err.message || 'Could not submit user report';
          errBox.classList.remove('hidden');
          setBusy(btn, false);
        }
      });
    }
  });
}

export function openReportMessageSheet(msg, conv) {
  if (!msg || !conv) return;
  const senderName = msg.display_name || 'User';
  const preview = msg.view_once
    ? '[View Once message]'
    : (msg.content || msg.file_name || msg.media_type || 'Message attachment');

  openSheet({
    title: 'Report Message',
    body: `
      <div class="sheet-pad stack" style="gap:12px">
        <div id="rep-msg-err" class="alert alert-error hidden"></div>
        <div class="support-intro-card">
          <b>Message from ${escapeHtml(senderName)}</b>
          <small class="truncate" style="display:block;max-width:100%">"${escapeHtml(String(preview).slice(0, 140))}"</small>
          <small>Message ID: ${escapeHtml(msg.id)}</small>
        </div>
        <label class="field">
          <span class="field-label">Reason</span>
          <select class="input" id="rep-msg-reason">
            <option value="Harassment or Abuse">Harassment or Abuse</option>
            <option value="Scam or Phishing">Scam or Phishing</option>
            <option value="Spam">Spam</option>
            <option value="Malicious File or Link">Malicious File or Link</option>
            <option value="Impersonation">Impersonation</option>
            <option value="Inappropriate Content">Inappropriate Content</option>
            <option value="Other Violation">Other Violation</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">Description</span>
          <textarea class="textarea" id="rep-msg-desc" rows="4" maxlength="4000" placeholder="Explain why you are reporting this message..."></textarea>
        </label>
      </div>
    `,
    footer: `
      <div class="sheet-pad row" style="gap:10px">
        <button type="button" class="btn btn-ghost grow" id="rep-msg-cancel">Cancel</button>
        <button type="button" class="btn btn-danger grow" id="rep-msg-submit">${icon('flag')} Report Message</button>
      </div>
    `,
    onMount(sheet) {
      sheet.querySelector('#rep-msg-cancel')?.addEventListener('click', closeSheet);
      sheet.querySelector('#rep-msg-submit')?.addEventListener('click', async (e) => {
        const errBox = sheet.querySelector('#rep-msg-err');
        errBox.classList.add('hidden');
        const reason = sheet.querySelector('#rep-msg-reason')?.value || 'Inappropriate Content';
        const desc = sheet.querySelector('#rep-msg-desc')?.value.trim() || '';
        if (desc.length < 5) {
          errBox.textContent = 'Please describe the problem (at least 5 characters).';
          errBox.classList.remove('hidden');
          return;
        }
        const btn = e.currentTarget;
        setBusy(btn, true, 'Submitting...');
        try {
          const res = await api.submitSupport({
            type: 'report_message',
            category: reason,
            subject: `Reported Message #${msg.id}`,
            description: desc,
            reportedUserId: msg.sender_id || null,
            reportedMessageId: msg.id,
            reportedConversationId: conv.id,
            contactEmail: state.me?.email || ''
          });
          closeSheet();
          showSupportConfirmation(res);
        } catch (err) {
          errBox.textContent = err.message || 'Could not submit message report';
          errBox.classList.remove('hidden');
          setBusy(btn, false);
        }
      });
    }
  });
}

export function supportTicketMediaUrl(url) {
  return mediaSrc(url);
}
