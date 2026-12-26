import { classifyProviderError, extractRateLimitHeaders } from './errors.js';
import { assertSafeEndpointHost, isPersonalAiHubEndpoint } from './url-guard.js';

/**
 * OpenAI-compatible provider (OpenAI, OpenRouter, Groq, Mistral, xAI, Custom, Personal AI Hub).
 * Base URL is expected to already include the API root (e.g. .../v1). Paths are /models and /chat/completions.
 */
export class OpenAICompatProvider {
  constructor({ id, name, apiKey, baseUrl, model = '', headers = {}, allowPrivateLan = false, isLocalProvider = false, isPersonalAiHub = false }) {
    this.id = id;
    this.name = name;
    this.apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.model = model;
    this.headers = headers || {};
    this.allowPrivateLan = Boolean(allowPrivateLan);
    this.isLocalProvider = Boolean(isLocalProvider || id === 'ollama');
    this.isPersonalAiHub = isPersonalAiHubEndpoint(this.baseUrl, { isPersonalAiHub, provider: id });
  }

  configured() { return Boolean(this.apiKey && this.baseUrl); }

  authHeaders() {
    const h = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      ...this.headers,
    };
    // Only send X-Personal-AI-Key to Personal AI Hub (never to third-party API hosts).
    if (this.isPersonalAiHub && !h['X-Personal-AI-Key']) {
      h['X-Personal-AI-Key'] = this.apiKey;
    }
    return h;
  }

  async ensureSafeUrl() {
    if (!this.baseUrl) return;
    await assertSafeEndpointHost(this.baseUrl, {
      allowPrivateLan: this.allowPrivateLan,
      isLocalProvider: Boolean(this.isLocalProvider || this.isPersonalAiHub),
    });
  }

  async listModels() {
    if (!this.baseUrl) return [];
    await this.ensureSafeUrl();
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(20000),
    });
    const raw = await res.text();
    if (!res.ok) {
      const cls = classifyProviderError(raw, res.status, res.headers);
      throw Object.assign(new Error(`${this.name} ${cls.user}`), { classify: cls, status: res.status, headers: res.headers });
    }
    let data = {};
    try { data = JSON.parse(raw); } catch { return []; }
    const list = Array.isArray(data.data)
      ? data.data
      : (Array.isArray(data.models) ? data.models : (Array.isArray(data) ? data : []));
    return list
      .map((m) => (typeof m === 'string' ? { id: m } : { id: String(m?.id || m?.name || ''), contextWindow: m?.context_length || m?.contextWindow || null, raw: m }))
      .filter((m) => m.id);
  }

  async complete({ prompt, system, json = false, model, images = [], tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 0, maxTokens = 0 }) {
    if (!this.configured()) {
      throw Object.assign(new Error(`${this.name} API key is not configured`), {
        classify: { code: 'INVALID_CREDENTIAL', user: 'API key is invalid.' },
      });
    }
    await this.ensureSafeUrl();
    // Prefer explicit model → constructor model → auto (Personal AI Hub / smart routers)
    let use = model || this.model || '';
    if (!use) use = 'auto';
    const userContent = images?.length
      ? [{ type: 'text', text: prompt }, ...images.map((i) => ({ type: 'image_url', image_url: { url: i.dataUrl || i } }))]
      : prompt;
    const started = Date.now();
    const hasTools = Array.isArray(tools) && tools.length > 0 && !json;
    const defaultTokens = (hasTools || json) ? 8192 : 0;
    const effectiveMaxTokens = maxTokens > 0 ? Math.round(maxTokens) : defaultTokens;
    const body = {
      model: use,
      temperature: json ? 0.2 : 0.4,
      ...(effectiveMaxTokens > 0 ? { max_tokens: effectiveMaxTokens } : {}),
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      ...(hasTools ? {
        tools: tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description || t.name,
            parameters: t.parameters || { type: 'object', properties: {} },
          },
        })),
        tool_choice: toolChoice || 'auto',
      } : {}),
      messages: [
        { role: 'system', content: system || 'You are a careful senior software architect.' },
        { role: 'user', content: userContent },
      ],
    };
    const send = async (payload) => {
      const t = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 90000);
      const comb = signal ? AbortSignal.any([t, signal]) : t;
      return fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.authHeaders(),
        body: JSON.stringify(payload),
        signal: comb,
      });
    };
    let res = await send(body);
    let raw = await res.text();
    if (!res.ok && res.status === 400 && body.max_tokens && /max_tokens|max_completion_tokens|max tokens/i.test(raw)) {
      const retryBody = { ...body };
      if (retryBody.max_tokens > 4096) retryBody.max_tokens = 4096;
      else delete retryBody.max_tokens;
      res = await send(retryBody);
      raw = await res.text();
    }
    if (!res.ok && res.status === 400 && json && /response_format|json_object|unsupported/i.test(raw)) {
      const retryBody = { ...body };
      delete retryBody.response_format;
      res = await send(retryBody);
      raw = await res.text();
    } else if (!res.ok && res.status === 400 && hasTools && /tool|function|unsupported/i.test(raw)) {
      if (requireTools) {
        const cls = classifyProviderError(raw, res.status, res.headers);
        throw Object.assign(new Error(`${this.name} model "${use}" does not support native tool calling (HTTP 400)`), {
          code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
          classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED', user: `Model "${use}" does not support native tool calling.` },
          status: res.status,
          headers: res.headers,
        });
      }
      const retryBody = { ...body };
      delete retryBody.tools;
      delete retryBody.tool_choice;
      res = await send(retryBody);
      raw = await res.text();
    }
    if (!res.ok) {
      const cls = classifyProviderError(raw, res.status, res.headers);
      throw Object.assign(new Error(`${this.name} HTTP ${res.status}: ${cls.user}`), { classify: cls, status: res.status, headers: res.headers });
    }
    let data;
    try { data = JSON.parse(raw); } catch {
      throw new Error(`${this.name} returned invalid JSON`);
    }
    const finishReason = data?.choices?.[0]?.finish_reason || null;
    const msg = data?.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((tc) => {
          const rawArgs = tc?.function?.arguments;
          const args = parseOpenAiToolArgs(rawArgs, finishReason);
          return { name: tc?.function?.name || '', args };
        }).filter((tc) => tc.name)
      : [];
    const msgContent = msg.content;
    const extractedContent = Array.isArray(msgContent)
      ? msgContent.map((p) => (typeof p === 'string' ? p : (p?.text || p?.content || ''))).join('')
      : msgContent;
    const text = extractedContent
      || msg.reasoning_content
      || data?.choices?.[0]?.text
      || data?.output_text
      || (toolCalls.length ? JSON.stringify({ toolCalls }) : '')
      || '';
    const promptTokens = Number(data?.usage?.prompt_tokens || 0) || null;
    const completionTokens = Number(data?.usage?.completion_tokens || 0) || null;
    const tokens = Number(data?.usage?.total_tokens || 0) || (promptTokens && completionTokens ? promptTokens + completionTokens : null);
    const rateLimits = extractRateLimitHeaders(res.headers);
    return {
      provider: this.id,
      model: use,
      text: String(text || ''),
      ...(toolCalls.length ? { toolCalls } : {}),
      durationMs: Date.now() - started,
      tokens,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: tokens,
        source: tokens ? 'measured' : 'unknown',
      },
      ...(rateLimits ? { rateLimits } : {}),
      finishReason,
      raw: data,
    };
  }
}

