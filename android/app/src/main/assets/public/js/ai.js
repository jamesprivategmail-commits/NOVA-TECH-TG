// ai.js - Integrated AI Assistant, model switcher, streaming chat, file analysis, and sandboxed workspace UI
import { api, mediaSrc } from './api.js';
import { state, emit } from './state.js';
import { $, escapeHtml, icon, toast, formatTime, timeAgo, openSheet, closeSheet, confirmSheet, promptSheet } from './ui.js';
import { highlightCode, wireCodeBlocks } from './codeHighlight.js';

const aiState = {
  initialized: false,
  loadedOnce: false,
  configured: true,
  defaultModel: 'gpt-6-sol',
  selectedModel: 'gpt-6-sol',
  models: [],
  conversations: [],
  activeConvId: null,
  messages: [],
  workspaces: [],
  activeWorkspace: null,
  selectedWsFile: null,
  editingWsFile: false,
  pendingAttachments: [],
  editingMsgId: null,
  isStreaming: false,
  streamAbort: null,
  historyQuery: '',
  recognition: null,
  isDictating: false,
  wsOpen: false
};

function getSelectedModelMeta() {
  return aiState.models.find((m) => m.id === aiState.selectedModel) || {
    id: aiState.selectedModel || aiState.defaultModel,
    supportsChat: true,
    supportsTools: true,
    supportsVision: true,
    supportsWebSearch: false
  };
}

function formatBytes(bytes = 0) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderInlineMarkdown(escapedText) {
  let s = escapedText;
  // Inline code placeholders
  const inlineCodes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code class="ai-inline-code">${code}</code>`);
    return `\u0001${idx}\u0001`;
  });

  // Bold & italic
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

  // Safe links [label](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => (
    `<a class="ai-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
  ));

  // Bare URLs
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a class="ai-link" href="$2" target="_blank" rel="noopener noreferrer">$2</a>');

  return s.replace(/\u0001(\d+)\u0001/g, (_, idx) => inlineCodes[Number(idx)] || '');
}

function renderProseBlock(rawProse) {
  const lines = String(rawProse || '').split('\n');
  const out = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      closeLists();
      out.push('<div class="ai-md-gap"></div>');
      continue;
    }

    const hMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (hMatch) {
      closeLists();
      const level = Math.min(3, hMatch[1].length) + 2;
      out.push(`<h${level} class="ai-md-h">${renderInlineMarkdown(escapeHtml(hMatch[2]))}</h${level}>`);
      continue;
    }

    const ulMatch = /^[-*]\s+(.+)$/.exec(line);
    if (ulMatch) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul class="ai-md-list">'); inUl = true; }
      out.push(`<li>${renderInlineMarkdown(escapeHtml(ulMatch[1]))}</li>`);
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol class="ai-md-list">'); inOl = true; }
      out.push(`<li>${renderInlineMarkdown(escapeHtml(olMatch[1]))}</li>`);
      continue;
    }

    const bqMatch = /^>\s?(.*)$/.exec(line);
    if (bqMatch) {
      closeLists();
      out.push(`<blockquote class="ai-md-quote">${renderInlineMarkdown(escapeHtml(bqMatch[1]))}</blockquote>`);
      continue;
    }

    closeLists();
    out.push(`<p class="ai-md-p">${renderInlineMarkdown(escapeHtml(line))}</p>`);
  }
  closeLists();
  return out.join('');
}

function renderCodeBlockHtml(code, langRaw, filenameRaw, blockId) {
  const lang = String(langRaw || 'plaintext').toLowerCase();
  const extMap = { javascript: 'js', typescript: 'ts', python: 'py', html: 'html', css: 'css', json: 'json', bash: 'sh', sql: 'sql', markdown: 'md' };
  const filename = filenameRaw || `snippet.${extMap[lang] || 'txt'}`;
  const highlighted = highlightCode(code, lang);
  const lineCount = code.split('\n').length;
  return `
    <div class="code-card ai-code-card" data-code-card="${escapeHtml(blockId)}" data-code-raw="${escapeHtml(code)}" data-code-filename="${escapeHtml(filename)}" data-code-lang="${escapeHtml(lang)}">
      <div class="code-card-head">
        <div class="code-card-meta">
          <span class="code-lang-pill">${escapeHtml(lang)}</span>
          <span class="code-filename truncate">${escapeHtml(filename)}</span>
          <span class="code-lines-count">${lineCount}L</span>
        </div>
        <div class="code-card-actions">
          <button type="button" class="code-act-btn" data-code-copy title="Copy code">${icon('copy')}<span>Copy</span></button>
          <button type="button" class="code-act-btn" data-code-download title="Download code">${icon('download')}</button>
        </div>
      </div>
      <pre class="code-card-pre"><code>${highlighted}</code></pre>
    </div>
  `;
}

