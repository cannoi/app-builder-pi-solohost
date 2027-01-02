/**
 * Native tool-calling agent loop (v1.41, Dyad-style).
 *
 * The model receives real function-calling `tools` (see tool-schemas.js) through the existing AI gateway
 * (`ai.complete({ tools, toolChoice })`, which every provider already supports) and answers with `toolCalls`.
 * The host executes them, appends results to a bounded transcript and loops until the model calls `finish`,
 * answers with plain text, or a budget/guard trips.
 *
 * Compatibility: providers/models that ignore `tools` and reply with the older JSON `{ "tool_actions": [...] }`
 * protocol are still understood (same executor), so one loop serves every provider the Hub can route to.
 *
 * Guards: iteration + tool-call + write budgets, repeated-batch detector, consecutive-failure breaker,
 * plan-only write blocking, cancellation (AbortSignal), same-turn read tools run concurrently.
 */
import { createHash } from 'node:crypto';
import { compactToolTranscriptSemantic, compactAgentMessages } from './context-compaction.js';
import { toolsFor, allowedToolNames, CONCURRENT_READ_TOOL_NAMES } from './tool-schemas.js';
import { isWeakCodingModel } from '../ai/hub/model-strength.js';

export const NATIVE_LOOP_LIMITS = Object.freeze({
  maxIterations: 12,
  maxToolCalls: 60,
  maxWrites: 40,
  maxCallsPerTurn: 8,
  maxConsecutiveFailures: 4,
  maxReadOnlyConsecutive: 2,
  // A5: slightly higher base; stop only on sustained zero progress
  maxNoWriteIterations: 4,
  progressExtendIterations: 4,
  maxProgressExtensions: 3,
  maxTotalTokens: 180_000,
});

const READ_SET = new Set(CONCURRENT_READ_TOOL_NAMES);
const MUTATING_WRITE_TOOLS = new Set(['search_replace', 'set_theme_tokens', 'write_file', 'batch_write_files', 'delete_file', 'move_file', 'install_dependency', 'restore_snapshot']);
const WRITE_GATE_TOOLS = new Set(['write_file', 'batch_write_files', 'search_replace', 'set_theme_tokens', 'delete_file', 'move_file', 'install_dependency']);
const POST_WRITE_VERIFY_TOOLS = new Set(['syntax_check', 'run_command', 'preview_request', 'browser_check', 'browser_assert', 'browser_console_network']);
const keyOf = (actions) => createHash('sha256').update(JSON.stringify(actions)).digest('hex').slice(0, 20);

function extractEmbeddedToolJson(text) {
  if (typeof text !== 'string' || !text.trim()) return { parsed: null, cleaned: '' };
  const raw = text.trim();
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const parseObj = (str) => {
    try {
      const obj = JSON.parse(str);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch { /* ignore */ }
    return null;
  };
  let parsed = candidate.startsWith('{') ? parseObj(candidate) : null;
  if (!parsed && /(?:tool_actions|toolCalls|"actions"\s*:)/i.test(raw)) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) parsed = parseObj(raw.slice(start, end + 1));
  }
  const hasToolPayload = Boolean(
    parsed && (
      Array.isArray(parsed.toolCalls)
      || Array.isArray(parsed.tool_actions)
      || Array.isArray(parsed.actions)
      || Array.isArray(parsed.tools)
    ),
  );
  if (!hasToolPayload) {
    // Also strip any stray fenced JSON blocks that contain raw toolCalls/tool_actions keys.
    const cleaned = raw.replace(/```(?:json)?\s*\{[\s\S]*?(?:toolCalls|tool_actions)[\s\S]*?\}\s*```/gi, '').trim();
    return { parsed: null, cleaned };
  }
  let cleaned = raw;
  if (fenced) cleaned = '';
  else {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) {
      cleaned = `${raw.slice(0, start)} ${raw.slice(end + 1)}`.replace(/\s{2,}/g, ' ').trim();
    }
  }
  return { parsed, cleaned };
}

