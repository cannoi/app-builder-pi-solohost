/**
 * Browser client for App Builder local-first SSE stream (/api/ai/stream).
 * Ordinary users see progressive replies without waiting for full completion.
 */
(function (global) {
  function uuid() {
    if (global.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'turn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  async function readSse(response, handlers) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let eventName = 'message';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line) {
          eventName = 'message';
          continue;
        }
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
          continue;
        }
        if (line.startsWith('data:')) {
          const dataStr = line.slice(5).trim();
          let data = dataStr;
          try { data = JSON.parse(dataStr); } catch {}
          if (eventName === 'ready' && handlers.onReady) handlers.onReady(data);
          else if (eventName === 'chunk' && handlers.onChunk) handlers.onChunk(data);
          else if (handlers.onEvent) handlers.onEvent(eventName, data);
        }
      }
    }
  }

  /**
   * @param {object} opts
   * @param {string} [opts.prompt]
   * @param {Array} [opts.messages]
   * @param {string} [opts.system]
   * @param {string} [opts.modelRef]
   * @param {boolean} [opts.parseArtifacts]
   * @param {function} [opts.onText]
   * @param {function} [opts.onChunk]
   * @param {function} [opts.onArtifact]
   * @param {function} [opts.onDone]
   * @param {function} [opts.onError]
   * @returns {Promise<{text:string, modelRef:any, turnId:string}>}
   */
  async function streamChat(opts) {
    opts = opts || {};
    const turnId = opts.turnId || uuid();
    const controller = new AbortController();
    let fullText = '';
    let modelRef = null;
    let stopped = false;
    const stop = async () => {
      stopped = true;
      try {
        await fetch('/api/ai/stream/' + encodeURIComponent(turnId) + '/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      } catch {}
      try { controller.abort(); } catch {}
    };
    if (opts.signal) {
      if (opts.signal.aborted) await stop();
      else opts.signal.addEventListener('abort', () => { stop(); }, { once: true });
    }
    const res = await fetch('/api/ai/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        turnId,
        prompt: opts.prompt || '',
        system: opts.system || '',
        messages: opts.messages || null,
        modelRef: opts.modelRef || 'Auto',
        explicitModel: Boolean(opts.explicitModel),
        task: opts.task || 'USER_CHAT',
        parseArtifacts: Boolean(opts.parseArtifacts),
        streamApi: opts.streamApi || 'chat_completions',
        timeoutMs: opts.timeoutMs || 90000,
        maxTokens: opts.maxTokens || 0,
      }),
    });
    if (!res.ok || !res.body) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || err.message || ('HTTP ' + res.status));
    }
    await readSse(res, {
      onReady: (d) => { if (opts.onReady) opts.onReady(d); },
      onChunk: (chunk) => {
        if (opts.onChunk) opts.onChunk(chunk);
        if (chunk && chunk.modelRef) modelRef = chunk.modelRef;
        if (chunk && chunk.type === 'text') {
          const textDelta = chunk.delta ?? chunk.text ?? '';
          if (textDelta) {
            fullText += textDelta;
            if (opts.onText) opts.onText(textDelta, fullText, chunk);
          }
        }
        if (chunk && (chunk.type === 'artifact' || chunk.type === 'artifact_delta')) {
          if (opts.onArtifact) opts.onArtifact(chunk);
          if (global.PafArtifactStream) global.PafArtifactStream.onStreamChunk(chunk);
        }
        if (chunk && chunk.type === 'error') {
          if (opts.onError) opts.onError(chunk.error || chunk);
        }
        if (chunk && chunk.type === 'done' && opts.onDone) opts.onDone({ text: fullText, modelRef: chunk.modelRef || modelRef, turnId });
      },
    });
    return { text: fullText, modelRef, turnId, stop };
  }

  global.PafAiStream = { streamChat, uuid };
})(typeof window !== 'undefined' ? window : globalThis);