function renderMarkdownSafe(text, msgId = 'm') {
  const src = String(text || '');
  if (!src) return '';
  const fenceRe = /```([a-zA-Z0-9_+-]*)(?::([^\n]+))?\n([\s\S]*?)```/g;
  const parts = [];
  let lastIdx = 0;
  let blockIdx = 0;
  let match;

  while ((match = fenceRe.exec(src)) !== null) {
    if (match.index > lastIdx) {
      parts.push(renderProseBlock(src.slice(lastIdx, match.index)));
    }
    const lang = match[1] || 'plaintext';
    const fname = (match[2] || '').trim();
    const code = match[3].replace(/\n$/, '');
    parts.push(renderCodeBlockHtml(code, lang, fname, `${msgId}_${blockIdx++}`));
    lastIdx = fenceRe.lastIndex;
  }

  // Handle unclosed streaming code fence cleanly
  const tail = src.slice(lastIdx);
  const openFence = /^```([a-zA-Z0-9_+-]*)(?::([^\n]+))?\n([\s\S]*)$/m.exec(tail);
  if (openFence) {
    const before = tail.slice(0, openFence.index);
    if (before) parts.push(renderProseBlock(before));
    parts.push(renderCodeBlockHtml(openFence[3], openFence[1] || 'plaintext', (openFence[2] || '').trim(), `${msgId}_stream`));
  } else if (tail) {
    parts.push(renderProseBlock(tail));
  }

  return parts.join('');
}

function renderStatusBanner(msg = null, level = 'warning') {
  const banner = $('#ai-status-banner');
  if (!banner) return;
  if (!msg && aiState.configured) {
    const meta = getSelectedModelMeta();
    if (!meta.supportsChat) {
      msg = `Model "${meta.id}" is for ${meta.isVideoOnly ? 'video' : 'image'} generation and cannot answer text chat. Select a chat model.`;
      level = 'warning';
    }
  }
  if (!msg) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  banner.className = `ai-status-banner is-${level}`;
  banner.innerHTML = `${icon('alert')}<span>${escapeHtml(msg)}</span>`;
}

function syncAiSummary() {
  const active = aiState.conversations.find((c) => c.id === aiState.activeConvId) || aiState.conversations[0] || null;
  state.aiSummary = active ? {
    id: active.id,
    title: active.title || 'DARK AI',
    preview: active.last_message_preview || active.title || 'AI chat, code, ZIP & file tools',
    model: active.model || aiState.selectedModel || aiState.defaultModel,
    updatedAt: active.updated_at || active.created_at || null
  } : {
    id: null,
    title: 'DARK AI',
    preview: 'AI chat, code, ZIP & file tools',
    model: aiState.selectedModel || aiState.defaultModel,
    updatedAt: null
  };
  emit('ai:changed');
}

function syncHeaderUi() {
  const conv = aiState.conversations.find((c) => c.id === aiState.activeConvId);
  const titleEl = $('#ai-conv-title');
  if (titleEl) titleEl.textContent = conv ? conv.title : 'DARK AI';

  const modelId = conv?.model || aiState.selectedModel || aiState.defaultModel;
  aiState.selectedModel = modelId;
  const modelLabel = $('#ai-model-label');
  if (modelLabel) modelLabel.textContent = modelId;

  const meta = getSelectedModelMeta();
  const modelBtn = $('#ai-model-btn');
  if (modelBtn) {
    modelBtn.classList.toggle('is-unsupported', !meta.supportsChat);
  }

  const wsCount = Object.keys(aiState.activeWorkspace?.files || {}).length;
  const wsBadge = $('#ai-ws-count');
  if (wsBadge) wsBadge.textContent = String(wsCount);

  renderStatusBanner(
    !aiState.configured ? 'Relay API key is not configured on the server (CODEX_RELAY_API_KEY).' : null,
    'warning'
  );
  syncAiSummary();
}

function renderSidebar() {
  const listEl = $('#ai-conv-list');
  if (!listEl) return;
  if (!aiState.conversations.length) {
    listEl.innerHTML = `<div class="ai-conv-empty">
      ${aiState.historyQuery ? 'No matching AI conversations found.' : 'No AI conversations yet. Start a new chat above.'}
    </div>`;
    return;
  }

  listEl.innerHTML = aiState.conversations.map((c) => {
    const active = c.id === aiState.activeConvId;
    return `
      <div class="ai-conv-item ${active ? 'active' : ''}" data-ai-conv="${escapeHtml(c.id)}">
        <button type="button" class="ai-conv-select" data-ai-open="${escapeHtml(c.id)}">
          <div class="ai-conv-item-top">
            <span class="ai-conv-item-title truncate">${escapeHtml(c.title || 'New AI Chat')}</span>
            <span class="ai-conv-item-time">${escapeHtml(timeAgo(c.updated_at || c.created_at))}</span>
          </div>
          <div class="ai-conv-item-sub truncate">${escapeHtml(c.last_message_preview || c.model || '')}</div>
        </button>
        <div class="ai-conv-item-actions">
          <button type="button" class="icon-btn ai-conv-act" data-ai-rename="${escapeHtml(c.id)}" title="Rename">${icon('edit')}</button>
          <button type="button" class="icon-btn ai-conv-act danger" data-ai-delete="${escapeHtml(c.id)}" title="Delete">${icon('trash')}</button>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-ai-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openAiConversation(btn.dataset.aiOpen);
      closeMobileSidebar();
    });
  });

  listEl.querySelectorAll('[data-ai-rename]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      promptRenameConversation(btn.dataset.aiRename);
    });
  });

  listEl.querySelectorAll('[data-ai-delete]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteSingleConversation(btn.dataset.aiDelete);
    });
  });
}

function renderAttachmentsStrip() {
  const strip = $('#ai-attach-strip');
  if (!strip) return;
  if (!aiState.pendingAttachments.length) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = aiState.pendingAttachments.map((att, idx) => `
    <div class="ai-attach-chip">
      ${att.kind === 'image' && att.url
        ? `<img src="${escapeHtml(mediaSrc(att.url))}" alt="" class="ai-attach-thumb">`
        : `<span class="ai-attach-ico">${icon(att.kind === 'zip' ? 'archive' : 'file')}</span>`}
      <div class="ai-attach-meta">
        <span class="ai-attach-name truncate">${escapeHtml(att.filename)}</span>
        <small>${escapeHtml(formatBytes(att.size))}${att.kind === 'zip' && att.zipAnalysis ? ` · ${att.zipAnalysis.fileCount} files` : ''}</small>
      </div>
      <button type="button" class="icon-btn ai-attach-rm" data-ai-rm-att="${idx}" aria-label="Remove attachment">${icon('x')}</button>
    </div>
  `).join('');

  strip.querySelectorAll('[data-ai-rm-att]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.aiRmAtt);
      aiState.pendingAttachments.splice(idx, 1);
      renderAttachmentsStrip();
    });
  });
}

function renderConfirmationCard(conf, msgId) {
  const status = conf.status || 'pending';
  const isPending = status === 'pending';
  const diffPreview = conf.diff?.preview ? `<pre class="ai-diff-pre">${escapeHtml(conf.diff.preview)}</pre>` : '';
  const execLogs = conf.execution?.logs?.length
    ? `<pre class="ai-sandbox-out">${escapeHtml(conf.execution.logs.map((l) => `[${l.level}] ${l.text}`).join('\n'))}${conf.execution.result ? `\n=> ${conf.execution.result}` : ''}</pre>`
    : (conf.execution?.result ? `<pre class="ai-sandbox-out">=> ${escapeHtml(conf.execution.result)}</pre>` : '');

  return `
    <div class="ai-confirm-card is-${escapeHtml(status)}" data-confirm-id="${escapeHtml(conf.actionId)}">
      <div class="ai-confirm-head">
        <span class="ai-confirm-badge">${icon('shield')}<span>${escapeHtml(conf.title || conf.toolName)}</span></span>
        <span class="ai-confirm-state">${escapeHtml(status.toUpperCase())}</span>
      </div>
      ${conf.summary ? `<div class="ai-confirm-summary">${escapeHtml(conf.summary)}</div>` : ''}
      ${diffPreview}
      ${conf.resultMessage ? `<div class="ai-confirm-result">${escapeHtml(conf.resultMessage)}</div>` : ''}
      ${execLogs}
      ${isPending ? `
        <div class="ai-confirm-actions">
          <button type="button" class="btn btn-primary btn-sm" data-confirm-approve="${escapeHtml(conf.actionId)}" data-msg-id="${escapeHtml(msgId)}">Approve &amp; Execute</button>
          <button type="button" class="btn btn-ghost btn-sm" data-confirm-reject="${escapeHtml(conf.actionId)}" data-msg-id="${escapeHtml(msgId)}">Decline</button>
        </div>
      ` : ''}
    </div>
  `;
}

