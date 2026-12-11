// admin.js - admin panel: account state, channel verification, and Support & Reports Management
import { api, mediaSrc } from './api.js';
import { state } from './state.js';
import {
  $, avatar, icon, escapeHtml, emptyState, errorState, skeletonList, toast, timeAgo,
  openSheet, confirmSheet, promptSheet, verifyBadge
} from './ui.js';

let seq = 0;

export function initAdmin() {
  const btn = $('#admin-btn');
  btn?.addEventListener('click', openAdminPanel);
}

export function openAdminPanel(defaultTab = 'users') {
  let activeTab = defaultTab || 'users';
  let supportStatusFilter = 'all';

  openSheet({
    title: 'Admin panel',
    body: `
      <div class="tabs req-subtabs" id="admin-tabs">
        <button type="button" data-adm-tab="users" class="${activeTab === 'users' ? 'active' : ''}">Users</button>
        <button type="button" data-adm-tab="channels" class="${activeTab === 'channels' ? 'active' : ''}">Channels</button>
        <button type="button" data-adm-tab="support" class="${activeTab === 'support' ? 'active' : ''}">Support &amp; Reports</button>
      </div>
      <div class="sheet-pad">
        <div id="admin-error" class="alert alert-error hidden"></div>
        <label class="field">
          <input class="input" id="admin-search" placeholder="Search users, channels, or support tickets..." autocomplete="off">
        </label>
        <div class="chips hidden" id="admin-support-filters" style="padding:8px 0 0">
          <button type="button" class="chip active" data-sup-st="all">All</button>
          <button type="button" class="chip" data-sup-st="open">Open</button>
          <button type="button" class="chip" data-sup-st="investigating">Investigating</button>
          <button type="button" class="chip" data-sup-st="resolved">Resolved</button>
          <button type="button" class="chip" data-sup-st="dismissed">Dismissed</button>
        </div>
      </div>
      <div class="sheet-body" id="admin-users"></div>
      <div class="sheet-body hidden" id="admin-channels"></div>
      <div class="sheet-body hidden" id="admin-support"></div>`,
    onMount(sheet) {
      const searchEl = sheet.querySelector('#admin-search');
      const supFilters = sheet.querySelector('#admin-support-filters');
      const panes = {
        users: sheet.querySelector('#admin-users'),
        channels: sheet.querySelector('#admin-channels'),
        support: sheet.querySelector('#admin-support')
      };

      const refreshCurrent = () => {
        const q = searchEl?.value.trim() || '';
        if (activeTab === 'users') loadAdminUsers(q);
        else if (activeTab === 'channels') loadAdminChannels(q);
        else loadAdminSupport(supportStatusFilter, q);
      };

      const switchTab = (tab) => {
        activeTab = tab;
        sheet.querySelectorAll('[data-adm-tab]').forEach((b) => b.classList.toggle('active', b.dataset.admTab === tab));
        Object.entries(panes).forEach(([k, el]) => el?.classList.toggle('hidden', k !== tab));
        supFilters?.classList.toggle('hidden', tab !== 'support');
        refreshCurrent();
      };

      sheet.querySelector('#admin-tabs')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-adm-tab]');
        if (btn) switchTab(btn.dataset.admTab);
      });

      supFilters?.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-sup-st]');
        if (!chip) return;
        supportStatusFilter = chip.dataset.supSt;
        supFilters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
        loadAdminSupport(supportStatusFilter, searchEl?.value.trim() || '');
      });

      let t;
      searchEl?.addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(refreshCurrent, 280);
      });

      switchTab(activeTab);
    }
  });
}

async function loadAdminUsers(search) {
  const list = $('#admin-users');
  const err = $('#admin-error');
  if (!list) return;
  const local = ++seq;
  list.innerHTML = skeletonList(6);
  err?.classList.add('hidden');
  try {
    const res = await api.adminUsers(search);
    if (local !== seq) return;
    const seen = new Set();
    const users = (res.users || []).filter((u) => {
      if (!u || seen.has(u.id)) return false;
      seen.add(u.id);
      return true;
    });
    if (!users.length) {
      list.innerHTML = emptyState({ iconName: 'users', title: 'No users found', subtitle: search ? 'Try another search.' : '' });
      return;
    }
    list.innerHTML = users.map(adminRow).join('');
    list.querySelectorAll('[data-ban]').forEach((b) => b.addEventListener('click', () => banUser(b.dataset.ban, search)));
    list.querySelectorAll('[data-unban]').forEach((b) => b.addEventListener('click', () => run(() => api.adminUnban(b.dataset.unban), 'User unbanned', search)));
    list.querySelectorAll('[data-verify]').forEach((b) => b.addEventListener('click', () => run(() => api.adminVerify(b.dataset.verify), 'User verified', search)));
    list.querySelectorAll('[data-unverify]').forEach((b) => b.addEventListener('click', () => run(() => api.adminUnverify(b.dataset.unverify), 'Verification removed', search)));
    list.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', () => deleteUser(b.dataset.delete, search)));
  } catch (error) {
    if (local !== seq) return;
    if (err) { err.textContent = error.message || 'Could not load users'; err.classList.remove('hidden'); }
    list.innerHTML = errorState({ title: 'Could not load users', subtitle: error.message, retryId: 'retry-admin' });
    $('#retry-admin')?.addEventListener('click', () => loadAdminUsers(search));
  }
}

