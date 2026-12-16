/**
 * Unified Action Loop (P3) — observe → decide → tool → observe within budget.
 * Tools: read_file, apply_edit, create_file, run_command (via Exec Policy), syntax_check.
 * Never grants Docker socket, sudo, or out-of-root writes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyEdits, preferSearchReplace } from './apply-edit.js';
import { decide as governorDecide, errorSignature, blocksWrites } from './governor.js';
import { runCheapGate } from './verification-orchestrator.js';
import { validateCommand, resolveNamedCommand } from '../engineering/executor/policy.js';
import { execNamed, execControlled } from '../engineering/executor/exec.js';

const DEFAULT_BUDGET = { steps: 12, toolCalls: 20, ms: 120_000 };

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function safeJoin(root, rel) {
  const r = path.resolve(root);
  const abs = path.resolve(root, rel);
  if (abs !== r && !abs.startsWith(r + path.sep)) return null;
  return abs;
}

/**
 * @param {object} opts
 * @param {string} opts.sourceDir
 * @param {string} opts.goal
 * @param {object} [opts.taskContext]
 * @param {object} [opts.projectModel]
 * @param {object} [opts.budget]
 * @param {function} [opts.callModel] async ({prompt, tools}) => { tool_actions?, files?, summary? }
 * @param {function} [opts.onProgress]
 * @param {string[]} [opts.allowedPaths]
 * @param {AbortSignal} [opts.signal]
 */
