/** Canonical provider/model and streaming contracts for the Node backend. */
export function normalizeModelRef(input = {}) {
  if (typeof input === 'string') {
    const value = input.trim();
    if (!value || value.toLowerCase() === 'auto') return { mode: 'auto', provider: null, model: null, connectionId: null };
    const separator = value.includes('/') ? '/' : ':';
    const at = value.indexOf(separator);
    return { mode: 'manual', provider: at > 0 ? value.slice(0, at).toLowerCase() : null, model: at > 0 ? value.slice(at + 1) : value, connectionId: null };
  }
  const mode = String(input.mode || (input.auto ? 'auto' : 'manual')).toLowerCase() === 'auto' ? 'auto' : 'manual';
  return {
    mode,
    provider: mode === 'auto' ? null : (String(input.provider || '').trim().toLowerCase() || null),
    model: mode === 'auto' ? null : (String(input.model || '').trim() || null),
    connectionId: mode === 'auto' ? null : (String(input.connectionId || '').trim() || null),
  };
}

export function createStreamChunk(type, fields = {}) {
  const allowed = new Set(['text', 'reasoning', 'tool_call', 'usage', 'error', 'done']);
  if (!allowed.has(type)) throw new TypeError(`Unsupported StreamChunk type: ${type}`);
  return Object.freeze({ type, ...fields });
}

/** Convert provider-neutral message history to safe chat-completions messages. */
export function normalizeMessages(messages = [], { system = '', maxContextTokens = 8192, reserveTokens = 1024 } = {}) {
  const normalized = [];
  if (system) normalized.push({ role: 'system', content: String(system) });
  for (const item of Array.isArray(messages) ? messages : []) {
    const role = ['system', 'user', 'assistant', 'tool'].includes(item?.role) ? item.role : 'user';
    if (role === 'system' && system) continue;
    const content = typeof item?.content === 'string' ? item.content : (item?.content == null ? '' : JSON.stringify(item.content));
    const message = { role, content };
    if (role === 'assistant' && Array.isArray(item.tool_calls) && item.tool_calls.length) {
      message.tool_calls = item.tool_calls
        .filter((tc) => tc && (tc.function?.name || tc.name))
        .map((tc, i) => ({
          id: String(tc.id || `call_${i + 1}`),
          type: 'function',
          function: {
            name: String(tc.function?.name || tc.name),
            arguments: typeof tc.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function?.arguments ?? tc.args ?? {}),
          },
        }));
      if (!message.tool_calls.length) delete message.tool_calls;
      else if (content === '') message.content = '';
    }
    if (role === 'tool' && item.tool_call_id) message.tool_call_id = String(item.tool_call_id);
    if ((role === 'assistant' || role === 'tool') && item.name) message.name = String(item.name);
    if (content || message.tool_calls) normalized.push(message);
  }
  // Remove leading or orphaned tool replies that do not follow a matching assistant tool_calls message.
  const cleaned = [];
  let pendingToolIds = new Set();
  for (const m of normalized) {
    if (m.role === 'tool') {
      if (!pendingToolIds.size || (m.tool_call_id && !pendingToolIds.has(m.tool_call_id))) continue;
      if (m.tool_call_id) pendingToolIds.delete(m.tool_call_id);
      cleaned.push(m);
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      pendingToolIds = new Set(m.tool_calls.map((tc) => tc.id).filter(Boolean));
      cleaned.push(m);
      continue;
    }
    // If previous assistant tool_calls had unanswered ids, strip the incomplete tool_calls metadata.
    if (pendingToolIds.size && cleaned.length) {
      const prevIdx = cleaned.findLastIndex((x) => x.role === 'assistant' && Array.isArray(x.tool_calls));
      if (prevIdx >= 0) {
        const answered = new Set(cleaned.slice(prevIdx + 1).filter((x) => x.role === 'tool').map((x) => x.tool_call_id));
        const keptCalls = cleaned[prevIdx].tool_calls.filter((tc) => answered.has(tc.id));
        if (keptCalls.length) cleaned[prevIdx] = { ...cleaned[prevIdx], tool_calls: keptCalls };
        else {
          const rest = { ...cleaned[prevIdx] };
          delete rest.tool_calls;
          if (!rest.content) rest.content = '[tool call omitted]';
          cleaned[prevIdx] = rest;
        }
      }
      pendingToolIds.clear();
    }
    cleaned.push(m);
  }
  const budget = Math.max(256, Math.floor(Number(maxContextTokens) || 8192) - Math.max(0, Number(reserveTokens) || 0));
  const estimate = (m) => Math.ceil((String(m.content || '').length + JSON.stringify(m.tool_calls || '').length) / 4) + 8;
  let used = cleaned.reduce((n, m) => n + estimate(m), 0);
  // Preserve system prompt and most recent complete conversation context (evict entire assistant+tool groups together).
  while (used > budget && cleaned.length > 1) {
    const index = cleaned[0]?.role === 'system' ? 1 : 0;
    if (index >= cleaned.length - 1) break;
    const removed = cleaned.splice(index, 1)[0];
    used -= estimate(removed);
    while (cleaned[index]?.role === 'tool') {
      const orphan = cleaned.splice(index, 1)[0];
      used -= estimate(orphan);
    }
  }
  return cleaned;
}

/** Retry only before the first yielded chunk; never splice two model answers together. */
export async function* streamWithFirstByteFailover(candidates, createStream, { signal, onCandidateFailed } = {}) {
  let lastError;
  for (const candidate of candidates || []) {
    if (signal?.aborted) throw signal.reason || new Error('Stream cancelled');
    let yielded = false;
    try {
      const iterable = await createStream(candidate, signal);
      for await (const chunk of iterable) {
        yielded = true;
        yield chunk;
      }
      return;
    } catch (error) {
      lastError = error;
      if (!yielded && typeof onCandidateFailed === 'function') {
        try { onCandidateFailed(candidate, error); } catch { /* ignore */ }
      }
      if (yielded || signal?.aborted || !isPreFirstByteRetryable(error)) throw error;
    }
  }
  throw lastError || new Error('No streaming provider candidates available');
}

export function isPreFirstByteRetryable(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const code = String(error?.code || '').toUpperCase();
  return [402, 429, 503, 502, 504, 404].includes(status)
    || ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'MODEL_OR_ENDPOINT_UNAVAILABLE', 'QUOTA_EXHAUSTED'].includes(code)
    || /timeout|temporarily unavailable|rate.?limit|quota|insufficient[_ ]?(?:balance|credit|quota)|not found|no such model/i.test(String(error?.message || ''));
}
