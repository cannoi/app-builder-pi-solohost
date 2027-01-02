import { maskKey } from '../../utils/mask.js';
import { classifyProviderError, extractRateLimitHeaders } from '../hub/errors.js';
import { assertSafeEndpointHost } from '../hub/url-guard.js';
import { parseSseStream } from '../streaming/sse.js';
import { createStreamChunk } from '../streaming/contracts.js';
import { touchUsageProgress } from '../usage-context.js';

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

function normalizeGeminiBaseUrl(url) {
  const raw = String(url || '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_GEMINI_BASE_URL;
  return raw.replace(/\/models$/i, '');
}

function buildGeminiContents({ prompt = '', messages = null, images = [] } = {}) {
  const imgParts = (Array.isArray(images) ? images : []).map((i) => ({
    inlineData: {
      mimeType: i.mimeType || i.type || 'image/png',
      data: String(i.dataUrl || '').replace(/^data:[^;]+;base64,/, ''),
    },
  }));
  if (!Array.isArray(messages) || messages.length === 0) {
    return [{ role: 'user', parts: [{ text: String(prompt || '') }, ...imgParts] }];
  }
  const contents = [];
  const callNameById = new Map();
  for (const m of messages) {
    const roleRaw = String(m?.role || 'user').toLowerCase();
    if (roleRaw === 'system') continue;
    if (roleRaw === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const parts = [];
      const text = typeof m?.content === 'string' ? m.content : '';
      if (text.trim()) parts.push({ text });
      for (const tc of m.tool_calls) {
        const fnName = String(tc?.function?.name || tc?.name || '').trim();
        if (!fnName) continue;
        if (tc?.id) callNameById.set(String(tc.id), fnName);
        let args = tc?.function?.arguments ?? tc?.args ?? {};
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = {}; }
        }
        parts.push({ functionCall: { ...(tc?.id ? { id: String(tc.id) } : {}), name: fnName, args: (args && typeof args === 'object' && !Array.isArray(args)) ? args : {} } });
      }
      if (parts.length) {
        const last = contents[contents.length - 1];
        if (last && last.role === 'model') last.parts.push(...parts);
        else contents.push({ role: 'model', parts });
      }
      continue;
    }
    if (roleRaw === 'tool') {
      const fnName = String(m?.name || callNameById.get(String(m?.tool_call_id || '')) || '').trim();
      const rawText = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
      let responseObj;
      try {
        const parsed = JSON.parse(rawText);
        responseObj = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : { result: parsed };
      } catch {
        responseObj = { result: rawText };
      }
      const part = fnName
        ? { functionResponse: { ...(m?.tool_call_id ? { id: String(m.tool_call_id) } : {}), name: fnName, response: responseObj } }
        : { text: `[Tool result] ${rawText}` };
      const last = contents[contents.length - 1];
      if (last && last.role === 'user') last.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
      continue;
    }
    const role = roleRaw === 'assistant' || roleRaw === 'model' ? 'model' : 'user';
    const text = typeof m?.content === 'string'
      ? m.content
      : (m?.content == null ? '' : JSON.stringify(m.content));
    const trimmed = String(text || '');
    if (!trimmed) continue;
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push({ text: trimmed });
    } else {
      contents.push({ role, parts: [{ text: trimmed }] });
    }
  }
  if (!contents.length) {
    contents.push({ role: 'user', parts: [{ text: String(prompt || '') }] });
  }
  if (imgParts.length) {
    const lastUserIdx = [...contents].reverse().findIndex((c) => c.role === 'user');
    if (lastUserIdx >= 0) {
      contents[contents.length - 1 - lastUserIdx].parts.push(...imgParts);
    } else {
      contents.push({ role: 'user', parts: imgParts });
    }
  }
  return contents;
}

