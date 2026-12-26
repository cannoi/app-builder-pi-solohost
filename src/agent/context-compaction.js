/**
 * Context compaction for long chat / agent transcripts (Dyad-inspired, lightweight).
 * Keeps recent turns full; summarizes older turns into short bullets so models stay on-task
 * without dumping entire history into every call.
 */

const DEFAULT_KEEP_RECENT = 8;
const DEFAULT_MAX_CHARS = 24000;

function asText(msg) {
  if (msg == null) return '';
  if (typeof msg === 'string') return msg;
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
  }
  if (typeof msg.text === 'string') return msg.text;
  if (typeof msg.reply === 'string') return msg.reply;
  try {
    return JSON.stringify(msg);
  } catch {
    return String(msg);
  }
}

function roleOf(msg) {
  return String(msg?.role || msg?.speaker || msg?.from || 'user').toLowerCase();
}

/**
 * Compact a list of chat messages for model context.
 * @param {Array<object|string>} messages
 * @param {{ keepRecent?: number, maxChars?: number, language?: string }} [opts]
 * @returns {{ messages: object[], compacted: boolean, dropped: number, summary: string }}
 */
export function compactChatMessages(messages = [], opts = {}) {
  const keepRecent = Math.max(2, Number(opts.keepRecent) || DEFAULT_KEEP_RECENT);
  const maxChars = Math.max(4000, Number(opts.maxChars) || DEFAULT_MAX_CHARS);
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [];
  if (list.length <= keepRecent) {
    return { messages: list, compacted: false, dropped: 0, summary: '' };
  }

  const recent = list.slice(-keepRecent);
  const older = list.slice(0, -keepRecent);

  const bullets = [];
  for (const m of older) {
    const role = roleOf(m);
    const text = asText(m).replace(/\s+/g, ' ').trim().slice(0, 220);
    if (!text) continue;
    bullets.push(`- [${role}] ${text}`);
    if (bullets.length >= 40) break;
  }
  const summary = bullets.length
    ? `Earlier conversation (compacted, ${older.length} turns):\n${bullets.join('\n')}`
    : '';

  const summaryMsg = summary
    ? { role: 'system', content: summary, _compacted: true }
    : null;

  let out = summaryMsg ? [summaryMsg, ...recent] : [...recent];

  // Hard char budget: drop oldest recent (except last 2) if still too large
  const totalChars = () => out.reduce((n, m) => n + asText(m).length, 0);
  while (out.length > 3 && totalChars() > maxChars) {
    // remove first non-summary message
    const idx = out.findIndex((m, i) => i > 0 || !m?._compacted);
    if (idx < 0) break;
    // prefer dropping from front of recent block
    if (out[0]?._compacted && out.length > 3) {
      out.splice(1, 1);
    } else {
      out.shift();
    }
  }

  return {
    messages: out,
    compacted: true,
    dropped: older.length,
    summary,
  };
}

/**
 * Compact agent tool transcript for a follow-up model call.
 */
export function compactToolTranscript(transcript = [], keepRecent = 4) {
  const list = Array.isArray(transcript) ? transcript : [];
  if (list.length <= keepRecent) return list;
  const recent = list.slice(-keepRecent);
  const older = list.slice(0, -keepRecent);
  const summary = {
    iteration: 0,
    compacted: true,
    note: `${older.length} earlier tool batches omitted; results were already applied to working memory / files.`,
    toolsUsed: older.flatMap((t) => (t.actions || []).map((a) => a.tool)).slice(0, 30),
  };
  return [summary, ...recent];
}

