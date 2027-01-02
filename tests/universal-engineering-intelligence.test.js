import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  INTELLIGENCE_VERSION,
  MODEL_VERSION,
  buildProjectModel,
  refreshProjectModel,
  analyzeImpact,
  understandingGate,
  tokenizeQuery,
  rankRelevantFiles,
  buildProjectIntelligenceBrief,
} from '../src/agent/project-model.js';
import { runActionLoop } from '../src/agent/action-loop.js';
import { decide as governorDecide } from '../src/agent/governor.js';
import { proposeAndApplyScopeExpansion } from '../src/agent/scope-guard.js';
import { createTaskContext, runWithTaskContext } from '../src/agent/task-context.js';
import { planWaves, inferReadsWrites } from '../src/agent/scheduler.js';
import {
  VERIFICATION_LAYERS,
  runCheapGate,
  buildVerificationPlan,
  evaluateImpactVerification,
  buildCompletionVerdict,
} from '../src/agent/verification-orchestrator.js';
import { runUnifiedAgentTask } from '../src/agent/unified-runtime.js';
import { planVerificationScope } from '../src/qa/orchestrator.js';
import { planRepairStrategy } from '../src/qa/repair-controller.js';
import { createEvidenceCheck, createTaskEvidenceRecord, evaluateCompletionGate } from '../src/qa/evidence.js';
import {
  emptyProjectMemory,
  admitVerifiedLesson,
  reconcileMemoryWithModel,
  selectRelevantMemoryFromData,
  recordVerifiedLessonToDisk,
  loadRelevantMemoryFromDisk,
  formatProjectMemoryMarkdown,
} from '../src/panel/memory.js';

