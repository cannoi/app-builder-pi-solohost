import { maskKey } from '../../utils/mask.js';
import { classifyProviderError, extractRateLimitHeaders } from '../hub/errors.js';
import { normalizeBaseUrl, parseOpenAiToolArgs } from '../hub/openai-compat.js';
import { assertSafeEndpointHost } from '../hub/url-guard.js';
import { parseSseStream } from '../streaming/sse.js';
import { createStreamChunk, normalizeMessages } from '../streaming/contracts.js';
import { touchUsageProgress } from '../usage-context.js';

const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

export function normalizeDeepSeekModel(model) {
  const requested = String(model || '').trim().toLowerCase();
  if (!requested || /^(deepseek-chat|deepseek-reasoner|deepseek-flash)$/i.test(requested)) return 'deepseek-v4-flash';
  if (requested === 'deepseek-v4-pro' || requested === 'deepseek-v4-flash') return requested;
  return String(model).trim();
}

export class DeepSeekProvider {
  constructor({ apiKey, model, baseUrl = '' }) {
    this.name = 'deepseek';
    this.apiKey = apiKey;
    this.model = normalizeDeepSeekModel(model);
    this.baseUrl = normalizeBaseUrl(baseUrl) || DEFAULT_DEEPSEEK_BASE_URL;
  }

  configured() { return Boolean(this.apiKey); }

  async ensureSafeUrl() {
    if (!this.baseUrl || this.baseUrl === DEFAULT_DEEPSEEK_BASE_URL) return;
    await assertSafeEndpointHost(this.baseUrl, { allowPrivateLan: false, isLocalProvider: false });
  }

