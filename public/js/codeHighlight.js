// codeHighlight.js - Safe syntax highlighter, interactive code snippet editor, and code message card controls
import { escapeHtml, icon, openSheet, closeSheet, toast } from './ui.js';

export const CODE_LANGUAGES = [
  { id: 'javascript', label: 'JavaScript', ext: 'js' },
  { id: 'typescript', label: 'TypeScript', ext: 'ts' },
  { id: 'python', label: 'Python', ext: 'py' },
  { id: 'html', label: 'HTML', ext: 'html' },
  { id: 'css', label: 'CSS', ext: 'css' },
  { id: 'php', label: 'PHP', ext: 'php' },
  { id: 'java', label: 'Java', ext: 'java' },
  { id: 'cpp', label: 'C++', ext: 'cpp' },
  { id: 'json', label: 'JSON', ext: 'json' },
  { id: 'sql', label: 'SQL', ext: 'sql' },
  { id: 'bash', label: 'Shell / Bash', ext: 'sh' },
  { id: 'plaintext', label: 'Plain Text', ext: 'txt' }
];

const KW_MAP = {
  javascript: /\b(const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|import|export|from|default|typeof|instanceof|in|of|true|false|null|undefined|this|super)\b/g,
  typescript: /\b(const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|implements|interface|type|enum|import|export|from|default|typeof|keyof|as|readonly|public|private|protected|true|false|null|undefined|this)\b/g,
  python: /\b(def|class|async|await|return|if|elif|else|for|while|break|continue|pass|try|except|finally|raise|import|from|as|with|yield|lambda|and|or|not|in|is|True|False|None|self)\b/g,
  php: /\b(function|class|public|private|protected|static|return|if|elseif|else|foreach|for|while|switch|case|break|try|catch|throw|new|use|namespace|echo|print|require|require_once|include|array|true|false|null)\b/g,
  java: /\b(public|private|protected|static|final|class|interface|extends|implements|void|int|long|double|boolean|String|return|if|else|for|while|switch|case|break|try|catch|throw|new|import|package|true|false|null|this|super)\b/g,
  cpp: /\b(int|long|double|float|char|bool|void|auto|const|constexpr|class|struct|namespace|using|template|typename|public|private|protected|return|if|else|for|while|switch|case|break|try|catch|throw|new|delete|nullptr|true|false|include|define)\b/g,
  sql: /\b(SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|JOIN|LEFT|RIGHT|INNER|ON|GROUP|BY|ORDER|ASC|DESC|LIMIT|AS|AND|OR|NOT|NULL|CREATE|TABLE|ALTER|DROP|PRIMARY|KEY|DEFAULT|select|from|where|insert|into|values|update|set|delete|join|on|group|by|order|limit|as|and|or|not|null)\b/g,
  bash: /\b(if|then|else|elif|fi|for|in|do|done|while|case|esac|function|return|export|local|echo|exit|cd|ls|grep|awk|sed|curl|npm|node|git|sudo)\b/g,
  css: /\b(display|position|color|background|border|margin|padding|font-size|font-weight|flex|grid|gap|width|height|max-width|min-height|transition|transform|opacity|z-index|align-items|justify-content|border-radius|overflow|important)\b/g,
  html: /\b(html|head|body|div|span|section|header|footer|button|input|form|label|script|style|link|meta|img|video|audio|a|p|h1|h2|h3|ul|li)\b/g,
  json: /\b(true|false|null)\b/g
};

function langMeta(langId) {
  return CODE_LANGUAGES.find((l) => l.id === String(langId || '').toLowerCase()) || CODE_LANGUAGES[0];
}

export function highlightCode(rawCode = '', language = 'javascript') {
  const lang = String(language || 'javascript').toLowerCase();
  const text = String(rawCode || '');
  const tokens = [];
  const hold = (cls, raw) => {
    const idx = tokens.length;
    tokens.push(`<span class="tok-${cls}">${escapeHtml(raw)}</span>`);
    return `\u0000${idx}\u0000`;
  };

  let s = text;
  // Comments first
  if (lang === 'python' || lang === 'bash') {
    s = s.replace(/#[^\n]*/g, (m) => hold('comment', m));
  } else if (lang === 'html') {
    s = s.replace(/<!--[\s\S]*?-->/g, (m) => hold('comment', m));
  } else if (lang === 'sql') {
    s = s.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, (m) => hold('comment', m));
  } else {
    s = s.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => hold('comment', m));
  }

  // Strings
  s = s.replace(/`(?:\\[\s\S]|[^`])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) => hold('string', m));

  // Escape remaining raw code safely before injecting span tags
  s = escapeHtml(s);

  // Numbers
  s = s.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="tok-number">$1</span>');

  // HTML tags
  if (lang === 'html') {
    s = s.replace(/(&lt;\/?)([a-zA-Z0-9-]+)/g, '$1<span class="tok-kw">$2</span>');
  }

  // Keywords
  const kwRe = KW_MAP[lang];
  if (kwRe) {
    s = s.replace(kwRe, '<span class="tok-kw">$1</span>');
  }

  // Restore protected string/comment tokens
  s = s.replace(/\u0000(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || '');
  return s;
}

