/**
 * Deterministic lifecycle hooks for the Unified Agent Runtime.
 * Hooks observe/validate lifecycle events; they are not an authorization layer.
 * Tool executors must continue enforcing path, command, network and secret policy.
 */
const VALID_EVENTS = new Set([
  'task:start', 'task:complete', 'task:paused', 'task:error',
  'stage:start', 'stage:complete', 'stage:error',
  'tool:before', 'tool:after', 'tool:error',
  'file:before_write', 'file:after_write',
  'verification:complete', 'checkpoint:saved',
  'recovery:start', 'recovery:complete',
]);

export function createAgentLifecycleHooks({ defaultTimeoutMs = 1500, maxListeners = 64 } = {}) {
  const listeners = new Map();
  let sequence = 0;
  return {
    on(event, handler, { priority = 0, timeoutMs = defaultTimeoutMs, id = null } = {}) {
      if (!VALID_EVENTS.has(event) || typeof handler !== 'function') throw new TypeError('Invalid lifecycle hook registration');
      const list = listeners.get(event) || [];
      if (list.length >= maxListeners) throw new Error(`Too many hooks for ${event}`);
      const entry = { id: id || `hook_${++sequence}`, handler, priority: Number(priority) || 0, timeoutMs: Math.max(50, Math.min(10_000, Number(timeoutMs) || defaultTimeoutMs)) };
      list.push(entry);
      list.sort((a, b) => b.priority - a.priority);
      listeners.set(event, list);
      return () => { const current = listeners.get(event) || []; listeners.set(event, current.filter((x) => x !== entry)); };
    },
    async emit(event, payload = {}) {
      if (!VALID_EVENTS.has(event)) return { event, results: [], errors: [] };
      const results = [];
      const errors = [];
      for (const hook of [...(listeners.get(event) || [])]) {
        let timer;
        try {
          const result = await Promise.race([
            Promise.resolve().then(() => hook.handler(Object.freeze({ ...payload, event }))),
            new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Lifecycle hook timed out'), { code: 'HOOK_TIMEOUT' })), hook.timeoutMs); }),
          ]);
          results.push({ id: hook.id, ok: true, result });
        } catch (err) {
          errors.push({ id: hook.id, code: err?.code || 'HOOK_ERROR', error: String(err?.message || err).slice(0, 240) });
        } finally { if (timer) clearTimeout(timer); }
      }
      return { event, results, errors };
    },
    list() { return [...listeners.entries()].flatMap(([event, list]) => list.map(({ id, priority, timeoutMs }) => ({ event, id, priority, timeoutMs }))); },
  };
}

export const AGENT_LIFECYCLE_EVENTS = Object.freeze([...VALID_EVENTS]);

/** Shared hook bus used by the canonical runtime; extensions register listeners here. */
export const agentLifecycleHooks = createAgentLifecycleHooks();
