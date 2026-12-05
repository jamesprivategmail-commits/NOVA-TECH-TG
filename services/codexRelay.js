// services/codexRelay.js - Server-side client for Codex Relay API (OpenAI-compatible + Responses API)

const DEFAULT_BASE_URL = 'https://codex-relay.codes/v1';

const IMAGE_ONLY_PATTERNS = [
  /^flux-/i,
  /^seedream/i,
  /^qwen-image/i,
  /^qwen-edit/i,
  /^nano-banana/i,
  /^gpt-image/i,
  /^grok-imagine-image/i,
  /^gemini-.*-image$/i
];

const VIDEO_ONLY_PATTERNS = [
  /^veo-/i,
  /^kling-/i,
  /^seedance/i,
  /^hailuo/i,
  /^wan-/i,
  /^vidu-/i,
  /^minimax-.*video/i,
  /^pixverse/i,
  /^grok-imagine-video/i
];

const VISION_CAPABLE_PATTERNS = [
  /^gpt-6/i,
  /^gpt-5/i,
  /^gpt-4/i,
  /^claude-/i,
  /^gemini-/i,
  /^qwen3/i,
  /^grok-4/i
];

const RECOMMENDED_ORDER = [
  'gpt-6-sol',
  'gpt-6.1-terra',
  'gpt-6.2-sol',
  'claude-sonnet-5',
  'claude-opus-5',
  'kimi-k2.7-code',
  'deepseek-v4.1-flash',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'codex-auto-review',
  'qwen3.7-plus',
  'grok-4.6'
];

let cachedModels = null;
let cachedModelsAt = 0;
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

class RelayApiError extends Error {
  constructor(message, { status = 500, code = 'relay_error', retryable = false, unsupportedFeature = null } = {}) {
    super(message);
    this.name = 'RelayApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.unsupportedFeature = unsupportedFeature;
  }
}

