/**
 * v1.51.12 Deep Planning Intelligence + Adaptive Planning + Continuous Project Contract
 * 12-scenario regression suite (UNIT / SIMULATED — NOT live AI provider tests).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_PER_CALL_TIMEOUT_MS,
  profileModelCapability,
  selectPlanningStrategy,
  classifyEvidenceItem,
  summarizeEvidenceConfidence,
  buildPlanningCheckpoint,
  mergePlanningCheckpoint,
  buildContinuousContractSnapshot,
  validateContractContinuity,
  normalizeToolResultForCapability,
} from '../src/panel/adaptive-planning.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { buildTaskContractV3 } from '../src/panel/task-contract-v3.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';
import { runInTaskSandbox } from '../src/projects/task-sandbox.js';
import { lockCompletedDeliverables, readWorkLock, auditPatchAgainstLock } from '../src/jobs/completed-work-lock.js';

// Scenario 1: Strong model + clear simple request -> one_shot, no wasted passes
test('Scenario 1: strong model + clear scoped request selects one_shot strategy', () => {
  const cap = profileModelCapability({ modelId: 'gemini-2.5-pro' });
  assert.equal(cap.capabilityLevel, 'strong');
  const strategy = selectPlanningStrategy({
    goal: 'Add a dark mode toggle button to the header',
    isExistingApp: true,
    fileCount: 6,
    capability: cap,
  });
  assert.equal(strategy.mode, 'one_shot');
  assert.equal(strategy.requiresCheckpoints, false);
  assert.equal(strategy.perCallTimeoutMs, MAX_PER_CALL_TIMEOUT_MS);
  assert.equal(strategy.perCallTimeoutMs, 90_000);
});

// Scenario 2: Weak / compact model -> never skips planning, uses progressive checkpointed strategy
test('Scenario 2: weak model never skips planning and receives progressive checkpointed strategy', () => {
  const cap = profileModelCapability({ modelId: 'gemini-2.5-flash-lite' });
  assert.equal(cap.capabilityLevel, 'weak');
  assert.equal(cap.maxFilesPerBatch, 2);
  const strategy = selectPlanningStrategy({
    goal: 'Build a coffee shop order app with menu and cart',
    isNewApp: true,
    capability: cap,
  });
  assert.equal(strategy.mode, 'progressive');
  assert.equal(strategy.requiresCheckpoints, true);
  assert.equal(strategy.criticEnabled, true);
  assert.equal(strategy.perCallTimeoutMs, 90_000);
});

// Scenario 3: Capability profiling dynamically downgrades nominally strong model when observed telemetry is weak
test('Scenario 3: observed invalid JSON / tool failure rate downgrades nominally strong model', () => {
  const cap = profileModelCapability({
    modelId: 'gemini-2.5-pro',
    history: { calls: 5, errorRate: 0.2, invalidJsonRate: 0.4, toolFailureRate: 0.1, avgLatencyMs: 12000 },
  });
  assert.equal(cap.capabilityLevel, 'weak');
  assert.equal(cap.basis, 'observed_and_tier');
  assert.ok(cap.reasons.includes('observed_reliability_downgrade'));
});

// Scenario 4: Existing app with runtime unknowns -> hybrid strategy (plan verified scope + isolate unknowns)
test('Scenario 4: existing app with runtime unknowns selects hybrid strategy', () => {
  const cap = profileModelCapability({ modelId: 'gemini-2.5-flash' });
  const strategy = selectPlanningStrategy({
    goal: 'Fix intermittent checkout error, not sure why it happens',
    isExistingApp: true,
    fileCount: 12,
    capability: cap,
    hasRuntimeUnknowns: true,
  });
  assert.equal(strategy.mode, 'hybrid');
  assert.equal(strategy.evidenceRequirements.markUnknownsExplicitly, true);
});

// Scenario 5: Large/complex codebase -> progressive strategy with checkpoint persistence
test('Scenario 5: large existing codebase selects progressive strategy even for strong model', () => {
  const cap = profileModelCapability({ modelId: 'claude-sonnet-4' });
  const strategy = selectPlanningStrategy({
    goal: 'Upgrade authentication and database migration across the platform',
    isExistingApp: true,
    fileCount: 45,
    capability: cap,
  });
  assert.equal(strategy.mode, 'progressive');
  assert.equal(strategy.requiresCheckpoints, true);
  assert.equal(strategy.criticEnabled, true);
});

// Scenario 6: Evidence classification distinguishes verified_source / verified_runtime / inferred / unverified
test('Scenario 6: evidence items are classified strictly without mixing guesses and facts', () => {
  assert.equal(classifyEvidenceItem({ tool: 'read_file', ok: true }), 'verified_source');
  assert.equal(classifyEvidenceItem({ tool: 'get_preview_logs', ok: true }), 'verified_runtime');
  assert.equal(classifyEvidenceItem({ tool: 'read_file', ok: false, error: 'ENOENT' }), 'unverified');
  assert.equal(classifyEvidenceItem({ inferred: true }), 'inferred');
  const summary = summarizeEvidenceConfidence([
    { tool: 'read_file', ok: true },
    { tool: 'get_browser_checks', ok: true },
    { inferred: true },
    { tool: 'unknown_tool', ok: false },
  ]);
  assert.deepEqual(summary, { verified_source: 1, verified_runtime: 1, inferred: 1, unverified: 1 });
});

// Scenario 7: Durable planning checkpoint merge preserves verified facts and decisions across model switch
test('Scenario 7: planning checkpoint merge preserves verified facts and decisions without loss', () => {
  const cp1 = buildPlanningCheckpoint({
    missionId: 'm1',
    projectKey: 'proj-a',
    strategy: { mode: 'progressive' },
    goal: 'Build multilingual shop app',
    verifiedFacts: ['src/server.js:1-40 defines /api/items'],
    decisions: ['Use SQLite node:sqlite'],
    openQuestions: ['Which payment currency?'],
    partialTasks: [{ id: 't1' }],
    phase: 'in_progress',
  });
  const cp2 = mergePlanningCheckpoint(cp1, {
    verifiedFacts: ['public/index.html has #cart'],
    decisions: ['Preserve 14 locales'],
    openQuestions: [],
    partialTasks: [{ id: 't2' }],
    phase: 'completed',
  });
  assert.equal(cp2.goal, 'Build multilingual shop app');
  assert.ok(cp2.verifiedFacts.includes('src/server.js:1-40 defines /api/items'));
  assert.ok(cp2.verifiedFacts.includes('public/index.html has #cart'));
  assert.ok(cp2.decisions.includes('Use SQLite node:sqlite'));
  assert.ok(cp2.decisions.includes('Preserve 14 locales'));
  assert.deepEqual(cp2.partialTaskIds, ['t1', 't2']);
  assert.equal(cp2.phase, 'completed');
});

// Scenario 8: Continuous Project Contract & TaskContractV3 preserve original goal, locked paths & links
test('Scenario 8: continuous contract & TaskContractV3 link tasks to goal/acceptance and protect locked paths', () => {
  const cap = profileModelCapability({ modelId: 'gemini-2.5-flash-lite' });
  const c3 = buildTaskContractV3({
    task: { id: 't2', title: 'Update cart', goal: 'Add quantity control', targets: ['public/app.js', 'src/server.js', 'extra.js'], acceptance: ['Cart updates total'] },
    originalGoal: 'Build coffee shop app in Vietnamese',
    capabilityProfile: cap,
    planningStrategy: { mode: 'progressive' },
    lockedPaths: ['public/images/coffee.svg'],
    evidenceSummary: { verified_source: 2, verified_runtime: 1, inferred: 0, unverified: 0 },
  });
  assert.equal(c3.maxFiles, 2);
  assert.equal(c3.targets.length, 2);
  assert.ok(c3.doNotTouch.includes('public/images/coffee.svg'));
  assert.equal(c3.originalGoal, 'Build coffee shop app in Vietnamese');
  assert.equal(c3.planningStrategyMode, 'progressive');
  assert.deepEqual(c3.taskLinks.acceptanceIds, ['ac-1']);

  const snap = buildContinuousContractSnapshot({
    originalGoal: 'Build coffee shop app in Vietnamese',
    language: 'Vietnamese',
    functionalRequirements: ['CRUD menu', 'Cart total'],
    tasks: [
      { id: 't1', title: 'API', status: 'passed', result: { filesChanged: ['src/server.js'] } },
      { id: 't2', title: 'UI', status: 'ready', dependsOn: ['t1'], acceptance: ['Renders menu'] },
    ],
    lockedPaths: ['public/images/coffee.svg'],
  });
  assert.equal(snap.completedWork.length, 1);
  assert.equal(snap.pendingWork.length, 1);
  assert.ok(snap.protectedPaths.includes('public/images/coffee.svg'));
});

// Scenario 9: Continuity validation catches dropped passed tasks, missing verify, and protected-path edits
test('Scenario 9: validateContractContinuity detects dropped passed tasks and locked-path conflicts', () => {
  const prev = [
    { id: 't1', status: 'passed', kind: 'code' },
    { id: 't2', status: 'failed', kind: 'code' },
    { id: 't3', status: 'pending', kind: 'verify' },
  ];
  const brokenNext = [
    { id: 't2_fix', status: 'ready', kind: 'code', targets: [{ path: 'public/images/logo.svg' }] },
  ];
  const report = validateContractContinuity(prev, brokenNext, {
    originalGoal: 'Keep logo and completed API',
    protectedPaths: ['public/images/logo.svg'],
  });
  assert.equal(report.ok, false);
  const codes = report.issues.map((i) => i.code);
  assert.ok(codes.includes('DROPPED_PASSED_TASK'));
  assert.ok(codes.includes('MISSING_FINAL_VERIFY'));
  assert.ok(codes.includes('PROTECTED_PATH_TARGETED'));
});

// Scenario 10: Tool result normalization compacts large outputs for weak models & preserves error clarity
test('Scenario 10: normalizeToolResultForCapability bounds payload by capability and normalizes errors', () => {
  const weakCap = profileModelCapability({ modelId: 'gemini-2.5-flash-lite' });
  const strongCap = profileModelCapability({ modelId: 'gemini-2.5-pro' });
  const big = 'x'.repeat(10000);
  const weakOut = normalizeToolResultForCapability('read_file', big, weakCap, { ok: true });
  const strongOut = normalizeToolResultForCapability('read_file', big, strongCap, { ok: true });
  assert.equal(weakOut.status, 'truncated');
  assert.equal(weakOut.verificationStatus, 'verified_source');
  assert.ok(weakOut.data.length < strongOut.data.length);

  const errOut = normalizeToolResultForCapability('read_file', null, weakCap, { ok: false, error: 'ENOENT: missing' });
  assert.equal(errOut.status, 'error');
  assert.equal(errOut.verificationStatus, 'unverified');
  assert.equal(errOut.ok, false);
});

// Scenario 11: Task sandbox never deletes or corrupts canonical source on failed task; preserves draft instead
test('Scenario 11: failed task sandbox keeps canonical source untouched and saves draft safely', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1512-sb-'));
  try {
    const sourceRoot = path.join(tmp, 'source');
    await fs.mkdir(sourceRoot, { recursive: true });
    await fs.writeFile(path.join(sourceRoot, 'server.js'), 'export const v = 1;\n');
    const res = await runInTaskSandbox({
      projectRoot: tmp,
      sourceRoot,
      jobId: 'job-fail-safe',
      run: async ({ sourcePath }) => {
        // Write invalid syntax into server.js and a valid new helper file
        await fs.writeFile(path.join(sourcePath, 'server.js'), 'export const broken = (\n');
        await fs.writeFile(path.join(sourcePath, 'helper.js'), 'export const ok = true;\n');
        return { status: 'failed', ok: false };
      },
    });
    assert.equal(res.workspaceSandbox.promoted, false);
    assert.equal(res.workspaceSandbox.reason, 'task_not_successful');
    assert.ok(res.workspaceSandbox.draftDir);
    assert.equal(res.workspaceSandbox.syntaxSummary.invalidCount, 1);
    // Canonical source must still contain original working server.js and NO helper.js
    assert.equal(await fs.readFile(path.join(sourceRoot, 'server.js'), 'utf8'), 'export const v = 1;\n');
    assert.equal(await fs.access(path.join(sourceRoot, 'helper.js')).then(() => true).catch(() => false), false);

    // Completed-work-lock blocks asset deletion during future repair audits
    const lock = await lockCompletedDeliverables(tmp, {
      stepId: 't1',
      stepTitle: 'Gallery assets',
      paths: ['public/images/hero.svg'],
      apiRoutes: ['/api/items'],
    });
    const stored = await readWorkLock(tmp);
    assert.ok(stored.protectedPaths.includes('public/images/hero.svg'));
    assert.ok(lock.protectedApiRoutes.includes('/api/items'));
    const audit = auditPatchAgainstLock(stored, [{ path: 'public/images/hero.svg', action: 'delete' }]);
    assert.equal(audit.ok, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// Scenario 12: Anti-false-PASS QA & PanelPlanner end-to-end mocked strategy/continuity integration
test('Scenario 12: evaluator rejects false PASS on skipped verify and planner emits strategy + checkpoint', async () => {
  const skippedVerify = deterministicEvaluate(
    { id: 'v1', kind: 'verify', title: 'Final verification' },
    { status: 'passed', checks: [{ name: 'browser_qa', pass: true, skipped: true }], filesChanged: [] },
  );
  assert.equal(skippedVerify.resolved, false);
  assert.equal(skippedVerify.verificationStatus, 'NOT_VERIFIED');

  const blocked = deterministicEvaluate(
    { id: 'c1', kind: 'code', title: 'Auth' },
    { status: 'blocked', blocker: 'Need OAuth redirect URI' },
  );
  assert.equal(blocked.verificationStatus, 'BLOCKED');

  const planner = new PanelPlanner({
    aiComplete: async () => ({
      json: {
        title: 'Menu App',
        tasks: [
          {
            id: 't1',
            title: 'Create menu API',
            goal: 'Add /api/menu in src/server.js',
            targets: [{ path: 'src/server.js', lines: '1-30' }],
            evidenceRefs: ['src/server.js:1-30'],
            acceptance: ['GET /api/menu returns 200'],
            risk: 'low',
          },
          {
            id: 't2',
            title: 'Verify menu app',
            kind: 'verify',
            goal: 'Run tests and preview QA',
            dependsOn: ['t1'],
            acceptance: ['All checks pass'],
            risk: 'low',
          },
        ],
      },
      provider: 'mock-sim',
      model: 'gemini-2.5-flash-lite',
    }),
  });
  const plan = await planner.createPlan({
    brief: { goal: 'Add menu endpoint', lane: 'upgrade', projectKey: 'proj-menu' },
    knownFiles: ['src/server.js', 'public/index.html'],
    modelSelection: { mode: 'manual', ref: 'gemini:gemini-2.5-flash-lite' },
    language: 'Vietnamese',
  });
  assert.equal(plan.planningStrategy.mode, 'progressive');
  assert.equal(plan.modelCapability.capabilityLevel, 'weak');
  assert.equal(plan.planningCheckpoint.phase, 'completed');
  assert.equal(plan.tasks[0].spec.contractV3.planningStrategyMode, 'progressive');
  assert.equal(plan.tasks[0].spec.contractV3.maxFiles, 2);
});
