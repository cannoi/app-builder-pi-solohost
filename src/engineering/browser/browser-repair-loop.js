/**
 * Closed-loop browser evidence → code repair → re-verify.
 * Hard maxRepairAttempts; early stop on identical error fingerprint or out-of-scope failures.
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createBuilderBrowserAgent, normalizeBrowserAgentEvidence } from './browser-agent-integration.js';
import { redactText } from '../../panel/redact.js';
import { providerCodeFromError } from '../../panel/provider-failure.js';

export const DEFAULT_MAX_REPAIR_ATTEMPTS = 3;

const OUT_OF_SCOPE_RE = /AI_NO_KEY|AI_AUTH|AI_QUOTA|PLAYWRIGHT_MISSING|needs_confirmation|secret|api[_-]?key|ECONNREFUSED|ENOTFOUND|service unavailable/i;

export function fingerprintBrowserErrors(evidence = {}) {
  const parts = [
    ...(evidence.pageErrors || []).slice(0, 5),
    ...(evidence.consoleErrors || []).slice(0, 5),
    ...(evidence.failedRequests || []).slice(0, 5).map((r) => `${r.status}:${String(r.url || '').split('?')[0]}`),
    ...(evidence.actionFailures || []).slice(0, 3).map((a) => a.error || a),
    ...(evidence.assertions || []).filter((a) => a && a.passed === false).map((a) => a.claim),
  ].map((x) => String(x || '').replace(/\d{3,5}/g, '#').replace(/https?:\/\/localhost:\d+/g, 'http://localhost').slice(0, 120));
  const joined = parts.join('|') || 'none';
  return createHash('sha256').update(joined).digest('hex').slice(0, 16);
}

/**
 * Package browser evidence for failure-class / repair prompts (redacted).
 */
export function packBrowserEvidenceForRepair(evidence = {}) {
  const pack = {
    kind: 'browser_agent',
    url: evidence.url || evidence.finalUrl || null,
    mode: evidence.mode || null,
    summary: redactText(String(evidence.summary || '').slice(0, 500)),
    pageErrors: (evidence.pageErrors || []).slice(0, 8).map((e) => redactText(String(e).slice(0, 300))),
    consoleErrors: (evidence.consoleErrors || []).slice(0, 8).map((e) => redactText(String(e).slice(0, 300))),
    failedRequests: (evidence.failedRequests || []).slice(0, 8).map((r) => ({
      status: r.status,
      url: redactText(String(r.url || '').slice(0, 240)),
    })),
    actionFailures: (evidence.actionFailures || []).slice(0, 5).map((a) => ({
      step: a.step,
      error: redactText(String(a.error || '').slice(0, 240)),
    })),
    assertions: (evidence.assertions || []).filter((a) => a && a.passed === false).slice(0, 8),
    uiFindings: (evidence.uiFindings || []).slice(0, 6),
    domSummary: evidence.domSummary
      ? {
          title: redactText(String(evidence.domSummary.title || '').slice(0, 120)),
          visibleTextSnippet: redactText(String(evidence.domSummary.visibleTextSnippet || '').slice(0, 800)),
          interactiveCount: evidence.domSummary.interactiveCount,
          bodyEmpty: evidence.domSummary.bodyEmpty,
        }
      : null,
    screenshots: (evidence.screenshots || []).slice(0, 4).map((s) => (typeof s === 'string' ? s : s.path)).filter(Boolean),
    fingerprint: fingerprintBrowserErrors(evidence),
    layerHint: inferLayer(evidence),
  };
  return pack;
}

export function inferLayer(evidence = {}) {
  const text = [
    ...(evidence.pageErrors || []),
    ...(evidence.consoleErrors || []),
    ...(evidence.failedRequests || []).map((r) => `${r.status} ${r.url}`),
  ].join(' ').toLowerCase();
  if (/\/api\/|fetch failed|500|502|503|json\.parse|cors/i.test(text)) return 'backend_or_api';
  if (/referenceerror|typeerror|syntaxerror|is not defined|cannot read/i.test(text)) return 'frontend_js';
  if (/blank|overflow|spinner|visible|dom/i.test(text)) return 'frontend_ui';
  return 'unknown';
}

/**
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.mode]
 * @param {string} [opts.goal]
 * @param {string[]} [opts.steps]
 * @param {string[]} [opts.assertions]
 * @param {function} [opts.aiRepair] async ({ evidencePack, attempt }) => ({ files?: [], applied?: boolean, summary?: string })
 * @param {function} [opts.applyFiles]
 * @param {number} [opts.maxRepairAttempts=3]
 */
