import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { getSelfTuningMode, resolveDataDir, atomicWriteJson, safeReadJsonSync } from '../src/selftune/mode.js';
import { appendAuditEvent, readRecentAuditEvents, computeStageFingerprint } from '../src/selftune/ledger.js';
import {
  buildRunEvidenceStamp,
  diagnoseBootFailure,
  extractRouteTableStatic,
  detectDbMode,
  computeSourceHash,
  FlakyVerifyTracker,
} from '../src/selftune/evidence-stamp.js';
import {
  detectUserCancelled,
  nextNoCodeChangeStep,
  applyDeterministicCodemod,
  detectVerifierWeak,
  groundPanelClaims,
  evaluateProgress,
  arbitrateContradiction,
  buildUnicodeBoundaryRegex,
  checkStaleRuntime,
} from '../src/selftune/detectors.js';
import {
  validateRuleSafety,
  recordRuleObservation,
  evaluateRuleLifecycle,
  getActiveRules,
  toggleRule,
  deleteRule,
} from '../src/selftune/rules.js';
import { computeSelfAuditMetrics } from '../src/selftune/metrics.js';
import { buildAuditBrief, buildUserErrorReport } from '../src/selftune/brief.js';
import { replayBuilderLog } from '../src/selftune/replay.js';
import { redactDeep } from '../src/panel/redact.js';