export function compactToolTranscriptSemantic(transcript = [], { keepRecent = 2, resultCharCap = 1400, customTools = [] } = {}) {
  const list = Array.isArray(transcript) ? transcript : [];
  const filesRead = new Set();
  const filesWritten = new Set();
  const writeOutcomes = new Map();
  const discoveredCustomTools = new Set(Array.isArray(customTools) ? customTools.map(String).filter(Boolean) : []);
  const errors = [];
  const recordOutcome = (p, status) => {
    if (!p) return;
    const key = String(p);
    writeOutcomes.set(key, status);
    if (status === 'created' || status === 'modified') filesWritten.add(key);
  };
  for (const turn of list) {
    const actions = turn.actions || [];
    const results = turn.results || [];
    for (let i = 0; i < actions.length; i += 1) {
      const act = actions[i];
      const res = results[i];
      const p = act?.path || act?.file || act?.target;
      if (act?.tool === 'create_sandbox_tool' && res?.ok !== false && (res?.toolName || act?.name)) {
        discoveredCustomTools.add(String(res?.toolName || act?.name));
      }
      if (act?.tool === 'list_sandbox_tools' && Array.isArray(res?.tools)) {
        for (const t of res.tools) if (t?.name) discoveredCustomTools.add(String(t.name));
      }
      if (act?.tool === 'batch_write_files') {
        const writtenItems = Array.isArray(res?.written) ? res.written : (Array.isArray(res?.results) ? res.results : []);
        for (const item of writtenItems) {
          if (!item?.path) continue;
          if (item.ok === false) recordOutcome(item.path, 'failed');
          else if (item.unchanged === true || item.changed === false) recordOutcome(item.path, 'unchanged');
          else recordOutcome(item.path, item.created ? 'created' : 'modified');
        }
        const failedItems = Array.isArray(res?.failed) ? res.failed : [];
        for (const item of failedItems) {
          if (item?.path) recordOutcome(item.path, 'failed');
        }
        continue;
      }
      if (!p) continue;
      if (['read_file', 'inspect_package', 'inspect_compose', 'inspect_config_options'].includes(act.tool)) filesRead.add(String(p));
      if (['write_file', 'search_replace', 'move_file', 'delete_file'].includes(act.tool)) {
        if (res && res.ok === false) recordOutcome(p, 'failed');
        else if (res && (res.unchanged === true || res.changed === false)) recordOutcome(p, 'unchanged');
        else if (res && res.ok !== false) recordOutcome(p, res.created ? 'created' : 'modified');
        else filesWritten.add(String(p));
      }
    }
    for (const res of results) {
      if (res && res.ok === false && res.error) errors.push(String(res.error).slice(0, 140));
    }
  }
  const kept = list.slice(-Math.max(1, keepRecent)).map((t) => ({
    i: t.iteration,
    calls: (t.actions || []).map((a) => ({
      ...a,
      content: a.content ? `[${String(a.content).length} chars]` : undefined,
      newContent: a.newContent ? `[${String(a.newContent).length} chars]` : undefined,
      files: Array.isArray(a.files)
        ? a.files.map((f) => ({ path: f?.path, content: f?.content ? `[${String(f.content).length} chars]` : undefined }))
        : undefined,
    })),
    results: (t.results || []).map((r) => (r && typeof r === 'object'
      ? {
          ...r,
          content: typeof r.content === 'string' && r.content.length > resultCharCap
            ? `${r.content.slice(0, Math.round(resultCharCap * 0.72))}\n...[trimmed ${r.content.length - resultCharCap} chars]...`
            : r.content,
        }
      : r)),
    ...(t.blocked ? { blocked: t.blocked } : {}),
  }));
  const olderCount = Math.max(0, list.length - kept.length);
  const digest = {
    alreadyInspected: [...filesRead].slice(0, 24),
    alreadyWritten: [...filesWritten].slice(0, 24),
    ...(writeOutcomes.size ? { writeOutcomes: [...writeOutcomes.entries()].slice(-24).map(([path, status]) => ({ path, status })) } : {}),
    ...(discoveredCustomTools.size ? { customSandboxTools: [...discoveredCustomTools].slice(0, 16) } : {}),
    ...(errors.length ? { recentErrors: [...new Set(errors)].slice(-4) } : {}),
    ...(olderCount > 0 ? { omittedTurns: olderCount } : {}),
  };
  return { digest, recent: kept };
}

/**
 * Build a single context string from messages with compaction.
 */
export function buildCompactContextString(messages = [], opts = {}) {
  const { messages: compact, summary } = compactChatMessages(messages, opts);
  const parts = [];
  for (const m of compact) {
    const role = roleOf(m);
    const text = asText(m).trim();
    if (!text) continue;
    parts.push(`${role.toUpperCase()}:\n${text}`);
  }
  return parts.join('\n\n').slice(0, opts.maxChars || DEFAULT_MAX_CHARS);
}