function renderMessageItem(m) {
  const isUser = m.role === 'user';
  const attachmentsHtml = Array.isArray(m.attachments) && m.attachments.length
    ? `<div class="ai-msg-attachments">${m.attachments.map((att) => {
        if (att.kind === 'image' && att.url) {
          return `<a class="ai-msg-img-wrap" href="${escapeHtml(mediaSrc(att.url))}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(mediaSrc(att.url))}" alt="${escapeHtml(att.filename)}"></a>`;
        }
        return `<div class="ai-msg-file-pill">${icon(att.kind === 'zip' ? 'archive' : 'file')}<span>${escapeHtml(att.filename)}</span><small>${escapeHtml(formatBytes(att.size))}</small></div>`;
      }).join('')}</div>`
    : '';

  if (isUser) {
    return `
      <article class="ai-msg ai-msg-user" data-ai-msg-id="${escapeHtml(m.id)}">
        <div class="ai-msg-bubble">
          ${attachmentsHtml}
          <div class="ai-msg-text">${escapeHtml(m.content || '')}</div>
          <div class="ai-msg-footer">
            <span class="ai-msg-time">${escapeHtml(formatTime(m.created_at))}</span>
            <div class="ai-msg-actions">
              <button type="button" class="ai-act-btn" data-ai-copy="${escapeHtml(m.id)}" title="Copy">${icon('copy')}</button>
              <button type="button" class="ai-act-btn" data-ai-edit="${escapeHtml(m.id)}" title="Edit &amp; resend">${icon('edit')}</button>
            </div>
          </div>
        </div>
      </article>
    `;
  }

  const toolsHtml = Array.isArray(m.tool_calls) && m.tool_calls.length
    ? `<div class="ai-tool-steps">${m.tool_calls.map((tc) => `
        <div class="ai-tool-step is-${escapeHtml(tc.status || 'completed')}">
          <span class="ai-tool-dot"></span>
          <span class="ai-tool-name">${escapeHtml(tc.name)}</span>
          <span class="ai-tool-summary">${escapeHtml(tc.summary || tc.status || '')}</span>
        </div>
      `).join('')}</div>`
    : '';

  const artifactsHtml = Array.isArray(m.artifacts) && m.artifacts.length
    ? `<div class="ai-artifacts-row">${m.artifacts.map((art) => `
        <button type="button" class="ai-artifact-chip" data-open-ws-file="${escapeHtml(art.path)}" data-ws-id="${escapeHtml(art.workspaceId || '')}">
          ${icon('file')}<span>${escapeHtml(art.path)}</span><small>${escapeHtml(formatBytes(art.size))}</small>
        </button>
      `).join('')}</div>`
    : '';

  const confirmationsHtml = Array.isArray(m.pending_confirmations) && m.pending_confirmations.length
    ? m.pending_confirmations.map((c) => renderConfirmationCard(c, m.id)).join('')
    : '';

  const errorHtml = m.error
    ? `<div class="ai-msg-error">
        <div class="ai-msg-error-text">${icon('alert')}<span>${escapeHtml(m.error.message || 'Generation failed')}</span></div>
        <div class="ai-msg-error-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-ai-regen="${escapeHtml(m.id)}">Retry</button>
          <button type="button" class="btn btn-ghost btn-sm" data-ai-switch-model>Switch Model</button>
        </div>
      </div>`
    : '';

  const bodyHtml = m.content
    ? renderMarkdownSafe(m.content, m.id)
    : (m._streaming ? '<span class="ai-thinking">Thinking...</span>' : '');

  return `
    <article class="ai-msg ai-msg-assistant ${m._streaming ? 'is-streaming' : ''}" data-ai-msg-id="${escapeHtml(m.id)}">
      <div class="ai-msg-avatar">${icon('sparkles')}</div>
      <div class="ai-msg-body">
        <div class="ai-msg-head">
          <span class="ai-msg-author">DARK AI</span>
          ${m.model ? `<span class="ai-msg-model-tag">${escapeHtml(m.model)}</span>` : ''}
          <span class="ai-msg-time">${escapeHtml(formatTime(m.created_at))}</span>
        </div>
        ${toolsHtml}
        <div class="ai-msg-markdown">${bodyHtml}${m._streaming ? '<span class="ai-cursor" aria-hidden="true"></span>' : ''}</div>
        ${artifactsHtml}
        ${confirmationsHtml}
        ${errorHtml}
        ${!m._streaming ? `
          <div class="ai-msg-footer">
            <div class="ai-msg-actions">
              <button type="button" class="ai-act-btn" data-ai-copy="${escapeHtml(m.id)}" title="Copy response">${icon('copy')}<span>Copy</span></button>
              <button type="button" class="ai-act-btn" data-ai-regen="${escapeHtml(m.id)}" title="Regenerate">${icon('refresh')}<span>Regenerate</span></button>
            </div>
          </div>
        ` : ''}
      </div>
    </article>
  `;
}

function renderMessages({ scrollBottom = true } = {}) {
  const container = $('#ai-messages');
  if (!container) return;

  if (!aiState.messages.length) {
    container.innerHTML = `
      <div class="ai-empty-state">
        <div class="ai-empty-orb">${icon('sparkles')}</div>
        <h2>DARK AI Studio</h2>
        <p>Chat naturally, generate and debug full projects, analyze uploaded ZIPs and documents, research the web, or manage your DARK CHAT workflows with confirmation safeguards.</p>
        <div class="ai-capabilities-grid">
          <button type="button" class="ai-cap-card" data-ai-prompt="Create a responsive dark-mode landing page scaffold in my project workspace with index.html, styles.css, and app.js.">
            <b>Build Project</b>
            <small>Multi-file workspace scaffolding &amp; ZIP export</small>
          </button>
          <button type="button" class="ai-cap-card" data-ai-prompt="Summarize my unread DARK CHAT messages and tell me who needs a reply.">
            <b>App Copilot</b>
            <small>Find friends, search &amp; summarize unread chats</small>
          </button>
          <button type="button" class="ai-cap-card" data-ai-prompt="Write a JavaScript function that validates an email and test it in the isolated sandbox.">
            <b>Sandboxed Code</b>
            <small>Syntax checks &amp; isolated JS test execution</small>
          </button>
          <button type="button" class="ai-cap-card" data-ai-prompt="Research current WebAuthn passkey browser support and create a short markdown report in my workspace.">
            <b>Web Research &amp; Reports</b>
            <small>Live web lookup &amp; downloadable reports</small>
          </button>
        </div>
      </div>
    `;
    container.querySelectorAll('[data-ai-prompt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $('#ai-input');
        if (input) {
          input.value = btn.dataset.aiPrompt;
          autoResizeInput(input);
          input.focus();
        }
      });
    });
    return;
  }

  container.innerHTML = aiState.messages.map(renderMessageItem).join('');
  wireCodeBlocks(container);
  wireMessageInteractions(container);

  if (scrollBottom) {
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight;
    });
  }
}

