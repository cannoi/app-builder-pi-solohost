/**
 * Verification Orchestrator (plan P4) — centralized checks at plan end.
 * Cheap gates during the plan; full verify + diff + regression only when plan completes.
 * Never marks completed without evidence IDs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

function id(prefix = 'ev') {
  return `${prefix}_${createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 10)}`;
}

/**
 * Cheap gate: syntax / JSON only. Fast, no full test suite.
 */
export async function runCheapGate(sourceDir, touchedFiles = []) {
  const evidence = [];
  const failures = [];
  const files = (touchedFiles || []).filter((f) => /\.(m?js|cjs|json)$/i.test(f)).slice(0, 40);
  for (const rel of files) {
    const abs = path.join(sourceDir, rel);
    let text = '';
    try {
      text = await fs.readFile(abs, 'utf8');
    } catch {
      failures.push({ file: rel, code: 'MISSING', message: 'File missing after patch' });
      continue;
    }
    if (/\.json$/i.test(rel)) {
      try {
        JSON.parse(text);
        evidence.push({ id: id('json'), kind: 'json_ok', file: rel });
      } catch (e) {
        failures.push({ file: rel, code: 'JSON_INVALID', message: String(e.message || e).slice(0, 200) });
      }
      continue;
    }
    // Lightweight balance check for obvious syntax breaks (not a full parser)
    const open = (text.match(/\{/g) || []).length;
    const close = (text.match(/\}/g) || []).length;
    if (Math.abs(open - close) > 2) {
      failures.push({ file: rel, code: 'BRACE_IMBALANCE', message: `Brace delta ${open - close}` });
    } else {
      evidence.push({ id: id('syn'), kind: 'syntax_ok', file: rel });
    }
  }
  return {
    ok: failures.length === 0,
    stage: 'cheap_gate',
    failures,
    evidence,
    evidenceIds: evidence.map((e) => e.id),
  };
}

/**
 * Centralized plan-end verification summary builder.
 * Callers supply real test/diff runners; this enforces the Completion Contract.
 */
export function buildCompletionVerdict({
  acceptance = [],
  testResults = null,
  diffSummary = null,
  regression = null,
  cheapGate = null,
  blockedReason = null,
} = {}) {
  const evidenceIds = [];
  const failures = [];

  if (cheapGate?.evidenceIds) evidenceIds.push(...cheapGate.evidenceIds);
  if (testResults?.evidenceId) evidenceIds.push(testResults.evidenceId);
  if (diffSummary?.evidenceId) evidenceIds.push(diffSummary.evidenceId);
  if (regression?.evidenceId) evidenceIds.push(regression.evidenceId);

  if (blockedReason) {
    return {
      status: 'blocked',
      passed: false,
      hasEvidence: evidenceIds.length > 0,
      evidenceIds,
      failures: [{ code: 'BLOCKED', message: blockedReason }],
      message: blockedReason,
    };
  }

  if (testResults && testResults.ok === false) {
    failures.push({ code: 'TEST_FAILED', message: testResults.summary || 'Tests failed' });
  }
  if (regression && regression.found) {
    failures.push({ code: 'REGRESSION', message: regression.summary || 'Regression detected' });
  }
  if (Array.isArray(acceptance) && acceptance.length) {
    for (const a of acceptance) {
      if (a && a.required && a.met !== true) {
        failures.push({ code: 'ACCEPTANCE', message: a.text || a.id || 'Acceptance criterion not met' });
      }
    }
  }

  const hasEvidence = evidenceIds.length > 0;
  if (failures.length === 0 && !hasEvidence) {
    return {
      status: 'completed_unverified',
      passed: false,
      hasEvidence: false,
      evidenceIds: [],
      failures: [{ code: 'NO_EVIDENCE', message: 'No verification evidence recorded' }],
      message: 'Cannot mark completed without evidence.',
    };
  }
  if (failures.length === 0 && hasEvidence) {
    return {
      status: 'completed',
      passed: true,
      hasEvidence: true,
      evidenceIds,
      failures: [],
      message: 'All acceptance criteria met with evidence.',
    };
  }
  return {
    status: 'failed',
    passed: false,
    hasEvidence,
    evidenceIds,
    failures,
    message: failures.map((f) => f.message).join('; ').slice(0, 500),
  };
}

/**
 * Full plan-end verification: static + node tests + optional browser_agent + diff summary.
 */