export async function runBrowserRepairLoop({
  url,
  mode = 'verify-error',
  goal = 'Verify and fix browser issues',
  steps = [],
  assertions = [],
  ai = null,
  cfg = null,
  evidenceDir = null,
  aiRepair = null,
  maxRepairAttempts = DEFAULT_MAX_REPAIR_ATTEMPTS,
  taskBudget = null,
  emit = () => {},
} = {}) {
  const maxAttempts = Math.max(1, Math.min(5, Number(maxRepairAttempts) || DEFAULT_MAX_REPAIR_ATTEMPTS));
  const agent = createBuilderBrowserAgent({ ai, cfg, evidenceDir });
  const history = [];
  const seen = new Set();
  let lastEvidence = null;
  let stopReason = null;

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    emit({ phase: 'browser_verify', attempt });
    let result;
    try {
      result = await agent.execute({
        url,
        mode: attempt === 0 ? mode : 'verify-error',
        goal,
        steps,
        assertions,
        maxSteps: 12,
        timeoutMs: 25000,
        captureScreenshot: true,
      });
    } catch (err) {
      const msg = String(err?.message || err);
      if (OUT_OF_SCOPE_RE.test(msg) || err?.code === 'PLAYWRIGHT_MISSING') {
        return {
          ok: false,
          stopReason: 'out_of_scope',
          attempts: attempt,
          history,
          evidence: lastEvidence,
          error: msg.slice(0, 400),
        };
      }
      throw err;
    }

    lastEvidence = result;
    const pack = packBrowserEvidenceForRepair(result);
    const fp = pack.fingerprint;
    history.push({ attempt, ok: result.ok, fingerprint: fp, summary: result.summary, layer: pack.layerHint });

    if (result.ok) {
      return {
        ok: true,
        stopReason: attempt === 0 ? 'clean' : 'fixed',
        attempts: attempt,
        history,
        evidence: result,
        evidencePack: pack,
      };
    }

    if (OUT_OF_SCOPE_RE.test(result.summary || '') || result.needsConfirmation || result.failureClass === 'needs_confirmation') {
      return {
        ok: false,
        stopReason: 'needs_confirmation_or_external',
        attempts: attempt,
        history,
        evidence: result,
        evidencePack: pack,
      };
    }

    // The page itself could not be opened (app down / refused / unsafe port): AI code repair cannot help here.
    if (result.failureClass === 'navigation_failed') {
      return {
        ok: false,
        stopReason: 'navigation_failed',
        attempts: attempt,
        history,
        evidence: result,
        evidencePack: pack,
      };
    }

    if (seen.has(fp)) {
      stopReason = 'repeated_identical_errors';
      return {
        ok: false,
        stopReason,
        attempts: attempt,
        history,
        evidence: result,
        evidencePack: pack,
      };
    }
    seen.add(fp);

    if (attempt >= maxAttempts) {
      stopReason = 'max_repair_attempts';
      break;
    }

    if (typeof aiRepair !== 'function') {
      stopReason = 'no_ai_repair_handler';
      break;
    }

    if (taskBudget && typeof taskBudget.canSpendAi === 'function' && !taskBudget.canSpendAi()) {
      stopReason = 'task_budget_exhausted';
      break;
    }

    emit({ phase: 'ai_repair', attempt: attempt + 1, layer: pack.layerHint, fingerprint: fp });
    if (taskBudget && typeof taskBudget.consumeAi === 'function') taskBudget.consumeAi(1);
    const repair = await aiRepair({ evidencePack: pack, attempt: attempt + 1, evidence: result }).catch((err) => ({ error: err }));
    if (repair?.error && providerCodeFromError(repair.error)) {
      if (taskBudget && typeof taskBudget.refundAi === 'function') taskBudget.refundAi(1);
      // Repair model out of quota / unavailable: stop honestly, do not pretend the page is fixed or the code is bad.
      history.push({ attempt, repairError: String(repair.error?.message || repair.error).slice(0, 200), providerUnavailable: true });
      return {
        ok: false,
        stopReason: 'provider_unavailable',
        providerCode: providerCodeFromError(repair.error),
        attempts: history.length,
        history,
        evidence: lastEvidence,
        evidencePack: pack,
      };
    }
    if (repair?.error || repair?.applied === false) {
      history.push({ attempt, repairError: String(repair?.error?.message || repair?.error || 'repair declined').slice(0, 200) });
      stopReason = 'repair_failed';
      break;
    }
    history.push({ attempt, repaired: true, summary: repair?.summary || 'applied' });
  }

  return {
    ok: false,
    stopReason: stopReason || 'max_repair_attempts',
    attempts: history.length,
    history,
    evidence: lastEvidence,
    evidencePack: lastEvidence ? packBrowserEvidenceForRepair(lastEvidence) : null,
  };
}

/**
 * Prune old evidence directories under browser-agent-evidence (keep newest N per project).
 */
export async function pruneBrowserEvidence(rootDir, { keepPerProject = 8, maxAgeDays = 14 } = {}) {
  if (!rootDir) return { pruned: 0 };
  let pruned = 0;
  const cutoff = Date.now() - maxAgeDays * 86400000;
  let projects = [];
  try {
    projects = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return { pruned: 0 };
  }
  for (const ent of projects) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(rootDir, ent.name);
    let files = [];
    try {
      files = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const dated = [];
    for (const f of files) {
      const abs = path.join(dir, f.name);
      const st = await fs.stat(abs).catch(() => null);
      if (!st) continue;
      dated.push({ abs, mtime: st.mtimeMs, isDir: f.isDirectory() });
    }
    dated.sort((a, b) => b.mtime - a.mtime);
    for (let i = 0; i < dated.length; i++) {
      const row = dated[i];
      if (i >= keepPerProject || row.mtime < cutoff) {
        await fs.rm(row.abs, { recursive: true, force: true }).catch(() => {});
        pruned += 1;
      }
    }
  }
  return { pruned };
}

export default {
  DEFAULT_MAX_REPAIR_ATTEMPTS,
  fingerprintBrowserErrors,
  packBrowserEvidenceForRepair,
  inferLayer,
  runBrowserRepairLoop,
  pruneBrowserEvidence,
};