function wireMessageInteractions(container) {
  container.querySelectorAll('[data-ai-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const msg = aiState.messages.find((m) => m.id === btn.dataset.aiCopy);
      if (!msg) return;
      try {
        await navigator.clipboard.writeText(msg.content || '');
        toast('Copied to clipboard', 'success');
      } catch {
        toast('Could not copy text');
      }
    });
  });

  container.querySelectorAll('[data-ai-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (aiState.isStreaming) return toast('Stop current generation first');
      const msg = aiState.messages.find((m) => m.id === btn.dataset.aiEdit);
      if (!msg || msg.role !== 'user') return;
      aiState.editingMsgId = msg.id;
      const input = $('#ai-input');
      if (input) {
        input.value = msg.content || '';
        autoResizeInput(input);
        input.focus();
      }
      $('#ai-edit-banner')?.classList.remove('hidden');
    });
  });

  container.querySelectorAll('[data-ai-regen]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (aiState.isStreaming) return;
      regenerateFromMessage(btn.dataset.aiRegen);
    });
  });

  container.querySelectorAll('[data-ai-switch-model]').forEach((btn) => {
    btn.addEventListener('click', openModelSelectorSheet);
  });

  container.querySelectorAll('[data-open-ws-file]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await refreshWorkspaces();
      aiState.selectedWsFile = btn.dataset.openWsFile;
      aiState.editingWsFile = false;
      openWorkspacePanel();
    });
  });

  container.querySelectorAll('[data-confirm-approve]').forEach((btn) => {
    btn.addEventListener('click', () => handleConfirmationDecision(btn.dataset.confirmApprove, btn.dataset.msgId, true));
  });

  container.querySelectorAll('[data-confirm-reject]').forEach((btn) => {
    btn.addEventListener('click', () => handleConfirmationDecision(btn.dataset.confirmReject, btn.dataset.msgId, false));
  });
}

async function handleConfirmationDecision(actionId, msgId, approved) {
  try {
    const res = await api.ai.confirmAction(actionId, {
      approved,
      conversationId: aiState.activeConvId,
      messageId: msgId
    });
    const msg = aiState.messages.find((m) => m.id === msgId);
    if (msg && Array.isArray(msg.pending_confirmations)) {
      msg.pending_confirmations = msg.pending_confirmations.map((c) => (
        c.actionId === actionId
          ? { ...c, status: res.status || (approved ? 'executed' : 'rejected'), resultMessage: res.message, execution: res.execution || null }
          : c
      ));
    }
    renderMessages({ scrollBottom: false });
    await refreshWorkspaces();
    if (res.toolName === 'send_app_message' || res.toolName === 'create_app_group') {
      emit('data:refresh-conversations');
    }
    toast(res.message || (approved ? 'Action executed' : 'Action declined'), approved ? 'success' : '');
  } catch (err) {
    toast(err.message || 'Could not process confirmation');
  }
}

function setStreamingUi(streaming) {
  aiState.isStreaming = streaming;
  $('#ai-send-btn')?.classList.toggle('hidden', streaming);
  $('#ai-stop-btn')?.classList.toggle('hidden', !streaming);
  const input = $('#ai-input');
  if (input) input.disabled = false;
}

async function runStreamPipeline(streamFn) {
  const controller = new AbortController();
  aiState.streamAbort = controller;
  setStreamingUi(true);

  const tempId = 'stream_' + Date.now();
  const liveMsg = {
    id: tempId,
    role: 'assistant',
    content: '',
    model: aiState.selectedModel,
    tool_calls: [],
    artifacts: [],
    pending_confirmations: [],
    error: null,
    _streaming: true,
    created_at: new Date().toISOString()
  };
  aiState.messages.push(liveMsg);
  renderMessages({ scrollBottom: true });

  let renderQueued = false;
  const scheduleRender = () => {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      const node = document.querySelector(`[data-ai-msg-id="${CSS.escape(liveMsg.id)}"] .ai-msg-markdown`);
      if (node) {
        node.innerHTML = `${renderMarkdownSafe(liveMsg.content, liveMsg.id)}<span class="ai-cursor" aria-hidden="true"></span>`;
        wireCodeBlocks(node);
        const scroller = $('#ai-messages');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      } else {
        renderMessages({ scrollBottom: true });
      }
    });
  };

  try {
    await streamFn(controller.signal, (eventName, data) => {
      if (eventName === 'delta' && data?.text) {
        liveMsg.content += data.text;
        scheduleRender();
      } else if (eventName === 'tool_call' && data) {
        const idx = liveMsg.tool_calls.findIndex((t) => t.id === data.id);
        if (idx === -1) liveMsg.tool_calls.push(data);
        else liveMsg.tool_calls[idx] = data;
        renderMessages({ scrollBottom: true });
      } else if (eventName === 'artifact' && data) {
        liveMsg.artifacts.push(data);
        refreshWorkspaces().catch(() => {});
        renderMessages({ scrollBottom: true });
      } else if (eventName === 'confirmation_required' && data) {
        liveMsg.pending_confirmations.push(data);
        renderMessages({ scrollBottom: true });
      } else if (eventName === 'status' && data?.message) {
        renderStatusBanner(data.message, data.level || 'info');
      } else if (eventName === 'error' && data) {
        liveMsg._streaming = false;
        liveMsg.error = { message: data.message, code: data.code, unsupportedFeature: data.unsupportedFeature };
        renderMessages({ scrollBottom: true });
      } else if (eventName === 'done' && data) {
        liveMsg._streaming = false;
        if (data.message) {
          const idx = aiState.messages.findIndex((m) => m.id === tempId);
          if (idx !== -1) aiState.messages[idx] = data.message;
        }
        if (data.conversation) {
          const cIdx = aiState.conversations.findIndex((c) => c.id === data.conversation.id);
          if (cIdx !== -1) aiState.conversations[cIdx] = data.conversation;
          else aiState.conversations.unshift(data.conversation);
          renderSidebar();
          syncHeaderUi();
        }
        renderMessages({ scrollBottom: true });
      }
    });
    if (liveMsg._streaming) {
      liveMsg._streaming = false;
      renderMessages({ scrollBottom: true });
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      liveMsg._streaming = false;
      if (!liveMsg.content) liveMsg.content = '[Generation stopped]';
    } else {
      liveMsg._streaming = false;
      liveMsg.error = { message: err.message || 'Streaming request failed', retryable: true };
    }
    renderMessages({ scrollBottom: true });
  } finally {
    aiState.streamAbort = null;
    setStreamingUi(false);
    refreshConversationsList().catch(() => {});
    refreshWorkspaces().catch(() => {});
  }
}

