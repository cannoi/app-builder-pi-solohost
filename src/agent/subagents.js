/**
 * Parallel subagents (v1.41).
 *
 * - Explorers: read-only (plan-only) native loops run concurrently under a concurrency cap; each returns a short
 *   evidence report. Safe by construction — no writes, no exec.
 * - Implementers: write-capable loops. Each declares the paths it will own; file-lease.js grants exclusive leases
 *   (namespace = sourceDir). Implementers with overlapping paths are serialized automatically; disjoint ones run in parallel.
 * One failing subagent never rejects the batch: its error is reported next to the others' results.
 */
import { runNativeAgentSession } from './execute-bridge.js';
import { acquireLeases, releaseLeases } from './file-lease.js';

async function pool(items, concurrency, worker) {
  const out = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, async () => {
    while (next < items.length) {
      const i = next; next += 1;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(lanes);
  return out;
}

const brief = (r) => ({ ok: Boolean(r?.ok), stopReason: r?.stopReason, summary: String(r?.summary || '').slice(0, 4000), toolCalls: r?.toolCalls || 0, writes: r?.writes || 0, aiCalls: r?.aiCalls || 0 });

/** specs: [{ id, prompt, limits? }] */
export async function runParallelExplorers({ ai, sourceDir, specs = [], system = '', projectId = null, jobId = null, concurrency = 3, signal = null, onProgress = () => {} } = {}) {
  const started = Date.now();
  const results = await pool(specs, concurrency, async (spec) => {
    onProgress({ type: 'subagent_start', id: spec.id, role: 'explorer' });
    try {
      const r = await runNativeAgentSession({
        ai, sourceDir, system, projectId, jobId, signal, planOnly: true, allowWrite: false, allowExec: false,
        task: 'AGENT_EXPLORER',
        prompt: `SUBAGENT (explorer, read-only). Investigate and report concrete evidence (file paths, line numbers, facts). Do not guess.\n\n${spec.prompt}`,
        limits: { maxIterations: 6, maxToolCalls: 18, ...(spec.limits || {}) },
      });
      onProgress({ type: 'subagent_done', id: spec.id, ok: r.ok });
      return { id: spec.id, role: 'explorer', ...brief(r) };
    } catch (err) {
      onProgress({ type: 'subagent_done', id: spec.id, ok: false });
      return { id: spec.id, role: 'explorer', ok: false, error: String(err?.message || err).slice(0, 300) };
    }
  });
  return { results, durationMs: Date.now() - started };
}

/** specs: [{ id, prompt, paths: ['server/**', ...], limits? }] — overlapping `paths` run one after another. */
export async function runLeasedImplementers({ ai, sourceDir, specs = [], system = '', projectId = null, jobId = null, concurrency = 2, allowExec = true, signal = null, onProgress = () => {}, leaseWaitMs = 20_000 } = {}) {
  const started = Date.now();
  const results = await pool(specs, concurrency, async (spec) => {
    const owner = `sub:${spec.id}:${Math.random().toString(36).slice(2, 8)}`;
    const paths = (spec.paths || []).map(String);
    const deadline = Date.now() + leaseWaitMs;
    let got = paths.length ? acquireLeases(owner, paths, { namespace: sourceDir, ttlMs: 180_000 }) : { ok: true };
    while (!got.ok && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      got = acquireLeases(owner, paths, { namespace: sourceDir, ttlMs: 180_000 });
    }
    if (!got.ok) return { id: spec.id, role: 'implementer', ok: false, error: 'Could not lease paths (conflict with another subagent)' };
    onProgress({ type: 'subagent_start', id: spec.id, role: 'implementer' });
    try {
      const r = await runNativeAgentSession({
        ai, sourceDir, system, projectId, jobId, signal, planOnly: false, allowWrite: true, allowExec,
        task: 'AGENT_IMPLEMENTER',
        prompt: `SUBAGENT (implementer). You own ONLY these paths: ${paths.join(', ') || '(any)'}. Do not edit files outside them.\n\n${spec.prompt}`,
        limits: { maxIterations: 12, maxToolCalls: 40, ...(spec.limits || {}) },
      });
      onProgress({ type: 'subagent_done', id: spec.id, ok: r.ok });
      return { id: spec.id, role: 'implementer', ...brief(r) };
    } catch (err) {
      onProgress({ type: 'subagent_done', id: spec.id, ok: false });
      return { id: spec.id, role: 'implementer', ok: false, error: String(err?.message || err).slice(0, 300) };
    } finally {
      releaseLeases(owner, null, { namespace: sourceDir });
    }
  });
  return { results, durationMs: Date.now() - started };
}

/** Convenience: explorers first (parallel), then implementers (leased). */
export async function runSubagents({ explorers = [], implementers = [], ...common } = {}) {
  const explore = explorers.length ? await runParallelExplorers({ ...common, specs: explorers }) : { results: [], durationMs: 0 };
  const report = explore.results.filter((r) => r.ok).map((r) => `[${r.id}] ${r.summary}`).join('\n\n');
  const impl = implementers.length
    ? await runLeasedImplementers({ ...common, specs: implementers.map((s) => ({ ...s, prompt: report ? `${s.prompt}\n\nEXPLORER REPORTS:\n${report}` : s.prompt })) })
    : { results: [], durationMs: 0 };
  return { explorers: explore.results, implementers: impl.results, report };
}