function getRelayConfig() {
  const baseUrl = String(process.env.CODEX_RELAY_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const apiKey = String(process.env.CODEX_RELAY_API_KEY || '').trim();
  return { baseUrl, apiKey };
}

function isConfigured() {
  return Boolean(getRelayConfig().apiKey);
}

function classifyModel(raw) {
  const id = String(raw?.id || '').trim();
  const ownedBy = String(raw?.owned_by || 'custom').trim();
  const types = Array.isArray(raw?.supported_endpoint_types) ? raw.supported_endpoint_types : ['openai'];

  const isVideoOnly = VIDEO_ONLY_PATTERNS.some((re) => re.test(id));
  const isImageOnly = !isVideoOnly && (
    types.includes('image-generation') ||
    IMAGE_ONLY_PATTERNS.some((re) => re.test(id))
  );

  const supportsChat = !isImageOnly && !isVideoOnly && types.includes('openai');
  const supportsTools = supportsChat && (
    types.includes('openai-response') ||
    /^(gpt-|claude-|gemini-|deepseek-|kimi-|qwen3|glm-|grok-|codex-|minimax-m)/i.test(id)
  );
  const supportsVision = supportsChat && VISION_CAPABLE_PATTERNS.some((re) => re.test(id));
  const supportsWebSearch = supportsChat && types.includes('openai-alpha-search');
  const isCodeFocused = supportsChat && /code|codex|gpt-6|claude-|deepseek-|qwen3/i.test(id);

  let category = 'chat';
  if (isImageOnly) category = 'image';
  else if (isVideoOnly) category = 'video';
  else if (/code|codex/i.test(id)) category = 'code';

  return {
    id,
    name: id,
    ownedBy,
    category,
    supportedEndpointTypes: types,
    supportsChat,
    supportsTools,
    supportsVision,
    supportsWebSearch,
    isCodeFocused,
    isImageOnly,
    isVideoOnly
  };
}

function sortModels(models) {
  const rankMap = new Map(RECOMMENDED_ORDER.map((id, i) => [id, i]));
  return [...models].sort((a, b) => {
    if (a.supportsChat !== b.supportsChat) return a.supportsChat ? -1 : 1;
    const ra = rankMap.has(a.id) ? rankMap.get(a.id) : 999;
    const rb = rankMap.has(b.id) ? rankMap.get(b.id) : 999;
    if (ra !== rb) return ra - rb;
    if (a.supportsTools !== b.supportsTools) return a.supportsTools ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

async function discoverModels({ refresh = false } = {}) {
  const { baseUrl, apiKey } = getRelayConfig();
  if (!apiKey) {
    throw new RelayApiError(
      'AI Relay API key is not configured on the server. Set CODEX_RELAY_API_KEY in server environment secrets.',
      { status: 503, code: 'missing_api_key', retryable: false }
    );
  }

  if (!refresh && cachedModels && (Date.now() - cachedModelsAt < MODEL_CACHE_TTL_MS)) {
    return cachedModels;
  }

  let res;
  try {
    res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    throw new RelayApiError(
      err.name === 'TimeoutError' ? 'Model discovery timed out' : `Failed to reach Relay API: ${err.message}`,
      { status: 504, code: 'network_error', retryable: true }
    );
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.error?.message || `Model discovery failed (${res.status})`;
    throw new RelayApiError(msg, {
      status: res.status,
      code: data?.error?.code || 'models_error',
      retryable: res.status === 429 || res.status >= 500
    });
  }

  const list = Array.isArray(data?.data) ? data.data : [];
  const enriched = sortModels(list.map(classifyModel).filter((m) => m.id));
  cachedModels = enriched;
  cachedModelsAt = Date.now();
  return enriched;
}

async function getModelMeta(modelId) {
  try {
    const models = await discoverModels();
    const found = models.find((m) => m.id === modelId);
    if (found) return found;
  } catch {
    // Fallback to static heuristic if discovery temporarily fails
  }
  return classifyModel({ id: modelId, supported_endpoint_types: ['openai'] });
}

function parseRelayError(status, payloadText) {
  let parsed = null;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    parsed = null;
  }
  const code = parsed?.error?.code || parsed?.code || `http_${status}`;
  const rawMsg = parsed?.error?.message || parsed?.message || payloadText || `Upstream API error (${status})`;
  const msg = String(rawMsg).slice(0, 500);

  if (code === 'image_model_requires_images_endpoint' || /images\/generations/i.test(msg)) {
    return new RelayApiError(
      'This model is an image-generation model and does not support text chat completions. Select a chat model such as gpt-6-sol or claude-sonnet-5.',
      { status: 400, code, retryable: false, unsupportedFeature: 'chat' }
    );
  }
  if (status === 429) {
    return new RelayApiError(
      'Relay API rate limit reached. Please wait a few seconds and retry.',
      { status: 429, code, retryable: true }
    );
  }
  if (status === 401) {
    return new RelayApiError(
      'Relay API rejected authentication. Verify CODEX_RELAY_API_KEY on the server.',
      { status: 401, code, retryable: false }
    );
  }
  if (status === 402 || status === 403) {
    return new RelayApiError(
      msg.includes('balance')
        ? 'Insufficient Relay API balance for this model or token limit. Try a lighter model (e.g. gpt-6-sol) or shorter request.'
        : msg,
      { status, code, retryable: false }
    );
  }
  if (/tool|function/i.test(msg) && status === 400) {
    return new RelayApiError(msg, { status, code, retryable: true, unsupportedFeature: 'tools' });
  }
  if (/vision|image_url|multimodal|image/i.test(msg) && status === 400) {
    return new RelayApiError(msg, { status, code, retryable: false, unsupportedFeature: 'vision' });
  }
  return new RelayApiError(msg, {
    status,
    code,
    retryable: status >= 500 || status === 408
  });
}

async function streamChatCompletion({
  model,
  messages,
  tools = null,
  maxTokens = 2048,
  temperature = 0.4,
  signal = null,
  onDelta = null
}) {
  const { baseUrl, apiKey } = getRelayConfig();
  if (!apiKey) {
    throw new RelayApiError(
      'CODEX_RELAY_API_KEY is not configured on the server.',
      { status: 503, code: 'missing_api_key', retryable: false }
    );
  }

  const body = {
    model,
    messages,
    stream: true,
    max_tokens: maxTokens,
    temperature
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(() => timeoutController.abort(new Error('Request timed out')), 75000);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  let res;
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json'
      },
      body: JSON.stringify(body),
      signal: combinedSignal
    });
  } catch (err) {
    clearTimeout(timeoutTimer);
    if (signal?.aborted) {
      throw new RelayApiError('Generation stopped by user', { status: 499, code: 'aborted', retryable: false });
    }
    if (timeoutController.signal.aborted || err.name === 'TimeoutError') {
      throw new RelayApiError('Relay API request timed out. Please retry.', { status: 504, code: 'timeout', retryable: true });
    }
    throw new RelayApiError(`Relay API connection failed: ${err.message}`, { status: 502, code: 'network_error', retryable: true });
  }

  if (!res.ok) {
    clearTimeout(timeoutTimer);
    const errText = await res.text().catch(() => '');
    throw parseRelayError(res.status, errText);
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    clearTimeout(timeoutTimer);
    const json = await res.json().catch(() => null);
    const choice = json?.choices?.[0];
    const text = choice?.message?.content || '';
    const toolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
    if (text && typeof onDelta === 'function') onDelta(text);
    return {
      content: text,
      toolCalls,
      finishReason: choice?.finish_reason || 'stop',
      usage: json?.usage || null
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let finishReason = null;
  let usage = null;
  const toolCallsMap = new Map();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;

        let chunk;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }

        if (chunk?.error) {
          throw parseRelayError(400, JSON.stringify(chunk));
        }

        if (chunk?.usage) usage = chunk.usage;
        const choice = chunk?.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;

        const delta = choice.delta || {};
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          content += delta.content;
          if (typeof onDelta === 'function') onDelta(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            const current = toolCallsMap.get(idx) || {
              id: tc.id || `call_${idx}_${Date.now()}`,
              type: 'function',
              function: { name: '', arguments: '' }
            };
            if (tc.id) current.id = tc.id;
            if (tc.function?.name) current.function.name += tc.function.name;
            if (tc.function?.arguments) current.function.arguments += tc.function.arguments;
            toolCallsMap.set(idx, current);
          }
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      return {
        content,
        toolCalls: Array.from(toolCallsMap.values()),
        finishReason: 'aborted',
        usage,
        aborted: true
      };
    }
    throw err;
  } finally {
    clearTimeout(timeoutTimer);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  return {
    content,
    toolCalls: Array.from(toolCallsMap.values()),
    finishReason: finishReason || 'stop',
    usage,
    aborted: Boolean(signal?.aborted)
  };
}

