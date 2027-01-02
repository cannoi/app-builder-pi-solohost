/**
 * Provider-agnostic, bounded tool-calling loop (Dyad / Cline inspired).
 *
 * Host owns tools, persistence, policy and cancellation; models never execute shell.
 * v1.40: higher sensible defaults, plan-mode signal, better stop reasons, memory hooks.
 */
import { createHash } from 'node:crypto';

export const DEFAULT_AGENT_LIMITS = Object.freeze({
  maxIterations: 8,
  maxToolCalls: 32,
  maxActionsPerTurn: 8,
});

function actionKey(actions) {
  return createHash('sha256').update(JSON.stringify(actions || [])).digest('hex').slice(0, 20);
}

function normalizeActions(value, limit) {
  return (Array.isArray(value) ? value : [])
    .filter((item) => item && typeof item === 'object' && typeof item.tool === 'string')
    .slice(0, limit)
    .map((item) => ({ ...item, tool: String(item.tool).trim().slice(0, 80) }));
}

/**
 * Repeatedly asks the configured model for a plan / tool_actions, executes host-allowlisted tools,
 * and feeds results back until the model returns a final plan or a hard limit is hit.
 *
 * Expected model JSON shapes:
 *   { "tool_actions": [ { "tool": "read_file", "path": "..." }, ... ] }
 *   or final plan without tool_actions / with "done": true / "status": "done"
 */
export async function runToolAgentLoop({
  callModel,
  executeTools,
  prompt,
  validateJson,
  onProgress = () => {},
  onMemory = async () => {},
  limits = {},
  planOnly = false,
} = {}) {
  if (typeof callModel !== 'function' || typeof executeTools !== 'function') {
    throw new Error('runToolAgentLoop requires callModel and executeTools functions');
  }

  const maxIterations = Math.max(1, Number(limits.maxIterations) || DEFAULT_AGENT_LIMITS.maxIterations);
  const maxToolCalls = Math.max(1, Number(limits.maxToolCalls) || DEFAULT_AGENT_LIMITS.maxToolCalls);
  const maxActionsPerTurn = Math.max(1, Number(limits.maxActionsPerTurn) || DEFAULT_AGENT_LIMITS.maxActionsPerTurn);

  const transcript = [];
  const seenBatches = new Set();
  let toolCallCount = 0;
  let latest = null;
  let repeatedBatch = false;
  let doneSignal = false;

  onProgress({ type: 'agent_loop_start', maxIterations, maxToolCalls, planOnly });

  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    const historyBlock = transcript.length
      ? `\n\nAGENT TOOL HISTORY (authoritative, do not invent):\n${JSON.stringify(transcript).slice(0, 28000)}`
      : '';

    const planHint = planOnly
      ? '\nPLAN MODE: Prefer read-only tools (list_files, search_text, read_file, inspect_*). Do not request search_replace or write_file until the user accepts the plan.'
      : '\nAGENT MODE: Use tools to gather evidence, then apply the smallest safe search_replace / write_file changes. Prefer precise edits over whole-file rewrites.';

    const turnPrompt = `${prompt}${historyBlock}${planHint}

AGENT LOOP: iteration ${iteration}/${maxIterations}.
If more source evidence is required, return JSON with "tool_actions": [ ... ] using only allowed tools.
If you have enough evidence and the task is complete, return the final plan JSON without tool_actions (or set "done": true).
Do not repeat the same tool batch.`;

    latest = await callModel({
      prompt: turnPrompt,
      iteration,
    });

    let json = latest?.json && typeof latest.json === 'object' ? latest.json : null;
    if (!json && typeof validateJson === 'function' && latest?.text) {
      try {
        json = validateJson(latest.text) || null;
      } catch {
        json = null;
      }
    }
    if (!json || typeof json !== 'object') json = {};

    if (json.done === true || json.status === 'done' || json.status === 'complete') {
      doneSignal = true;
      await onMemory({
        status: 'planned',
        toolCalls: transcript,
        evidence: transcript.flatMap((x) => x.results || []),
        nextAction: 'done',
      });
      onProgress({ type: 'agent_done_signal', iteration });
      return {
        result: { ...latest, json },
        iterations: iteration,
        toolCalls: toolCallCount,
        transcript,
        stopped: false,
        stopReason: 'done_signal',
      };
    }

    const actions = normalizeActions(
      json.tool_actions || json.actions || json.tools,
      Math.min(maxActionsPerTurn, maxToolCalls - toolCallCount),
    );

    if (!actions.length) {
      await onMemory({
        status: 'planned',
        toolCalls: transcript,
        evidence: transcript.flatMap((x) => x.results || []),
      });
      return {
        result: { ...latest, json },
        iterations: iteration,
        toolCalls: toolCallCount,
        transcript,
        stopped: false,
        stopReason: 'final_plan',
      };
    }

    const batchKey = actionKey(actions);
    if (seenBatches.has(batchKey)) {
      repeatedBatch = true;
      transcript.push({
        iteration,
        actions,
        results: [],
        blocked: 'Repeated identical tool batch; stopped to prevent a no-progress loop.',
      });
      onProgress({ type: 'agent_guard', reason: 'repeated_tool_batch', iteration });
      break;
    }
    seenBatches.add(batchKey);

    const effectiveActions = planOnly
      ? actions.filter((a) => !['search_replace', 'write_file', 'delete_file'].includes(String(a.tool || '')))
      : actions;

    if (planOnly && effectiveActions.length === 0 && actions.length > 0) {
      transcript.push({
        iteration,
        actions,
        results: [{ ok: false, error: 'Write tools blocked in plan-only mode' }],
        blocked: 'plan_only',
      });
      onProgress({ type: 'agent_guard', reason: 'plan_only_write_blocked', iteration });
      continue;
    }

    const remaining = maxToolCalls - toolCallCount;
    if (remaining <= 0) break;
    const boundedActions = effectiveActions.slice(0, remaining);
    const results = await executeTools(boundedActions);
    toolCallCount += boundedActions.length;
    transcript.push({ iteration, actions: boundedActions, results });
    await onMemory({
      status: 'running',
      toolCalls: transcript,
      evidence: transcript.flatMap((x) => x.results || []),
    });
    onProgress({
      type: 'agent_tools_completed',
      iteration,
      count: boundedActions.length,
      total: toolCallCount,
    });
    if (toolCallCount >= maxToolCalls) break;
  }

  const stopReason = repeatedBatch
    ? 'repeated_tool_batch'
    : doneSignal
      ? 'done_signal'
      : 'iteration_or_tool_limit';

  const final = await callModel({
    prompt: `${prompt}\n\nAGENT TOOL HISTORY (authoritative):\n${JSON.stringify(transcript).slice(0, 28000)}\n\nSTOP CONDITION: ${stopReason}. Do not request more tools. Return the best evidence-based final plan, or explain clearly what remains unknown. Prefer precise search_replace edits already supported by the history.`,
    iteration: maxIterations + 1,
    toolsDisabled: true,
  });

  await onMemory({
    status: 'planned',
    toolCalls: transcript,
    evidence: transcript.flatMap((x) => x.results || []),
    nextAction: stopReason,
  });

  return {
    result: final?.json ? final : latest,
    iterations: maxIterations,
    toolCalls: toolCallCount,
    transcript,
    stopped: true,
    stopReason,
  };
}
