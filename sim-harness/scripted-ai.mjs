/**
 * Deterministic AI doubles for the agent loop (no network).
 *   scriptedNativeAI(turns)  — each turn is a function (ctx) => ({ toolCalls?, text? }) or a plain object.
 *   scriptedJsonAI(turns)    — same but answers in the legacy {"tool_actions":[...]} text protocol (no native toolCalls).
 * `ctx` = { turn, prompt, tools, calls } so scripts can react to earlier tool output embedded in the prompt.
 */
export function scriptedNativeAI(turns, { delayMs = 0 } = {}) {
  const calls = [];
  return {
    calls,
    async complete(opts) {
      calls.push({ task: opts.task, tools: (opts.tools || []).map((t) => t.name), promptChars: String(opts.prompt || '').length, systemChars: String(opts.system || '').length });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const i = calls.length - 1;
      const t = turns[Math.min(i, turns.length - 1)];
      const out = typeof t === 'function' ? await t({ turn: i, prompt: opts.prompt, tools: opts.tools, calls }) : t;
      return { text: out?.text || '', ...(out?.toolCalls ? { toolCalls: out.toolCalls.map((c) => ({ name: c.name, args: c.args || {} })) } : {}), provider: 'mock', model: 'scripted' };
    },
  };
}

export function scriptedJsonAI(turns) {
  const inner = scriptedNativeAI(turns);
  return {
    calls: inner.calls,
    async complete(opts) {
      const r = await inner.complete(opts);
      if (!r.toolCalls) return r;
      return { text: JSON.stringify({ tool_actions: r.toolCalls.map((c) => ({ tool: c.name, ...c.args })) }), provider: 'mock', model: 'scripted-json' };
    },
  };
}

export const call = (name, args = {}) => ({ name, args });
export const finish = (summary = 'done') => ({ toolCalls: [call('finish', { summary })] });
