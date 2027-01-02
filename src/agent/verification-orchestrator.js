/**
 * Verification Orchestrator (plan P4) — centralized checks at plan end.
 * Cheap gates during the plan; full verify + diff + regression only when plan completes.
 * Never marks completed without evidence IDs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as acorn from 'acorn';
import YAML from 'yaml';

export const VERIFICATION_LAYERS = Object.freeze([
  'code',
  'api',
  'database',
  'ui',
  'interaction',
  'runtime',
  'regression',
]);

function id(prefix = 'ev') {
  return `${prefix}_${createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 10)}`;
}

function checkCssBraces(text = '') {
  // Strip /* comments */ and quoted strings before counting braces
  let depth = 0;
  let inComment = false;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      inComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return { ok: false, message: `Unexpected closing brace near offset ${i}` };
    }
  }
  if (depth !== 0) return { ok: false, message: `Unbalanced CSS braces (delta=${depth})` };
  return { ok: true };
}

function checkHtmlScripts(text = '') {
  const opens = (text.match(/<script\b(?![^>]*\/>)[^>]*>/gi) || []).length;
  const closes = (text.match(/<\/script\s*>/gi) || []).length;
  if (opens !== closes) {
    return { ok: false, message: `Unclosed <script> tag detected (open=${opens}, close=${closes})` };
  }
  return { ok: true };
}

/**
 * Cheap gate: syntax / JSON only. Fast, no full test suite.
 */