async function handleSendPrompt() {
  if (aiState.isStreaming) return;
  const input = $('#ai-input');
  const text = (input?.value || '').trim();
  const attachments = [...aiState.pendingAttachments];

  if (!text && !attachments.length) return;

  if (!aiState.activeConvId) {
    try {
      const created = await api.ai.createConversation({
        model: aiState.selectedModel,
        workspaceId: aiState.activeWorkspace?.id || null
      });
      aiState.conversations.unshift(created.conversation);
      aiState.activeConvId = created.conversation.id;
      renderSidebar();
      syncHeaderUi();
    } catch (err) {
      toast(err.message || 'Could not start AI conversation');
      return;
    }
  }

  if (aiState.editingMsgId) {
    const editId = aiState.editingMsgId;
    aiState.editingMsgId = null;
    $('#ai-edit-banner')?.classList.add('hidden');
    if (input) { input.value = ''; autoResizeInput(input); }

    const idx = aiState.messages.findIndex((m) => m.id === editId);
    if (idx !== -1) {
      aiState.messages[idx] = { ...aiState.messages[idx], content: text };
      aiState.messages = aiState.messages.slice(0, idx + 1);
    }
    await runStreamPipeline((signal, onEvent) =>
      api.ai.editMessageStream(aiState.activeConvId, editId, { content: text, model: aiState.selectedModel }, { signal, onEvent })
    );
    return;
  }

  if (input) { input.value = ''; autoResizeInput(input); }
  aiState.pendingAttachments = [];
  renderAttachmentsStrip();

  aiState.messages.push({
    id: 'usr_' + Date.now(),
    role: 'user',
    content: text,
    attachments,
    created_at: new Date().toISOString()
  });

  await runStreamPipeline((signal, onEvent) =>
    api.ai.chatStream(aiState.activeConvId, {
      content: text,
      attachments,
      model: aiState.selectedModel
    }, { signal, onEvent })
  );
}

async function regenerateFromMessage(msgId) {
  if (!aiState.activeConvId || aiState.isStreaming) return;
  const idx = aiState.messages.findIndex((m) => m.id === msgId);
  if (idx !== -1) {
    const msg = aiState.messages[idx];
    aiState.messages = msg.role === 'assistant'
      ? aiState.messages.slice(0, idx)
      : aiState.messages.slice(0, idx + 1);
  }
  await runStreamPipeline((signal, onEvent) =>
    api.ai.regenerateStream(aiState.activeConvId, msgId, { model: aiState.selectedModel }, { signal, onEvent })
  );
}

async function createNewAiConversation() {
  if (aiState.isStreaming && aiState.streamAbort) aiState.streamAbort.abort();
  aiState.editingMsgId = null;
  $('#ai-edit-banner')?.classList.add('hidden');
  aiState.pendingAttachments = [];
  renderAttachmentsStrip();
  try {
    const res = await api.ai.createConversation({
      title: 'New AI Chat',
      model: aiState.selectedModel,
      workspaceId: aiState.activeWorkspace?.id || null
    });
    aiState.conversations.unshift(res.conversation);
    aiState.activeConvId = res.conversation.id;
    aiState.messages = [];
    renderSidebar();
    renderMessages();
    syncHeaderUi();
    closeMobileSidebar();
    $('#ai-input')?.focus();
  } catch (err) {
    toast(err.message || 'Could not create conversation');
  }
}

async function openAiConversation(convId) {
  if (aiState.isStreaming && aiState.streamAbort) aiState.streamAbort.abort();
  aiState.editingMsgId = null;
  $('#ai-edit-banner')?.classList.add('hidden');
  aiState.activeConvId = convId;
  renderSidebar();
  try {
    const res = await api.ai.messages(convId);
    aiState.messages = res.messages || [];
    if (res.conversation?.model) {
      aiState.selectedModel = res.conversation.model;
    }
    renderMessages({ scrollBottom: true });
    syncHeaderUi();
  } catch (err) {
    toast(err.message || 'Failed to load AI conversation');
  }
}

async function promptRenameConversation(convId) {
  const conv = aiState.conversations.find((c) => c.id === convId);
  if (!conv) return;
  const nextTitle = await promptSheet({
    title: 'Rename AI Conversation',
    label: 'Title',
    value: conv.title || '',
    placeholder: 'Enter conversation title',
    confirmText: 'Rename'
  });
  if (!nextTitle || !nextTitle.trim()) return;
  try {
    const res = await api.ai.updateConversation(convId, { title: nextTitle.trim() });
    const idx = aiState.conversations.findIndex((c) => c.id === convId);
    if (idx !== -1) aiState.conversations[idx] = res.conversation;
    renderSidebar();
    syncHeaderUi();
  } catch (err) {
    toast(err.message || 'Could not rename conversation');
  }
}

async function deleteSingleConversation(convId) {
  const ok = await confirmSheet({
    title: 'Delete Conversation',
    message: 'Delete this AI conversation and its messages permanently?',
    confirmText: 'Delete',
    danger: true
  });
  if (!ok) return;
  try {
    await api.ai.deleteConversation(convId);
    aiState.conversations = aiState.conversations.filter((c) => c.id !== convId);
    if (aiState.activeConvId === convId) {
      aiState.activeConvId = aiState.conversations[0]?.id || null;
      if (aiState.activeConvId) await openAiConversation(aiState.activeConvId);
      else {
        aiState.messages = [];
        renderMessages();
      }
    }
    renderSidebar();
    syncHeaderUi();
  } catch (err) {
    toast(err.message || 'Could not delete conversation');
  }
}