async function loadAdminChannels(search) {
  const list = $('#admin-channels');
  if (!list) return;
  list.innerHTML = skeletonList(3);
  try {
    const res = await api.adminChannels(search);
    const channels = res.channels || [];
    if (!channels.length) { list.innerHTML = '<div class="sheet-pad muted">No channels found.</div>'; return; }
    list.innerHTML = channels.map(channelRow).join('');
    list.querySelectorAll('[data-channel-verify]').forEach((button) => button.addEventListener('click', () => runChannel(() => api.adminVerifyChannel(button.dataset.channelVerify), 'Channel verified', search)));
    list.querySelectorAll('[data-channel-unverify]').forEach((button) => button.addEventListener('click', () => runChannel(() => api.adminUnverifyChannel(button.dataset.channelUnverify), 'Channel verification removed', search)));
  } catch (error) { list.innerHTML = `<div class="sheet-pad alert alert-error">${escapeHtml(error.message || 'Could not load channels')}</div>`; }
}

async function loadAdminSupport(status = 'all', search = '') {
  const list = $('#admin-support');
  if (!list) return;
  list.innerHTML = skeletonList(4);
  try {
    const res = await api.adminSupportTickets(status, search);
    const tickets = res.tickets || [];
    if (!tickets.length) {
      list.innerHTML = emptyState({
        iconName: 'help',
        title: 'No support tickets',
        subtitle: status !== 'all' ? `No ${status} tickets match this filter.` : 'Submitted reports and support requests appear here.'
      });
      return;
    }
    list.innerHTML = tickets.map((t) => {
      const evidenceHtml = Array.isArray(t.evidence_urls) && t.evidence_urls.length
        ? `<div class="support-shots-grid" style="margin-top:6px">${t.evidence_urls.map((ev) => {
            const url = mediaSrc(ev.url || ev);
            return `<button type="button" class="support-shot-item" data-view-shot="${escapeHtml(url)}" title="Inspect evidence"><img src="${escapeHtml(url)}" alt="Evidence"></button>`;
          }).join('')}</div>`
        : '';
      return `<div class="support-ticket-card admin-ticket" data-ticket-id="${escapeHtml(t.id)}">
        <div class="support-ticket-top">
          <b>${escapeHtml(t.category || t.type)}</b>
          <span class="support-status-pill status-${escapeHtml(t.status)}">${escapeHtml(t.status)}</span>
        </div>
        <div class="support-ticket-meta" style="margin-top:4px">
          <span>From: <b>${escapeHtml(t.submitter_name || 'Guest')}</b> (${escapeHtml(t.submitter_nova_id || 'N/A')})</span>
          <span>${escapeHtml(timeAgo(t.created_at))}</span>
        </div>
        ${t.submitter_email ? `<div class="muted" style="font-size:12px">Email: ${escapeHtml(t.submitter_email)}</div>` : ''}
        ${t.reported_name || t.reported_nova_id ? `<div class="muted" style="font-size:12px">Reported User: ${escapeHtml(t.reported_name || '')} (${escapeHtml(t.reported_nova_id || t.reported_user_id || '')})</div>` : ''}
        ${t.reported_message_id ? `<div class="muted" style="font-size:12px">Message ID: ${escapeHtml(t.reported_message_id)}${t.reported_message_preview ? ` · "${escapeHtml(t.reported_message_preview)}"` : ''}</div>` : ''}
        <div class="support-ticket-desc">${escapeHtml(t.description)}</div>
        ${evidenceHtml}
        ${t.admin_notes ? `<div class="support-admin-note"><b>Admin Notes:</b> ${escapeHtml(t.admin_notes)}</div>` : ''}
        <div class="row" style="gap:8px;margin-top:8px;flex-wrap:wrap">
          <select class="input" data-ticket-status="${escapeHtml(t.id)}" style="min-height:36px;flex:1;min-width:140px">
            ${['open', 'investigating', 'resolved', 'dismissed'].map((s) => `<option value="${s}" ${t.status === s ? 'selected' : ''}>Status: ${s}</option>`).join('')}
          </select>
          <button type="button" class="btn btn-ghost btn-sm" data-ticket-note="${escapeHtml(t.id)}">${icon('edit')} Note</button>
        </div>
      </div>`;
    }).join('');

    list.querySelectorAll('[data-view-shot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const viewer = $('#viewer');
        if (!viewer) return;
        viewer.hidden = false;
        viewer.innerHTML = `<div class="viewer-stage"><img src="${escapeHtml(btn.dataset.viewShot)}" alt="Evidence"></div>
          <div class="viewer-foot"><button class="btn btn-ghost btn-block" id="adm-shot-close">Close</button></div>`;
        viewer.querySelector('#adm-shot-close')?.addEventListener('click', () => { viewer.hidden = true; viewer.innerHTML = ''; });
      });
    });

    list.querySelectorAll('[data-ticket-status]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const id = sel.dataset.ticketStatus;
        try {
          await api.adminUpdateSupportTicket(id, { status: sel.value });
          toast('Ticket status updated', 'success');
          loadAdminSupport(status, search);
        } catch (err) {
          toast(err.message || 'Could not update status');
        }
      });
    });

    list.querySelectorAll('[data-ticket-note]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.ticketNote;
        const ticket = tickets.find((x) => String(x.id) === String(id));
        const note = await promptSheet({
          title: 'Admin Investigation Note',
          label: 'Notes (visible to user on resolution)',
          value: ticket?.admin_notes || '',
          confirmText: 'Save Note',
          multiline: true
        });
        if (note === null) return;
        try {
          await api.adminUpdateSupportTicket(id, { adminNotes: note });
          toast('Admin note saved', 'success');
          openAdminPanel('support');
        } catch (err) {
          toast(err.message || 'Could not save note');
        }
      });
    });
  } catch (err) {
    list.innerHTML = `<div class="sheet-pad alert alert-error">${escapeHtml(err.message || 'Could not load support tickets')}</div>`;
  }
}