async function runRelayWebSearch({ query, model = 'gpt-6-sol' }) {
  const { baseUrl, apiKey } = getRelayConfig();
  if (!apiKey) return null;

  const meta = await getModelMeta(model);
  const searchModel = meta?.supportsWebSearch ? model : 'gpt-6-sol';

  const res = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: searchModel,
      tools: [{ type: 'web_search' }],
      input: `Search the web and provide concise factual findings with source URLs for: ${String(query).slice(0, 400)}`
    }),
    signal: AbortSignal.timeout(20000)
  });

  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data) return null;

  const outputs = Array.isArray(data.output) ? data.output : [];
  const texts = [];
  const citations = [];
  for (const item of outputs) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'output_text' && part.text) {
          texts.push(part.text);
          if (Array.isArray(part.annotations)) {
            for (const ann of part.annotations) {
              if (ann?.url) citations.push({ title: ann.title || ann.url, url: ann.url });
            }
          }
        }
      }
    }
  }
  const summary = texts.join('\n').trim() || data.output_text || '';
  if (!summary) return null;
  return {
    provider: `relay:${searchModel}`,
    summary,
    citations: citations.slice(0, 8)
  };
}

module.exports = {
  RelayApiError,
  getRelayConfig,
  isConfigured,
  discoverModels,
  getModelMeta,
  streamChatCompletion,
  runRelayWebSearch
};
