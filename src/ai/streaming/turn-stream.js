import { createStreamChunk } from './contracts.js';

/** Server-side cancellation and monotonic event sequencing for a single web chat turn. */
export class TurnStreamRegistry {
  constructor() { this.turns = new Map(); }
  begin(turnId) {
    const id = String(turnId || '').trim();
    if (!id || id.length > 128) throw new TypeError('A valid turnId is required');
    this.cancel(id, 'superseded');
    const controller = new AbortController();
    const state = { controller, seq: 0, createdAt: Date.now() };
    this.turns.set(id, state);
    return {
      signal: controller.signal,
      next: (chunk) => ({ turnId: id, seq: ++state.seq, ...chunk }),
      finish: () => { if (this.turns.get(id) === state) this.turns.delete(id); },
      cancel: (reason) => this.cancel(id, reason),
    };
  }
  cancel(turnId, reason = 'cancelled') {
    const state = this.turns.get(String(turnId));
    if (!state) return false;
    this.turns.delete(String(turnId));
    state.controller.abort(new Error(String(reason)));
    return true;
  }
  cancelAll(reason = 'shutdown') { for (const id of this.turns.keys()) this.cancel(id, reason); }
}

export function isSocketEofError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || err || '');
  return ['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'UND_ERR_SOCKET'].includes(code)
    || /\b(write\s+EOF|broken\s+pipe|EPIPE|ECONNRESET|premature\s+close|stream\s+(?:was\s+)?destroyed|write\s+after\s+end)\b/i.test(msg);
}

/** Buffers stream chunks and flushes on a bounded 16–50ms cadence. */
export class StreamFrameBatcher {
  constructor(send, { intervalMs = 32, maxBatch = 64 } = {}) {
    if (typeof send !== 'function') throw new TypeError('send callback is required');
    this.send = send;
    this.intervalMs = Math.min(50, Math.max(16, Number(intervalMs) || 32));
    this.maxBatch = Math.max(1, Math.min(256, Number(maxBatch) || 64));
    this.pending = [];
    this.timer = null;
    this.closed = false;
  }
  push(...items) {
    if (this.closed || !items.length) return;
    for (const chunk of items) {
      if (chunk !== undefined) this.pending.push(chunk);
    }
    if (!this.pending.length) return;
    if (this.pending.length >= this.maxBatch) return this.flush();
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.intervalMs);
    this.timer.unref?.();
  }
  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.length || this.closed) return;
    const batch = this.pending.splice(0, this.maxBatch);
    try {
      this.send(batch);
    } catch (err) {
      if (isSocketEofError(err)) {
        this.abort();
        return;
      }
      this.abort();
      throw err;
    }
    if (this.pending.length && !this.closed) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
      this.timer.unref?.();
    }
  }
  abort() {
    this.closed = true;
    this.pending.length = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  close() {
    try {
      this.flush();
    } catch (err) {
      if (!isSocketEofError(err)) throw err;
    } finally {
      this.abort();
    }
  }
}

export function toTurnEvent(turn, chunk) {
  return turn.next(createStreamChunk(chunk.type, chunk));
}