export async function runActionLoop({
  sourceDir,
  goal = '',
  taskContext = null,
  projectModel = null,
  budget = DEFAULT_BUDGET,
  callModel = null,
  onProgress = () => {},
  allowedPaths = null,
  signal = null,
  lease = null,
} = {}) {
  const started = Date.now();
  const maxSteps = Number(budget.steps || DEFAULT_BUDGET.steps);
  const maxTools = Number(budget.toolCalls || DEFAULT_BUDGET.toolCalls);
  const maxMs = Number(budget.ms || DEFAULT_BUDGET.ms);
  const transcript = [];
  const written = [];
  const errorSigs = [];
  let toolCalls = 0;
  let lastResult = null;

  const canWrite = (rel) => {
    const n = norm(rel);
    if (lease?.writes && Array.isArray(lease.writes) && lease.writes.length) {
      return lease.writes.some((w) => n === norm(w) || n.startsWith(norm(w).replace(/\*\*$/, '')));
    }
    if (allowedPaths && allowedPaths.length) {
      return allowedPaths.some((a) => a === '**/*' || n === norm(a) || n.startsWith(String(a).replace(/\*\*$/, '')));
    }
    return true;
  };

  async function execTool(action) {
    const type = String(action?.type || action?.tool || '').toLowerCase();
    const args = action?.args || action || {};
    if (signal?.aborted) return { ok: false, code: 'CANCELLED' };

    if (type === 'read_file' || type === 'read') {
      const rel = norm(args.path || args.file);
      const abs = safeJoin(sourceDir, rel);
      if (!abs) return { ok: false, code: 'PATH_DENIED', path: rel };
      try {
        const st = await fs.stat(abs);
        if (st.size > 256_000) {
          const text = await fs.readFile(abs, 'utf8');
          return { ok: true, path: rel, content: text.slice(0, 80_000), truncated: true };
        }
        const content = await fs.readFile(abs, 'utf8');
        return { ok: true, path: rel, content };
      } catch (e) {
        return { ok: false, code: 'READ_FAIL', path: rel, message: String(e.message || e).slice(0, 160) };
      }
    }

    if (type === 'apply_edit' || type === 'edit') {
      const edits = Array.isArray(args.edits) ? args.edits : [args];
      const filtered = edits.filter((e) => canWrite(e.path));
      if (!filtered.length) return { ok: false, code: 'LEASE_DENIED', message: 'No edits within lease/scope' };
      // If full content provided and file exists, try preferSearchReplace
      const normalized = [];
      for (const e of filtered) {
        if (e.content && !e.search) {
          const abs = safeJoin(sourceDir, norm(e.path));
          let old = null;
          try { old = await fs.readFile(abs, 'utf8'); } catch { /* create */ }
          if (old != null) {
            const pref = preferSearchReplace(old, e.content, e.path);
            if (pref) normalized.push(pref);
            else normalized.push(e);
          } else {
            normalized.push({ ...e, create: true });
          }
        } else {
          normalized.push(e);
        }
      }
      const out = await applyEdits(sourceDir, normalized);
      written.push(...out.written);
      return { ok: out.errors.length === 0 && out.written.length > 0, ...out };
    }

    if (type === 'create_file') {
      if (!canWrite(args.path)) return { ok: false, code: 'LEASE_DENIED' };
      const out = await applyEdits(sourceDir, [{ path: args.path, content: args.content || '', create: true }]);
      written.push(...out.written);
      return { ok: out.written.length > 0, ...out };
    }

    if (type === 'run_command' || type === 'exec') {
      const named = args.named || args.command;
      const cmdArgs = Array.isArray(args.args) ? args.args : [];
      if (named && typeof named === 'string' && !named.includes(' ')) {
        // Named command path (preferred)
        const resolved = resolveNamedCommand(named, cmdArgs, { projectRoot: sourceDir });
        if (!resolved?.ok) {
          return { ok: false, code: 'POLICY_DENY', message: resolved?.reason || 'Command not allowed' };
        }
        try {
          const result = await execNamed(named, cmdArgs, {
            projectRoot: sourceDir,
            cwd: sourceDir,
            timeoutMs: Math.min(Number(args.timeoutMs || 60_000), 120_000),
            signal,
          });
          return {
            ok: result?.code === 0 || result?.ok === true,
            code: result?.code,
            stdout: String(result?.stdout || '').slice(-4000),
            stderr: String(result?.stderr || '').slice(-4000),
            named,
          };
        } catch (e) {
          return { ok: false, code: 'EXEC_FAIL', message: String(e.message || e).slice(0, 240) };
        }
      }
      // Raw argv — still must pass validateCommand
      const argv = Array.isArray(args.argv) ? args.argv : String(args.cmd || '').split(/\s+/).filter(Boolean);
      const v = validateCommand(argv, { cwd: sourceDir, projectRoot: sourceDir });
      if (!v?.ok) {
        return { ok: false, code: 'POLICY_DENY', message: v?.reason || 'Command rejected by Exec Policy' };
      }
      try {
        const result = await execControlled(argv, {
          cwd: sourceDir,
          projectRoot: sourceDir,
          timeoutMs: Math.min(Number(args.timeoutMs || 60_000), 120_000),
          signal,
        });
        return {
          ok: result?.code === 0,
          code: result?.code,
          stdout: String(result?.stdout || '').slice(-4000),
          stderr: String(result?.stderr || '').slice(-4000),
        };
      } catch (e) {
        return { ok: false, code: 'EXEC_FAIL', message: String(e.message || e).slice(0, 240) };
      }
    }

    if (type === 'syntax_check' || type === 'cheap_gate') {
      const files = args.files || written.slice(-20);
      return runCheapGate(sourceDir, files);
    }

    return { ok: false, code: 'UNKNOWN_TOOL', type };
  }

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) break;
    if (Date.now() - started > maxMs) {
      lastResult = { ok: false, code: 'TIMEOUT', message: 'Action loop time budget exhausted' };
      break;
    }
    if (toolCalls >= maxTools) break;

    const decision = governorDecide({
      taskContext,
      projectModel,
      lastResult,
      errorSignatures: errorSigs,
      attempt: step,
      budgetRemaining: maxSteps - step,
      planComplete: false,
    });
    onProgress({ type: 'governor', step, decision });

    if (['wait_provider', 'stop_budget', 'stop_no_progress'].includes(decision.action)) {
      return {
        ok: false,
        stopped: true,
        reason: decision.reason,
        action: decision.action,
        written: [...new Set(written)],
        transcript,
        toolCalls,
      };
    }

    if (!callModel) {
      // Without a model callback, only run a final cheap gate on existing writes
      break;
    }

    const modelOut = await callModel({
      step,
      goal,
      transcript: transcript.slice(-6),
      written: [...new Set(written)],
      decision,
    });

    const actions = Array.isArray(modelOut?.tool_actions)
      ? modelOut.tool_actions
      : Array.isArray(modelOut?.actions)
        ? modelOut.actions
        : [];

    // Legacy files[] support → convert to apply_edit
    if (!actions.length && Array.isArray(modelOut?.files) && modelOut.files.length) {
      actions.push({ type: 'apply_edit', edits: modelOut.files.map((f) => ({ path: f.path, content: f.content })) });
    }

    if (!actions.length) {
      lastResult = { ok: true, code: 'DONE', summary: modelOut?.summary || 'No more tools requested' };
      break;
    }

    const batchResults = [];
    for (const act of actions.slice(0, Math.max(0, maxTools - toolCalls))) {
      if (blocksWrites(decision) && ['apply_edit', 'edit', 'create_file'].includes(String(act.type || act.tool || '').toLowerCase())) {
        batchResults.push({ action: act, result: { ok: false, code: 'GOVERNOR_BLOCK' } });
        continue;
      }
      const result = await execTool(act);
      toolCalls += 1;
      batchResults.push({ action: { type: act.type || act.tool, path: act.path || act.args?.path }, result });
      if (!result.ok) {
        errorSigs.push(errorSignature(result));
      }
      lastResult = result;
    }
    transcript.push({ step, decision: decision.action, results: batchResults });
    onProgress({ type: 'tools', step, count: batchResults.length, toolCalls });

    // Mid-loop cheap gate on new writes
    if (written.length) {
      const gate = await runCheapGate(sourceDir, written.slice(-12));
      if (!gate.ok) {
        errorSigs.push(errorSignature({ code: 'CHEAP_GATE', message: gate.failures?.[0]?.code }));
        lastResult = { ok: false, code: 'CHEAP_GATE', failures: gate.failures };
      }
    }
  }

  const finalGate = written.length ? await runCheapGate(sourceDir, [...new Set(written)]) : { ok: true, evidenceIds: [] };
  return {
    ok: finalGate.ok && !['TIMEOUT', 'STOP_NO_PROGRESS'].includes(String(lastResult?.code || '')),
    written: [...new Set(written)],
    transcript,
    toolCalls,
    steps: transcript.length,
    cheapGate: finalGate,
    lastResult,
  };
}

export default { runActionLoop };