export function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.map((item) => sanitizeGeminiSchema(item));
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === '$id' || k === '$defs' || k === 'definitions' || k === 'additionalProperties' || k === 'default') continue;
    if (k === 'const') {
      out.enum = [v];
      continue;
    }
    if (k === 'type' && Array.isArray(v)) {
      const nonNull = v.filter((t) => String(t).toLowerCase() !== 'null');
      out.type = String(nonNull[0] || 'string');
      if (v.some((t) => String(t).toLowerCase() === 'null')) out.nullable = true;
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = sanitizeGeminiSchema(pv);
      out.properties = props;
      continue;
    }
    if (k === 'items' && v && typeof v === 'object') {
      out.items = sanitizeGeminiSchema(v);
      continue;
    }
    out[k] = v;
  }
  if (!out.type && out.properties) out.type = 'object';
  return out;
}

export const GEMINI_MODEL_CANDIDATES = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
];

export function geminiVersion(name) {
  const n = String(name || '').toLowerCase();
  const m = n.match(/(\d+)\.(\d+)/);
  if (m) return Number(m[1]) + Number(m[2]) / 10;
  const major = n.match(/gemini-(\d+)/);
  return major ? Number(major[1]) : 0;
}

export function geminiShouldRotate(err) {
  const msg = String(err?.message || err || '');
  // Only overload/rate-limit/unavailable — never rotate on 400/auth (wrong request or key)
  return /HTTP (429|503)/.test(msg)
    || /UNAVAILABLE|high demand|overloaded|resource exhausted|try again later/i.test(msg);
}

export function compareGeminiModels(a, b) {
  const va = geminiVersion(a);
  const vb = geminiVersion(b);
  if (vb !== va) return vb - va;
  const rank = (n) => (/pro/.test(n) ? 3 : /flash/.test(n) && !/lite/.test(n) ? 2 : 1);
  return rank(String(b)) - rank(String(a));
}

export class GeminiProvider {
  constructor({ apiKey, model, baseUrl = '', db = null, log = null }) {
    this.name = 'gemini';
    this.apiKey = apiKey;
    this.model = model || '';
    this.baseUrl = normalizeGeminiBaseUrl(baseUrl);
    this.db = db;
    this.log = log;
  }

  configured() { return Boolean(this.apiKey); }

  async ensureSafeUrl() {
    if (!this.baseUrl || this.baseUrl === DEFAULT_GEMINI_BASE_URL) return;
    await assertSafeEndpointHost(this.baseUrl, { allowPrivateLan: false, isLocalProvider: false });
  }

  getStickyModel() {
    return this.db?.setting('geminiStickyModel', '') || '';
  }

  setStickyModel(model) {
    if (model) this.db?.setSetting('geminiStickyModel', model);
    this.model = model || this.model;
  }

  clearStickyModel() {
    this.db?.setSetting('geminiStickyModel', '');
  }