async function mkTempDir(prefix = 'uei-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

describe('1. Project Intelligence (multi-ecosystem & Vietnamese query)', () => {
  it('detects JS/#subpath aliases, Python, Go, JSON datastore, code-level data/*.json refs, and multi-hop connections', async () => {
    const root = await mkTempDir('uei-poly-');
    try {
      await writeFiles(root, {
        'package.json': JSON.stringify({
          name: 'poly-app',
          type: 'module',
          imports: { '#lib/*': './src/lib/*' },
          scripts: { start: 'node src/server.js', test: 'node --test' },
        }),
        'src/lib/store.js': `
import fs from 'node:fs';
export function readOrders() { return JSON.parse(fs.readFileSync('data/orders.json', 'utf8')); }
export function writeOrders(v) { fs.writeFileSync('data/orders.json', JSON.stringify(v)); }
`,
        'src/services/order-service.js': `
import { readOrders, writeOrders } from '#lib/store.js';
export function listOrders() { return readOrders(); }
export function createOrder(o) { const all = readOrders(); all.push(o); writeOrders(all); return o; }
`,
        'src/server.js': `
import express from 'express';
import { listOrders, createOrder } from './services/order-service.js';
const app = express();
app.get('/api/orders', (req, res) => res.json(listOrders()));
app.post('/api/orders', (req, res) => res.json(createOrder(req.body)));
app.listen(process.env.PORT || 3000);
`,
        'public/index.html': `<html><head><link rel="stylesheet" href="./styles.css"></head><body><script src="./app.js"></script></body></html>`,
        'public/styles.css': `body { color: #111; }`,
        'public/app.js': `fetch('/api/orders').then((r) => r.json());`,
        'data/orders.json': JSON.stringify([{ id: 1, item: 'Trà sữa' }]),
        'worker/requirements.txt': 'flask>=3.0\n',
        'worker/helper.py': `def compute_tax(x):\n    return x * 0.1\n`,
        'worker/app.py': `from .helper import compute_tax\nfrom flask import Flask\napp = Flask(__name__)\n@app.route('/api/tax')\ndef tax():\n    return {'t': compute_tax(10)}\n`,
        'go-svc/go.mod': `module example.com/gosvc\n\ngo 1.22\n`,
        'go-svc/util/math.go': `package util\nfunc Add(a, b int) int { return a + b }\n`,
        'go-svc/main.go': `package main\nimport (\n  "net/http"\n  "example.com/gosvc/util"\n)\nfunc main() { http.HandleFunc("/api/sum", func(w http.ResponseWriter, r *http.Request) { _ = util.Add(1, 2) }) }\n`,
        '.env': 'SECRET_SHOULD_BE_EXCLUDED=1\n',
        '.env.example': 'PORT=3000\n',
      });

      const model = await buildProjectModel(root);
      assert.equal(MODEL_VERSION, 2);
      assert.equal(INTELLIGENCE_VERSION, 3);
      assert.ok(!model.files.includes('.env'), '.env must never be indexed');
      assert.ok(model.files.includes('.env.example'), '.env.example template should be allowed');

      assert.ok(model.importEdges.some((e) => e.from === 'src/services/order-service.js' && e.resolved === 'src/lib/store.js' && e.viaAlias));
      assert.ok(model.importEdges.some((e) => e.from === 'worker/app.py' && e.resolved === 'worker/helper.py'));
      assert.ok(model.importEdges.some((e) => e.from === 'go-svc/main.go' && e.resolved === 'go-svc/util/math.go'));

      assert.ok(model.ecosystem?.manifests?.includes('package.json'));
      assert.ok(model.ecosystem?.manifests?.includes('worker/requirements.txt'));
      assert.ok(model.ecosystem?.manifests?.includes('go-svc/go.mod'));
      assert.ok(model.knowledge?.dbTables?.some((t) => /orders/i.test(t.name || t)));
      assert.ok(model.routes?.server?.some((r) => (r.path || r) === '/api/orders' || String(r).includes('/api/orders')));
      assert.ok(model.routes?.server?.some((r) => (r.path || r) === '/api/tax' || String(r).includes('/api/tax')));
      assert.ok(model.routes?.server?.some((r) => (r.path || r) === '/api/sum' || String(r).includes('/api/sum')));
      assert.ok(Array.isArray(model.connections) && model.connections.length > 0);
      assert.ok(model.metrics?.totalLines > 0);

      const viTokens = tokenizeQuery('Đồng bộ đơn hàng trà sữa');
      assert.ok(viTokens.includes('dong') && viTokens.includes('don') && viTokens.includes('tra'));

      const ranked = rankRelevantFiles(model, 'orders api endpoint', { limit: 6 });
      assert.ok(ranked.length > 0);
      const brief = buildProjectIntelligenceBrief(model, { maxChars: 900 });
      assert.ok(brief.length > 0 && brief.length <= 950);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refreshes model incrementally when a file changes', async () => {
    const root = await mkTempDir('uei-refresh-');
    try {
      await writeFiles(root, {
        'package.json': JSON.stringify({ name: 'inc', type: 'module' }),
        'src/a.js': `export const a = 1;\n`,
      });
      const m1 = await buildProjectModel(root);
      await writeFiles(root, {
        'src/b.js': `import { a } from './a.js';\nexport const b = a + 1;\n`,
      });
      const m2 = await refreshProjectModel(root, m1);
      assert.ok(m2.files.includes('src/b.js'));
      assert.ok(m2.importEdges.some((e) => e.from === 'src/b.js' && e.resolved === 'src/a.js'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('2. Dependency & Impact Reasoning + Understanding Gate', () => {
  it('computes mustModify, mustInspect, mustVerify, mustProtect, touchedProtected, shared_table_consumer, and route_group links', async () => {
    const root = await mkTempDir('uei-impact-');
    try {
      await writeFiles(root, {
        'package.json': JSON.stringify({ name: 'imp', type: 'module' }),
        'src/db.js': `export function queryOrders() { return []; }\n`,
        'src/orders-read.js': `
import fs from 'node:fs';
export const list = () => JSON.parse(fs.readFileSync('data/orders.json', 'utf8'));
`,
        'src/orders-write.js': `
import fs from 'node:fs';
export const save = (v) => fs.writeFileSync('data/orders.json', JSON.stringify(v));
`,
        'src/orders-api.js': `
import express from 'express';
import { list } from './orders-read.js';
import { save } from './orders-write.js';
const app = express();
app.get('/api/orders/list', (req, res) => res.json(list()));
app.post('/api/orders/create', (req, res) => res.json(save(req.body)));
`,
        'src/billing-api.js': `
import express from 'express';
const app = express();
app.post('/api/orders/refund', (req, res) => res.json({ ok: true }));
`,
        'src/auth-guard.js': `export function requireAuth() { return true; }\n`,
        'tests/orders.test.js': `import './../src/orders-read.js';\n`,
      });

      const model = await buildProjectModel(root);
      const impact = analyzeImpact(model, ['src/orders-write.js', 'src/auth-guard.js'], {
        maxDepth: 3,
        protectedFiles: ['src/auth-guard.js', 'src/db.js'],
      });
      assert.ok(impact.mustModify.includes('src/orders-write.js'));
      assert.ok(impact.mustProtect.includes('src/db.js'));
      assert.ok(impact.touchedProtected.includes('src/auth-guard.js'));
      assert.ok(impact.impactedFiles.some((f) => f.path === 'src/orders-read.js' && /shared_table_consumer/i.test(f.relation || '')));
      assert.ok(impact.mustInspect.some((p) => p === 'src/orders-api.js' || p === 'src/orders-read.js'));
      assert.ok(impact.mustVerify.length > 0);

      const impactRoute = analyzeImpact(model, ['src/orders-api.js'], { maxDepth: 2 });
      assert.ok(impactRoute.userJourneys.some((j) => j === 'route_group:orders'));

      const gate = understandingGate(model, {
        affectedFiles: ['src/orders-write.js', 'src/auth-guard.js'],
        alreadyRead: [],
        impact,
        protectedFiles: ['src/auth-guard.js'],
        minCoverage: 0.8,
      });
      assert.equal(gate.ok, false);
      assert.ok(Array.isArray(gate.report?.protectedUnread));
      assert.ok(gate.report.protectedUnread.includes('src/auth-guard.js'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('3. Action Loop, Governor & Scope Guard', () => {
  it('supports discovery tools, secure read_file (symlink/forbidden/DIR_DENIED/slice/cache), and INVALID_REGEX handling', async () => {
    const root = await mkTempDir('uei-loop-');
    const outside = await mkTempDir('uei-out-');
    try {
      await writeFiles(root, {
        'package.json': JSON.stringify({ name: 'loop-app', type: 'module' }),
        'src/app.js': `line1\nline2\nline3\nexport const hello = 'world';\n`,
        'src/sub/keep.txt': 'ok\n',
        '.env': 'PRIVATE_VAL=nope\n',
      });
      await fs.writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE', 'utf8');
      await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape-link.txt'));

      const model = await buildProjectModel(root);
      let stepNum = 0;
      const result = await runActionLoop({
        sourceDir: root,
        goal: 'Inspect and update src/app.js safely',
        projectModel: model,
        targetFiles: ['src/app.js'],
        enforceUnderstandingGate: false,
        budget: { steps: 6, toolCalls: 25, ms: 30_000 },
        callModel: async () => {
          stepNum += 1;
          if (stepNum === 1) {
            return {
              tool_actions: [
                { type: 'list_files', pattern: 'src/' },
                { type: 'project_overview' },
                { type: 'analyze_impact', files: ['src/app.js'] },
                { type: 'search_code', query: '(', regex: true },
                { type: 'search_code', query: 'hello' },
                { type: 'read_file', path: 'escape-link.txt' },
                { type: 'read_file', path: '.env' },
                { type: 'read_file', path: 'src' },
                { type: 'read_file', path: 'src/app.js', startLine: 2, endLine: 3 },
                { type: 'read_file', path: 'src/app.js', startLine: 2, endLine: 3 },
                { type: 'query_memory', query: 'hello' },
              ],
            };
          }
          if (stepNum === 2) {
            return {
              tool_actions: [
                { type: 'apply_edit', edits: [{ path: 'src/app.js', content: `line1\nline2\nline3\nexport const hello = 'updated';\n` }] },
                { type: 'read_file', path: 'src/app.js', startLine: 4, endLine: 4 },
              ],
            };
          }
          return { tool_actions: [], done: true, summary: 'done' };
        },
      });

      assert.ok(result.written.includes('src/app.js'));
      const step1 = result.transcript[0].results;
      const byType = (t) => step1.filter((r) => r.action.type === t);
      assert.ok(byType('list_files')[0].result.ok);
      assert.ok(byType('project_overview')[0].result.ok);
      assert.ok(byType('analyze_impact')[0].result.ok);
      assert.equal(byType('search_code')[0].result.code, 'INVALID_REGEX');
      assert.ok(byType('search_code')[1].result.ok);

      const reads = byType('read_file');
      assert.equal(reads[0].result.ok, false, 'symlink escape must be denied');
      assert.equal(reads[1].result.ok, false, '.env must be denied');
      assert.equal(reads[2].result.code, 'DIR_DENIED');
      assert.equal(reads[3].result.ok, true);
      assert.match(reads[3].result.content, /line2/);
      assert.equal(reads[4].result.cached, true, 'second identical read must hit readCache');

      const step2Read = result.transcript[1].results.find((r) => r.action.type === 'read_file');
      assert.ok(!step2Read.result.cached, 'cache must invalidate after write');
      assert.match(step2Read.result.content, /updated/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('Governor triggers change_strategy at 2 repeats, stop_no_progress at 3 repeats, and anti-blanket-read', () => {
    const d2 = governorDecide({
      errorSignatures: ['err_x', 'err_x'],
      understanding: { ok: true, coverage: 1 },
      budgetRemaining: 8,
    });
    assert.equal(d2.action, 'change_strategy');

    const d3 = governorDecide({
      errorSignatures: ['err_x', 'err_x', 'err_x'],
      understanding: { ok: true, coverage: 1 },
      budgetRemaining: 8,
    });
    assert.equal(d3.action, 'stop_no_progress');

    const dRead = governorDecide({
      taskContext: { readFiles: ['a.js', 'b.js', 'c.js', 'd.js'] },
      understanding: { ok: true, coverage: 1, unreadAffected: [] },
      consecutiveReads: 5,
      maxResearchStreak: 4,
      budgetRemaining: 8,
    });
    assert.notEqual(dRead.action, 'research');
    assert.equal(dRead.details?.stopOverReading, true);
  });

  it('scope-guard reports protectedWarnings and avoids duplicate scopeExpansions', () => {
    const ctx = createTaskContext({ taskType: 'IMPROVE', originalRequest: 'test' });
    runWithTaskContext(ctx, () => {
      const contract = {
        scope: { allowedPaths: ['src/app.js'], forbiddenPaths: ['.env*'] },
      };
      const projectModel = {
        files: ['src/app.js', 'src/core.js', 'src/auth.js', 'src/entry.js'],
        entrypoints: ['src/entry.js'],
        importEdges: [{ from: 'src/app.js', to: './core.js', resolved: 'src/core.js' }],
        apiRoutes: [],
        dbTables: [],
        metrics: { highFanInFiles: [{ path: 'src/auth.js', fanIn: 4 }] },
      };
      const res = proposeAndApplyScopeExpansion({
        contract,
        requestedPaths: ['src/auth.js'],
        reason: 'Need to inspect auth flow for bug fix',
        projectModel,
        taskContext: ctx,
      });
      assert.equal(res.ok, true);
      assert.equal(ctx.scopeExpansions.length, 1, 'must not duplicate scopeExpansions');
      assert.ok(Array.isArray(res.protectedWarnings));
      assert.ok(res.protectedWarnings.length >= 1);
    });
  });
});

describe('4. Scheduler, 7-Layer Verification & QA Orchestrator', () => {
  it('plans dynamic hotspots (read-read parallel, dependency_coupled write-write) and multi-ecosystem inferReadsWrites', () => {
    const projectModel = {
      files: ['a.py', 'b.py', 'requirements.txt', 'go.mod', 'shared.js'],
      ecosystem: { manifests: ['requirements.txt', 'go.mod'] },
      importEdges: [{ from: 'a.py', resolved: 'b.py' }],
      dbTables: [],
      metrics: { highFanInFiles: ['shared.js'] },
    };
    const inferred = inferReadsWrites({ title: 'install python dependencies' }, { projectModel });
    assert.ok(inferred.writes.includes('requirements.txt'));

    const readRead = planWaves([
      { id: 'r1', reads: ['shared.js'], writes: ['out1.js'] },
      { id: 'r2', reads: ['shared.js'], writes: ['out2.js'] },
    ], { maxParallel: 2, projectModel });
    assert.equal(readRead.waves.length, 1, 'read-read on hotspot may run in parallel');

    const coupled = planWaves([
      { id: 'w1', reads: [], writes: ['a.py'] },
      { id: 'w2', reads: [], writes: ['b.py'] },
    ], { maxParallel: 2, projectModel });
    assert.equal(coupled.waves.length, 2, 'dependency-coupled writes must serialize');
    assert.ok(coupled.conflicts.some((c) => c.reason === 'dependency_coupled'));
  });

  it('validates YAML, CSS, and HTML in runCheapGate', async () => {
    const root = await mkTempDir('uei-cheap-');
    try {
      await writeFiles(root, {
        'bad.yml': 'a: [1, 2\n',
        'bad.css': 'body { color: red;\n',
        'bad.html': '<html><script>console.log(1)</html>',
      });
      const gate = await runCheapGate(root, ['bad.yml', 'bad.css', 'bad.html']);
      assert.equal(gate.ok, false);
      const codes = gate.failures.map((f) => f.code);
      assert.ok(codes.includes('YAML_INVALID'));
      assert.ok(codes.includes('CSS_BRACE_MISMATCH'));
      assert.ok(codes.includes('HTML_SCRIPT_UNCLOSED'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('enforces 7-layer verification plan, evaluateImpactVerification, buildCompletionVerdict, and QA evidence gate', () => {
    assert.deepEqual([...VERIFICATION_LAYERS], ['code', 'api', 'database', 'ui', 'interaction', 'runtime', 'regression']);
    const impact = {
      riskLevel: 'high',
      blastRadius: 'wide',
      layersImpacted: ['api', 'database', 'ui'],
      mustVerify: ['src/server.js', 'tests/api.test.js'],
      suggestedTests: ['tests/api.test.js'],
    };
    const plan = buildVerificationPlan({ impact, changedFiles: ['src/server.js'] });
    assert.ok(plan.requiredLayers.includes('code'));
    assert.ok(plan.requiredLayers.includes('api'));
    assert.ok(plan.requiredLayers.includes('database'));
    assert.ok(plan.requiredLayers.includes('ui'));

    const missingEval = evaluateImpactVerification({
      plan,
      evidence: [{ id: 'c1', layer: 'build', ok: true }],
    });
    assert.equal(missingEval.ok, false);
    assert.ok(missingEval.missingLayers.length > 0);

    const verdict = buildCompletionVerdict({
      acceptance: [{ id: 'a1', text: 'works', required: true, met: true }],
      testResults: { ok: true, evidenceId: 'ev1' },
      verificationPlan: plan,
      coveredLayers: missingEval.coveredLayers,
    });
    assert.equal(verdict.status, 'completed_unverified');
    assert.equal(verdict.failures[0].code, 'MISSING_REQUIRED_LAYERS');

    const record = createTaskEvidenceRecord({
      filesChanged: ['src/server.js'],
      qaEnvelope: { checks: [createEvidenceCheck({ id: 'b1', layer: 'build', verdict: 'PASS' })] },
    });
    const gate = evaluateCompletionGate({ record, checks: [], verificationPlan: plan });
    assert.notEqual(gate.status, 'PASS');
  });

  it('planVerificationScope skips browser when impact is purely backend/config', () => {
    const scope = planVerificationScope({
      changedFiles: ['worker/helper.py'],
      projectModel: {
        files: ['worker/helper.py'],
        importEdges: [],
        apiRoutes: [],
        dbTables: [],
        entrypoints: ['worker/helper.py'],
      },
      trigger: 'task',
    });
    assert.equal(scope.runBrowser, false);
    assert.ok(scope.reasons.includes('skip_browser:no_ui_impact'));
  });
});

describe('5. Selective Verified Project Memory & Unified Runtime', () => {
  it('rejects unverified/no-evidenceIds lessons, redacts secrets, deduplicates, reconciles stale files, and feeds repair controller', async () => {
    const dummySecret = ['sk', '0000000000testdummyredact0'].join('-');
    const rej1 = admitVerifiedLesson([], { summary: 'Unverified guess', verified: false, evidenceIds: ['e1'] });
    assert.equal(rej1.accepted, false);
    assert.equal(rej1.reason, 'not_verified');

    const rej2 = admitVerifiedLesson([], { summary: 'No evidence', verified: true, evidenceIds: [] });
    assert.equal(rej2.accepted, false);
    assert.equal(rej2.reason, 'missing_evidence_ids');

    const acc1 = admitVerifiedLesson([], {
      kind: 'avoid_mistake',
      summary: `Do not leak ${dummySecret} when fixing auth`,
      files: ['src/auth.js'],
      avoidStrategy: 'retry_patch',
      verified: true,
      evidenceIds: ['ev_auth_1'],
      tags: ['auth'],
    });
    assert.equal(acc1.accepted, true);
    assert.ok(!acc1.lesson.summary.includes(dummySecret), 'secret must be redacted');

    const dup = admitVerifiedLesson(acc1.lessons, {
      kind: 'avoid_mistake',
      summary: acc1.lesson.summary,
      files: ['src/auth.js'],
      avoidStrategy: 'retry_patch',
      verified: true,
      evidenceIds: ['ev_auth_1'],
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.lessons.length, 1);

    const reconciled = reconcileMemoryWithModel(
      { ...emptyProjectMemory(), verifiedLessons: dup.lessons },
      { files: ['src/other.js'] },
    );
    assert.equal(reconciled.changed, true);
    assert.equal(reconciled.staleCount, 1);
    const md = formatProjectMemoryMarkdown(reconciled.memory, 'Test');
    assert.ok(!md.includes('auth'), 'stale lessons must not render in markdown');

    const fixLesson = admitVerifiedLesson(dup.lessons, {
      kind: 'verified_fix',
      summary: 'Check auth token middleware before route handler',
      files: ['src/auth.js'],
      strategy: 'targeted_patch',
      verified: true,
      evidenceIds: ['ev_auth_2'],
    });
    const selected = selectRelevantMemoryFromData(
      { ...emptyProjectMemory(), verifiedLessons: fixLesson.lessons },
      { query: 'auth bug', targetFiles: ['src/auth.js'] },
    );
    assert.equal(selected.lessons.length, 2);

    const repair = planRepairStrategy({
      failureText: 'auth error 401',
      changedFiles: ['src/auth.js'],
      strategyHistory: [],
      relevantMemory: selected,
      attempt: 0,
    });
    assert.ok(repair.avoidedFromMemory.includes('retry_patch'));
    assert.ok(repair.memoryHint);

    const root = await mkTempDir('uei-mem-');
    try {
      await recordVerifiedLessonToDisk(root, {
        kind: 'verified_fix',
        summary: 'Fixed port binding to 0.0.0.0',
        files: ['src/server.js'],
        evidenceIds: ['run_1'],
        verified: true,
      });
      const loaded = await loadRelevantMemoryFromDisk(root, { query: 'port binding', targetFiles: ['src/server.js'] });
      assert.equal(loaded.lessons.length, 1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('runUnifiedAgentTask records verified lesson on COMPLETION when evidence exists', async () => {
    const projDir = await mkTempDir('uei-ur-');
    try {
      const res = await runUnifiedAgentTask({
        mode: 'IMPROVE',
        request: 'Fix route handler',
        project: { id: 'p1', slug: 'p1', dir: projDir },
        projectModel: { files: ['src/server.js'], importEdges: [], apiRoutes: [], dbTables: [] },
        handlers: {
          verify: async () => ({
            ok: true,
            evidenceIds: ['ev_verify_1'],
          }),
          reason: async () => ({ done: true, ok: true }),
          complete: async () => ({
            ok: true,
            summary: 'Fixed route handler cleanly',
            lesson: {
              kind: 'verified_fix',
              summary: 'Route handler validated request body before insert',
              files: ['src/server.js'],
              verified: true,
              evidenceIds: ['ev_verify_1'],
            },
          }),
        },
      });
      assert.equal(res.status, 'completed');
      const loaded = await loadRelevantMemoryFromDisk(projDir, { query: 'route handler', targetFiles: ['src/server.js'] });
      assert.equal(loaded.lessons.length, 1);
      assert.match(loaded.lessons[0].summary, /Route handler validated/);
    } finally {
      await fs.rm(projDir, { recursive: true, force: true });
    }
  });
});