export function parseOpenAiToolArgs(rawArgs, finishReason = null) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs;
  }
  const str = typeof rawArgs === 'string' ? rawArgs.trim() : '';
  if (!str) return {};
  try {
    const parsed = JSON.parse(str);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch {
    // Salvage partial JSON array of completed files inside batch_write_files if truncated mid-stream
    if (/"files"\s*:\s*\[/.test(str)) {
      const files = [];
      const itemRe = /\{\s*"path"\s*:\s*"((?:[^"\\]|\\.)+)"\s*,\s*"content"\s*:\s*"((?:[^"\\]|\\.)*)"(?:\s*,\s*"overwrite"\s*:\s*(true|false))?\s*\}/g;
      let m;
      while ((m = itemRe.exec(str))) {
        try {
          const p = JSON.parse(`"${m[1]}"`);
          const c = JSON.parse(`"${m[2]}"`);
          if (p) files.push({ path: p, content: c, ...(m[3] ? { overwrite: m[3] === 'true' } : {}) });
        } catch { /* skip broken item */ }
      }
      if (files.length > 0) {
        return { files, __partialSalvage: true, __truncated: finishReason === 'length' };
      }
    }
    return {
      __parseError: true,
      __truncated: String(finishReason || '').toLowerCase() === 'length',
      __rawPreview: str.slice(0, 140),
    };
  }
}

/** Strip trailing /chat/completions or slashes; keep a single /v1 root if present. */
export function normalizeBaseUrl(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/i, '');
  u = u.replace(/\/models$/i, '');
  // Collapse accidental .../v1/v1
  u = u.replace(/\/v1\/v1$/i, '/v1');
  return u;
}

/** Prefer gateway "auto" when the hub advertises it. */
export function preferAutoModel(models) {
  const list = Array.isArray(models) ? models : [];
  const auto = list.find((m) => String(m?.id || m || '').toLowerCase() === 'auto');
  return auto ? (auto.id || 'auto') : null;
}