export async function runCheapGate(sourceDir, touchedFiles = []) {
  const evidence = [];
  const failures = [];
  const files = (touchedFiles || []).filter((f) => /\.(m?js|cjs|json|ya?ml|css|html?)$/i.test(f)).slice(0, 40);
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
    if (/\.ya?ml$/i.test(rel)) {
      try {
        YAML.parse(text);
        evidence.push({ id: id('yaml'), kind: 'yaml_ok', file: rel });
      } catch (e) {
        failures.push({ file: rel, code: 'YAML_INVALID', message: String(e.message || e).slice(0, 200) });
      }
      continue;
    }
    if (/\.css$/i.test(rel)) {
      const cssCheck = checkCssBraces(text);
      if (cssCheck.ok) {
        evidence.push({ id: id('css'), kind: 'css_ok', file: rel });
      } else {
        failures.push({ file: rel, code: 'CSS_BRACE_MISMATCH', message: cssCheck.message });
      }
      continue;
    }
    if (/\.html?$/i.test(rel)) {
      const htmlCheck = checkHtmlScripts(text);
      if (htmlCheck.ok) {
        evidence.push({ id: id('html'), kind: 'html_ok', file: rel });
      } else {
        failures.push({ file: rel, code: 'HTML_SCRIPT_UNCLOSED', message: htmlCheck.message });
      }
      continue;
    }
    // Real JS syntax parse via acorn (no loose brace-delta heuristic)
    const primaryMode = /\.cjs$/i.test(rel) ? 'script' : 'module';
    const fallbackMode = primaryMode === 'module' ? 'script' : 'module';
    let parsedOk = false;
    let firstErr = null;
    try {
      acorn.parse(text, { ecmaVersion: 'latest', sourceType: primaryMode, allowHashBang: true });
      parsedOk = true;
    } catch (e1) {
      firstErr = e1;
      if (!/\.mjs$|\.cjs$/i.test(rel)) {
        try {
          acorn.parse(text, { ecmaVersion: 'latest', sourceType: fallbackMode, allowHashBang: true });
          parsedOk = true;
        } catch { /* keep firstErr */ }
      }
    }
    if (parsedOk) {
      evidence.push({ id: id('syn'), kind: 'syntax_ok', file: rel });
    } else {
      failures.push({
        file: rel,
        code: 'SYNTAX_ERROR',
        line: firstErr?.loc?.line || null,
        column: firstErr?.loc?.column ?? null,
        message: String(firstErr?.message || 'JavaScript syntax error').slice(0, 240),
      });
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
 * Build a minimal, impact-driven 7-layer verification plan.
 * Required layers reflect actual blast radius and touched architectural layers.
 */
export function buildVerificationPlan({
  impact = null,
  projectModel = null,
  touchedFiles = [],
  request = '',
  mode = 'IMPROVE',
} = {}) {
  const required = new Set(['code']);
  const optional = new Set();
  const reasons = { code: 'Always verify syntax and structural validity of modified files.' };
  const suggestedTests = new Set();

  const layersImpacted = new Set(
    (Array.isArray(impact?.layersImpacted) ? impact.layersImpacted : []).map((l) => String(l).toLowerCase()),
  );
  const files = (Array.isArray(touchedFiles) ? touchedFiles : []).map(String);
  const modelLayers = projectModel?.layers || {};
  for (const f of files) {
    const norm = f.replace(/\\/g, '/').replace(/^\.\//, '');
    if (modelLayers[norm]) layersImpacted.add(String(modelLayers[norm]).toLowerCase());
    if (/\.(html?|css|scss|jsx|tsx|vue|svelte)$/i.test(norm)) layersImpacted.add('ui');
    if (/(schema|migration|prisma|drizzle|\.sql$)/i.test(norm)) layersImpacted.add('database');
    if (/(route|controller|api|endpoint|server\.|app\.|main\.)/i.test(norm)) layersImpacted.add('api');
    if (/(test|spec)\./i.test(norm)) layersImpacted.add('test');
  }

  const reqLower = String(request || '').toLowerCase();
  if (layersImpacted.has('api') || layersImpacted.has('backend') || (impact?.affectedRoutes || []).length > 0) {
    required.add('api');
    required.add('runtime');
    reasons.api = 'Backend/API code or routes were impacted.';
    reasons.runtime = 'Server/runtime behavior may change when backend code is edited.';
  }
  if (layersImpacted.has('database') || layersImpacted.has('data') || layersImpacted.has('schema') || (impact?.affectedTables || []).length > 0) {
    required.add('database');
    required.add('runtime');
    reasons.database = 'Database schema, datastore, or table consumers were impacted.';
    reasons.runtime = reasons.runtime || 'Database changes require runtime confirmation.';
  }
  if (layersImpacted.has('ui') || layersImpacted.has('frontend') || (impact?.affectedPages || []).length > 0) {
    required.add('ui');
    reasons.ui = 'UI templates, styles, or frontend modules were impacted.';
    if (/click|form|submit|modal|toggle|theme|dark|filter|search|cart|login|button|tab|menu|interact|nhấn|chọn|tìm|lọc|giao diện/i.test(reqLower)) {
      required.add('interaction');
      reasons.interaction = 'Request involves interactive UI behavior.';
    } else {
      optional.add('interaction');
    }
  }

  const tests = (Array.isArray(impact?.suggestedTests) ? impact.suggestedTests : [])
    .concat((projectModel?.testFiles || []).filter((tf) => {
      const base = path.basename(String(tf)).toLowerCase();
      return files.some((f) => base.includes(path.basename(f, path.extname(f)).toLowerCase()));
    }));
  for (const t of tests) {
    if (t) suggestedTests.add(String(t));
  }

  const riskLevel = String(impact?.riskLevel || 'low').toLowerCase();
  const blastRadius = Number(impact?.blastRadius || 0);
  if (suggestedTests.size > 0 || riskLevel === 'high' || riskLevel === 'critical' || blastRadius >= 6 || String(mode).toUpperCase() === 'UPGRADE') {
    required.add('regression');
    reasons.regression = suggestedTests.size > 0
      ? 'Matching tests exist for impacted files.'
      : `Elevated blast radius (${blastRadius}) or risk (${riskLevel}).`;
  } else {
    optional.add('regression');
  }

  for (const layer of VERIFICATION_LAYERS) {
    if (!required.has(layer) && !optional.has(layer)) optional.add(layer);
  }
  for (const r of required) optional.delete(r);

  return {
    requiredLayers: VERIFICATION_LAYERS.filter((l) => required.has(l)),
    optionalLayers: VERIFICATION_LAYERS.filter((l) => optional.has(l)),
    suggestedTests: [...suggestedTests].slice(0, 20),
    reasons,
    blastRadius,
    riskLevel,
  };
}

/**
 * Evaluate observed verification stages/evidence against a 7-layer verification plan.
 */
export function evaluateImpactVerification({
  plan = null,
  evidence = [],
  stages = [],
  testResults = null,
  browserResult = null,
  apiResult = null,
  regression = null,
} = {}) {
  const covered = new Set();
  const stageList = Array.isArray(stages) ? stages : [];
  const evList = Array.isArray(evidence) ? evidence : [];

  for (const s of stageList) {
    if (!s || s.ok !== true) continue;
    const name = String(s.name || '').toLowerCase();
    if (name === 'cheap_gate' || name === 'static' || name === 'code' || name === 'build') covered.add('code');
    if (name === 'api' || name === 'backend_qa' || name === 'api_round_trip') covered.add('api');
    if (name === 'database' || name === 'db') covered.add('database');
    if (name === 'browser_agent' || name === 'product_user_agent' || name === 'ui' || name === 'playwright') {
      covered.add('ui');
      covered.add('runtime');
      if (s.interaction === true || s.interactionsVerified === true) covered.add('interaction');
      if (s.persistenceVerified === true) covered.add('database');
    }
    if (name === 'runtime' || name === 'preview') covered.add('runtime');
    if (name === 'node_tests' || name === 'regression' || name === 'unit') covered.add('regression');
  }

  for (const ev of evList) {
    const kind = String(ev?.kind || ev?.layer || ev?.type || '').toLowerCase();
    if (!kind || ev?.passed === false || ev?.ok === false) continue;
    if (/syntax|json_ok|yaml_ok|css_ok|html_ok|static|build|code/.test(kind)) covered.add('code');
    if (/api|http|endpoint|route/.test(kind)) covered.add('api');
    if (/database|db|sql|table|migration|schema/.test(kind)) covered.add('database');
    if (/ui|browser|screenshot|visual|layout|theme/.test(kind)) covered.add('ui');
    if (/interact|click|form|flow|action/.test(kind)) covered.add('interaction');
    if (/runtime|preview|health|server|boot/.test(kind)) covered.add('runtime');
    if (/regression|node|unit|test_pass|acceptance/.test(kind)) covered.add('regression');
  }

  if (testResults?.ok === true) {
    covered.add('regression');
    covered.add('code');
  }
  if (apiResult?.ok === true) {
    covered.add('api');
    covered.add('runtime');
  }
  if (browserResult?.ok === true) {
    covered.add('ui');
    covered.add('runtime');
    if (browserResult.interactionVerified === true || (browserResult.interactions || []).length > 0) {
      covered.add('interaction');
    }
  }
  if (regression && regression.found === false && regression.checked !== false) {
    covered.add('regression');
  }

  const requiredLayers = Array.isArray(plan?.requiredLayers) ? plan.requiredLayers : [];
  const missingLayers = requiredLayers.filter((l) => !covered.has(l));
  const ok = missingLayers.length === 0;
  return {
    ok,
    coveredLayers: VERIFICATION_LAYERS.filter((l) => covered.has(l)),
    missingLayers,
    summary: ok
      ? `All required layers verified (${requiredLayers.join(', ') || 'none'}).`
      : `Missing required verification layers: ${missingLayers.join(', ')}.`,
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
  verificationPlan = null,
  coveredLayers = null,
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

  const requiredLayers = Array.isArray(verificationPlan?.requiredLayers) ? verificationPlan.requiredLayers : [];
  const missingLayers = (requiredLayers.length && Array.isArray(coveredLayers))
    ? requiredLayers.filter((l) => !coveredLayers.includes(l))
    : [];

  const hasEvidence = evidenceIds.length > 0;
  if (failures.length === 0 && !hasEvidence) {
    return {
      status: 'completed_unverified',
      passed: false,
      hasEvidence: false,
      evidenceIds: [],
      missingLayers,
      failures: [{ code: 'NO_EVIDENCE', message: 'No verification evidence recorded' }],
      message: 'Cannot mark completed without evidence.',
    };
  }
  if (failures.length === 0 && missingLayers.length > 0) {
    return {
      status: 'completed_unverified',
      passed: false,
      hasEvidence,
      evidenceIds,
      missingLayers,
      failures: [{ code: 'MISSING_REQUIRED_LAYERS', message: `Missing required verification layers: ${missingLayers.join(', ')}` }],
      message: `Cannot mark completed; missing required verification layers: ${missingLayers.join(', ')}.`,
    };
  }
  if (failures.length === 0 && hasEvidence) {
    return {
      status: 'completed',
      passed: true,
      hasEvidence: true,
      evidenceIds,
      missingLayers: [],
      failures: [],
      message: 'All acceptance criteria met with evidence.',
    };
  }
  return {
    status: 'failed',
    passed: false,
    hasEvidence,
    evidenceIds,
    missingLayers,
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
  runProductUserTest = false,
  evidenceDir = null,
  captureScreenshots = false,
  autoBrowserRepair = false,
  aiRepair = null,
  taskBudget = null,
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
      const eid = ok ? id('static') : null;
      if (eid) evidenceIds.push(eid);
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
      const isSkipped = nodeResult?.status === 'skipped' || nodeResult?.skipped === true;
      const isPassed = nodeResult?.status === 'passed' || nodeResult?.ok === true;
      if (isSkipped && !isPassed) {
        // Honest reporting: SKIPPED is never PASS and never mints a passing evidence ID
        stages.push({ name: 'node_tests', ok: null, skipped: true, status: 'SKIPPED', reason: nodeResult?.reason || nodeResult?.summary || 'No tests executed' });
      } else if (isPassed) {
        const eid = id('node');
        evidenceIds.push(eid);
        stages.push({ name: 'node_tests', ok: true, evidenceId: eid, status: 'PASS' });
      } else {
        stages.push({ name: 'node_tests', ok: false, status: 'FAIL', summary: nodeResult?.summary || nodeResult?.error });
        failures.push({ code: 'TEST_FAILED', message: nodeResult?.summary || nodeResult?.error || 'Node tests failed' });
      }
    } catch (e) {
      // Honest reporting: runner error is NOT_TESTED, never ok: true with a fake node_skip ID
      stages.push({ name: 'node_tests', ok: null, skipped: true, status: 'NOT_TESTED', error: String(e.message || e).slice(0, 120) });
    }
  }

  const verificationEvidenceIds = [];
  if (baselineDiff && typeof baselineDiff === 'object') {
    const changedN = Number(baselineDiff.filesChanged ?? baselineDiff.files ?? 0) || 0;
    const eid = changedN > 0 ? id('diff') : null;
    if (eid) evidenceIds.push(eid);
    stages.push({
      name: 'diff',
      ok: changedN > 0 ? true : null,
      status: changedN > 0 ? 'PASS' : 'NOT_TESTED',
      evidenceId: eid,
      filesChanged: changedN,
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
          taskBudget,
          aiRepair: optsAiRepair || null,
        });
        const ok = loop.ok === true;
        const eid = ok ? id('browser') : null;
        if (eid) evidenceIds.push(eid);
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
        const isNotTested = br.ok === null || br.status === 'NOT_TESTED' || br.status === 'NOT_AVAILABLE';
        const ok = isNotTested ? null : (br.ok === true && !(br.errors || []).some((e) => e.code === 'PAGE_ERROR'));
        const eid = ok === true ? id('browser') : null;
        if (eid) evidenceIds.push(eid);
        stages.push({ name: 'browser_agent', ok, evidenceId: eid, status: isNotTested ? 'NOT_TESTED' : br.status, summary: br.summary });
        if (ok === false) {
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
      // Honest reporting: error/unavailable never mints a passing evidence ID
      stages.push({
        name: 'browser_agent',
        ok: missing ? null : false,
        evidenceId: null,
        status: missing ? 'NOT_TESTED' : 'error',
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

  if (runProductUserTest && previewUrl && /^https?:\/\//i.test(String(previewUrl))) {
    try {
      const { runProductUserAgent } = await import('../testing/product-user-agent.js');
      const pua = await runProductUserAgent({
        url: previewUrl,
        sourceDir,
        captureScreenshots,
        evidenceDir,
        timeoutMs: 25_000,
      });
      const isNotTested = pua.verdict === 'NOT_TESTED' || pua.ok === null;
      const isPassed = !isNotTested && pua.ok === true;
      const eid = isPassed ? id('product') : null;
      if (eid) evidenceIds.push(eid);
      stages.push({
        name: 'product_user_agent',
        ok: isNotTested ? null : isPassed,
        evidenceId: eid,
        status: pua.verdict,
        verdict: pua.verdict,
        aiCallsUsed: Number(pua.aiCallsUsed || 0),
        persistenceVerified: pua.persistenceVerified,
        interactionsVerified: Boolean(pua.interactionVerified),
        zeroAiRuntimeCost: pua.zeroAiRuntimeCost,
        checks: pua.checks || [],
        durationMs: pua.durationMs || 0,
      });
      if (!isNotTested && !isPassed) {
        failures.push({
          code: 'PRODUCT_USER_TEST_FAILED',
          message: (pua.checks || []).filter((c) => c.status === 'FAIL').map((c) => `${c.label}: ${c.detail}`).join('; ').slice(0, 400) || pua.error || 'Product user test failed',
        });
      }
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 240);
      stages.push({
        name: 'product_user_agent',
        ok: null,
        evidenceId: null,
        status: 'NOT_TESTED',
        verdict: 'NOT_TESTED',
        aiCallsUsed: 0,
        error: msg,
        skipped: true,
      });
    }
  }

  for (const eid of evidenceIds) {
    if (!String(eid).startsWith('diff_')) verificationEvidenceIds.push(eid);
  }
  const hasRealCheckPass = stages.some((st) => st.name !== 'diff' && st.ok === true);

  const hasHardTestFail = failures.some((f) => [
    'TEST_FAILED',
    'STATIC_FAILED',
    'BROWSER_VERIFY_FAILED',
    'PRODUCT_USER_TEST_FAILED',
    'SYNTAX_ERROR',
    'JSON_INVALID',
    'YAML_INVALID',
    'CSS_BRACE_MISMATCH',
    'HTML_SCRIPT_UNCLOSED',
    'MISSING',
  ].includes(f.code));
  const verdict = buildCompletionVerdict({
    testResults: hasHardTestFail
      ? { ok: false, evidenceId: verificationEvidenceIds[0] || null, summary: failures.map((f) => f.message).join('; ') }
      : (hasRealCheckPass && verificationEvidenceIds.length > 0
        ? { ok: true, evidenceId: verificationEvidenceIds[0], summary: 'plan verify' }
        : null),
    diffSummary: null,
    cheapGate: { evidenceIds: verificationEvidenceIds, ok: cheap.ok },
  });

  const hardFailures = failures.filter((f) => !f.soft);
  const blocked = failures.some((f) => f.code === 'BLOCKED' || f.code === 'PERMISSION_DENIED');
  const overallStatus = blocked
    ? 'BLOCKED'
    : (hardFailures.length > 0
      ? 'FAIL'
      : (verdict.passed && hasRealCheckPass ? 'PASS' : 'NOT_TESTED'));

  return {
    ok: hardFailures.length === 0 && verdict.passed && hasRealCheckPass,
    overallStatus,
    stages,
    failures,
    evidenceIds,
    verificationEvidenceIds,
    verdict,
  };
}

export default {
  VERIFICATION_LAYERS,
  runCheapGate,
  buildVerificationPlan,
  evaluateImpactVerification,
  buildCompletionVerdict,
  runFullPlanVerify,
};
