import { classifyProviderError, extractRateLimitHeaders } from './errors.js';
import { assertSafeEndpointHost, isPersonalAiHubEndpoint } from './url-guard.js';
import { parseSseStream } from '../streaming/sse.js';
import { createStreamChunk, normalizeMessages } from '../streaming/contracts.js';
import { touchUsageProgress } from '../usage-context.js';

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
    this.isLocalProvider = Boolean(isLocalProvider || id === 'ollama' || id === 'lmstudio');
    this.isPersonalAiHub = isPersonalAiHubEndpoint(this.baseUrl, { isPersonalAiHub, provider: id });
  }

  configured() { return Boolean(this.apiKey && this.baseUrl); }

  authHeaders() {
    const h = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      ...this.headers,
    };
    if (/openrouter\.ai/i.test(this.baseUrl)) {
      if (!h['HTTP-Referer']) h['HTTP-Referer'] = 'https://github.com/cannoi/app-builder-pi-solohost';
      if (!h['X-Title']) h['X-Title'] = 'App Builder Pi SoloHost';
    }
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

  /**
   * Streaming API. Emits canonical StreamChunk events and accepts normalized conversation history.
   * Retries are deliberately left to the caller's first-byte router so chunks are never mixed.
   */
  async *stream({ prompt = '', system = '', messages = null, model, tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 0, maxTokens = 0, maxContextTokens = 32768 } = {}) {
    if (!this.configured()) throw Object.assign(new Error(`${this.name} API key is not configured`), { code: 'INVALID_CREDENTIAL' });
    await this.ensureSafeUrl();
    const use = model || this.model || 'auto';
    const history = normalizeMessages(messages || [{ role: 'user', content: prompt }], { system, maxContextTokens, reserveTokens: maxTokens || 2048 });
    const hasTools = Array.isArray(tools) && tools.length > 0;
    const body = {
      model: use,
      messages: history,
      stream: true,
      stream_options: { include_usage: true },
      ...(maxTokens > 0 ? { max_tokens: Math.round(maxTokens) } : {}),
      ...(hasTools ? {
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description || t.name, parameters: t.parameters || { type: 'object', properties: {} } } })),
        tool_choice: toolChoice || 'auto',
      } : {}),
    };
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 90000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const sendStream = (payload) => fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { ...this.authHeaders(), Accept: 'text/event-stream' },
      body: JSON.stringify(payload),
      signal: combined,
    });
    let currentBody = body;
    let response = await sendStream(currentBody);
    let raw = '';
    if (!response.ok && response.status === 400) {
      raw = await response.text();
      if (currentBody.stream_options && /stream_options|include_usage|unknown|extra|unrecognized|unsupported/i.test(raw)) {
        currentBody = { ...currentBody };
        delete currentBody.stream_options;
        response = await sendStream(currentBody);
        raw = response.ok ? '' : await response.text();
      }
      if (!response.ok && response.status === 400 && currentBody.max_tokens && /max_tokens|max_completion_tokens|max tokens/i.test(raw)) {
        currentBody = { ...currentBody };
        delete currentBody.max_tokens;
        response = await sendStream(currentBody);
        raw = response.ok ? '' : await response.text();
      }
      if (!response.ok && response.status === 400 && hasTools && /tool|function|unsupported/i.test(raw)) {
        if (requireTools) {
          const cls = classifyProviderError(raw, response.status, response.headers);
          throw Object.assign(new Error(`${this.name} model "${use}" does not support native tool calling (HTTP 400)`), {
            code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
            classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED', user: `Model "${use}" does not support native tool calling.` },
            status: response.status,
            headers: response.headers,
          });
        }
        currentBody = { ...currentBody };
        delete currentBody.tools;
        delete currentBody.tool_choice;
        response = await sendStream(currentBody);
        raw = response.ok ? '' : await response.text();
      }
    }
    if (!response.ok) {
      if (!raw) raw = await response.text();
      const cls = classifyProviderError(raw, response.status, response.headers);
      throw Object.assign(new Error(`${this.name} HTTP ${response.status}: ${cls.user}`), { classify: cls, status: response.status, headers: response.headers });
    }
    if (!response.body) throw new Error(`${this.name} did not return a readable stream`);
    const toolBuffers = new Map();
    let emitted = false;
    let streamResponseModel = null;
    for await (const event of parseSseStream(response.body, { signal: combined })) {
      if (event.data === '[DONE]') { yield createStreamChunk('done', { provider: this.id, model: use, requestedModel: use, ...(streamResponseModel ? { responseModel: streamResponseModel } : {}) }); return; }
      let payload;
      try { payload = JSON.parse(event.data); } catch { continue; }
      if (typeof payload.model === 'string' && payload.model.trim()) streamResponseModel = payload.model.trim();
      const activeModel = streamResponseModel || use;
      const choice = payload.choices?.[0];
      const delta = choice?.delta || {};
      if (typeof delta.content === 'string' && delta.content) { emitted = true; touchUsageProgress('streaming'); yield createStreamChunk('text', { delta: delta.content, provider: this.id, model: use, requestedModel: use, ...(streamResponseModel ? { responseModel: streamResponseModel } : {}) }); }
      const reasoning = delta.reasoning_content || delta.reasoning || delta.thinking;
      if (typeof reasoning === 'string' && reasoning) { emitted = true; touchUsageProgress('streaming'); yield createStreamChunk('reasoning', { delta: reasoning, provider: this.id, model: use, requestedModel: use, ...(streamResponseModel ? { responseModel: streamResponseModel } : {}) }); }
      for (const call of delta.tool_calls || []) {
        const index = Number(call.index || 0);
        const prior = toolBuffers.get(index) || { id: call.id || '', name: '', arguments: '' };
        if (call.id) prior.id = call.id;
        if (call.function?.name) prior.name += call.function.name;
        if (call.function?.arguments) prior.arguments += call.function.arguments;
        toolBuffers.set(index, prior);
        emitted = true;
        touchUsageProgress('streaming');
        yield createStreamChunk('tool_call', { index, id: prior.id, name: prior.name, argumentsDelta: call.function?.arguments || '', provider: this.id, model: use, requestedModel: use, ...(streamResponseModel ? { responseModel: streamResponseModel } : {}) });
      }
      if (payload.usage) yield createStreamChunk('usage', { usage: payload.usage, provider: this.id, model: use, requestedModel: use, ...(streamResponseModel ? { responseModel: activeModel } : {}) });
      if (choice?.finish_reason) yield createStreamChunk('done', { finishReason: choice.finish_reason, provider: this.id, model: use, requestedModel: use, ...(streamResponseModel ? { responseModel: streamResponseModel } : {}) });
    }
    if (!emitted) yield createStreamChunk('done', { provider: this.id, model: use, requestedModel: use, ...(streamResponseModel ? { responseModel: streamResponseModel } : {}), empty: true });
  }

  /** OpenAI Responses API event adapter. Use when the selected endpoint supports /responses. */
  async *streamResponses({ prompt = '', system = '', input = null, model, tools = null, toolChoice = null, signal = null, timeoutMs = 0, maxTokens = 0 } = {}) {
    if (!this.configured()) throw Object.assign(new Error(`${this.name} API key is not configured`), { code: 'INVALID_CREDENTIAL' });
    await this.ensureSafeUrl();
    const use = model || this.model || 'auto';
    const body = {
      model: use,
      input: input || prompt,
      ...(system ? { instructions: system } : {}),
      stream: true,
      ...(maxTokens > 0 ? { max_output_tokens: Math.round(maxTokens) } : {}),
      ...(Array.isArray(tools) && tools.length ? { tools, tool_choice: toolChoice || 'auto' } : {}),
    };
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 90000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const response = await fetch(`${this.baseUrl}/responses`, {
      method: 'POST', headers: { ...this.authHeaders(), Accept: 'text/event-stream' }, body: JSON.stringify(body), signal: combined,
    });
    if (!response.ok) {
      const raw = await response.text();
      const cls = classifyProviderError(raw, response.status, response.headers);
      throw Object.assign(new Error(`${this.name} HTTP ${response.status}: ${cls.user}`), { classify: cls, status: response.status, headers: response.headers });
    }
    if (!response.body) throw new Error(`${this.name} did not return a readable Responses stream`);
    const toolItems = new Map();
    for await (const event of parseSseStream(response.body, { signal: combined })) {
      let payload;
      try { payload = JSON.parse(event.data); } catch { continue; }
      const type = String(payload.type || event.event || '');
      if (type === 'response.output_text.delta') {
        if (payload.delta) yield createStreamChunk('text', { delta: payload.delta, provider: this.id, model: use, sourceEvent: type });
      } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
        if (payload.delta) yield createStreamChunk('reasoning', { delta: payload.delta, provider: this.id, model: use, sourceEvent: type });
      } else if (type === 'response.output_item.added' && payload.item?.type === 'function_call') {
        toolItems.set(payload.item.id, { id: payload.item.call_id || payload.item.id, name: payload.item.name || '', arguments: '' });
      } else if (type === 'response.function_call_arguments.delta') {
        const item = toolItems.get(payload.item_id) || { id: payload.item_id, name: '', arguments: '' };
        item.arguments += String(payload.delta || '');
        toolItems.set(payload.item_id, item);
        yield createStreamChunk('tool_call', { id: item.id, name: item.name, argumentsDelta: String(payload.delta || ''), provider: this.id, model: use, sourceEvent: type });
      } else if (type === 'response.function_call_arguments.done') {
        const item = toolItems.get(payload.item_id) || { id: payload.item_id, name: '', arguments: '' };
        item.arguments = String(payload.arguments || item.arguments);
        yield createStreamChunk('tool_call', { id: item.id, name: item.name, arguments: item.arguments, complete: true, provider: this.id, model: use, sourceEvent: type });
      } else if (type === 'response.completed') {
        if (payload.response?.usage) yield createStreamChunk('usage', { usage: payload.response.usage, provider: this.id, model: use });
        yield createStreamChunk('done', { provider: this.id, model: use, finishReason: 'completed', responseId: payload.response?.id });
      } else if (type === 'response.incomplete') {
        yield createStreamChunk('done', { provider: this.id, model: use, finishReason: 'incomplete', details: payload.response?.incomplete_details });
      } else if (type === 'response.failed' || type === 'error') {
        const info = payload.response?.error || payload.error || {};
        throw Object.assign(new Error(String(info.message || 'Responses API stream failed')), { code: String(info.code || 'RESPONSES_STREAM_FAILED'), status: info.code === 'server_error' ? 503 : undefined });
      }
    }
  }

  async complete({ prompt = '', system, messages = null, json = false, model, images = [], tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 0, maxTokens = 0, maxContextTokens = 32768 }) {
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
    let builtMessages;
    if (Array.isArray(messages) && messages.length > 0) {
      builtMessages = normalizeMessages(messages, {
        system: system || 'You are a careful senior software architect.',
        maxContextTokens,
        reserveTokens: maxTokens || 2048,
      });
      if (images?.length) {
        const lastUserIdx = [...builtMessages].reverse().findIndex((m) => m.role === 'user');
        if (lastUserIdx >= 0) {
          const idx = builtMessages.length - 1 - lastUserIdx;
          const prevText = typeof builtMessages[idx].content === 'string' ? builtMessages[idx].content : String(prompt || '');
          builtMessages[idx] = {
            ...builtMessages[idx],
            content: [{ type: 'text', text: prevText }, ...images.map((i) => ({ type: 'image_url', image_url: { url: i.dataUrl || i } }))],
          };
        }
      }
    } else {
      builtMessages = [
        { role: 'system', content: system || 'You are a careful senior software architect.' },
        { role: 'user', content: userContent },
      ];
    }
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
      messages: builtMessages,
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
    if (!res.ok && res.status === 400 && Array.isArray(messages) && messages.length > 0 && /tool_call_id|role.*["']?tool|tool_calls.*must|assistant.*tool_calls|unknown role/i.test(raw)) {
      const flatLines = [];
      for (const m of builtMessages) {
        if (m.role === 'system') continue;
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
          flatLines.push(`ASSISTANT CALLED TOOLS: ${JSON.stringify(m.tool_calls.map((tc) => ({ name: tc.function?.name, arguments: tc.function?.arguments })))}`);
        } else if (m.role === 'tool') {
          flatLines.push(`TOOL RESULT (${m.name || m.tool_call_id || 'tool'}): ${String(m.content || '')}`);
        } else {
          flatLines.push(`${String(m.role || 'user').toUpperCase()}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')}`);
        }
      }
      const sysMsg = builtMessages.find((m) => m.role === 'system') || { role: 'system', content: system || 'You are a careful senior software architect.' };
      const retryBody = {
        ...body,
        messages: [sysMsg, { role: 'user', content: flatLines.join('\n\n') }],
      };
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
      ? msg.tool_calls.map((tc, idx) => {
          const rawArgs = tc?.function?.arguments;
          const args = parseOpenAiToolArgs(rawArgs, finishReason);
          const id = tc?.id ? String(tc.id) : '';
          return { ...(id ? { id } : {}), name: tc?.function?.name || '', args };
        }).filter((tc) => tc.name)
      : [];
    const msgContent = msg.content;
    const rawExtractedContent = Array.isArray(msgContent)
      ? msgContent.map((p) => (typeof p === 'string' ? p : (p?.text || p?.content || ''))).join('')
      : (typeof msgContent === 'string' ? msgContent : '');
    const thinkBlocks = [];
    const extractedContent = rawExtractedContent.replace(/<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi, (_, inner) => {
      const cleaned = String(inner || '').trim();
      if (cleaned) thinkBlocks.push(cleaned);
      return '';
    }).trim();
    const reasoningRaw = [
      typeof msg.reasoning_content === 'string' ? msg.reasoning_content.trim() : '',
      typeof msg.reasoning === 'string' ? msg.reasoning.trim() : '',
      typeof msg.thought === 'string' ? msg.thought.trim() : '',
      ...thinkBlocks,
    ].filter(Boolean).join('\n').trim();
    const text = extractedContent
      || data?.choices?.[0]?.text
      || data?.output_text
      || (toolCalls.length ? JSON.stringify({ toolCalls }) : '')
      || '';
    const promptTokens = Number(data?.usage?.prompt_tokens || 0) || null;
    const completionTokens = Number(data?.usage?.completion_tokens || 0) || null;
    const tokens = Number(data?.usage?.total_tokens || 0) || (promptTokens && completionTokens ? promptTokens + completionTokens : null);
    const rateLimits = extractRateLimitHeaders(res.headers);
    if (!String(text || '').trim()) {
      const msgText = `${this.name} returned empty output${finishReason ? ` (finish_reason: ${finishReason})` : ''}`;
      throw Object.assign(
        new Error(msgText),
        {
          finishReason,
          code: 'EMPTY_OUTPUT',
          classify: {
            code: 'EMPTY_OUTPUT',
            user: msgText,
            retryAfterMs: 0,
          },
          ...(reasoningRaw ? { reasoning: reasoningRaw } : {}),
          ...(rateLimits ? { rateLimits } : {}),
        },
      );
    }
    const responseModel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : null;
    return {
      provider: this.id,
      model: use,
      requestedModel: use,
      ...(responseModel ? { responseModel } : {}),
      text: String(text || ''),
      ...(reasoningRaw ? { reasoning: reasoningRaw } : {}),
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
