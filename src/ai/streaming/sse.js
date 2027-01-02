/** Incremental SSE decoder. Handles arbitrary UTF-8 and line boundaries. */
export async function* parseSseStream(body, { signal } = {}) {
  if (!body?.getReader) throw new TypeError('Streaming response body is not readable');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  let event = 'message';
  let id;
  const dispatch = () => {
    if (!data.length) { event = 'message'; return null; }
    const out = { event, data: data.join('\n'), ...(id ? { id } : {}) };
    data = []; event = 'message';
    return out;
  };
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason || new Error('Stream cancelled');
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line) { const item = dispatch(); if (item) yield item; continue; }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const valueText = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') data.push(valueText);
        else if (field === 'event') event = valueText || 'message';
        else if (field === 'id' && !valueText.includes('\0')) id = valueText;
      }
      if (done) break;
    }
    buffer += decoder.decode();
    if (buffer) {
      if (buffer.endsWith('\r')) buffer = buffer.slice(0, -1);
      if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, ''));
    }
    const item = dispatch(); if (item) yield item;
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
    reader.releaseLock?.();
  }
}