  async listModels() {
    if (!this.apiKey) throw new Error('Gemini API key is not configured');
    await this.ensureSafeUrl();
    const out = [];
    const seen = new Set();
    let pageToken = '';
    for (let page = 0; page < 5; page += 1) {
      const qs = new URLSearchParams({ pageSize: '1000' });
      if (pageToken) qs.set('pageToken', pageToken);
      const res = await fetch(`${this.baseUrl}/models?${qs.toString()}`, {
        headers: { 'x-goog-api-key': this.apiKey },
        signal: AbortSignal.timeout(15000),
      });
      const raw = await res.text();
      if (!res.ok) {
        const cls = classifyProviderError(raw, res.status, res.headers);
        throw Object.assign(new Error(`Gemini model discovery HTTP ${res.status}`), {
          status: res.status,
          headers: res.headers,
          classify: cls,
        });
      }
      const data = JSON.parse(raw);
      for (const m of (Array.isArray(data.models) ? data.models : [])) {
        const key = String(m?.name || m?.id || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(m);
      }
      pageToken = String(data.nextPageToken || '').trim();
      if (!pageToken) break;
    }
    return out;
  }

  async discover({ force = false } = {}) {
    if (!this.apiKey) throw new Error('Gemini API key is not configured');
    const sticky = this.getStickyModel();
    if (!force && sticky && geminiVersion(sticky) >= 2.5) {
      return { model: sticky, sticky: true, candidates: [sticky] };
    }
    const models = await this.listModels();
    const usable = new Set(
      models
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, '')),
    );
    const preferred = [...usable]
      .filter((m) => geminiVersion(m) >= 2.5)
      .sort(compareGeminiModels);
    const ordered = preferred.filter((v, i, a) => a.indexOf(v) === i);
    const fallback = [...usable].sort(compareGeminiModels);
    const selected = ordered[0] || fallback[0] || null;
    if (!selected) {
      throw new Error('This Gemini key has no generateContent model. Check the key or enable the Generative Language API.');
    }
    this.setStickyModel(selected);
    return { model: selected, sticky: false, candidates: ordered, availableCount: usable.size };
  }

  async ensureModel() {
    // Prefer user sticky / configured model — never auto-discover over a choice.
    const sticky = this.getStickyModel();
    if (sticky) {
      this.model = sticky;
      return sticky;
    }
    if (this.model) {
      this.setStickyModel(this.model);
      return this.model;
    }
    const fallback = GEMINI_MODEL_CANDIDATES[0] || 'gemini-2.5-flash';
    this.model = fallback;
    return fallback;
  }

  async *stream({ prompt = '', system = '', messages = null, json = false, model = null, images = [], tools = null, toolChoice = null, requireTools = false, signal: outerSignal = null, timeoutMs = 0, maxTokens = 0 } = {}) {
    if (!this.apiKey) throw Object.assign(new Error('Gemini API key is not configured'), { code: 'INVALID_CREDENTIAL' });
    await this.ensureSafeUrl();
    let useModel = model || this.getStickyModel() || this.model;
    if (!useModel) useModel = await this.ensureModel();
    if (!useModel) throw new Error('No Gemini model selected');
    const url = `${this.baseUrl}/models/${encodeURIComponent(useModel)}:streamGenerateContent?alt=sse`;
    const hasTools = Array.isArray(tools) && tools.length > 0 && !json;
    const effectiveMaxOutput = maxTokens > 0 ? Math.round(maxTokens) : ((hasTools || json) ? 8192 : 0);
    const body = {
      contents: buildGeminiContents({ prompt, messages, images }),
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      ...(hasTools ? {
        tools: [{
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description || t.name,
            parameters: sanitizeGeminiSchema(t.parameters || { type: 'object', properties: {} }),
          })),
        }],
        ...(toolChoice ? { toolConfig: { functionCallingConfig: { mode: /^(?:any|required)$/i.test(String(toolChoice || '')) ? 'ANY' : 'AUTO' } } } : {}),
      } : {}),
      generationConfig: json
        ? { responseMimeType: 'application/json', temperature: 0.3, ...(effectiveMaxOutput > 0 ? { maxOutputTokens: effectiveMaxOutput } : {}) }
        : { temperature: 0.4, ...(effectiveMaxOutput > 0 ? { maxOutputTokens: effectiveMaxOutput } : {}) },
    };
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 90000);
    const signal = outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout;
    const send = (payload) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(payload),
      signal,
    });
    let res = await send(body);
    let rawErr = '';
    if (!res.ok && res.status === 400 && hasTools) {
      rawErr = await res.text();
      if (/tool|function/i.test(rawErr) && !/api[\s_-]*key|invalid.*schema|unknown name/i.test(rawErr)) {
        if (requireTools) {
          const cls = classifyProviderError(rawErr, res.status, res.headers);
          throw Object.assign(new Error(`Gemini model "${useModel}" does not support native tool calling (HTTP 400)`), {
            code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
            classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED' },
            status: res.status,
            headers: res.headers,
          });
        }
        const retryBody = { ...body };
        delete retryBody.tools;
        delete retryBody.toolConfig;
        res = await send(retryBody);
        rawErr = res.ok ? '' : await res.text();
      }
    }
    if (!res.ok) {
      if (!rawErr) rawErr = await res.text();
      const cls = classifyProviderError(rawErr, res.status, res.headers);
      throw Object.assign(new Error(`Gemini HTTP ${res.status}: ${rawErr.slice(0, 500)}`), {
        status: res.status,
        headers: res.headers,
        classify: cls,
        ...(cls.retryAfterMs ? { retryAfterMs: cls.retryAfterMs } : {}),
      });
    }
    if (!res.body) throw new Error('Gemini did not return a readable stream');
    let emitted = false;
    let lastFinishReason = null;
    for await (const event of parseSseStream(res.body, { signal })) {
      if (!event.data || event.data === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(event.data); } catch { continue; }
      for (const cand of (chunk.candidates || [])) {
        if (cand.finishReason) lastFinishReason = cand.finishReason;
        for (const p of (cand.content?.parts || [])) {
          if (p.thought && p.text) {
            emitted = true;
            touchUsageProgress('streaming');
            yield createStreamChunk('reasoning', { delta: String(p.text), provider: this.name, model: useModel });
          } else if (typeof p.text === 'string' && p.text) {
            emitted = true;
            touchUsageProgress('streaming');
            yield createStreamChunk('text', { delta: p.text, provider: this.name, model: useModel });
          }
          if (p.functionCall?.name) {
            emitted = true;
            touchUsageProgress('streaming');
            yield createStreamChunk('tool_call', {
              id: p.functionCall.id || '',
              name: p.functionCall.name,
              arguments: JSON.stringify(p.functionCall.args || {}),
              toolCall: { name: p.functionCall.name, args: p.functionCall.args || {} },
              complete: true,
              provider: this.name,
              model: useModel,
            });
          }
        }
      }
      if (chunk.usageMetadata) {
        yield createStreamChunk('usage', {
          usage: {
            prompt_tokens: chunk.usageMetadata.promptTokenCount || null,
            completion_tokens: chunk.usageMetadata.candidatesTokenCount || null,
            total_tokens: chunk.usageMetadata.totalTokenCount || null,
          },
          provider: this.name,
          model: useModel,
        });
      }
    }
    yield createStreamChunk('done', { provider: this.name, model: useModel, finishReason: lastFinishReason || 'stop', ...(!emitted ? { empty: true } : {}) });
  }

  async complete({ prompt = '', system, messages = null, json = false, model = null, images = [], tools = null, toolChoice = null, requireTools = false, signal = null, timeoutMs = 0, maxTokens = 0 }) {
    if (!this.apiKey) throw new Error('Gemini API key is not configured');
    // Explicit model argument wins; then sticky; never rotate.
    let useModel = model || this.getStickyModel() || this.model;
    if (!useModel) useModel = await this.ensureModel();
    if (!useModel) throw new Error('No Gemini model selected');
    const result = await this.request(useModel, { prompt, system, messages, json, images, tools, toolChoice, requireTools, signal, timeoutMs, maxTokens });
    if (!model || !this.getStickyModel()) this.setStickyModel(useModel);
    return result;
  }

  async request(model, { prompt = '', system, messages = null, json, images = [], tools = null, toolChoice = null, requireTools = false, signal: outerSignal = null, timeoutMs = 0, maxTokens = 0 } = {}) {
    await this.ensureSafeUrl();
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const hasTools = Array.isArray(tools) && tools.length > 0 && !json;
    const effectiveMaxOutput = maxTokens > 0 ? Math.round(maxTokens) : ((hasTools || json) ? 8192 : 0);
    const body = {
      contents: buildGeminiContents({ prompt, messages, images }),
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      ...(hasTools ? {
        tools: [{
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description || t.name,
            parameters: sanitizeGeminiSchema(t.parameters || { type: 'object', properties: {} }),
          })),
        }],
        ...(toolChoice ? { toolConfig: { functionCallingConfig: { mode: /^(?:any|required)$/i.test(String(toolChoice || '')) ? 'ANY' : 'AUTO' } } } : {}),
      } : {}),
      generationConfig: json
        ? { responseMimeType: 'application/json', temperature: 0.3, ...(effectiveMaxOutput > 0 ? { maxOutputTokens: effectiveMaxOutput } : {}) }
        : { temperature: 0.4, ...(effectiveMaxOutput > 0 ? { maxOutputTokens: effectiveMaxOutput } : {}) },
    };
    const started = Date.now();
    // Caller-provided (task-aware) timeout; 90 s default reduces truncation timeouts on larger codegens.
    const timeout = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 90000);
    const signal = outerSignal
      ? AbortSignal.any([timeout, outerSignal])
      : timeout;
    const send = (payload) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(payload),
      signal,
    });
    let res = await send(body);
    let raw = await res.text();
    if (!res.ok && res.status === 400 && hasTools && /tool|function/i.test(raw) && !/api[\s_-]*key|invalid.*schema|unknown name/i.test(raw)) {
      if (requireTools) {
        const cls = classifyProviderError(raw, res.status, res.headers);
        throw Object.assign(new Error(`Gemini model "${model}" does not support native tool calling (HTTP 400)`), {
          code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
          classify: { ...cls, code: 'MODEL_TOOL_CALLING_UNSUPPORTED' },
          status: res.status,
          headers: res.headers,
        });
      }
      const retryBody = { ...body };
      delete retryBody.tools;
      delete retryBody.toolConfig;
      res = await send(retryBody);
      raw = await res.text();
    }
    if (!res.ok) {
      const cls = classifyProviderError(raw, res.status, res.headers);
      throw Object.assign(new Error(`Gemini HTTP ${res.status}: ${raw.slice(0, 500)}`), {
        status: res.status,
        headers: res.headers,
        classify: cls,
        ...(cls.retryAfterMs ? { retryAfterMs: cls.retryAfterMs } : {}),
      });
    }
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('Gemini returned invalid JSON'); }
    const allParts = (data.candidates || []).flatMap((c) => c.content?.parts || []);
    const toolCalls = allParts
      .filter((p) => p.functionCall?.name)
      .map((p) => ({
        ...(p.functionCall.id ? { id: String(p.functionCall.id) } : {}),
        name: p.functionCall.name,
        args: p.functionCall.args || {},
      }));
    const thoughtParts = allParts.filter((p) => p.thought && p.text).map((p) => String(p.text || '').trim()).filter(Boolean);
    const reasoning = thoughtParts.join('\n').trim();
    const nonThought = allParts.filter((p) => !p.thought);
    const useParts = nonThought.length ? nonThought : allParts;
    const rawText = useParts.map((p) => p.text || '').join('');
    const text = rawText || (toolCalls.length ? JSON.stringify({ toolCalls }) : '');
    const finishReason = data.candidates?.[0]?.finishReason || null;
    const blockReason = data.promptFeedback?.blockReason || null;
    const rateLimits = extractRateLimitHeaders(res.headers);
    if (!text) {
      throw Object.assign(
        new Error(`Gemini returned an empty response${blockReason ? ` (blocked: ${blockReason})` : finishReason ? ` (finishReason: ${finishReason})` : ''}`),
        { finishReason, blockReason, ...(rateLimits ? { rateLimits } : {}) },
      );
    }
    const responseModel = typeof data?.modelVersion === 'string' && data.modelVersion.trim() ? data.modelVersion.trim() : null;
    return {
      text,
      ...(reasoning ? { reasoning } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      provider: this.name,
      model,
      requestedModel: model,
      ...(responseModel ? { responseModel } : {}),
      durationMs: Date.now() - started,
      tokens: data.usageMetadata?.totalTokenCount ?? null,
      ...(rateLimits ? { rateLimits } : {}),
      finishReason,
      rawMeta: { key: maskKey(this.apiKey) },
    };
  }
}