async function clearAllAiHistory() {
  if (!aiState.conversations.length) return toast('AI history is already empty');
  const ok = await confirmSheet({
    title: 'Clear All AI History',
    message: 'This will permanently remove all of your AI conversations. Your project workspaces remain intact.',
    confirmText: 'Clear All',
    danger: true
  });
  if (!ok) return;
  try {
    await api.ai.clearHistory();
    aiState.conversations = [];
    aiState.activeConvId = null;
    aiState.messages = [];
    renderSidebar();
    renderMessages();
    syncHeaderUi();
    toast('AI history cleared', 'success');
  } catch (err) {
    toast(err.message || 'Failed to clear history');
  }
}

function openModelSelectorSheet() {
  const chatModels = aiState.models.filter((m) => m.supportsChat);
  const mediaModels = aiState.models.filter((m) => !m.supportsChat);

  const renderList = (filterText = '', showAll = false) => {
    const q = filterText.trim().toLowerCase();
    const list = (showAll ? aiState.models : (chatModels.length ? chatModels : aiState.models))
      .filter((m) => !q || m.id.toLowerCase().includes(q) || (m.ownedBy || '').toLowerCase().includes(q));

    if (!list.length) {
      return '<div class="muted" style="padding:18px;text-align:center">No models match your search.</div>';
    }

    return list.map((m) => {
      const selected = m.id === aiState.selectedModel;
      const caps = [];
      if (m.supportsTools) caps.push('<span class="ai-cap-pill">Tools</span>');
      if (m.supportsVision) caps.push('<span class="ai-cap-pill">Vision</span>');
      if (m.supportsWebSearch) caps.push('<span class="ai-cap-pill">Web</span>');
      if (!m.supportsChat) caps.push('<span class="ai-cap-pill warn">Media only</span>');
      return `
        <button type="button" class="ai-model-row ${selected ? 'active' : ''}" data-pick-model="${escapeHtml(m.id)}">
          <div class="ai-model-row-main">
            <span class="ai-model-row-id">${escapeHtml(m.id)}</span>
            <span class="ai-model-row-owner">${escapeHtml(m.ownedBy || 'relay')}</span>
          </div>
          <div class="ai-model-row-caps">${caps.join('')}${selected ? icon('check') : ''}</div>
        </button>
      `;
    }).join('');
  };

  openSheet({
    title: 'Select AI Model',
    body: `
      <div class="sheet-pad stack" style="gap:10px">
        <div class="row" style="gap:8px">
          <input type="search" class="input grow" id="ai-model-search" placeholder="Search ${aiState.models.length} discovered models..." autocomplete="off">
          <button type="button" class="btn btn-ghost btn-sm" id="ai-model-refresh" title="Refresh from API">${icon('refresh')}</button>
        </div>
        <label class="option" style="font-size:12.5px;color:var(--muted)">
          <input type="checkbox" id="ai-model-show-media">
          <span>Show image/video-only models (${mediaModels.length})</span>
        </label>
        <div class="ai-model-picker-list" id="ai-model-picker-list">${renderList('', false)}</div>
      </div>
    `,
    onMount(sheet) {
      const searchInput = sheet.querySelector('#ai-model-search');
      const showMedia = sheet.querySelector('#ai-model-show-media');
      const listHost = sheet.querySelector('#ai-model-picker-list');

      const wireRows = () => {
        listHost.querySelectorAll('[data-pick-model]').forEach((row) => {
          row.addEventListener('click', async () => {
            const picked = row.dataset.pickModel;
            aiState.selectedModel = picked;
            if (aiState.activeConvId) {
              try {
                const res = await api.ai.updateConversation(aiState.activeConvId, { model: picked });
                const idx = aiState.conversations.findIndex((c) => c.id === aiState.activeConvId);
                if (idx !== -1) aiState.conversations[idx] = res.conversation;
              } catch { /* non-fatal */ }
            }
            syncHeaderUi();
            renderSidebar();
            closeSheet();
            toast(`Switched model to ${picked}`, 'success');
          });
        });
      };

      const rerender = () => {
        listHost.innerHTML = renderList(searchInput.value, showMedia.checked);
        wireRows();
      };

      searchInput?.addEventListener('input', rerender);
      showMedia?.addEventListener('change', rerender);
      sheet.querySelector('#ai-model-refresh')?.addEventListener('click', async () => {
        await loadModels(true);
        rerender();
        toast('Models refreshed', 'success');
      });
      wireRows();
      searchInput?.focus();
    }
  });
}

async function handleFileSelection(fileList) {
  const files = Array.from(fileList || []).slice(0, 6);
  for (const file of files) {
    if (file.size > 15 * 1024 * 1024) {
      toast(`${file.name} exceeds 15MB AI attachment limit`);
      continue;
    }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(file);
      });
      const res = await api.ai.uploadAttachment(dataUrl, file.type || 'application/octet-stream', file.name);
      aiState.pendingAttachments.push(res.attachment);
      renderAttachmentsStrip();
    } catch (err) {
      toast(err.message || `Could not attach ${file.name}`);
    }
  }
}

function toggleVoiceDictation() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    toast('Voice dictation is unavailable in this browser');
    return;
  }
  if (aiState.isDictating && aiState.recognition) {
    aiState.recognition.stop();
    return;
  }
  const rec = new SR();
  rec.lang = navigator.language || 'en-US';
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  aiState.recognition = rec;
  aiState.isDictating = true;
  $('#ai-voice-btn')?.classList.add('is-recording');

  rec.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript || '';
    const input = $('#ai-input');
    if (input && transcript) {
      input.value = input.value ? `${input.value.trim()} ${transcript}` : transcript;
      autoResizeInput(input);
      input.focus();
    }
  };
  rec.onerror = (event) => {
    if (event.error !== 'aborted') {
      toast(`Voice input error: ${event.error || 'unavailable'}`);
    }
  };
  rec.onend = () => {
    aiState.isDictating = false;
    $('#ai-voice-btn')?.classList.remove('is-recording');
  };
  try {
    rec.start();
  } catch (err) {
    aiState.isDictating = false;
    $('#ai-voice-btn')?.classList.remove('is-recording');
    toast('Could not start voice dictation');
  }
}

// Workspace Panel
function openWorkspacePanel() {
  aiState.wsOpen = true;
  $('#ai-workspace-panel')?.classList.remove('hidden');
  renderWorkspacePanel();
}

function closeWorkspacePanel() {
  aiState.wsOpen = false;
  $('#ai-workspace-panel')?.classList.add('hidden');
}

