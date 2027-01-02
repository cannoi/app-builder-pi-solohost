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

/**
 * Compact noisy error logs and stack traces into a concise, high-signal digest
 * (deduplicates repeated lines, prioritizes Error/TypeError/SyntaxError/assert lines
 * and non-node_modules stack frames) so debugging calls don't burn 25k+ tokens.
 */
export function compactErrorAndStackDigest(raw = '', maxChars = 1800) {
  const lines = String(raw || '').split(/\r?\n/);
  const seen = new Set();
  const kept = [];
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const norm = line.trim();
    if (!norm) continue;
    // Skip deep internal node/dependency stack frames unless nothing else exists
    if (/^\s*at\s+.*(?:node:internal|node_modules\/)/.test(line) && kept.length >= 6) continue;
    if (seen.has(norm)) continue;
    seen.add(norm);
    kept.push(line.length > 260 ? `${line.slice(0, 260)}…` : line);
    if (kept.join('\n').length >= maxChars) break;
  }
  const out = kept.join('\n');
  return out.length > maxChars ? `${out.slice(0, maxChars)}\n...[compacted]` : out;
}

/**
 * Group a multi-turn agent message list into atomic units so compaction never
 * splits an `assistant.tool_calls` message from its matching `tool` responses.
 */
function groupAgentMessages(messages = []) {
  const groups = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const unit = [m];
      while (i + 1 < messages.length && messages[i + 1]?.role === 'tool') {
        i += 1;
        unit.push(messages[i]);
      }
      groups.push(unit);
    } else {
      groups.push([m]);
    }
  }
  return groups;
}

function estimateMsgChars(m) {
  const c = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
  const tc = Array.isArray(m?.tool_calls) ? JSON.stringify(m.tool_calls) : '';
  return c.length + tc.length + 16;
}

function trimToolResultContent(content, cap) {
  const str = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  if (str.length <= cap) return str;
  const head = Math.max(80, Math.round(cap * 0.78));
  return `${str.slice(0, head)}\n...[trimmed ${str.length - head} chars]`;
}

/**
 * Compact native multi-turn agent `messages[]` while preserving:
 * 1) the initial user goal message,
 * 2) atomic assistant.tool_calls + tool response groups,
 * 3) a compact summary of older evicted turns (files read/written/errors/decisions).
 *
 * @returns {{ messages: object[], compacted: boolean, droppedGroups: number, summary: string, visibleToolCallIds: Set<string> }}
 */
export function compactAgentMessages(messages = [], {
  keepRecentGroups = 6,
  maxChars = 28000,
  olderResultCap = 900,
  recentResultCap = 4500,
  digest = null,
} = {}) {
  const list = Array.isArray(messages) ? messages.filter(Boolean) : [];
  if (!list.length) {
    return { messages: [], compacted: false, droppedGroups: 0, summary: '', visibleToolCallIds: new Set() };
  }
  const goalMsg = list[0]?.role === 'user' ? list[0] : null;
  const rest = goalMsg ? list.slice(1) : list;
  const groups = groupAgentMessages(rest);

  const buildSummary = (droppedGroups) => {
    const readFiles = new Set(Array.isArray(digest?.alreadyInspected) ? digest.alreadyInspected : []);
    const writtenFiles = new Set(Array.isArray(digest?.alreadyWritten) ? digest.alreadyWritten : []);
    const errors = new Set(Array.isArray(digest?.recentErrors) ? digest.recentErrors : []);
    const callById = new Map();
    for (const grp of droppedGroups) {
      for (const m of grp) {
        if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            const name = tc?.function?.name || tc?.name || '';
            let args = {};
            try {
              const raw = tc?.function?.arguments ?? tc?.args ?? {};
              args = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
            } catch { args = {}; }
            if (tc?.id) callById.set(String(tc.id), { name, args });
            const p = args?.path || args?.file;
            if (p && ['read_file', 'read_range', 'inspect_package', 'inspect_compose', 'inspect_config_options'].includes(name)) {
              readFiles.add(String(p));
            }
            if (p && ['write_file', 'search_replace', 'set_theme_tokens', 'move_file', 'delete_file'].includes(name)) {
              writtenFiles.add(String(p));
            }
          }
        } else if (m.role === 'tool') {
          const info = callById.get(String(m.tool_call_id || ''));
          try {
            const parsed = typeof m.content === 'string' ? JSON.parse(m.content) : m.content;
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === false && parsed.error) errors.add(String(parsed.error).slice(0, 140));
              if (info?.name === 'batch_write_files' && Array.isArray(parsed.written)) {
                for (const w of parsed.written) if (w?.path) writtenFiles.add(String(w.path));
              }
            }
          } catch { /* ignore non-JSON tool payload */ }
        }
      }
    }
    const parts = [];
    if (droppedGroups.length) parts.push(`${droppedGroups.length} earlier turns compacted.`);
    if (writtenFiles.size) parts.push(`Already edited: ${[...writtenFiles].slice(0, 20).join(', ')}`);
    if (readFiles.size) parts.push(`Already inspected: ${[...readFiles].slice(0, 20).join(', ')}`);
    if (errors.size) parts.push(`Recent errors: ${[...errors].slice(-4).join(' | ')}`);
    return parts.join('\n');
  };

  let kept = groups.slice();
  const dropped = [];
  const keepCount = Math.max(2, Number(keepRecentGroups) || 6);
  if (kept.length > keepCount) {
    dropped.push(...kept.splice(0, kept.length - keepCount));
  }

  const measure = (arr, summaryStr) => (
    (goalMsg ? estimateMsgChars(goalMsg) : 0)
    + (summaryStr ? summaryStr.length + 32 : 0)
    + arr.reduce((sum, g) => sum + g.reduce((s, m) => s + estimateMsgChars(m), 0), 0)
  );

  // Trim oversized tool payloads in older kept groups before evicting whole groups.
  let summary = dropped.length ? buildSummary(dropped) : '';
  const mapGroupCaps = (arr) => arr.map((grp, idx) => {
    const cap = idx >= arr.length - 2 ? recentResultCap : olderResultCap;
    return grp.map((m) => (m.role === 'tool' ? { ...m, content: trimToolResultContent(m.content, cap) } : m));
  });
  let normalizedGroups = mapGroupCaps(kept);

  while (normalizedGroups.length > 2 && measure(normalizedGroups, summary) > maxChars) {
    const ev = normalizedGroups.shift();
    if (ev) dropped.push(ev);
    summary = buildSummary(dropped);
  }

  // Last-resort trim of the newest kept tool outputs if still above hard budget.
  if (measure(normalizedGroups, summary) > maxChars) {
    normalizedGroups = normalizedGroups.map((grp) => grp.map((m) => (
      m.role === 'tool' ? { ...m, content: trimToolResultContent(m.content, 800) } : m
    )));
  }

  const out = [];
  if (goalMsg) out.push(goalMsg);
  if (summary) {
    out.push({
      role: 'user',
      content: `[Earlier conversation summary — authoritative working memory; edits listed here are already applied on disk]\n${summary}`,
    });
  }
  const visibleToolCallIds = new Set();
  for (const grp of normalizedGroups) {
    for (const m of grp) {
      out.push(m);
      if (m.role === 'tool' && m.tool_call_id) {
        const text = typeof m.content === 'string' ? m.content : '';
        if (!text.includes('...[trimmed ')) visibleToolCallIds.add(String(m.tool_call_id));
      }
    }
  }
  return {
    messages: out,
    compacted: dropped.length > 0,
    droppedGroups: dropped.length,
    summary,
    visibleToolCallIds,
  };
}