  async listModels() {
    if (!this.apiKey) throw new Error('DeepSeek API key is not configured');
    await this.ensureSafeUrl();
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      signal: AbortSignal.timeout(20000),
    });
    const raw = await res.text();
    if (!res.ok) {
      const cls = classifyProviderError(raw, res.status, res.headers);
      throw Object.assign(new Error(`DeepSeek HTTP ${res.status}: ${raw.slice(0, 300)}`), {
        status: res.status,
        headers: res.headers,
        classify: cls,
      });
    }
    const data = JSON.parse(raw);
    return Array.isArray(data.data) ? data.data.map((m) => ({ id: m.id, contextWindow: m.context_length || null })) : [];
  }

  async *stream({ prompt = '', system = '', messages = null, model = null, tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 0, maxTokens = 0, maxContextTokens = 32768 } = {}) {
    if (!this.apiKey) throw Object.assign(new Error('DeepSeek API key is not configured'), { code: 'INVALID_CREDENTIAL' });
    await this.ensureSafeUrl();
    const useModel = model ? String(model).trim() : (this.model || 'deepseek-chat');
    const history = normalizeMessages(messages || [{ role: 'user', content: prompt }], {
      system: system || 'You are a careful senior software architect.',
      maxContextTokens,
      reserveTokens: maxTokens || 2048,
    });
    const hasTools = Array.isArray(tools) && tools.length > 0;
    const body = {
      model: useModel,
      messages: history,
      stream: true,
      ...(maxTokens > 0 ? { max_tokens: Math.round(maxTokens) } : {}),
      ...(hasTools ? {
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description || t.name, parameters: t.parameters || { type: 'object', properties: {} } } })),
        tool_choice: toolChoice || 'auto',
      } : {}),
    };
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 90000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const send = (payload) => fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(payload),
      signal: combined,
    });
    let currentBody = body;
    let res = await send(currentBody);
    let raw = '';
    if (!res.ok && (res.status === 400 || res.status === 404)) {
      raw = await res.text();
      if (/model[_ ]?not[_ ]?found|does not exist|invalid model|unknown model/i.test(raw) && currentBody.model === 'deepseek-v4-flash') {
        currentBody = { ...currentBody, model: 'deepseek-chat' };
        res = await send(currentBody);
        raw = res.ok ? '' : await res.text();
      }
      if (!res.ok && res.status === 400 && hasTools && /tool|function|unsupported/i.test(raw)) {
        if (requireTools) {
          const cls = classifyProviderError(raw, res.status, res.headers);
          throw Object.assign(new Error(`DeepSeek model "${currentBody.model}" does not support native tool calling (HTTP 400)`), {
            code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
            classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED' },
            status: res.status,
            headers: res.headers,
          });
        }
        currentBody = { ...currentBody };
        delete currentBody.tools;
        delete currentBody.tool_choice;
        res = await send(currentBody);
        raw = res.ok ? '' : await res.text();
      }
    }
    if (!res.ok) {
      if (!raw) raw = await res.text();
      const cls = classifyProviderError(raw, res.status, res.headers);
      throw Object.assign(new Error(`DeepSeek HTTP ${res.status}: ${raw.slice(0, 500)}`), {
        status: res.status,
        headers: res.headers,
        classify: cls,
        ...(cls.retryAfterMs ? { retryAfterMs: cls.retryAfterMs } : {}),
      });
    }
    if (!res.body) throw new Error('DeepSeek did not return a readable stream');
    const activeModel = currentBody.model;
    const toolBuffers = new Map();
    let emitted = false;
    for await (const event of parseSseStream(res.body, { signal: combined })) {
      if (event.data === '[DONE]') { yield createStreamChunk('done', { provider: this.name, model: activeModel }); return; }
      let payload;
      try { payload = JSON.parse(event.data); } catch { continue; }
      const choice = payload.choices?.[0];
      const delta = choice?.delta || {};
      if (typeof delta.content === 'string' && delta.content) { emitted = true; touchUsageProgress('streaming'); yield createStreamChunk('text', { delta: delta.content, provider: this.name, model: activeModel }); }
      const reasoning = delta.reasoning_content || delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) { emitted = true; touchUsageProgress('streaming'); yield createStreamChunk('reasoning', { delta: reasoning, provider: this.name, model: activeModel }); }
      for (const call of delta.tool_calls || []) {
        const index = Number(call.index || 0);
        const prior = toolBuffers.get(index) || { id: call.id || '', name: '', arguments: '' };
        if (call.id) prior.id = call.id;
        if (call.function?.name) prior.name += call.function.name;
        if (call.function?.arguments) prior.arguments += call.function.arguments;
        toolBuffers.set(index, prior);
        emitted = true;
        touchUsageProgress('streaming');
        yield createStreamChunk('tool_call', { index, id: prior.id, name: prior.name, argumentsDelta: call.function?.arguments || '', provider: this.name, model: activeModel });
      }
      if (payload.usage) yield createStreamChunk('usage', { usage: payload.usage, provider: this.name, model: activeModel });
      if (choice?.finish_reason) yield createStreamChunk('done', { finishReason: choice.finish_reason, provider: this.name, model: activeModel });
    }
    if (!emitted) yield createStreamChunk('done', { provider: this.name, model: activeModel, empty: true });
  }

  async complete({ prompt = '', system, messages = null, json = false, model = null, images = [], tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 0, maxTokens = 0, maxContextTokens = 32768 }) {
    if (!this.apiKey) throw new Error('DeepSeek API key is not configured');
    const useModel = model ? String(model).trim() : (this.model || 'deepseek-chat');
    return await this.request(useModel, { prompt, system, messages, json, images, tools, toolChoice, requireTools, signal, timeoutMs, maxTokens, maxContextTokens });
  }

  async request(model, { prompt = '', system, messages = null, json = false, images = [], tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 0, maxTokens = 0, maxContextTokens = 32768 } = {}) {
    await this.ensureSafeUrl();
    const started = Date.now();
    const hasTools = Array.isArray(tools) && tools.length > 0 && !json;
    const effectiveMaxTokens = maxTokens > 0 ? Math.round(maxTokens) : ((hasTools || json) ? 8192 : 0);
    const builtMessages = Array.isArray(messages) && messages.length > 0
      ? normalizeMessages(messages, {
          system: system || 'You are a careful senior software architect.',
          maxContextTokens,
          reserveTokens: effectiveMaxTokens || 2048,
        })
      : [
          { role: 'system', content: system || 'You are a careful senior software architect.' },
          // DeepSeek's text endpoint is intentionally kept text-only. When
          // images are attached, the gateway routes to Gemini first if it is
          // configured instead of sending unsupported image parts here.
          { role: 'user', content: prompt },
        ];
    const payload = {
      model,
      temperature: json ? 0.2 : 0.4,
      ...(effectiveMaxTokens > 0 ? { max_tokens: effectiveMaxTokens } : {}),
      response_format: json ? { type: 'json_object' } : undefined,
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
    const send = (body) => fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
      signal: (() => { const t = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 90000); return signal ? AbortSignal.any([t, signal]) : t; })(),
    });
    let currentPayload = payload;
    let res = await send(currentPayload);
    let raw = await res.text();
    if (!res.ok && (res.status === 400 || res.status === 404) && /model[_ ]?not[_ ]?found|does not exist|invalid model|unknown model/i.test(raw) && currentPayload.model === 'deepseek-v4-flash') {
      currentPayload = { ...currentPayload, model: 'deepseek-chat' };
      res = await send(currentPayload);
      raw = await res.text();
    }
    if (!res.ok && res.status === 400 && hasTools && /tool|function/i.test(raw)) {
      if (requireTools) {
        const cls = classifyProviderError(raw, res.status, res.headers);
        throw Object.assign(new Error(`DeepSeek model "${currentPayload.model}" does not support native tool calling (HTTP 400)`), {
          code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
          classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED' },
          status: res.status,
          headers: res.headers,
        });
      }
      const retryPayload = { ...currentPayload };
      delete retryPayload.tools;
      delete retryPayload.tool_choice;
      currentPayload = retryPayload;
      res = await send(currentPayload);
      raw = await res.text();
    }
    model = currentPayload.model;
    if (!res.ok) {
      const cls = classifyProviderError(raw, res.status, res.headers);
      throw Object.assign(new Error(`DeepSeek HTTP ${res.status}: ${raw.slice(0, 500)}`), {
        status: res.status,
        headers: res.headers,
        classify: cls,
        ...(cls.retryAfterMs ? { retryAfterMs: cls.retryAfterMs } : {}),
      });
    }
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('DeepSeek returned invalid JSON'); }
    const finishReason = data.choices?.[0]?.finish_reason || null;
    const msg = data.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((tc) => ({
          ...(tc?.id ? { id: String(tc.id) } : {}),
          name: tc?.function?.name || '',
          args: parseOpenAiToolArgs(tc?.function?.arguments, finishReason),
        })).filter((tc) => tc.name)
      : [];
    const reasoning = String(msg.reasoning_content || msg.reasoning || '').trim();
    const text = msg.content || (toolCalls.length ? JSON.stringify({ toolCalls }) : '');
    const rateLimits = extractRateLimitHeaders(res.headers);
    if (!text) {
      throw Object.assign(
        new Error(`DeepSeek returned an empty response${finishReason ? ` (finish_reason: ${finishReason})` : ''}`),
        { finishReason, ...(reasoning ? { reasoning } : {}), ...(rateLimits ? { rateLimits } : {}) },
      );
    }
    const responseModel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : null;
    return {
      text,
      ...(reasoning ? { reasoning } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      provider: this.name,
      model,
      requestedModel: model,
      ...(responseModel ? { responseModel } : {}),
      durationMs: Date.now() - started,
      tokens: data.usage?.total_tokens ?? null,
      usage: {
        promptTokens: data.usage?.prompt_tokens || null,
        completionTokens: data.usage?.completion_tokens || null,
        totalTokens: data.usage?.total_tokens || null,
        source: data.usage?.total_tokens ? 'measured' : 'unknown',
      },
      ...(rateLimits ? { rateLimits } : {}),
      finishReason,
      rawMeta: { key: maskKey(this.apiKey), imageCount: images?.length || 0 },
    };
  }
}