export function codeSnippetBubbleHtml(snippet, { msgId = '', maxCollapsedLines = 14 } = {}) {
  if (!snippet || !snippet.code) return '';
  const meta = langMeta(snippet.language);
  const code = String(snippet.code);
  const lines = code.split('\n');
  const isLong = lines.length > maxCollapsedLines;
  const filename = snippet.filename ? String(snippet.filename) : `snippet.${meta.ext}`;
  const highlighted = highlightCode(code, meta.id);

  return `
    <div class="code-card" data-code-card="${escapeHtml(msgId)}" data-code-raw="${escapeHtml(code)}" data-code-filename="${escapeHtml(filename)}" data-code-lang="${escapeHtml(meta.label)}">
      <div class="code-card-head">
        <div class="code-card-meta">
          <span class="code-lang-pill">${escapeHtml(meta.label)}</span>
          <span class="code-filename truncate">${escapeHtml(filename)}</span>
          <span class="code-lines-count">${lines.length} line${lines.length === 1 ? '' : 's'}</span>
        </div>
        <div class="code-card-actions">
          <button type="button" class="code-act-btn" data-code-copy title="Copy code">${icon('copy')}<span>Copy</span></button>
          <button type="button" class="code-act-btn" data-code-download title="Download code">${icon('download')}</button>
        </div>
      </div>
      <pre class="code-card-pre ${isLong ? 'is-collapsed' : ''}"><code>${highlighted}</code></pre>
      ${isLong ? `<button type="button" class="code-expand-btn" data-code-expand>Show all ${lines.length} lines</button>` : ''}
    </div>
  `;
}

export function wireCodeBlocks(root = document) {
  root.querySelectorAll('[data-code-card]').forEach((card) => {
    if (card.dataset.wired) return;
    card.dataset.wired = '1';

    card.querySelector('[data-code-copy]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const raw = card.getAttribute('data-code-raw') || '';
      try {
        await navigator.clipboard.writeText(raw);
        const label = e.currentTarget.querySelector('span');
        if (label) {
          label.textContent = 'Copied';
          setTimeout(() => { label.textContent = 'Copy'; }, 1600);
        }
        toast('Code copied to clipboard', 'success');
      } catch {
        toast('Could not copy code');
      }
    });

    card.querySelector('[data-code-download]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const raw = card.getAttribute('data-code-raw') || '';
      const fname = card.getAttribute('data-code-filename') || 'snippet.txt';
      const blob = new Blob([raw], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    card.querySelector('[data-code-expand]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const pre = card.querySelector('.code-card-pre');
      if (!pre) return;
      const collapsed = pre.classList.toggle('is-collapsed');
      const total = (card.getAttribute('data-code-raw') || '').split('\n').length;
      e.currentTarget.textContent = collapsed ? `Show all ${total} lines` : 'Collapse code';
    });
  });
}

export function openCodeEditorSheet({ initialViewOnce = false, onSend } = {}) {
  openSheet({
    title: 'Send Code Snippet',
    body: `
      <div class="sheet-pad stack" style="gap:12px">
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <label class="field grow" style="min-width:140px">
            <span class="field-label">Language</span>
            <select class="input" id="code-lang-select">
              ${CODE_LANGUAGES.map((l) => `<option value="${l.id}">${escapeHtml(l.label)}</option>`).join('')}
            </select>
          </label>
          <label class="field grow" style="min-width:140px">
            <span class="field-label">Filename (optional)</span>
            <input class="input" id="code-filename-input" placeholder="index.js" maxlength="80" autocomplete="off">
          </label>
        </div>
        <label class="field">
          <span class="field-label">Code (supports Tab indentation)</span>
          <textarea class="textarea code-editor-textarea" id="code-editor-input" rows="10" placeholder="// Paste or write your code here..." spellcheck="false"></textarea>
        </label>
        <label class="field">
          <span class="field-label">Caption (optional)</span>
          <input class="input" id="code-caption-input" placeholder="Add an explanation or note..." maxlength="500">
        </label>
        <label class="option" style="border:1px solid var(--line);border-radius:12px;padding:10px 12px;cursor:pointer">
          <input type="checkbox" id="code-view-once" ${initialViewOnce ? 'checked' : ''}>
          <span class="option-copy">
            <b>Send as View Once</b>
            <small>Recipient can open this code snippet once before it expires</small>
          </span>
        </label>
      </div>
    `,
    footer: `
      <div class="sheet-pad row" style="gap:10px">
        <button type="button" class="btn btn-ghost grow" id="code-cancel-btn">Cancel</button>
        <button type="button" class="btn btn-primary grow" id="code-send-btn">${icon('send')} Send Code</button>
      </div>
    `,
    onMount(sheet) {
      const textarea = sheet.querySelector('#code-editor-input');
      const langSel = sheet.querySelector('#code-lang-select');
      const fnameInput = sheet.querySelector('#code-filename-input');

      textarea?.focus();
      textarea?.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
          e.preventDefault();
          const start = textarea.selectionStart;
          const end = textarea.selectionEnd;
          textarea.value = textarea.value.slice(0, start) + '  ' + textarea.value.slice(end);
          textarea.selectionStart = textarea.selectionEnd = start + 2;
        }
      });

      langSel?.addEventListener('change', () => {
        const meta = langMeta(langSel.value);
        if (fnameInput && !fnameInput.value.trim()) {
          fnameInput.placeholder = `snippet.${meta.ext}`;
        }
      });

      sheet.querySelector('#code-cancel-btn')?.addEventListener('click', closeSheet);
      sheet.querySelector('#code-send-btn')?.addEventListener('click', () => {
        const code = textarea?.value || '';
        if (!code.trim()) {
          toast('Enter some code before sending');
          textarea?.focus();
          return;
        }
        const language = langSel?.value || 'javascript';
        const meta = langMeta(language);
        const filename = fnameInput?.value.trim() || `snippet.${meta.ext}`;
        const caption = sheet.querySelector('#code-caption-input')?.value.trim() || '';
        const viewOnce = Boolean(sheet.querySelector('#code-view-once')?.checked);
        closeSheet();
        if (typeof onSend === 'function') {
          onSend({
            codeSnippet: { code, language, filename },
            caption,
            viewOnce
          });
        }
      });
    }
  });
}