function renderWorkspacePanel() {
  const select = $('#ai-ws-select');
  const filesHost = $('#ai-ws-files');
  const viewer = $('#ai-ws-viewer');
  if (!select || !filesHost || !viewer) return;

  select.innerHTML = aiState.workspaces.map((w) => (
    `<option value="${escapeHtml(w.id)}" ${w.id === aiState.activeWorkspace?.id ? 'selected' : ''}>${escapeHtml(w.name)}</option>`
  )).join('');

  const ws = aiState.activeWorkspace;
  const files = Object.values(ws?.files || {}).sort((a, b) => a.path.localeCompare(b.path));
  if (!files.length) {
    filesHost.innerHTML = '<div class="ai-ws-empty-list">No files in this workspace yet. Ask AI to create files, scaffold a project, or import a ZIP.</div>';
    viewer.innerHTML = '<div class="ai-ws-empty">Select or generate a file to view, edit, or export.</div>';
    return;
  }

  if (!aiState.selectedWsFile || !ws.files?.[aiState.selectedWsFile]) {
    aiState.selectedWsFile = files[0].path;
    aiState.editingWsFile = false;
  }

  filesHost.innerHTML = files.map((f) => `
    <button type="button" class="ai-ws-file-row ${f.path === aiState.selectedWsFile ? 'active' : ''}" data-ws-file="${escapeHtml(f.path)}">
      ${icon('file')}
      <span class="truncate">${escapeHtml(f.path)}</span>
      <small>${escapeHtml(formatBytes(f.size))}</small>
    </button>
  `).join('');

  filesHost.querySelectorAll('[data-ws-file]').forEach((btn) => {
    btn.addEventListener('click', () => {
      aiState.selectedWsFile = btn.dataset.wsFile;
      aiState.editingWsFile = false;
      renderWorkspacePanel();
    });
  });

  const activeFile = ws.files[aiState.selectedWsFile];
  if (!activeFile) return;

  viewer.innerHTML = `
    <div class="ai-ws-viewer-head">
      <div class="ai-ws-viewer-title truncate">
        <b>${escapeHtml(activeFile.path)}</b>
        <span class="code-lang-pill">${escapeHtml(activeFile.language || 'text')}</span>
      </div>
      <div class="ai-ws-viewer-actions">
        <button type="button" class="icon-btn" id="ai-ws-copy-file" title="Copy file">${icon('copy')}</button>
        <a class="icon-btn" href="${escapeHtml(api.ai.workspaceFileDownloadUrl(ws.id, activeFile.path))}" download title="Download file">${icon('download')}</a>
        <button type="button" class="icon-btn" id="ai-ws-edit-toggle" title="${aiState.editingWsFile ? 'Preview' : 'Edit file'}">${icon('edit')}</button>
        <button type="button" class="icon-btn danger" id="ai-ws-delete-file" title="Delete file">${icon('trash')}</button>
      </div>
    </div>
    ${aiState.editingWsFile
      ? `<div class="ai-ws-editor-wrap">
          <textarea class="textarea ai-ws-editor" id="ai-ws-editor-area" spellcheck="false">${escapeHtml(activeFile.content || '')}</textarea>
          <div class="ai-ws-editor-foot">
            <button type="button" class="btn btn-ghost btn-sm" id="ai-ws-cancel-edit">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="ai-ws-save-edit">Save File</button>
          </div>
        </div>`
      : `<pre class="code-card-pre ai-ws-pre"><code>${highlightCode(activeFile.content || '', activeFile.language || 'plaintext')}</code></pre>`
    }
  `;

  viewer.querySelector('#ai-ws-copy-file')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(activeFile.content || '');
      toast('File copied', 'success');
    } catch { toast('Copy failed'); }
  });
  viewer.querySelector('#ai-ws-edit-toggle')?.addEventListener('click', () => {
    aiState.editingWsFile = !aiState.editingWsFile;
    renderWorkspacePanel();
  });
  viewer.querySelector('#ai-ws-cancel-edit')?.addEventListener('click', () => {
    aiState.editingWsFile = false;
    renderWorkspacePanel();
  });
  viewer.querySelector('#ai-ws-save-edit')?.addEventListener('click', async () => {
    const nextContent = viewer.querySelector('#ai-ws-editor-area')?.value ?? '';
    try {
      const res = await api.ai.saveWorkspaceFile(ws.id, activeFile.path, nextContent, activeFile.language);
      aiState.activeWorkspace = res.workspace;
      const idx = aiState.workspaces.findIndex((w) => w.id === ws.id);
      if (idx !== -1) aiState.workspaces[idx] = res.workspace;
      aiState.editingWsFile = false;
      syncHeaderUi();
      renderWorkspacePanel();
      toast('Workspace file saved', 'success');
    } catch (err) {
      toast(err.message || 'Could not save file');
    }
  });
  viewer.querySelector('#ai-ws-delete-file')?.addEventListener('click', async () => {
    const ok = await confirmSheet({
      title: 'Delete Workspace File',
      message: `Delete "${activeFile.path}" from workspace "${ws.name}"?`,
      confirmText: 'Delete',
      danger: true
    });
    if (!ok) return;
    try {
      const res = await api.ai.deleteWorkspaceFile(ws.id, activeFile.path);
      aiState.activeWorkspace = res.workspace;
      aiState.selectedWsFile = null;
      syncHeaderUi();
      renderWorkspacePanel();
      toast('File deleted', 'success');
    } catch (err) {
      toast(err.message || 'Could not delete file');
    }
  });
}

function openMobileSidebar() {
  $('#ai-sidebar')?.classList.add('open');
  $('#ai-sidebar-scrim')?.classList.remove('hidden');
}

function closeMobileSidebar() {
  $('#ai-sidebar')?.classList.remove('open');
  $('#ai-sidebar-scrim')?.classList.add('hidden');
}