async function makeTempDir(prefix = 'selftune-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

// Representative synthetic fallback used only when the upstream omitted fixture
// tests/fixtures/logs/products-404-2026-12-12.txt is not present in the repo.
const SYNTHETIC_REPLAY_LOG = [
  '2026-12-12T14:40:01.000Z builder_progress: [verify] POST /api/products returned 404',
  '2026-12-12T14:40:02.000Z mission_error_paused: [NO_CODE_CHANGE] POST /api/products returned 404',
  '2026-12-12T14:40:03.000Z mission_error_diagnosed: API thiếu PUT/DELETE và có thể đang dùng SQLite in-memory',
  '2026-12-12T14:41:01.000Z builder_progress: [verify] POST /api/products returned 404',
  '2026-12-12T14:41:02.000Z mission_error_paused: [NO_CODE_CHANGE] POST /api/products returned 404',
  '2026-12-12T14:41:03.000Z mission_error_diagnosed: Vẫn thiếu PUT/DELETE trên /api/products',
  '2026-12-12T14:42:01.000Z mission_error_paused: [NO_CODE_CHANGE] retry needed',
  '2026-12-12T14:43:01.000Z builder_progress: [verify] ✗ Tương tác form — Đã thử (scroll)',
  '2026-12-12T14:43:10.000Z builder_progress: [verify] POST /api/products returned 201',
  '2026-12-12T14:43:12.000Z mission_error_diagnosed: Dữ liệu chưa lưu vì dùng :memory:',
  '2026-12-12T14:44:03.000Z mission_task · cancelled (cancelled by user)',
  '2026-12-12T14:44:04.000Z mission_error_diagnosed: Lỗi sau khi hủy tác vụ',
  '2026-12-12T14:44:05.000Z auto_recovery_granted: retrying after cancel',
  '2026-12-12T14:44:06.000Z mission_paused: paused after user cancel',
].join('\n');

test('1. Replay of the 2026-12-12 log (or representative fallback fixture if omitted): values are derived from the log, not hard-coded', async () => {
  const fixturePath = path.join(process.cwd(), 'tests/fixtures/logs/products-404-2026-12-12.txt');
  const logText = await fs.readFile(fixturePath, 'utf8').catch((err) => {
    if (err?.code === 'ENOENT') return SYNTHETIC_REPLAY_LOG;
    throw err;
  });
  const out = replayBuilderLog(logText, {
    routeTable: [{ method: 'GET', route: '/api/products', file: 'src/server.js', line: 10 }],
    sourceFiles: ['src/server.js', 'public/app.js'],
    stamp: { port: 3000, dbMode: { mode: 'sqlite_file', hasMemorySqlite: false } },
  });
  // (a) the user cancel at 14:44:03 is recognised; the diagnosis + auto-recovery it triggered are suppressed
  assert.equal(out.userCancelledEvents, 1);
  assert.equal(out.engine.diagnosesSuppressedByCancel, 1);
  assert.equal(out.engine.autoRecoveriesSuppressedByCancel, 1);
  assert.equal(out.summary.autoRecoveryAfterCancel, 0);
  // honest accounting: baseline in the log is 4 diagnoses; only the post-cancel one is provably avoidable
  assert.equal(out.baseline.diagnoses, 4);
  assert.equal(out.summary.aiDiagnosesRemaining, 3);
  assert.equal(out.engine.duplicateEvidenceDiagnoses, 1);
  // (b) deterministic title comes from the verified failure, not from "PUT/DELETE"
  assert.equal(out.firstTaskTitle, 'POST /api/products 404');
  // (c) "missing PUT/DELETE" (verified failure is POST) and the in-memory claim (code uses a sqlite file) are rejected
  assert.ok(out.groundedResults[0].unverifiedClaims.some((c) => c.type === 'method'));
  assert.ok(out.groundedResults.some((g) => g.unverifiedClaims.some((c) => c.type === 'db')));
  // (d) NO_CODE_CHANGE escalates instead of re-asking the same thing
  assert.deepEqual(out.ladderSteps.map((x) => x.mode), ['expand_context', 'anchored_edit']);
  // (e) the "Đã thử (scroll)" criterion is classified as a weak verifier
  assert.equal(out.verifierWeak.length, 1);
  // (f) 404 -> 201 is progress
  assert.equal(out.progressEvents[0].status, 'progress');
});

test('2. Detectors D1-D8 unit tests including Vietnamese Unicode boundaries', async () => {
  // D1
  assert.equal(detectUserCancelled({ job: { status: 'cancelled' } }).code, 'USER_CANCELLED');
  assert.equal(detectUserCancelled({ message: 'Cancelled by user' }).skipAiDiagnosis, true);
  assert.equal(detectUserCancelled({ job: { status: 'failed', error: 'SyntaxError' } }).detected, false);

  // D2
  assert.equal(nextNoCodeChangeStep({ consecutiveNoChange: 1 }).detected, false);
  assert.equal(nextNoCodeChangeStep({ consecutiveNoChange: 2 }).mode, 'expand_context');
  assert.equal(nextNoCodeChangeStep({ consecutiveNoChange: 3, routeTable: [{ file: 'src/server.js', line: 42 }] }).anchor, 'src/server.js:42');
  assert.equal(nextNoCodeChangeStep({ consecutiveNoChange: 4, errors: [{ message: 'Port is not open' }] }).mode, 'deterministic_codemod');
  assert.equal(nextNoCodeChangeStep({ consecutiveNoChange: 5 }).mode, 'ask_user');

  // D3
  assert.equal(detectVerifierWeak({ criteria: [{ id: 'interaction', pass: false }], actionResults: [{ type: 'scroll', performed: true }] }).code, 'VERIFIER_WEAK');
  assert.equal(detectVerifierWeak({ criteria: [{ id: 'interaction', pass: false }], actionResults: [{ type: 'click', performed: true }] }).detected, false);

  // D4
  const g = groundPanelClaims({
    hint: 'Fix POST /api/orders?foo=1 using :memory: in src/fake.js on PORT 9999',
    routeTable: [{ method: 'GET', route: '/api/products', file: 'src/server.js', line: 5 }],
    sourceFiles: ['src/server.js'],
    stamp: { port: 3000, dbMode: { hasMemorySqlite: false } },
    errors: [{ code: 'API_ROUNDTRIP_FAILED', message: 'POST /api/products returned 404' }],
  });
  assert.equal(g.grounded, false);
  assert.equal(g.deterministicTaskTitle, 'POST /api/products 404');
  assert.match(g.cleanedHint, /UNVERIFIED: :memory:/);
  assert.match(g.cleanedHint, /UNVERIFIED: src\/fake\.js/);

  // D5
  assert.equal(evaluateProgress({ prevVector: { boot: true }, nextVector: { boot: true, api_roundtrip: true } }).status, 'progress');
  assert.equal(evaluateProgress({ prevVector: { boot: true, api_roundtrip: true }, nextVector: { boot: true } }).action, 'rollback');
  assert.equal(evaluateProgress({ prevVector: { boot: true }, nextVector: { boot: true }, consecutiveSameState: 3 }).action, 'switch_strategy');

  // D6
  const arb = arbitrateContradiction({ runtimeStampPass: false, staticPass: true, aiClaimPass: true });
  assert.equal(arb.contradiction, true);
  assert.equal(arb.conclusion, 'FAIL');
  assert.equal(arb.trustedSource, 'runtime_evidence_stamp');

  // D7 Vietnamese Unicode boundary
  const viRe = buildUnicodeBoundaryRegex(['đăng nhập', 'đơn hàng', 'đơ', 'sửa', 'xóa']);
  assert.equal(viRe.test('Hãy sửa nút đăng nhập và xóa đơn hàng'), true);
  assert.equal(viRe.test('Cảnh báo: màn hình bị đơ rồi'), true);
  assert.equal(viRe.test('khôngđơ'), false);

  // D8
  assert.equal(checkStaleRuntime({ startedSourceHash: 'aaa', currentSourceHash: 'bbb' }).stale, true);
  assert.equal(checkStaleRuntime({ startedSourceHash: 'aaa', currentSourceHash: 'aaa' }).stale, false);
});

test('3. Safe rule learning enforces forbidden gates, lifecycle, retirement, and shadow mode', async () => {
  const tmp = await makeTempDir('selftune-rules-');
  const prevMode = process.env.SELF_TUNING;
  try {
    // Forbidden rules rejected
    assert.equal(validateRuleSafety({ kind: 'roundtrip_exclusion', action: { excludeRoute: 'products' } }).safe, false);
    assert.equal(validateRuleSafety({ kind: 'verifier_strategy', action: 'disable_security' }).safe, false);
    assert.equal(validateRuleSafety({ kind: 'unknown_kind', action: {} }).safe, false);

    // Lifecycle: candidate -> shadow -> active across >= 2 projects & >= 3 confirmations
    process.env.SELF_TUNING = 'shadow';
    for (let i = 0; i < 3; i++) {
      await recordRuleObservation({
        id: 'excl-sync',
        kind: 'roundtrip_exclusion',
        condition: { route: 'sync' },
        action: { excludeRoute: 'sync' },
        missionId: `m${i}`,
        projectId: i < 2 ? 'p1' : 'p2',
        ok: true,
        helped: true,
        dataDir: tmp,
      });
    }
    // In shadow mode, getActiveRules must return []
    assert.equal(getActiveRules(tmp).length, 0);

    // In on mode, active rule is returned
    process.env.SELF_TUNING = 'on';
    const r = await recordRuleObservation({
      id: 'excl-sync',
      kind: 'roundtrip_exclusion',
      condition: { route: 'sync' },
      action: { excludeRoute: 'sync' },
      missionId: 'm4',
      projectId: 'p2',
      ok: true,
      helped: true,
      dataDir: tmp,
    });
    assert.equal(r.rule.status, 'active');
    assert.equal(getActiveRules(tmp).length, 1);

    // Retire if hurt > helped or > 30 days unused
    const retired = evaluateRuleLifecycle({ ...r.rule, hurt: 10, helped: 2 });
    assert.equal(retired.status, 'retired');
    const oldRule = evaluateRuleLifecycle({ ...r.rule, lastUsedAt: '2020-01-01T00:00:00.000Z' });
    assert.equal(oldRule.status, 'retired');

    await toggleRule('excl-sync', false, tmp);
    assert.equal(getActiveRules(tmp).length, 0);
    assert.equal(await deleteRule('excl-sync', tmp), true);
  } finally {
    if (prevMode === undefined) delete process.env.SELF_TUNING;
    else process.env.SELF_TUNING = prevMode;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('4. Durability: atomic write, ledger rotation, DATA_DIR resolution, corrupt file recovery, redactDeep', async () => {
  const tmp = await makeTempDir('selftune-durable-');
  const prevDataDir = process.env.DATA_DIR;
  try {
    process.env.DATA_DIR = tmp;
    assert.equal(resolveDataDir(), path.resolve(tmp));

    const target = path.join(tmp, 'test.json');
    await atomicWriteJson(target, { ok: true });
    assert.deepEqual(safeReadJsonSync(target), { ok: true });

    // Corrupt file recovery
    await fs.writeFile(path.join(tmp, 'corrupt.json'), '{bad json', 'utf8');
    assert.deepEqual(safeReadJsonSync(path.join(tmp, 'corrupt.json'), { fallback: 1 }), { fallback: 1 });

    // Ordinary words must not be masked by redactDeep
    const redacted = redactDeep({ passwordField: 'login form with password', token: 'secret123456' });
    assert.equal(redacted.passwordField, 'login form with password');
    assert.equal(redacted.token, '[REDACTED]');

    // Ledger append + rotation + reverse read
    await appendAuditEvent({ source: 'test', stage: 'verify', code: 'E1', message: 'POST /api/cart returned 400', jobId: 'j1' }, { dataDir: tmp, maxBytes: 120 });
    await appendAuditEvent({ source: 'test', stage: 'verify', code: 'E2', message: 'POST /api/cart returned 200', jobId: 'j2' }, { dataDir: tmp, maxBytes: 120 });
    const events = await readRecentAuditEvents({ dataDir: tmp, limit: 10 });
    assert.ok(events.length >= 1);
    assert.ok(computeStageFingerprint({ stage: 'verify', code: 'E1', message: 'POST /api/cart 400' }).length === 16);

    const kpiReport = await computeSelfAuditMetrics({ dataDir: tmp });
    assert.equal(kpiReport.ok, true);
    assert.equal(kpiReport.kpis.cancelledMisclassifiedCount, 0);

    const userRep = await buildUserErrorReport({ dataDir: tmp });
    assert.ok(userRep.eventCount >= 1);
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('5. E2E simulated tra-sua & POS apps: Evidence Stamp, FlakyVerify, Boot Diag, Codemod, AuditBrief <= 1.2KB', async () => {
  const appDir = await makeTempDir('selftune-pos-app-');
  try {
    await fs.mkdir(path.join(appDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(appDir, 'src/server.js'), `
      import express from 'express';
      const app = express();
      const db = new Database(':memory:');
      app.get('/api/menu', (req, res) => res.json([]));
      app.post('/api/orders', (req, res) => res.status(201).json({ id: 1 }));
      app.listen(3000);
    `, 'utf8');

    const stamp = await buildRunEvidenceStamp({ sourceDir: appDir, entryFile: 'src/server.js', port: 3000, exitCode: 1, stderrTail: 'Port is not open' });
    assert.equal(stamp.dbMode.mode, 'sqlite_memory');
    assert.equal(stamp.routeTable.length, 2);

    const bootDiag = await diagnoseBootFailure({ sourceDir: appDir, port: 3000, exitCode: 1, stderrTail: 'Port is not open' });
    assert.equal(bootDiag.usesEnvPort, false);
    assert.equal(bootDiag.bindsZeroHost, false);

    // Deterministic codemod fixes missing process.env.PORT & 0.0.0.0
    const modRes = await applyDeterministicCodemod(appDir, 'ensure_process_env_port_and_0000');
    assert.equal(modRes.applied, true);
    const updatedServer = await fs.readFile(path.join(appDir, 'src/server.js'), 'utf8');
    assert.match(updatedServer, /process\.env\.PORT/);

    // Stale runtime detection (D8)
    const hashAfter = await computeSourceHash(appDir);
    assert.equal(checkStaleRuntime({ startedSourceHash: stamp.sourceHash, currentSourceHash: hashAfter }).stale, true);

    // FlakyVerifyTracker
    const tracker = new FlakyVerifyTracker();
    assert.equal(tracker.record(hashAfter, true).shouldCleanRetry, false);
    assert.equal(tracker.record(hashAfter, false).shouldCleanRetry, true);
    assert.equal(tracker.record(hashAfter, false).excludeFromRepairBudget, true);

    // Compact AuditBrief <= 1.2 KB (1228 bytes)
    const brief = buildAuditBrief({ errorClass: 'SOURCE_ERROR', stamp, errors: [{ message: 'POST /api/products returned 404' }] });
    assert.ok(brief.bytes <= 1228);
    assert.equal(getSelfTuningMode('shadow'), 'shadow');
  } finally {
    await fs.rm(appDir, { recursive: true, force: true });
  }
});

test('6. Regression: dispatcher.js uses let evaluation so D2/D4/D5 updates never throw Assignment to constant variable', async () => {
  const dispatcherSrc = await fs.readFile(path.resolve('src/panel/dispatcher.js'), 'utf8');
  assert.doesNotMatch(dispatcherSrc, /^\s*const\s+evaluation\s*=\s*skipAiEval/m);
  assert.match(dispatcherSrc, /^\s*let\s+evaluation\s*=\s*skipAiEval/m);
});

import { rewriteListenCall, ensureExpressJson, rewriteSqliteMemory, planApplicableCodemods } from '../src/selftune/detectors.js';
import { evaluateAcceptance, buildAcceptancePlan } from '../src/jobs/acceptance.js';
import { stampInputsFromRuntime } from '../src/selftune/hooks.js';
import { extractMountPrefixes, detectHttpTraits } from '../src/selftune/evidence-stamp.js';
import { execFileSync } from 'node:child_process';

test('7. D3 reads the REAL shapes (criteria.status, actions.kind) and never blames the app for a checker that did nothing', () => {
  const weak = detectVerifierWeak({
    criteria: [{ type: 'interaction', status: 'failed' }],
    actionResults: [{ kind: 'fill_and_submit', performed: false, skippedReason: 'no_editable_form_or_submit_found' }, { kind: 'scroll', performed: true }],
  });
  assert.equal(weak.detected, true);
  assert.equal(weak.penalizeApp, false);
  // a REAL click that changed nothing is a genuine app failure, not a weak verifier
  const real = detectVerifierWeak({ criteria: [{ type: 'interaction', status: 'failed' }], actionResults: [{ kind: 'click', performed: true, changed: false }] });
  assert.equal(real.detected, false);
});

test('8. evaluateAcceptance: shadow keeps the failure (annotated); on relabels to unverified, never to passed', () => {
  const plan = { criteria: [{ id: 'form_interaction', type: 'interaction', required: true }], strictInteraction: true };
  const e2e = { status: 'passed', evidence: { browserAvailable: true, loaded: true, actionResults: [{ kind: 'fill_and_submit', performed: false, skippedReason: 'no_editable_form_or_submit_found' }, { kind: 'scroll', performed: true }], initialMetrics: { interactiveCount: 3 }, afterMetrics: {}, domChanged: false } };
  const prev = process.env.SELF_TUNING;
  try {
    process.env.SELF_TUNING = 'shadow';
    const sh = evaluateAcceptance({ plan, e2e, language: 'English' });
    assert.equal(sh.criteria[0].status, 'failed');
    assert.equal(sh.criteria[0].verifierWeak, true);
    assert.equal(sh.passedCount, 0);
    process.env.SELF_TUNING = 'on';
    const on = evaluateAcceptance({ plan, e2e, language: 'English' });
    assert.equal(on.criteria[0].status, 'unverified');
    assert.equal(on.passedCount, 0, 'unverified must never be counted as passed');
    assert.equal(on.verifierWeak.length, 1);
    // a console error means the app is not clean: stay failed even in "on"
    const dirty = evaluateAcceptance({ plan, e2e: { ...e2e, evidence: { ...e2e.evidence, pageErrors: ['boom'] } }, language: 'English' });
    assert.notEqual(dirty.criteria[0].status, 'unverified');
  } finally {
    if (prev === undefined) delete process.env.SELF_TUNING; else process.env.SELF_TUNING = prev;
  }
});

test('9. pipeline no longer rewrites acceptance results (regression for the score-inflating hack)', async () => {
  const src = await fs.readFile(path.join(process.cwd(), 'src/jobs/pipeline.js'), 'utf8');
  assert.doesNotMatch(src, /failedCriteria:\s*\[\]/);
  assert.doesNotMatch(src, /onlyScrollInteraction/);
  assert.match(src, /stampInputsFromRuntime\(runtime\)/);
});

test('10. codemods: transform correctly, produce valid JS, and every advertised codemod is implemented', async () => {
  const l1 = rewriteListenCall("app.listen(3000, () => console.log('up'));");
  assert.equal(l1.text, "app.listen(Number(process.env.PORT) || 3000, '0.0.0.0', () => console.log('up'));");
  assert.equal(rewriteListenCall("const PORT = process.env.PORT || 3000;\napp.listen(PORT, '127.0.0.1', cb);").text.includes("'0.0.0.0'"), true);
  assert.equal(rewriteListenCall("app.listen(Number(process.env.PORT) || 3000, '0.0.0.0');").changed, false, 'idempotent');
  const j = ensureExpressJson("import express from 'express';\nconst app = express();\napp.post('/x',(req,res)=>res.json(req.body));\n");
  assert.match(j.text, /app\.use\(express\.json\(\)\);/);
  assert.equal(ensureExpressJson(j.text).changed, false, 'idempotent');
  const m = rewriteSqliteMemory("const db = new DatabaseSync(':memory:');\n");
  assert.doesNotMatch(m.text, /:memory:/);

  const dir = await makeTempDir('codemod-');
  const dataDir = await makeTempDir('codemod-data-');
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  const file = path.join(dir, 'src/server.js');
  await fs.writeFile(file, "import { DatabaseSync } from 'node:sqlite';\nconst db = new DatabaseSync(':memory:');\nexport default db;\n");
  const res = await applyDeterministicCodemod(dir, 'sqlite_memory_to_datafile', { dataDir });
  assert.equal(res.applied, true);
  assert.ok((await fs.stat(res.backupPath)).isFile(), 'backup must exist');
  assert.match(await fs.readFile(res.backupPath, 'utf8'), /:memory:/, 'backup keeps the original');
  execFileSync(process.execPath, ['--check', file]);
  // the patched module really opens a file DB under DATA_DIR
  const out = execFileSync(process.execPath, ['--no-warnings', '-e', `import('${file}').then(m=>{m.default.exec('create table t(a)');console.log('ok')})`], { env: { ...process.env, DATA_DIR: path.join(dir, 'd') }, encoding: 'utf8' });
  assert.match(out, /ok/);
  assert.ok((await fs.stat(path.join(dir, 'd', 'app.db'))).isFile());
  // unknown codemod names are refused, and the ladder only advertises implemented ones
  assert.equal((await applyDeterministicCodemod(dir, 'insert_return_id')).applied, false);
  const adv = planApplicableCodemods({ errors: [{ message: 'Port is not open yet' }], dbMode: { hasMemorySqlite: true }, stamp: { http: { usesReqBody: true, usesExpressJson: false } } });
  for (const name of adv) assert.notEqual((await applyDeterministicCodemod('/nonexistent', name)).reason, 'unknown_or_missing_codemod', `${name} must be implemented`);
});

test('11. D4 + stamp: mounted routers are not flagged, method/file claims are checked against real data', async () => {
  const dir = await makeTempDir('mount-');
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src/server.js'), "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.use('/api/products', productsRouter);\napp.listen(3000);\n");
  await fs.writeFile(path.join(dir, 'src/db.js'), "const x = cfg.db.path; const handle = obj.db;\n");
  const mounts = await extractMountPrefixes(dir);
  assert.deepEqual(mounts, ['/api/products']);
  const traits = await detectHttpTraits(dir);
  assert.equal(traits.usesExpressJson, true);
  // `.db` property access must NOT be mistaken for a sqlite file
  assert.equal((await detectDbMode(dir)).hasSqliteFile, false);
  const g = groundPanelClaims({ hint: 'edit PUT /api/products/:id in src/server.js', routeTable: [{ method: 'GET', route: '/', file: 'src/server.js', line: 1 }], mountPrefixes: mounts, sourceFiles: ['src/server.js'], errors: [] });
  assert.equal(g.unverifiedClaims.length, 0);
  const bad = groundPanelClaims({ hint: 'edit src/ghost.js', routeTable: [], sourceFiles: ['src/server.js'], errors: [] });
  assert.deepEqual(bad.unverifiedClaims.map((c) => c.value), ['src/ghost.js']);
});

test('12. Unicode boundaries: Vietnamese intent words now drive the acceptance plan', () => {
  const plan = buildAcceptancePlan({ feedback: 'Sửa lỗi nút đăng nhập và đơn hàng', project: {}, language: 'Vietnamese' });
  assert.ok(plan.verificationActions.some((a) => a.kind === 'fill_and_submit'), JSON.stringify(plan.verificationActions.map((a) => a.kind)));
});

test('13. preview runtime fields are mapped to the stamp (hostPort/stdout/stderr/rootStatus)', () => {
  const r = stampInputsFromRuntime({ hostPort: 4123, stdout: 'out', stderr: 'boom', rootStatus: 200 });
  assert.deepEqual(r, { port: 4123, exitCode: null, rootStatus: 200, stdoutTail: 'out', stderrTail: 'boom' });
});

test('14. Playwright actions always explain why they were skipped', async () => {
  const src = await fs.readFile(path.join(process.cwd(), 'src/testing/playwright.js'), 'utf8');
  assert.match(src, /async function performVerificationActionCore/);
  assert.match(src, /skippedReason/);
  assert.match(src, /collectInteractiveInventory/);
});
