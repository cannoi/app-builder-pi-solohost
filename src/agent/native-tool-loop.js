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
import { compactToolTranscriptSemantic } from './context-compaction.js';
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
});

const READ_SET = new Set(CONCURRENT_READ_TOOL_NAMES);
const MUTATING_WRITE_TOOLS = new Set(['search_replace', 'set_theme_tokens', 'write_file', 'batch_write_files', 'delete_file', 'move_file', 'install_dependency', 'restore_snapshot']);
const WRITE_GATE_TOOLS = new Set(['write_file', 'batch_write_files', 'search_replace', 'set_theme_tokens', 'delete_file', 'move_file', 'install_dependency']);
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

function toActions(res, limit, { strictTools = false } = {}) {
  const native = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
  if (native.length) {
    return {
      source: 'native',
      cleanedText: stripRawToolJson(String(res?.text || '')),
      actions: native.filter((c) => c && c.name).slice(0, limit).map((c) => ({ ...(c.args && typeof c.args === 'object' ? c.args : {}), tool: String(c.name).slice(0, 80) })),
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

function historyBlock(transcript, {
  forceWrite = false,
  iteration = 1,
  maxIterations = 12,
  toolCalls = 0,
  maxToolCalls = 60,
  writesChanged = 0,
  writesUnchanged = 0,
  writesFailed = 0,
  customTools = [],
} = {}) {
  const { digest, recent } = compactToolTranscriptSemantic(transcript, {
    keepRecent: forceWrite ? 2 : 2,
    resultCharCap: forceWrite ? 1400 : 1000,
    customTools,
  });
  const stateLines = [
    `iteration: ${iteration}/${maxIterations} | toolCalls: ${toolCalls}/${maxToolCalls} | writesChanged: ${writesChanged} | writesUnchanged: ${writesUnchanged} | writesFailed: ${writesFailed}`,
    ...(digest.alreadyInspected?.length ? [`alreadyInspected: ${digest.alreadyInspected.slice(0, 16).join(', ')}`] : []),
    ...(digest.alreadyWritten?.length ? [`alreadyWritten: ${digest.alreadyWritten.slice(0, 16).join(', ')}`] : []),
    ...(digest.customSandboxTools?.length ? [`customSandboxTools: ${digest.customSandboxTools.join(', ')}`] : []),
    ...(digest.recentErrors?.length ? [`recentErrors: ${digest.recentErrors.join(' | ')}`] : []),
  ];
  const stateHeader = `\n\nWORKSPACE STATE:\n${stateLines.join('\n')}`;
  if (!transcript.length) {
    return digest.customSandboxTools?.length ? stateHeader : '';
  }
  const maxChars = forceWrite ? 7000 : 8000;
  return `${stateHeader}\n\nTOOL HISTORY (authoritative working memory; do NOT re-read files listed in alreadyInspected):\n${JSON.stringify({ digest, recent }).slice(0, maxChars)}`;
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
  onProgress = () => {},
  onMemory = async () => {},
} = {}) {
  if (!ai || typeof ai.complete !== 'function') throw new Error('runNativeToolLoop requires ai.complete');
  if (typeof executeTools !== 'function') throw new Error('runNativeToolLoop requires executeTools');
  const L = { ...NATIVE_LOOP_LIMITS, ...Object.fromEntries(Object.entries(limits || {}).filter(([, v]) => Number(v) > 0)) };
  const scope = { allowWrite, allowExec, includeIntel, allowWeb, allowBrowser, allowDbProbe, planOnly, profile };
  const tools = toolsFor(scope);
  const allowed = allowedToolNames(scope);

  const transcript = [];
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
  let effectiveMaxIterations = L.maxIterations;
  let progressExtensionsUsed = 0;
  let failStreak = 0;
  let aiCalls = 0;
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

  const mode = planOnly
    ? 'PLAN MODE: only read-only tools are available. Investigate, then call finish with the plan/findings.'
    : (allowTemplateRedesign
      ? 'TEMPLATE REDESIGN MODE: rewrite starter public/index.html, public/styles.css, and public/app.js for the user domain & language using batch_write_files or write_file (with overwrite:true); use search_replace for surgical updates to package.json or server.js; keep /health and persistence intact; then verify'
      : 'AGENT MODE: read before you edit, prefer targeted search_replace edits on existing files (write_file is for new files; lightweight models cannot overwrite critical existing files wholesale), then verify') +
      (allowExec && !planOnly ? ' with run_command' : '') + (!planOnly ? ' and call finish.' : '');

  const checkDone = async () => {
    if (typeof completionCheck === 'function') {
      try { return Boolean(await completionCheck({ writes, toolCalls, transcript })); } catch { return false; }
    }
    if (planOnly || !allowWrite) return true;
    return !requireCompletion && writes > 0;
  };

  let consecutiveReadTurns = 0;

  onProgress({ type: 'agent_loop_start', native: true, maxIterations: L.maxIterations, maxToolCalls: L.maxToolCalls, planOnly });

  for (let iteration = 1; iteration <= effectiveMaxIterations; iteration += 1) {
    if (signal?.aborted) { stopReason = 'cancelled'; break; }
    const maxReadBeforeWrite = Math.max(1, Number(L.maxReadOnlyConsecutive || 2));
    const forceWriteTurn = Boolean(allowWrite && !planOnly && writes === 0 && consecutiveReadTurns >= maxReadBeforeWrite);
    const filteredWriteTools = forceWriteTurn ? tools.filter((t) => WRITE_GATE_TOOLS.has(t.name)) : tools;
    const turnTools = filteredWriteTools.length ? filteredWriteTools : tools;
    const toolHint = forceWriteTurn
      ? 'MANDATORY WRITE TURN: Read-only tools are locked. You already finished 2 read/inspect turns with 0 writes. Call batch_write_files, write_file, or search_replace RIGHT NOW to write complete working source files.'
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
    const historyText = historyBlock(transcript, {
      forceWrite: forceWriteTurn,
      iteration,
      maxIterations: effectiveMaxIterations,
      toolCalls,
      maxToolCalls: L.maxToolCalls,
      writesChanged,
      writesUnchanged,
      writesFailed,
      customTools: liveCustomTools,
    });
    const turnPrompt = `${prompt}${historyText}\n\n${mode}\nIteration ${iteration}/${effectiveMaxIterations}. ${toolHint} Do not repeat an identical call.${forceWriteTurn ? '' : ' Call finish when done.'}${nudgeBlock}`;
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
      const errProv = err?.provider || err?.providerFailures?.[0]?.provider || '';
      const errMod = err?.model || err?.lockedModelName || err?.providerFailures?.[0]?.model || '';
      if (errProv) lastProvider = String(errProv);
      if (errMod) lastModel = String(errMod);
      stopReason = 'model_error';
      lastError = String(err?.message || err).slice(0, 300);
      lastErrorCode = err?.code ? String(err.code) : 'MODEL_UNAVAILABLE';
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

    const { source, actions, cleanedText } = toActions(res, Math.min(L.maxCallsPerTurn, Math.max(1, L.maxToolCalls - toolCalls) + 1), { strictTools });
    if (cleanedText) finalText = cleanedText;
    if (source !== 'none') sources.add(source);

    const fin = actions.find((a) => a.tool === 'finish');
    const work = actions.filter((a) => a.tool !== 'finish');

    if (!work.length) {
      if (fin) {
        summary = stripRawToolJson(String(fin?.summary || summary || ''));
        stopReason = 'finish';
        break;
      }
      const isComplete = await checkDone();
      if (!isComplete && plainTextNudges < Math.max(0, Number(maxPlainTextNudges ?? 2))) {
        plainTextNudges += 1;
        nudgeNote = `Please continue calling tools to complete all required files and run checks before stopping (reminder ${plainTextNudges}/${maxPlainTextNudges}). Do not reply with plain text until the task is complete and you call finish. / Hãy tiếp tục gọi tool để hoàn thành file và chạy kiểm tra.`;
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
        const isLocked = lockModel === false
          ? false
          : (lockModel === true || Boolean(ai?.hub?.state?.()?.lockPreferredModel));
        if (!isLocked && allowModelEscalation !== false && lastModel) {
          sessionAvoid.add(lastModel);
          if (lastProvider) sessionAvoid.add(`${lastProvider}:${lastModel}`);
        }
        nudgeNote = `You just repeated the exact same tool call(s): ${repeatedLabels}. Their results are ALREADY in TOOL HISTORY. Switch tactic right now: use read_range if you need exact lines, search_replace to fix the failing file/route, run_command to verify, or call finish if the requested change is already verified.`;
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
    const readRes = await Promise.all(reads.map((r) => executeTools([r.action], toolMeta).then((x) => x?.[0] || { tool: r.action.tool, ok: false, error: 'no result' })));
    reads.forEach((r, i) => { results[r.idx] = readRes[i]; });
    const writesChangedBeforeTurn = writesChanged;
    for (const r of ordered) {
      if (signal?.aborted) { results[r.idx] = { tool: r.action.tool, ok: false, error: 'cancelled' }; continue; }
      const x = await executeTools([r.action], toolMeta);
      const item = x?.[0] || { tool: r.action.tool, ok: false, error: 'no result' };
      results[r.idx] = item;
      if (r.action.__partialSalvage && item?.ok !== false) {
        nudgeNote = `Previous ${r.action.tool} output hit token limit; completed files were salvaged and saved. Write remaining missing files now in smaller batches (2-3 files max per call).`;
      }
      if (MUTATING_WRITE_TOOLS.has(r.action.tool)) {
        if (r.action.tool === 'batch_write_files') {
          const writtenArr = Array.isArray(item?.written) ? item.written : [];
          const failedArr = Array.isArray(item?.failed) ? item.failed : [];
          const changedN = Number(item?.writtenCount ?? writtenArr.filter((w) => w?.changed !== false && w?.unchanged !== true).length) || 0;
          const unchangedN = writtenArr.filter((w) => w?.unchanged === true || w?.changed === false).length;
          if (changedN > 0) {
            writes += changedN;
            writesChanged += changedN;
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
        }
      }
    }
    if (writesChanged > writesChangedBeforeTurn) {
      consecutiveReadTurns = 0;
      zeroProgressTurns = 0;
      // P0-B: Progress-based budget extension (bounded to max +8 extra turns)
      if (iteration >= effectiveMaxIterations && progressExtensionsUsed < 2 && toolCalls < L.maxToolCalls) {
        progressExtensionsUsed += 1;
        effectiveMaxIterations += Number(L.progressExtendIterations || 4);
        onProgress({ type: 'agent_guard', reason: 'progress_budget_extended', iteration, effectiveMaxIterations });
      }
    } else {
      consecutiveReadTurns += 1;
      zeroProgressTurns += 1;
    }
    toolCalls += runnable.length;

    transcript.push({ iteration, actions: work, results });
    const failed = results.filter((r) => r && r.ok === false).length;
    failStreak = failed === results.length ? failStreak + 1 : 0;
    await onMemory({ status: 'running', toolCalls: transcript, evidence: transcript.flatMap((x) => x.results || []) });
    onProgress({ type: 'agent_tools_completed', iteration, count: runnable.length, total: toolCalls, writes, writesChanged, writesUnchanged, writesFailed, provider: lastProvider || undefined, model: lastModel || undefined });

    if (fin) { summary = stripRawToolJson(String(fin.summary || '')); stopReason = 'finish'; break; }
    if (failStreak >= L.maxConsecutiveFailures) { stopReason = 'consecutive_failures'; onProgress({ type: 'agent_guard', reason: stopReason, iteration }); break; }
    // A5: stop only after sustained zero-progress
    const noWriteLimit = Number(L.maxNoWriteIterations || 4);
    if (allowWrite && !planOnly && writesChanged === 0 && zeroProgressTurns >= 2 && iteration >= noWriteLimit && !(await checkDone())) {
      stopReason = 'no_progress';
      onProgress({ type: 'agent_guard', reason: stopReason, iteration });
      break;
    }
    if (toolCalls >= L.maxToolCalls) { stopReason = 'tool_budget'; break; }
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
          : (stopReason === 'iteration_limit' || stopReason === 'tool_budget')
            ? 'STEP_LIMIT'
            : stopReason === 'model_error'
              ? (lastErrorCode || 'MODEL_UNAVAILABLE')
              : (stopReason === 'finish' && !finalVerified)
                ? 'INCOMPLETE_BUILD'
                : null;
  const safeSummary = stripRawToolJson(summary || finalText);
  return {
    ok: done,
    native: sources.has('native'),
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
    toolCalls,
    writes,
    writesChanged,
    writesUnchanged,
    writesFailed,
    plainTextNudges,
    transcript,
  };
}