function autoResizeInput(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(160, Math.max(40, el.scrollHeight))}px`;
}

async function loadModels(refresh = false) {
  try {
    const res = await api.ai.models(refresh);
    aiState.configured = Boolean(res.configured);
    aiState.models = res.models || [];
    if (res.defaultModel) aiState.defaultModel = res.defaultModel;
    if (!aiState.selectedModel) aiState.selectedModel = aiState.defaultModel;
    syncHeaderUi();
  } catch (err) {
    renderStatusBanner(err.message || 'Could not discover models', 'warning');
  }
}

async function refreshConversationsList() {
  const res = await api.ai.conversations(aiState.historyQuery);
  aiState.conversations = res.conversations || [];
  renderSidebar();
  syncAiSummary();
}

async function refreshWorkspaces() {
  const res = await api.ai.workspaces();
  aiState.workspaces = res.workspaces || [];
  const currentId = aiState.activeWorkspace?.id;
  aiState.activeWorkspace = aiState.workspaces.find((w) => w.id === currentId) || aiState.workspaces[0] || null;
  syncHeaderUi();
  if (aiState.wsOpen) renderWorkspacePanel();
}

export function isAiChatOpen() {
  return Boolean(state.aiChatOpen);
}

export function openAiChatPane() {
  const screen = $('#screen-ai');
  if (!screen) return;
  state.aiChatOpen = true;
  screen.hidden = false;
  screen.classList.remove('hidden');
  screen.classList.add('active');
  document.querySelectorAll('.screen-list').forEach((s) => s.classList.add('chat-open'));
  emit('ai:changed');
  loadAiWorkspaceAndHistory();
  setTimeout(() => $('#ai-input')?.focus({ preventScroll: true }), 80);
}

export function closeAiChat({ notify = true } = {}) {
  const screen = $('#screen-ai');
  const wasOpen = Boolean(state.aiChatOpen);
  state.aiChatOpen = false;
  closeMobileSidebar();
  if (screen) {
    screen.hidden = true;
    screen.classList.add('hidden');
    screen.classList.remove('active');
  }
  if (!state.activeConv) {
    document.querySelectorAll('.screen-list').forEach((s) => s.classList.remove('chat-open'));
  }
  if (wasOpen) emit('ai:changed');
  if (notify) emit('ai:closed');
}

export async function preloadAiSummary() {
  try {
    const [statusRes, convRes] = await Promise.allSettled([api.ai.status(), api.ai.conversations('')]);
    if (statusRes.status === 'fulfilled' && statusRes.value) {
      aiState.configured = Boolean(statusRes.value.configured);
      if (statusRes.value.defaultModel && !aiState.selectedModel) {
        aiState.selectedModel = statusRes.value.defaultModel;
      }
    }
    if (convRes.status === 'fulfilled' && Array.isArray(convRes.value?.conversations)) {
      aiState.conversations = convRes.value.conversations;
      if (!aiState.activeConvId && aiState.conversations[0]) {
        aiState.activeConvId = aiState.conversations[0].id;
        if (aiState.conversations[0].model) aiState.selectedModel = aiState.conversations[0].model;
      }
      renderSidebar();
    }
    syncAiSummary();
  } catch { /* non-fatal */ }
}

export async function loadAiWorkspaceAndHistory() {
  try {
    await Promise.allSettled([loadModels(false), refreshConversationsList(), refreshWorkspaces()]);
    if (!aiState.activeConvId && aiState.conversations.length > 0 && !aiState.loadedOnce) {
      await openAiConversation(aiState.conversations[0].id);
    } else if (!aiState.messages.length) {
      renderMessages();
    }
    aiState.loadedOnce = true;
  } catch (err) {
    toast(err.message || 'Failed to load DARK AI');
  }
}

export function initAi() {
  if (aiState.initialized) return;
  aiState.initialized = true;

  $('#ai-back-btn')?.addEventListener('click', () => closeAiChat({ notify: true }));
  $('#ai-sidebar-toggle')?.addEventListener('click', () => {
    if ($('#ai-sidebar')?.classList.contains('open')) closeMobileSidebar();
    else openMobileSidebar();
  });
  $('#ai-sidebar-close')?.addEventListener('click', closeMobileSidebar);
  $('#ai-sidebar-scrim')?.addEventListener('click', closeMobileSidebar);

  $('#ai-new-chat-btn')?.addEventListener('click', createNewAiConversation);
  $('#ai-new-chat-top-btn')?.addEventListener('click', createNewAiConversation);
  $('#ai-clear-history-btn')?.addEventListener('click', clearAllAiHistory);

  $('#ai-conv-title-btn')?.addEventListener('click', () => {
    if (aiState.activeConvId) promptRenameConversation(aiState.activeConvId);
  });

  $('#ai-model-btn')?.addEventListener('click', openModelSelectorSheet);

  $('#ai-workspace-toggle')?.addEventListener('click', () => {
    if (aiState.wsOpen) closeWorkspacePanel();
    else openWorkspacePanel();
  });
  $('#ai-ws-close')?.addEventListener('click', closeWorkspacePanel);
  $('#ai-ws-select')?.addEventListener('change', async (e) => {
    const nextWs = aiState.workspaces.find((w) => w.id === e.target.value);
    if (nextWs) {
      aiState.activeWorkspace = nextWs;
      aiState.selectedWsFile = null;
      if (aiState.activeConvId) {
        api.ai.updateConversation(aiState.activeConvId, { workspaceId: nextWs.id }).catch(() => {});
      }
      syncHeaderUi();
      renderWorkspacePanel();
    }
  });
  $('#ai-ws-new-btn')?.addEventListener('click', async () => {
    const name = await promptSheet({
      title: 'New Project Workspace',
      label: 'Workspace name',
      placeholder: 'e.g. Portfolio App',
      confirmText: 'Create'
    });
    if (!name || !name.trim()) return;
    const res = await api.ai.createWorkspace(name.trim());
    aiState.workspaces.unshift(res.workspace);
    aiState.activeWorkspace = res.workspace;
    aiState.selectedWsFile = null;
    syncHeaderUi();
    renderWorkspacePanel();
  });
  $('#ai-ws-download-zip')?.addEventListener('click', () => {
    if (!aiState.activeWorkspace) return;
    window.location.assign(api.ai.workspaceDownloadUrl(aiState.activeWorkspace.id));
  });

  let searchTimer = null;
  $('#ai-history-search')?.addEventListener('input', (e) => {
    aiState.historyQuery = e.target.value || '';
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      refreshConversationsList().catch(() => {});
    }, 200);
  });

  $('#ai-attach-btn')?.addEventListener('click', () => $('#ai-file-input')?.click());
  $('#ai-file-input')?.addEventListener('change', (e) => {
    handleFileSelection(e.target.files);
    e.target.value = '';
  });

  $('#ai-voice-btn')?.addEventListener('click', toggleVoiceDictation);

  $('#ai-edit-cancel')?.addEventListener('click', () => {
    aiState.editingMsgId = null;
    $('#ai-edit-banner')?.classList.add('hidden');
  });

  $('#ai-stop-btn')?.addEventListener('click', () => {
    if (aiState.streamAbort) aiState.streamAbort.abort();
  });

  const input = $('#ai-input');
  input?.addEventListener('input', () => autoResizeInput(input));
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendPrompt();
    }
  });

  $('#ai-composer')?.addEventListener('submit', (e) => {
    e.preventDefault();
    handleSendPrompt();
  });
}
