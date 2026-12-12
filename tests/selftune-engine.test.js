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

test('1. Replay real log fixture products-404-2026-12-12.log satisfies (a)-(g)', async () => {
  const logText = await fs.readFile(path.join(process.cwd(), 'tests/fixtures/logs/products-404-2026-12-12.log'), 'utf8');
  const out = replayBuilderLog(logText, {
    routeTable: [{ method: 'GET', route: '/api/products', file: 'src/server.js', line: 10 }],
    sourceFiles: ['src/server.js', 'public/app.js'],
    stamp: { port: 3000, dbMode: { mode: 'sqlite_file', hasMemorySqlite: false } },
  });

  // (a) 14:44:03 classified USER_CANCELLED, 0 auto_recovery after cancel
  assert.equal(out.userCancelledEvents, 1);
  assert.equal(out.autoRecoveryCount, 0);
  // (b) first task title generated from POST /api/products 404, not PUT/DELETE
  assert.equal(out.firstTaskTitle, 'POST /api/products 404');
  // (c) :memory: claim marked UNVERIFIED when code does not use :memory:
  assert.ok(out.groundedResults[0].unverifiedClaims.some((c) => c.value === ':memory:'));
  assert.match(out.groundedResults[0].cleanedHint || out.groundedResults[0].id, /D4_CLAIM_GROUNDING/);
  // (d) 2nd NO_CODE_CHANGE -> step 1 (expand_context), 3rd -> step 2 (anchored_edit)
  assert.equal(out.ladderSteps[0].mode, 'expand_context');
  assert.equal(out.ladderSteps[1].mode, 'anchored_edit');
  // (e) scroll-only failure classified VERIFIER_WEAK
  assert.equal(out.verifierWeakCount, 1);
  // (f) 404 -> 201 recorded as progress
  assert.ok(out.progressEvents.some((p) => p.from === 404 && p.to === 201 && p.status === 'progress'));
  // (g) total AI diagnoses <= 1
  assert.ok(out.aiDiagnosesCount <= 1);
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