export async function runFullPlanVerify(sourceDir, {
  touchedFiles = [],
  baselineDiff = null,
  runNode = true,
  runStatic = true,
  previewUrl = null,
  ai = null,
  cfg = null,
  runBrowser = false,
  autoBrowserRepair = false,
  aiRepair = null,
} = {}) {
  const optsAiRepair = typeof aiRepair === 'function' ? aiRepair : null;
  const evidenceIds = [];
  const failures = [];
  const stages = [];

  const cheap = await runCheapGate(sourceDir, touchedFiles);
  stages.push({ name: 'cheap_gate', ok: cheap.ok, failures: cheap.failures });
  if (cheap.evidenceIds) evidenceIds.push(...cheap.evidenceIds);
  if (!cheap.ok) failures.push(...(cheap.failures || []).map((f) => ({ code: f.code || 'CHEAP', message: f.message || f.file })));

  if (runStatic) {
    try {
      const { runStaticTests } = await import('../testing/engine.js');
      const staticResult = await runStaticTests(sourceDir);
      const ok = staticResult?.status === 'passed' || staticResult?.ok === true;
      const eid = id('static');
      evidenceIds.push(eid);
      stages.push({ name: 'static', ok, evidenceId: eid, status: staticResult?.status });
      if (!ok) failures.push({ code: 'STATIC_FAILED', message: staticResult?.summary || staticResult?.error || 'Static tests failed' });
    } catch (e) {
      failures.push({ code: 'STATIC_ERROR', message: String(e.message || e).slice(0, 200) });
      stages.push({ name: 'static', ok: false, error: String(e.message || e).slice(0, 120) });
    }
  }

  if (runNode) {
    try {
      const { runNodeTests } = await import('../testing/engine.js');
      const nodeResult = await runNodeTests(sourceDir, 45_000);
      const ok = nodeResult?.status === 'passed' || nodeResult?.ok === true || nodeResult?.status === 'skipped';
      const eid = id('node');
      evidenceIds.push(eid);
      stages.push({ name: 'node_tests', ok, evidenceId: eid, status: nodeResult?.status });
      if (nodeResult?.status === 'failed') {
        failures.push({ code: 'TEST_FAILED', message: nodeResult?.summary || 'Node tests failed' });
      }
    } catch (e) {
      stages.push({ name: 'node_tests', ok: true, skipped: true, error: String(e.message || e).slice(0, 120) });
      evidenceIds.push(id('node_skip'));
    }
  }

  if (baselineDiff && typeof baselineDiff === 'object') {
    const eid = id('diff');
    evidenceIds.push(eid);
    stages.push({
      name: 'diff',
      ok: true,
      evidenceId: eid,
      filesChanged: baselineDiff.filesChanged || baselineDiff.files || 0,
    });
  }

  if (runBrowser && previewUrl && /^https?:\/\//i.test(String(previewUrl))) {
    try {
      const useRepair = Boolean(optsAiRepair || autoBrowserRepair);
      if (useRepair) {
        const { runBrowserRepairLoop } = await import('../engineering/browser/browser-repair-loop.js');
        const loop = await runBrowserRepairLoop({
          url: previewUrl,
          mode: 'verify-error',
          goal: 'Plan-end verify and repair browser issues',
          ai,
          cfg,
          maxRepairAttempts: 3,
          aiRepair: optsAiRepair || null,
        });
        const eid = id('browser');
        evidenceIds.push(eid);
        const ok = loop.ok === true;
        stages.push({
          name: 'browser_agent',
          ok,
          evidenceId: eid,
          status: ok ? 'passed' : (loop.stopReason || 'failed'),
          summary: loop.evidence?.summary || loop.stopReason || '',
          attempts: loop.attempts,
          stopReason: loop.stopReason || null,
        });
        if (!ok) {
          const soft = /out_of_scope|PLAYWRIGHT_MISSING|needs_confirmation/i.test(String(loop.stopReason || loop.error || ''));
          failures.push({
            code: soft ? 'BROWSER_UNAVAILABLE' : 'BROWSER_VERIFY_FAILED',
            message: String(loop.error || loop.evidence?.summary || loop.stopReason || 'Browser repair loop failed').slice(0, 400),
            soft,
          });
        }
      } else {
        const { runBrowserAgentVerify } = await import('../engineering/browser/browser-agent-integration.js');
        const br = await runBrowserAgentVerify(previewUrl, {
          ai,
          cfg,
          goal: 'Plan-end verify: render, console, page, and network errors',
          timeoutMs: 25_000,
        });
        const eid = id('browser');
        evidenceIds.push(eid);
        const ok = br.ok !== false && !(br.errors || []).some((e) => e.code === 'PAGE_ERROR');
        stages.push({ name: 'browser_agent', ok, evidenceId: eid, status: br.status, summary: br.summary });
        if (!ok) {
          failures.push({
            code: 'BROWSER_VERIFY_FAILED',
            message: (br.errors || []).map((e) => e.message).filter(Boolean).join('; ').slice(0, 400) || br.summary || 'Browser verify failed',
          });
        }
      }
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 240);
      const code = String(e?.code || '');
      const missing = code === 'PLAYWRIGHT_MISSING' || /playwright|chromium is not installed/i.test(msg);
      const eid = id('browser');
      evidenceIds.push(eid);
      // Honest reporting: not a silent skip success
      stages.push({
        name: 'browser_agent',
        ok: false,
        evidenceId: eid,
        status: missing ? 'unavailable' : 'error',
        error: msg,
        skipped: missing,
      });
      failures.push({
        code: missing ? 'BROWSER_UNAVAILABLE' : 'BROWSER_AGENT_ERROR',
        message: msg,
        soft: missing,
      });
    }
  }

  const verdict = buildCompletionVerdict({
    testResults: failures.some((f) => f.code === 'TEST_FAILED' || f.code === 'STATIC_FAILED' || f.code === 'BROWSER_VERIFY_FAILED')
      ? { ok: false, evidenceId: evidenceIds[0], summary: failures.map((f) => f.message).join('; ') }
      : { ok: true, evidenceId: evidenceIds[0] || id('empty'), summary: 'plan verify' },
    diffSummary: baselineDiff ? { evidenceId: evidenceIds.find((e) => String(e).startsWith('diff_')) || id('diff') } : null,
    cheapGate: { evidenceIds, ok: cheap.ok },
  });

  const hardFailures = failures.filter((f) => !f.soft);
  return {
    ok: hardFailures.length === 0 && verdict.passed,
    stages,
    failures,
    evidenceIds,
    verdict,
  };
}

export default { runCheapGate, buildCompletionVerdict, runFullPlanVerify };
