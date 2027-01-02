import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runUnifiedAgentTask } from '../src/agent/unified-runtime.js';

const root = path.resolve(import.meta.dirname, '..');

test('P1 contract: missing required VERIFICATION never completes successfully', async () => {
  const result = await runUnifiedAgentTask({
    mode: 'CREATE', request: 'Create a simple gallery',
    handlers: { CODE_EXECUTION: async () => ({ ok: true, filesChanged: ['src/index.js'] }) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.taskOutcome.status, 'UNVERIFIED');
  assert.equal(result.verificationStatus, 'NOT_TESTED');
  assert.equal(result.outputs.VERIFICATION.verdict, 'NOT_TESTED');
  assert.equal(result.outputs.VERIFICATION.code, 'VERIFICATION_CONTEXT_UNAVAILABLE');
});

test('P1 contract: failed verification requires FEEDBACK_REASONING; missing feedback is unverified', async (t) => {
  const projectDir = await fs.mkdtemp(path.join(process.cwd(), '.tmp-unified-contract-'));
  t.after(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(projectDir, 'src', 'upload.js'), 'export const upload = () => true;\n');
  const project = { id: 'p-debug-contract', slug: 'debug-contract', dir: projectDir };
  let feedbackCalls = 0;
  const withFeedback = await runUnifiedAgentTask({
    mode: 'DEBUG', request: 'Repair the failing upload', project,
    handlers: {
      CODE_EXECUTION: async () => ({ ok: true, filesChanged: ['src/upload.js'] }),
      VERIFICATION: async () => ({ ok: false, verdict: 'FAIL', overallStatus: 'FAIL', summary: 'HTTP upload failed' }),
      FEEDBACK_REASONING: async () => { feedbackCalls += 1; return { retry: false, status: 'failed', reason: 'stop_after_failed_check' }; },
    },
  });
  assert.equal(feedbackCalls, 1);
  assert.equal(withFeedback.ok, false);
  assert.equal(withFeedback.status, 'failed');

  const withoutFeedback = await runUnifiedAgentTask({
    mode: 'DEBUG', request: 'Repair the failing upload', project,
    handlers: {
      CODE_EXECUTION: async () => ({ ok: true, filesChanged: ['src/upload.js'] }),
      VERIFICATION: async () => ({ ok: false, verdict: 'FAIL', overallStatus: 'FAIL' }),
    },
  });
  assert.equal(withoutFeedback.ok, false);
  assert.equal(withoutFeedback.taskOutcome.status, 'UNVERIFIED');
  assert.match(withoutFeedback.error, /MISSING_STAGE_HANDLER/);
});

test('P1/P3 guard: primary job callers remain behind withUnifiedJobRuntime', async () => {
  const source = await fs.readFile(path.join(root, 'src/jobs/pipeline.js'), 'utf8');
  for (const job of ['project_diagnose', 'upgrade_inspect', 'upgrade_request', 'upgrade_resume', 'upgrade_apply', 'create_app', 'continue_build', 'improve', 'apply_patch', 'mission_task']) {
    assert.match(source, new RegExp(`jobs\\.on\\(['\"]${job}['\"],\\s*withUnifiedJobRuntime`), `${job} must remain wrapped`);
  }
  assert.match(source, /const unifiedAccepted = run\?\.ok === true && run\?\.verificationStatus === 'PASS'/);
  assert.match(source, /verificationStatus: run\?\.verificationStatus \|\| 'NOT_TESTED'/);
});

test('P2 default discovery and planning capture source evidence and measurable checks', async (t) => {
  const projectDir = await fs.mkdtemp(path.join(process.cwd(), '.tmp-unified-discovery-'));
  t.after(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(projectDir, 'package.json'), '{"name":"demo","scripts":{"test":"node --test"}}');
  await fs.writeFile(path.join(projectDir, 'src/server.js'), "app.post('/api/photos', upload.single('photo'), handler);\n");
  const project = { id: 'p-discovery', slug: 'discovery', dir: projectDir };
  const result = await runUnifiedAgentTask({
    mode: 'IMPROVE', request: 'Fix the photo upload route', project,
    handlers: {
      CODE_EXECUTION: async () => ({ ok: true, filesChanged: ['src/server.js'] }),
      VERIFICATION: async () => ({ ok: true, verified: true, verdict: 'PASS', overallStatus: 'PASS', evidenceIds: ['http-upload-201'] }),
      FEEDBACK_REASONING: async () => ({ retry: false, status: 'completed' }),
    },
  });
  assert.equal(result.ok, true);
  assert.ok(result.outputs.PROJECT_DISCOVERY.discovery.packageDigest.length > 0);
  assert.ok(result.outputs.PROJECT_DISCOVERY.discovery.routes.some((r) => r.route === '/api/photos'));
  assert.ok(result.outputs.TASK_PLANNING.plan[0].checks.length > 0);
  assert.ok(result.outputs.TASK_PLANNING.plan[0].checks.some((c) => c.type === 'syntax'));
  assert.ok(result.outputs.TASK_PLANNING.plan[0].checks.some((c) => c.type === 'http'));
  assert.equal(result.taskOutcome.status, 'PASS');
});


test('P2 evidence gate: existing-project mission cannot execute when discovery finds no source files', async (t) => {
  const projectDir = await fs.mkdtemp(path.join(process.cwd(), '.tmp-unified-empty-discovery-'));
  t.after(() => fs.rm(projectDir, { recursive: true, force: true }));
  let executionCalls = 0;
  const result = await runUnifiedAgentTask({
    mode: 'DEBUG', request: 'Repair the project', project: { id: 'p-empty', slug: 'empty', dir: projectDir },
    handlers: { CODE_EXECUTION: async () => { executionCalls += 1; return { ok: true }; } },
  });
  assert.equal(executionCalls, 0);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'DISCOVERY_INSUFFICIENT_EVIDENCE');
});

test('P2 plan validation preserves approved goal and adds mandatory machine-readable checks', async (t) => {
  const projectDir = await fs.mkdtemp(path.join(process.cwd(), '.tmp-unified-prior-plan-'));
  t.after(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(projectDir, 'src', 'server.js'), "app.get('/health', (_req, res) => res.json({ ok: true }));\n");
  const result = await runUnifiedAgentTask({
    mode: 'IMPROVE',
    request: 'Improve health endpoint reliability',
    project: { id: 'p-prior-plan', slug: 'prior-plan', dir: projectDir },
    priorPlan: [{ id: 'approved_task', title: 'Preserve approved goal', goal: 'Improve the existing health endpoint without changing unrelated routes.', checks: [{ id: 'change', type: 'files_changed' }] }],
    handlers: {
      CODE_EXECUTION: async () => ({ ok: true, filesChanged: ['src/server.js'] }),
      VERIFICATION: async () => ({ ok: true, verified: true, verdict: 'PASS', overallStatus: 'PASS', checks: [{ id: 'syntax', type: 'syntax', pass: true, status: 'PASS' }, { id: 'http', type: 'http', pass: true, status: 'PASS' }] }),
      FEEDBACK_REASONING: async () => ({ retry: false, status: 'completed' }),
    },
  });
  const task = result.outputs.TASK_PLANNING.plan[0];
  assert.equal(task.goal, 'Improve the existing health endpoint without changing unrelated routes.');
  assert.ok(task.checks.some((c) => c.type === 'syntax'));
  assert.ok(task.checks.some((c) => c.type === 'http'));
});

test('P2 plan validation fails closed for a malformed approved plan', async () => {
  const result = await runUnifiedAgentTask({
    mode: 'CREATE', request: 'Create a gallery',
    priorPlan: [{ id: 'missing-goal', title: 'No objective' }],
    handlers: { CODE_EXECUTION: async () => ({ ok: true }) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'INVALID_PRIOR_PLAN');
});