function channelRow(channel) {
  return `<div class="discover-card">
    <span class="avatar-wrap">${avatar({ displayName: channel.name, avatarUrl: channel.avatarUrl }, { size: 'sm' })}</span>
    <div class="discover-info"><div class="discover-name truncate">${escapeHtml(channel.name || 'Channel')} ${channel.isVerified ? verifyBadge(true) : ''}</div><div class="discover-handle truncate">${escapeHtml(channel.inviteCode || '')}</div></div>
    ${channel.isVerified ? `<button class="btn btn-ghost btn-sm" data-channel-unverify="${escapeHtml(channel.id)}">Unverify</button>` : `<button class="btn btn-ghost btn-sm" data-channel-verify="${escapeHtml(channel.id)}">Verify</button>`}
  </div>`;
}

async function runChannel(action, successMessage, search) {
  try { await action(); toast(successMessage, 'success'); await loadAdminChannels(search); }
  catch (err) { toast(err.message || 'Action failed'); }
}

function adminRow(u) {
  const isMe = String(u.id) === String(state.me?.id);
  const banned = u.isBanned === true;
  return `<div class="discover-card">
    <span class="avatar-wrap">${avatar({ displayName: u.displayName, avatarUrl: u.avatarUrl, avatarColor: u.avatarColor }, { size: 'sm' })}</span>
    <div class="discover-info">
      <div class="discover-name truncate">
        ${escapeHtml(u.displayName || 'User')} ${verifyBadge(u.isVerified)}
        <span class="pill ${banned ? '' : 'channel'}" style="${banned ? 'color:var(--danger);border:1px solid rgba(255,69,58,.3)' : ''}">${banned ? 'BANNED' : 'ACTIVE'}</span>
        ${isMe ? '<span class="pill">You</span>' : ''}
      </div>
      <div class="discover-handle truncate">${escapeHtml(u.novaId || '')}</div>
      ${banned && u.banReason ? `<div class="discover-bio truncate">Reason: ${escapeHtml(u.banReason)}</div>` : ''}
    </div>
    <div class="row" style="gap:6px">
      ${banned
        ? `<button class="btn btn-ghost btn-sm" data-unban="${escapeHtml(u.id)}">Unban</button>`
        : `<button class="btn btn-danger btn-sm" data-ban="${escapeHtml(u.id)}">Ban</button>`}
      ${u.isVerified
        ? `<button class="btn btn-ghost btn-sm" data-unverify="${escapeHtml(u.id)}">Unverify</button>`
        : `<button class="btn btn-ghost btn-sm" data-verify="${escapeHtml(u.id)}">Verify</button>`}
      <button class="icon-btn" data-delete="${escapeHtml(u.id)}" aria-label="Delete user" ${isMe ? 'disabled' : ''}>${icon('trash')}</button>
    </div>
  </div>`;
}

async function run(action, successMessage, search) {
  try {
    await action();
    toast(successMessage, 'success');
    loadAdminUsers(search);
  } catch (err) {
    toast(err.message || 'Action failed');
  }
}

async function banUser(id, search) {
  const reason = await promptSheet({ title: 'Ban user', label: 'Reason (optional)', placeholder: 'Terms violation', confirmText: 'Ban' });
  if (reason === null) return;
  await run(() => api.adminBan(id, reason || null), 'User banned', search);
}

async function deleteUser(id, search) {
  const ok = await confirmSheet({ title: 'Delete user', message: 'Permanently delete this account? This cannot be undone.', confirmText: 'Delete', danger: true });
  if (!ok) return;
  await run(() => api.adminDelete(id), 'User deleted', search);
}