function stripRawToolJson(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const { cleaned } = extractEmbeddedToolJson(text);
  return cleaned
    .replace(/\{\s*"(?:toolCalls|tool_actions)"\s*:\s*\[[\s\S]*?\]\s*\}/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normalizeActionItem(item) {
  if (!item || typeof item !== 'object') return null;
  const tool = String(item.tool || item.name || '').trim().slice(0, 80);
  if (!tool) return null;
  const args = item.args && typeof item.args === 'object' ? item.args : (item.arguments && typeof item.arguments === 'object' ? item.arguments : {});
  return { ...item, ...args, tool };
}

function toActions(res, limit, { strictTools = false, iteration = 0 } = {}) {
  const native = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
  if (native.length) {
    const valid = native.filter((c) => c && c.name).slice(0, limit);
    return {
      source: 'native',
      cleanedText: stripRawToolJson(String(res?.text || '')),
      actions: valid.map((c, idx) => ({
        ...(c.args && typeof c.args === 'object' ? c.args : {}),
        tool: String(c.name).slice(0, 80),
        __callId: c.id ? String(c.id) : `call_${iteration}_${idx + 1}`,
      })),
    };
  }
  const rawText = typeof res?.text === 'string' ? res.text : '';
  const { parsed: textJson, cleaned: cleanedText } = extractEmbeddedToolJson(rawText);
  // In strictTools mode, never execute legacy JSON text fallback, but ALWAYS strip raw tool JSON so it never reaches users.
  if (strictTools) return { source: 'none', cleanedText: stripRawToolJson(rawText), actions: [] };
  const json = (res?.json && typeof res.json === 'object') ? res.json : textJson;
  const rawList = json?.toolCalls || json?.tool_actions || json?.actions || json?.tools;
  if (Array.isArray(rawList) && rawList.length) {
    const actions = rawList.map(normalizeActionItem).filter(Boolean).slice(0, limit);
    if (actions.length) {
      return { source: 'json', cleanedText, actions };
    }
  }
  return { source: 'none', cleanedText, actions: [] };
}

function compactValueForBudget(value, strCap, arrCap, depth = 0) {
  if (typeof value === 'string') {
    if (value.length <= strCap) return value;
    const head = Math.max(40, Math.round(strCap * 0.78));
    return `${value.slice(0, head)}...[trimmed ${value.length - head} chars]`;
  }
  if (Array.isArray(value)) {
    if (depth >= 4) return value.slice(0, 5);
    const sliced = value.slice(0, arrCap).map((item) => compactValueForBudget(item, strCap, Math.max(5, Math.floor(arrCap / 2)), depth + 1));
    if (value.length > arrCap) sliced.push(`[+${value.length - arrCap} more items]`);
    return sliced;
  }
  if (value && typeof value === 'object') {
    if (depth >= 4) return '[object]';
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = compactValueForBudget(v, k === 'content' ? Math.max(strCap, 320) : strCap, arrCap, depth + 1);
    }
    return out;
  }
  return value;
}

function normReadCachePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function readCacheKeyForAction(action) {
  const p = normReadCachePath(action?.path || action?.file || '');
  if (!p) return '';
  const start = action?.startLine ?? action?.start ?? '';
  const end = action?.endLine ?? action?.end ?? '';
  return `${p}#${start}-${end}`;
}

function collectVisibleReadKeys(recentTurns = []) {
  const visible = new Set();
  for (const turn of recentTurns) {
    const calls = Array.isArray(turn?.calls) ? turn.calls : [];
    const results = Array.isArray(turn?.results) ? turn.results : [];
    for (let i = 0; i < calls.length; i += 1) {
      const c = calls[i];
      const r = results[i];
      if (
        c?.tool === 'read_file'
        && r
        && r.ok !== false
        && !r.cachedUnchanged
        && typeof r.content === 'string'
        && r.content.length > 0
        && !/\.\.\.\[trimmed \d+ chars\]/.test(r.content)
      ) {
        const ck = readCacheKeyForAction(c);
        if (ck) visible.add(ck);
      }
    }
  }
  return visible;
}

function historyBlock(transcript, {
  forceWrite = false,
  iteration = 1,
  maxIterations = 12,
  toolCalls = 0,
  maxToolCalls = 60,
  writesChanged = 0,
  writesUnchanged = 0,
  writesFailed = 0,
  activeStrategy = '',
  customTools = [],
} = {}) {
  const { digest, recent } = compactToolTranscriptSemantic(transcript, {
    keepRecent: forceWrite ? 2 : 2,
    resultCharCap: forceWrite ? 1400 : 1000,
    customTools,
  });
  const stateLines = [
    `iteration: ${iteration}/${maxIterations} | toolCalls: ${toolCalls}/${maxToolCalls} | writesChanged: ${writesChanged} | writesUnchanged: ${writesUnchanged} | writesFailed: ${writesFailed}${activeStrategy ? ` | strategy: ${activeStrategy}` : ''}`,
    ...(digest.alreadyInspected?.length ? [`alreadyInspected: ${digest.alreadyInspected.slice(0, 16).join(', ')}`] : []),
    ...(digest.alreadyWritten?.length ? [`alreadyWritten: ${digest.alreadyWritten.slice(0, 16).join(', ')}`] : []),
    ...(digest.customSandboxTools?.length ? [`customSandboxTools: ${digest.customSandboxTools.join(', ')}`] : []),
    ...(digest.recentErrors?.length ? [`recentErrors: ${digest.recentErrors.join(' | ')}`] : []),
  ];
  const stateHeader = `\n\nWORKSPACE STATE:\n${stateLines.join('\n')}`;
  if (!transcript.length) {
    return {
      text: digest.customSandboxTools?.length ? stateHeader : '',
      visibleReadKeys: new Set(),
    };
  }
  const maxChars = forceWrite ? 7000 : 8000;
  let keptRecent = recent.slice();
  const baseDigest = { ...digest };
  let serialized = JSON.stringify({ digest: baseDigest, recent: keptRecent });

  // Step 1: compact OLDER turns in `recent` per entry first, preserving the newest turn intact.
  const tiers = [
    { strCap: 400, arrCap: 15 },
    { strCap: 180, arrCap: 6 },
    { strCap: 90, arrCap: 3 },
  ];
  for (const tier of tiers) {
    if (serialized.length <= maxChars || keptRecent.length <= 1) break;
    keptRecent = keptRecent.map((turn, idx) => (idx < keptRecent.length - 1 ? compactValueForBudget(turn, tier.strCap, tier.arrCap) : turn));
    serialized = JSON.stringify({ digest: baseDigest, recent: keptRecent });
  }
  // Step 2: drop older turns if still over budget so the newest turn stays intact and JSON remains valid.
  while (serialized.length > maxChars && keptRecent.length > 1) {
    keptRecent = keptRecent.slice(1);
    baseDigest.omittedTurns = Number(baseDigest.omittedTurns || 0) + 1;
    serialized = JSON.stringify({ digest: baseDigest, recent: keptRecent });
  }
  // Step 3: only if the SINGLE newest turn itself exceeds budget, compact it per entry (never raw slice JSON!).
  for (const tier of [{ strCap: 900, arrCap: 20 }, { strCap: 420, arrCap: 10 }, { strCap: 200, arrCap: 5 }]) {
    if (serialized.length <= maxChars) break;
    keptRecent = keptRecent.map((turn) => compactValueForBudget(turn, tier.strCap, tier.arrCap));
    serialized = JSON.stringify({ digest: baseDigest, recent: keptRecent });
  }
  // Step 4: last-resort digest trim while keeping valid JSON structure.
  if (serialized.length > maxChars) {
    const slimDigest = {
      ...(baseDigest.alreadyWritten?.length ? { alreadyWritten: baseDigest.alreadyWritten.slice(-8) } : {}),
      ...(baseDigest.recentErrors?.length ? { recentErrors: baseDigest.recentErrors.slice(-2) } : {}),
      ...(baseDigest.omittedTurns ? { omittedTurns: baseDigest.omittedTurns } : {}),
    };
    keptRecent = keptRecent.map((turn) => compactValueForBudget(turn, 120, 3));
    serialized = JSON.stringify({ digest: slimDigest, recent: keptRecent });
  }

  return {
    text: `${stateHeader}\n\nTOOL HISTORY (authoritative working memory; use read_range if a previously inspected file's content was trimmed and exact lines are needed for search_replace):\n${serialized}`,
    visibleReadKeys: collectVisibleReadKeys(keptRecent),
  };
}

/**
 * Deterministic zero-AI-call failure classifier for autonomous strategy adaptation.
 * Maps failed tool results to a single concise corrective strategy pivot.
 */
export function classifyToolFailurePivot(results = []) {
  const failed = (Array.isArray(results) ? results : []).filter((r) => r && r.ok === false);
  if (!failed.length) return null;
  for (const r of failed) {
    const code = String(r.code || '').toUpperCase();
    const err = String(r.error || r.message || '');
    const blob = `${code} ${err}`;
    if (/SEARCH_REPLACE|NO_MATCH|TARGET_NOT_FOUND|REPLACE_FAILED|could not find.*match/i.test(blob)) {
      const target = r.path || r.file || '';
      return {
        strategy: 'read_before_patch',
        hint: `ADAPT STRATEGY (read_before_patch): search_replace failed to match${target ? ` in ${target}` : ''}. Call read_range on the exact target lines (or read_file if small) first, then retry with the exact verbatim snippet.`,
      };
    }
    if (/^AST_|SYNTAX_ERROR|DUPLICATE_DECLARATION|IMPORT_CONFLICT|UNEXPECTED_TOKEN|JSON_INVALID|YAML_INVALID/i.test(blob)) {
      const target = r.path || r.file || '';
      return {
        strategy: 'fix_ast_syntax',
        hint: `ADAPT STRATEGY (fix_ast_syntax): edit introduced a syntax/AST conflict${target ? ` in ${target}` : ''}. Fix only the duplicate import/declaration or syntax error reported above, then verify with node.check.`,
      };
    }
    if (/ANTI_TRUNCATE|WEAK_MODEL_CRITICAL_OVERWRITE/i.test(blob)) {
      const target = r.path || r.file || '';
      return {
        strategy: 'surgical_edit',
        hint: `ADAPT STRATEGY (surgical_edit): full overwrite was blocked to protect existing code${target ? ` (${target})` : ''}. Use targeted search_replace edits instead of replacing the entire file.`,
      };
    }
    if (/ENOENT|FILE_NOT_FOUND|NOT_FOUND|does not exist/i.test(blob)) {
      return {
        strategy: 'discover_paths',
        hint: 'ADAPT STRATEGY (discover_paths): requested file path does not exist. Call list_files or get_workspace_status to verify exact relative paths before editing.',
      };
    }
    if (/PERMISSION_DENIED|FORBIDDEN|OUT_OF_SCOPE|READ_ONLY|Tool not available/i.test(blob)) {
      return null; // Security boundary — never nudge the model to bypass permissions
    }
  }
  return null;
}

/**
 * @param {object} o
 * @param {{ complete: Function }} o.ai  AIGateway-like (complete({task,system,prompt,tools,toolChoice,...}))
 * @param {(actions: object[]) => Promise<object[]>} o.executeTools  host executor (see execute-bridge.js)
 */
export async function runNativeToolLoop({
  ai,
  executeTools,
  prompt,
  system = '',
  task = 'AGENT_LOOP',
  projectId = null,
  allowWrite = false,
  allowExec = false,
  includeIntel = false,
  allowWeb = false,
  allowBrowser = false,
  allowDbProbe = false,
  planOnly = false,
  profile = 'full',
  strictTools = false,
  requireCompletion = false,
  maxPlainTextNudges = 2,
  completionCheck = null,
  limits = {},
  signal = null,
  avoidModels = [],
  preferredTier = 'auto',
  preferStrongModel = false,
  allowModelEscalation = true,
  lockModel = null,
  expandWorkspace = false,
  allowTemplateRedesign = false,
  customTools = [],
  getCustomTools = null,
  useNativeMessages = process.env.BUILDER_NATIVE_MESSAGES !== '0',
  onProgress = () => {},
  onMemory = async () => {},
} = {}) {
  if (!ai || typeof ai.complete !== 'function') throw new Error('runNativeToolLoop requires ai.complete');
  if (typeof executeTools !== 'function') throw new Error('runNativeToolLoop requires executeTools');
  const L = {
    ...NATIVE_LOOP_LIMITS,
    ...Object.fromEntries(
      Object.entries(limits || {}).filter(([k, v]) => (
        v !== null && v !== undefined && Number.isFinite(Number(v))
        && (k === 'maxReadOnlyConsecutive' ? Number(v) >= 0 : Number(v) > 0)
      )),
    ),
  };
  const scope = { allowWrite, allowExec, includeIntel, allowWeb, allowBrowser, allowDbProbe, planOnly, profile };
  const tools = toolsFor(scope);
  const allowed = allowedToolNames(scope);

  const transcript = [];
  const nativeMessages = [];
  const callIdToReadKey = new Map();
  const usedCallIds = new Set();
  let nativeMessagesActive = Boolean(useNativeMessages);
  const seen = new Set();
  const sessionAvoid = new Set(Array.isArray(avoidModels) ? avoidModels.filter(Boolean).map(String) : []);
  const rawPreferredTier = String(preferredTier || 'auto').trim() || 'auto';
  const effectivePreferredTier = rawPreferredTier !== 'auto' ? rawPreferredTier : (preferStrongModel ? 'strong' : 'auto');
  let repeatedBatchCount = 0;
  let toolCalls = 0;
  let writes = 0;
  let writesChanged = 0;
  let writesUnchanged = 0;
  let writesFailed = 0;
  let zeroProgressTurns = 0;
  let writeGuardFeedbackTurns = 0;
  let effectiveMaxIterations = L.maxIterations;
  let failStreak = 0;
  let aiCalls = 0;
  let tokensUsed = 0;
  let plainTextNudges = 0;
  let sources = new Set();
  let lastProvider = '';
  let lastModel = '';
  let lastError = '';
  let lastErrorCode = '';
  let lastErrorObj = null;
  let summary = '';
  let finalText = '';
  let stopReason = 'iteration_limit';
  let nudgeNote = '';
  const readCache = new Map();
  const MAX_READ_CACHE_BODY_CHARS = 24_000;
  let lastVisibleReadKeys = new Set();
  let readCacheHits = 0;
  let readCacheSavedBytes = 0;
  let redundantReadTurns = 0;
  let verifiedAfterLastWrite = true;
  let verifyGateNudges = 0;
  let progressExtensionsUsed = 0;
  const maxProgressExtensions = Math.max(1, Math.min(5, Number(L.maxProgressExtensions ?? 3)));
  const maxSafetyIterations = Math.max(L.maxIterations, L.maxIterations + maxProgressExtensions * Number(L.progressExtendIterations || 4));
  const loopStartedAt = Date.now();
  const strategyPivots = [];
  const usedPivotClasses = new Set();
  let activeStrategy = 'direct';

  const normCachePath = normReadCachePath;
  const readCacheKeyOf = readCacheKeyForAction;
  const invalidatePath = (p) => {
    const norm = normCachePath(p);
    if (!norm) return;
    for (const k of [...readCache.keys()]) {
      if (k === norm || k.startsWith(`${norm}#`)) readCache.delete(k);
    }
  };

  const mode = planOnly
    ? 'PLAN MODE: only read-only tools are available. Investigate, then call finish with the plan/findings.'
    : (allowTemplateRedesign
      ? 'TEMPLATE REDESIGN MODE: rewrite starter public/index.html, public/styles.css, and public/app.js for the user domain & language using write_file or small batch_write_files (1-2 files MAX per call, overwrite:true — never dump 3-4 full files in one call); use search_replace for surgical updates to package.json or server.js; keep /health and persistence intact; then verify'
      : 'AGENT MODE: read before you edit, prefer targeted search_replace edits on existing files (write_file is for new files; lightweight models cannot overwrite critical existing files wholesale), then verify') +
      (allowExec && !planOnly ? ' with run_command' : '') + (!planOnly ? ' and call finish.' : '');

  nativeMessages[0] = { role: 'user', content: `${String(prompt || '').trim()}\n\n${mode}` };

  const checkDone = async () => {
    if (typeof completionCheck === 'function') {
      try { return Boolean(await completionCheck({ writes, toolCalls, transcript })); } catch { return false; }
    }
    if (planOnly || !allowWrite) return true;
    return !requireCompletion && writes > 0;
  };

  let consecutiveReadTurns = 0;
  let lengthTruncRetries = 0;

  onProgress({ type: 'agent_loop_start', native: true, maxIterations: L.maxIterations, maxToolCalls: L.maxToolCalls, planOnly });

  for (let iteration = 1; iteration <= effectiveMaxIterations; iteration += 1) {
    if (signal?.aborted) { stopReason = 'cancelled'; break; }
    const maxReadBeforeWrite = L.maxReadOnlyConsecutive !== undefined && L.maxReadOnlyConsecutive !== null
      ? Math.max(0, Number(L.maxReadOnlyConsecutive))
      : 2;
    const needsReadRecovery = activeStrategy === 'read_before_patch' || writesFailed > 0;
    const postWriteReadLoop = Boolean(allowWrite && !planOnly && writes > 0 && redundantReadTurns >= 2 && !needsReadRecovery);
    const forceWriteTurn = Boolean(allowWrite && !planOnly && ((writes === 0 && consecutiveReadTurns >= maxReadBeforeWrite) || postWriteReadLoop) && !needsReadRecovery);
    const filteredWriteTools = forceWriteTurn
      ? tools.filter((t) => WRITE_GATE_TOOLS.has(t.name) || (t.name === 'finish' && writes > 0) || (t.name === 'run_command' && writes > 0) || (consecutiveReadTurns > 0 && t.name === 'read_range'))
      : tools;
    const turnTools = filteredWriteTools.length ? filteredWriteTools : tools;
    const cachedPathList = postWriteReadLoop
      ? [...new Set([...readCache.values()].map((v) => v.path).filter(Boolean))].slice(0, 6)
      : [];
    const toolHint = forceWriteTurn
      ? (postWriteReadLoop
        ? `ANTI-READ-LOOP GATE: You already read ${cachedPathList.length ? cachedPathList.join(', ') : 'these files'} and they have NOT changed. STOP calling read_file on unchanged files. Apply the remaining edit via search_replace/write_file, verify with run_command, or call finish now.`
        : (consecutiveReadTurns === 0
          ? 'MANDATORY WRITE TURN: Relevant files are preloaded in context. Call write_file, search_replace, or a small batch_write_files (1-2 files max per call to avoid timeouts) RIGHT NOW to write working source files.'
          : 'MANDATORY WRITE TURN: Write tools are prioritized (read_range remains available if an exact line snippet was trimmed). Call write_file, search_replace, or a small batch_write_files (1-2 files max per call) RIGHT NOW.'))
      : (strictTools
        ? 'Use the provided function-calling tools ONLY. Do not output raw JSON action arrays.'
        : 'Use the provided tools (function calling). If your runtime cannot call tools, reply with JSON {"tool_actions":[{"tool":"...", ...}]}.');
    let liveCustomTools = Array.isArray(customTools) ? customTools : [];
    if (typeof getCustomTools === 'function') {
      try {
        const fetched = await getCustomTools();
        if (Array.isArray(fetched)) liveCustomTools = fetched;
      } catch { /* ignore */ }
    }
    const nudgeBlock = nudgeNote ? `\n\nIMPORTANT REMINDER: ${nudgeNote}` : '';
    const historyResult = historyBlock(transcript, {
      forceWrite: forceWriteTurn,
      iteration,
      maxIterations: effectiveMaxIterations,
      toolCalls,
      maxToolCalls: L.maxToolCalls,
      writesChanged,
      writesUnchanged,
      writesFailed,
      activeStrategy,
      customTools: liveCustomTools,
    });
    const historyText = historyResult.text;
    lastVisibleReadKeys = historyResult.visibleReadKeys;
    const turnPrompt = `${prompt}${historyText}\n\n${mode}\nIteration ${iteration}/${effectiveMaxIterations}. ${toolHint} Do not repeat an identical call.${forceWriteTurn ? '' : ' Call finish when done.'}${nudgeBlock}`;
    let turnMessages = null;
    if (nativeMessagesActive) {
      const { digest } = compactToolTranscriptSemantic(transcript, { keepRecent: 2, resultCharCap: 1000, customTools: liveCustomTools });
      const compacted = compactAgentMessages(nativeMessages, {
        keepRecentGroups: forceWriteTurn ? 6 : 8,
        maxChars: forceWriteTurn ? 22000 : 28000,
        digest,
      });
      const stateSummaryLines = [
        `STATE: iter ${iteration}/${effectiveMaxIterations} | toolCalls ${toolCalls}/${L.maxToolCalls} | writesChanged ${writesChanged} | writesFailed ${writesFailed}${activeStrategy ? ` | strategy ${activeStrategy}` : ''}`,
        ...(digest.alreadyWritten?.length ? [`editedFiles (already on disk): ${digest.alreadyWritten.slice(0, 16).join(', ')}`] : []),
        ...(digest.customSandboxTools?.length ? [`customSandboxTools: ${digest.customSandboxTools.join(', ')}`] : []),
        `${toolHint}${forceWriteTurn ? '' : ' Call finish when done.'}`,
        ...(nudgeNote ? [`IMPORTANT REMINDER: ${nudgeNote}`] : []),
      ];
      turnMessages = compacted.messages.slice();
      // Only attach state guidance as a trailing user message when the last message isn't already a tool reply,
      // OR as a clean user turn after tool replies (OpenAI/Mistral/Groq/Qwen all allow user message after tool replies).
      if (iteration === 1) {
        turnMessages[0] = { role: 'user', content: `${turnMessages[0].content}\n\n${stateSummaryLines.join('\n')}` };
      } else {
        turnMessages.push({ role: 'user', content: stateSummaryLines.join('\n') });
      }
      const visibleReads = new Set();
      for (const cid of compacted.visibleToolCallIds) {
        const rk = callIdToReadKey.get(cid);
        if (rk) visibleReads.add(rk);
      }
      lastVisibleReadKeys = visibleReads;
    }
    nudgeNote = '';
    if (forceWriteTurn) {
      onProgress({ type: 'agent_guard', reason: 'forced_write_gate', iteration, consecutiveReadTurns });
    }
    let res;
    try {
      aiCalls += 1;
      res = await ai.complete({
        task,
        system,
        prompt: turnPrompt,
        ...(turnMessages ? { messages: turnMessages } : {}),
        tools: turnTools,
        toolChoice: forceWriteTurn && strictTools ? 'required' : 'auto',
        requireTools: true,
        projectId,
        signal,
        preferredTier: effectivePreferredTier,
        ...(preferStrongModel || effectivePreferredTier === 'strong' ? { preferStrongModel: true } : {}),
        allowModelEscalation: Boolean(allowModelEscalation),
        ...(lockModel !== null && lockModel !== undefined ? { lockModel: Boolean(lockModel) } : {}),
        ...(expandWorkspace ? { expandWorkspace: true } : {}),
        ...(sessionAvoid.size ? { avoidModels: [...sessionAvoid] } : {}),
      });
    } catch (err) {
      if (signal?.aborted) { stopReason = 'cancelled'; break; }
      const errMsgRaw = String(err?.message || err);
      const isLengthTrunc = (err?.code === 'EMPTY_OUTPUT' || err?.classify?.code === 'EMPTY_OUTPUT' || /EMPTY_OUTPUT/i.test(errMsgRaw))
        && (err?.finishReason === 'length' || /finish_reason:\s*length/i.test(errMsgRaw));
      if (isLengthTrunc && lengthTruncRetries < 2 && iteration < effectiveMaxIterations) {
        lengthTruncRetries += 1;
        nudgeNote = 'Your previous tool call hit the output token limit (finish_reason: length) and produced empty output. Do NOT call batch_write_files with multiple full files. Call write_file for ONLY ONE concise, complete file now (e.g. public/index.html first, then public/styles.css, then public/app.js), or use search_replace for targeted edits.';
        transcript.push({ iteration, actions: [], results: [{ ok: false, error: 'output_truncated_length' }], blocked: 'length_truncation_retry' });
        onProgress({ type: 'agent_guard', reason: 'length_truncation_retry', iteration, retry: lengthTruncRetries });
        continue;
      }
      const errProv = err?.provider || err?.providerFailures?.[0]?.provider || '';
      const errMod = err?.model || err?.lockedModelName || err?.providerFailures?.[0]?.model || '';
      if (errProv) lastProvider = String(errProv);
      if (errMod) lastModel = String(errMod);
      stopReason = writes > 0 ? 'model_error_after_progress' : 'model_error';
      lastError = errMsgRaw.slice(0, 300);
      lastErrorCode = err?.code ? String(err.code) : (writes > 0 ? 'MODEL_ERROR_AFTER_PROGRESS' : 'MODEL_UNAVAILABLE');
      lastErrorObj = err;
      transcript.push({ iteration, actions: [], results: [{ ok: false, error: lastError }], blocked: 'model_error' });
      onProgress({ type: 'agent_guard', reason: 'model_error', iteration, errorCode: lastErrorCode });
      if (!transcript.some((t) => t.actions?.length)) {
        if (err && typeof err === 'object') {
          if (!err.provider && lastProvider) err.provider = lastProvider;
          if (!err.model && lastModel) err.model = lastModel;
        }
        throw err;
      }
      break;
    }
    if (res?.provider) lastProvider = String(res.provider);
    if (res?.model) lastModel = String(res.model);
    const turnTokens = Number(res?.usage?.total_tokens ?? res?.usage?.totalTokens ?? res?.tokens ?? 0) || 0;
    if (turnTokens > 0) tokensUsed += turnTokens;

    const { source, actions: rawActions, cleanedText } = toActions(res, Math.min(L.maxCallsPerTurn, Math.max(1, L.maxToolCalls - toolCalls) + 1), { strictTools, iteration });
    if (cleanedText) finalText = cleanedText;
    if (source !== 'none') sources.add(source);

    const callIdMap = new Map();
    const actions = rawActions.map((a, idx) => {
      const { __callId, ...clean } = a;
      let cid = String(__callId || `call_${iteration}_${idx + 1}`);
      if (usedCallIds.has(cid)) cid = `${cid}_${iteration}_${idx + 1}`;
      usedCallIds.add(cid);
      callIdMap.set(clean, cid);
      return clean;
    });
    const fin = actions.find((a) => a.tool === 'finish');
    const work = actions.filter((a) => a.tool !== 'finish');

    const appendAssistantToolTurn = (actionList, resultList, contentText = '') => {
      if (!nativeMessagesActive || !actionList.length) return;
      const toolCalls = actionList.map((a, idx) => {
        const { tool, ...args } = a;
        const id = callIdMap.get(a) || `call_${iteration}_${idx + 1}`;
        return {
          id,
          type: 'function',
          function: {
            name: String(tool || 'tool'),
            arguments: JSON.stringify(args || {}),
          },
        };
      });
      nativeMessages.push({
        role: 'assistant',
        content: contentText || '',
        tool_calls: toolCalls,
      });
      for (let i = 0; i < actionList.length; i += 1) {
        const a = actionList[i];
        const tc = toolCalls[i];
        const r = resultList[i] ?? { ok: false, error: 'skipped' };
        if (a?.tool === 'read_file' && r?.ok !== false && !r?.cachedUnchanged && typeof r?.content === 'string' && r.content.length > 0) {
          const ck = readCacheKeyOf(a);
          if (ck) callIdToReadKey.set(tc.id, ck);
        }
        let serialized;
        try { serialized = JSON.stringify(r); } catch { serialized = String(r?.error || r?.ok || ''); }
        nativeMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: serialized,
        });
      }
    };

    const rawReasoning = String(res?.reasoning || '')
      .replace(/\b(?:sk-|AIza|ghp_|Bearer\s+)[A-Za-z0-9._\-]{10,}\b/g, '[redacted]')
      .trim()
      .slice(0, 900);
    const toolLabels = work.slice(0, 8).map((a) => {
      const target = a.path || a.file || a.command || a.cmd || a.query || '';
      const shortTarget = target ? String(target).replace(/\s+/g, ' ').trim().slice(0, 48) : '';
      return shortTarget ? `${a.tool}(${shortTarget})` : a.tool;
    });
    if (rawReasoning || toolLabels.length) {
      onProgress({
        type: 'agent_thinking',
        iteration,
        provider: lastProvider || undefined,
        model: lastModel || undefined,
        native: source === 'native',
        reasoning: rawReasoning,
        tools: toolLabels,
      });
    }

    const needsPostWriteVerify = Boolean(
      allowWrite
      && !planOnly
      && allowExec
      && writesChanged > 0
      && !verifiedAfterLastWrite
      && verifyGateNudges < 1
      && fin
      && fin.status !== 'blocked'
      && iteration < effectiveMaxIterations,
    );

    if (!work.length) {
      if (fin) {
        if (needsPostWriteVerify) {
          verifyGateNudges += 1;
          nudgeNote = 'Before finishing after editing files, run a real verification check (syntax_check, run_command node.check/npm.test, or start_preview followed by preview_request) to confirm the edited app starts and answers HTTP requests.';
          appendAssistantToolTurn([fin], [{ ok: false, blocked: 'verify_before_finish_gate', note: nudgeNote }], cleanedText);
          transcript.push({ iteration, actions: [fin], results: [], blocked: 'verify_before_finish_gate' });
          onProgress({ type: 'agent_guard', reason: 'verify_before_finish_gate', iteration });
          continue;
        }
        summary = stripRawToolJson(String(fin?.summary || summary || ''));
        stopReason = 'finish';
        break;
      }
      const isComplete = await checkDone();
      if (!isComplete && plainTextNudges < Math.max(0, Number(maxPlainTextNudges ?? 2))) {
        plainTextNudges += 1;
        nudgeNote = `Please continue calling tools to complete all required files and run checks before stopping (reminder ${plainTextNudges}/${maxPlainTextNudges}). Do not reply with plain text until the task is complete and you call finish.`;
        if (nativeMessagesActive && cleanedText) nativeMessages.push({ role: 'assistant', content: cleanedText });
        transcript.push({ iteration, actions: [], results: [], blocked: 'plain_text_without_completion' });
        onProgress({ type: 'agent_guard', reason: 'no_tool_call_nudge', iteration, nudge: plainTextNudges });
        continue;
      }
      summary = stripRawToolJson(String((source === 'none' ? cleanedText : '') || summary || ''));
      stopReason = isComplete ? 'final_message' : 'no_tool_call';
      break;
    }

    const key = keyOf(work);
    if (seen.has(key)) {
      repeatedBatchCount += 1;
      const repeatedLabels = [...new Set(work.map((a) => {
        const target = a.path || a.file || a.query || '';
        return target ? `${a.tool}(${String(target).slice(0, 60)})` : a.tool;
      }))].join(', ');
      if (fin) { summary = stripRawToolJson(String(fin.summary || '')); stopReason = 'finish'; break; }
      if (repeatedBatchCount < 2) {
        const hubSt = ai?.hub?.state?.();
        const hasHubModelLock = Boolean(hubSt?.lockPreferredModel && (String(hubSt?.preferredModel || '').trim() || (Array.isArray(hubSt?.preferredModels) && hubSt.preferredModels.length > 0)));
        const isLocked = lockModel === false
          ? false
          : (lockModel === true || hasHubModelLock);
        if (!isLocked && allowModelEscalation !== false && lastModel) {
          sessionAvoid.add(lastModel);
          if (lastProvider) sessionAvoid.add(`${lastProvider}:${lastModel}`);
        }
        nudgeNote = `You just repeated the exact same tool call(s): ${repeatedLabels}. Their results are ALREADY in your conversation history above. Switch tactic right now: use read_range if you need exact lines, search_replace to fix the failing file/route, run_command to verify, or call finish if the requested change is already verified.`;
        appendAssistantToolTurn(work, work.map(() => ({ ok: false, blocked: 'repeated_tool_batch', note: nudgeNote })), cleanedText);
        transcript.push({ iteration, actions: work, results: [], blocked: `Repeated identical tool batch (${repeatedLabels}) redirected once.` });
        onProgress({ type: 'agent_guard', reason: 'repeated_tool_batch_redirect', iteration, rotatedFrom: lastModel || undefined });
        continue;
      }
      transcript.push({ iteration, actions: work, results: [], blocked: 'Repeated identical tool batch twice; stopping.' });
      onProgress({ type: 'agent_guard', reason: 'repeated_tool_batch', iteration });
      stopReason = 'repeated_tool_batch';
      break;
    }
    seen.add(key);

    const runnable = [];
    const results = new Array(work.length);
    work.forEach((a, idx) => {
      if (a.__parseError) {
        const truncHint = a.__truncated
          ? `Tool arguments JSON for ${a.tool} were truncated at the output token limit. Call ${a.tool === 'batch_write_files' ? 'batch_write_files with 2-3 smaller files max per call or write_file one file at a time' : 'write_file with concise modular code'}.`
          : `Malformed JSON arguments for ${a.tool}. Retry with valid JSON and fewer files per call.`;
        results[idx] = { tool: a.tool, ok: false, error: truncHint };
        nudgeNote = truncHint;
        return;
      }
      if (!allowed.has(a.tool)) { results[idx] = { tool: a.tool, ok: false, error: `Tool not available in this scope (${planOnly ? 'plan-only' : 'permissions'}).` }; return; }
      if (toolCalls + runnable.length >= L.maxToolCalls) { results[idx] = { tool: a.tool, ok: false, error: 'Tool-call budget exhausted.' }; return; }
      if (MUTATING_WRITE_TOOLS.has(a.tool) && writes >= L.maxWrites) { results[idx] = { tool: a.tool, ok: false, error: 'Write budget exhausted.' }; return; }
      runnable.push({ idx, action: a });
    });

    // Reads in the same turn are independent → run concurrently. Writes/exec keep the model's order.
    const reads = runnable.filter((r) => READ_SET.has(r.action.tool));
    const ordered = runnable.filter((r) => !READ_SET.has(r.action.tool));
    const toolMeta = { isWeakModel: Boolean(lastModel && isWeakCodingModel(lastModel)), model: lastModel || null, provider: lastProvider || null };
    const readRes = await Promise.all(reads.map(async (r) => {
      const a = r.action;
      if (a.tool === 'read_file' && !a.force) {
        const ck = readCacheKeyOf(a);
        const cached = ck ? readCache.get(ck) : null;
        if (cached && (iteration - cached.iteration) <= 8) {
          const isInVisibleHistory = lastVisibleReadKeys.has(ck);
          if (isInVisibleHistory) {
            readCacheHits += 1;
            readCacheSavedBytes += cached.bytes;
            return {
              tool: a.tool,
              ok: true,
              path: cached.path,
              cachedUnchanged: true,
              savedBytes: cached.bytes,
              sha256: cached.hash,
              note: `Unchanged since iteration ${cached.iteration} (${cached.bytes} bytes already read, hash ${cached.hash.slice(0, 12)}). Proceed using the content from TOOL HISTORY; pass force:true only if you must re-read.`,
            };
          }
          if (typeof cached.content === 'string' && cached.content.length > 0) {
            readCacheHits += 1;
            readCacheSavedBytes += cached.bytes;
            return {
              tool: a.tool,
              ok: true,
              path: cached.path,
              content: cached.content,
              cachedFromMemory: true,
              savedBytes: cached.bytes,
              sha256: cached.hash,
              note: `Served from read cache (earlier read from iteration ${cached.iteration} was compacted out of TOOL HISTORY; pass force:true only if you must re-read from disk).`,
            };
          }
        }
      }
      const x = await executeTools([a], toolMeta);
      const item = x?.[0] || { tool: a.tool, ok: false, error: 'no result' };
      if (a.tool === 'read_file' && item?.ok !== false) {
        const ck = readCacheKeyOf(a);
        const body = typeof item?.content === 'string'
          ? item.content
          : (typeof item?.text === 'string' ? item.text : (typeof item?.data === 'string' ? item.data : ''));
        if (ck && body.length > 0) {
          const bytes = Buffer.byteLength(body, 'utf8');
          const hash = createHash('sha256').update(body).digest('hex');
          if (readCache.size > 120) {
            const oldest = readCache.keys().next().value;
            if (oldest) readCache.delete(oldest);
          }
          readCache.set(ck, {
            path: normCachePath(a.path || a.file || ''),
            hash,
            bytes,
            iteration,
            ...(body.length <= MAX_READ_CACHE_BODY_CHARS ? { content: body } : {}),
          });
        }
      }
      return item;
    }));
    reads.forEach((r, i) => {
      const item = readRes[i];
      results[r.idx] = item;
      if (POST_WRITE_VERIFY_TOOLS.has(r.action.tool) && item?.ok !== false) {
        verifiedAfterLastWrite = true;
      }
    });
    const writesChangedBeforeTurn = writesChanged;
    for (const r of ordered) {
      if (signal?.aborted) { results[r.idx] = { tool: r.action.tool, ok: false, error: 'cancelled' }; continue; }
      const x = await executeTools([r.action], toolMeta);
      const item = x?.[0] || { tool: r.action.tool, ok: false, error: 'no result' };
      results[r.idx] = item;
      if (POST_WRITE_VERIFY_TOOLS.has(r.action.tool) && item?.ok !== false) {
        verifiedAfterLastWrite = true;
      }
      if (r.action.__partialSalvage && item?.ok !== false) {
        nudgeNote = `Previous ${r.action.tool} output hit token limit; completed files were salvaged and saved. Write remaining missing files now in smaller batches (2-3 files max per call).`;
      }
      if (MUTATING_WRITE_TOOLS.has(r.action.tool)) {
        if (r.action.tool === 'restore_snapshot') {
          readCache.clear();
        } else if (r.action.tool === 'batch_write_files') {
          const writtenArr = Array.isArray(item?.written) ? item.written : [];
          for (const w of writtenArr) invalidatePath(w?.path || w?.file || w);
          if (Array.isArray(r.action.files)) {
            for (const f of r.action.files) invalidatePath(f?.path || f?.file);
          }
        } else {
          invalidatePath(r.action.path || r.action.file);
          if (r.action.from) invalidatePath(r.action.from);
          if (r.action.to) invalidatePath(r.action.to);
          if (r.action.destination) invalidatePath(r.action.destination);
        }
        if (r.action.tool === 'batch_write_files') {
          const writtenArr = Array.isArray(item?.written) ? item.written : [];
          const failedArr = Array.isArray(item?.failed) ? item.failed : [];
          const changedN = Number(item?.writtenCount ?? writtenArr.filter((w) => w?.changed !== false && w?.unchanged !== true).length) || 0;
          const unchangedN = writtenArr.filter((w) => w?.unchanged === true || w?.changed === false).length;
          if (changedN > 0) {
            writes += changedN;
            writesChanged += changedN;
            verifiedAfterLastWrite = false;
          }
          if (unchangedN > 0) writesUnchanged += unchangedN;
          if (failedArr.length > 0) writesFailed += failedArr.length;
          else if (item?.ok === false && changedN === 0) writesFailed += 1;
        } else if (item?.ok === false) {
          writesFailed += 1;
        } else if (item?.unchanged === true || item?.changed === false) {
          writesUnchanged += 1;
        } else {
          writes += 1;
          writesChanged += 1;
          verifiedAfterLastWrite = false;
        }
      }
    }
    if (writesChanged > writesChangedBeforeTurn) {
      verifiedAfterLastWrite = false;
      seen.clear();
      repeatedBatchCount = 0;
      consecutiveReadTurns = 0;
      redundantReadTurns = 0;
      zeroProgressTurns = 0;
      // Progress-based budget extension: extend while real file edits keep landing (bounded by maxSafetyIterations).
      if (iteration >= effectiveMaxIterations && progressExtensionsUsed < maxProgressExtensions && effectiveMaxIterations < maxSafetyIterations && toolCalls < L.maxToolCalls) {
        progressExtensionsUsed += 1;
        effectiveMaxIterations = Math.min(maxSafetyIterations, effectiveMaxIterations + Number(L.progressExtendIterations || 4));
        onProgress({ type: 'agent_guard', reason: 'progress_budget_extended', iteration, effectiveMaxIterations, progressExtensionsUsed });
      }
    } else {
      const allReadOnly = runnable.length > 0 && runnable.every((r) => READ_SET.has(r.action.tool));
      const hitCacheThisTurn = results.some((r) => r && (r.cachedUnchanged || r.cachedFromMemory));
      consecutiveReadTurns += 1;
      zeroProgressTurns += 1;
      if (allReadOnly && (hitCacheThisTurn || writes > 0)) {
        redundantReadTurns += 1;
        if (redundantReadTurns === 1) {
          const cachedNames = [...new Set([...readCache.values()].map((v) => v.path).filter(Boolean))].slice(0, 6);
          nudgeNote = `You already read ${cachedNames.length ? cachedNames.join(', ') : 'those file(s)'} (unchanged in memory). Do NOT re-read them — apply your next edit with search_replace/write_file, verify with run_command, or call finish.`;
        }
      } else {
        redundantReadTurns = 0;
      }
    }
    toolCalls += runnable.length;

    appendAssistantToolTurn(work, results, cleanedText);
    transcript.push({ iteration, actions: work, results });
    const failed = results.filter((r) => r && r.ok === false).length;
    const hasRecoverableWriteGuard = results.some((r) => r && r.ok === false && /^(AST_|ANTI_TRUNCATE_GUARD|WEAK_MODEL_CRITICAL_OVERWRITE_BLOCKED)/i.test(String(r.code || '')));
    if (failed > 0 && !nudgeNote) {
      const pivot = classifyToolFailurePivot(results);
      if (pivot && !usedPivotClasses.has(pivot.strategy)) {
        usedPivotClasses.add(pivot.strategy);
        activeStrategy = pivot.strategy;
        nudgeNote = pivot.hint;
        strategyPivots.push({ iteration, strategy: pivot.strategy });
        onProgress({ type: 'agent_guard', reason: 'adaptive_strategy_pivot', iteration, strategy: pivot.strategy });
      }
    }
    if (hasRecoverableWriteGuard && writeGuardFeedbackTurns < 2) {
      writeGuardFeedbackTurns += 1;
      failStreak = Math.max(0, failStreak);
      onProgress({ type: 'agent_guard', reason: 'write_guard_feedback_grace', iteration, writeGuardFeedbackTurns });
    } else {
      failStreak = failed === results.length ? failStreak + 1 : 0;
    }
    await onMemory({ status: 'running', toolCalls: transcript, evidence: transcript.flatMap((x) => x.results || []) });
    onProgress({ type: 'agent_tools_completed', iteration, count: runnable.length, total: toolCalls, writes, writesChanged, writesUnchanged, writesFailed, readCacheHits, readCacheSavedBytes, activeStrategy, provider: lastProvider || undefined, model: lastModel || undefined });

    if (fin) {
      const stillNeedsVerify = Boolean(
        allowWrite
        && !planOnly
        && allowExec
        && writesChanged > 0
        && !verifiedAfterLastWrite
        && verifyGateNudges < 1
        && fin.status !== 'blocked'
        && iteration < effectiveMaxIterations,
      );
      if (stillNeedsVerify) {
        verifyGateNudges += 1;
        nudgeNote = 'Before finishing after writing files, run syntax_check, run_command, or start_preview + preview_request to verify your edited app actually starts and passes HTTP checks.';
        if (nativeMessagesActive && fin) {
          // Record that finish was deferred so the assistant turn remains complete.
          nativeMessages.push({ role: 'assistant', content: 'Attempted to finish before running post-write verification.' });
        }
        onProgress({ type: 'agent_guard', reason: 'verify_before_finish_gate', iteration });
        continue;
      }
      summary = stripRawToolJson(String(fin.summary || ''));
      stopReason = 'finish';
      break;
    }
    if (failStreak >= L.maxConsecutiveFailures) { stopReason = 'consecutive_failures'; onProgress({ type: 'agent_guard', reason: stopReason, iteration }); break; }
    // A5: stop only after sustained zero-progress (with bounded grace when a write guard gave corrective hints)
    const noWriteLimit = Number(L.maxNoWriteIterations || 4) + (hasRecoverableWriteGuard && writeGuardFeedbackTurns <= 2 ? 1 : 0);
    if (allowWrite && !planOnly && writesChanged === 0 && zeroProgressTurns >= 2 && iteration >= noWriteLimit && !(await checkDone())) {
      stopReason = 'no_progress';
      onProgress({ type: 'agent_guard', reason: stopReason, iteration });
      break;
    }
    // Anti-read-loop breaker after writes: if a rotated model ignores the redirect nudge and keeps re-reading unchanged files, stop cleanly instead of burning steps.
    if (allowWrite && !planOnly && writes > 0 && redundantReadTurns >= 3) {
      stopReason = 'no_progress';
      onProgress({ type: 'agent_guard', reason: 'redundant_read_loop_stopped', iteration, redundantReadTurns });
      break;
    }
    if (toolCalls >= L.maxToolCalls) { stopReason = 'tool_budget'; break; }
    const tokenCap = Number(L.maxTotalTokens || 0);
    if (tokenCap > 0 && tokensUsed >= tokenCap) {
      stopReason = 'token_budget';
      onProgress({ type: 'agent_guard', reason: 'token_budget', iteration, tokensUsed, maxTotalTokens: tokenCap });
      break;
    }
  }

  await onMemory({ status: 'planned', toolCalls: transcript, evidence: transcript.flatMap((x) => x.results || []), nextAction: stopReason });
  const finalVerified = allowWrite && !planOnly && writes === 0 ? await checkDone() : true;
  const done = (stopReason === 'finish' && finalVerified)
    || (stopReason === 'final_message' && finalVerified);
  const errorCode = done
    ? null
    : stopReason === 'no_tool_call'
      ? 'NO_TOOL_CALL'
      : stopReason === 'no_progress'
        ? 'NO_PROGRESS'
        : stopReason === 'repeated_tool_batch'
          ? 'REPEATED_TOOL_BATCH'
          : (stopReason === 'token_budget')
            ? 'TOKEN_BUDGET'
          : (stopReason === 'iteration_limit' || stopReason === 'tool_budget')
            ? 'STEP_LIMIT'
            : (stopReason === 'model_error' || stopReason === 'model_error_after_progress')
              ? (lastErrorCode || 'MODEL_UNAVAILABLE')
              : (stopReason === 'finish' && !finalVerified)
                ? 'INCOMPLETE_BUILD'
                : null;
  const safeSummary = stripRawToolJson(summary || finalText);
  return {
    ok: done,
    native: sources.has('native'),
    nativeMessages: nativeMessagesActive,
    protocol: sources.size ? [...sources].join('+') : 'none',
    provider: lastProvider || null,
    model: lastModel || null,
    stopReason,
    errorCode,
    ...(lastError ? { error: lastError } : {}),
    ...(lastErrorObj?.reasonCode ? { reasonCode: lastErrorObj.reasonCode } : {}),
    ...(lastErrorObj?.lockedModel ? { lockedModel: lastErrorObj.lockedModel } : {}),
    ...(lastErrorObj?.lockedModelName ? { lockedModelName: lastErrorObj.lockedModelName } : {}),
    ...(lastErrorObj?.providerName ? { providerName: lastErrorObj.providerName } : {}),
    ...(lastErrorObj?.noFallback ? { noFallback: true } : {}),
    ...(lastErrorObj?.retryAfterMs ? { retryAfterMs: lastErrorObj.retryAfterMs } : {}),
    ...(Array.isArray(lastErrorObj?.providerFailures) ? { providerFailures: lastErrorObj.providerFailures } : {}),
    summary: safeSummary,
    finalText: stripRawToolJson(finalText),
    iterations: transcript.length,
    aiCalls,
    tokensUsed,
    toolCalls,
    writes,
    writesChanged,
    writesUnchanged,
    writesFailed,
    plainTextNudges,
    readCacheHits,
    readCacheSavedBytes,
    redundantReadTurns,
    progressExtensionsUsed,
    activeStrategy,
    strategyPivots,
    durationMs: Date.now() - loopStartedAt,
    transcript,
  };
}
