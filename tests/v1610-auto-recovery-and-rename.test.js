import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyProviderError } from '../src/ai/hub/errors.js';
import {
  RECOVERY_STATES,
  RETRY_SCHEDULE_MS,
  classifyJobFailure,
  getRetryDelayForAttempt,
  resolveRecoveryState,
} from '../src/jobs/retry-policy.js';
import { ProjectManager } from '../src/projects/manager.js';

const execFileAsync = promisify(execFile);

function loadUiErrorHelpers() {
  const src = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
  const start = src.indexOf('function formatLockedModelErrorUi(');
  const end = src.indexOf('\nfunction renderFriendlyErrorCard(', start);
  assert.ok(start > 0 && end > start, 'Could not locate humanizeBuildError helpers in public/app.js');
  const snippet = src.slice(start, end);
  const ctx = {
    state: { selectedModelRef: 'openrouter/test-model' },
    uiT: (_k, fallback) => fallback,
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);
  return {
    humanizeBuildError: ctx.humanizeBuildError,
    formatLockedModelErrorUi: ctx.formatLockedModelErrorUi,
  };
}

test('v1610: classifyProviderError strictly distinguishes all 13 error classes without false auth blame', () => {
  const cases = [
    { input: Object.assign(new Error('HTTP 401: Invalid API key'), { status: 401 }), expect: 'INVALID_CREDENTIAL' },
    { input: Object.assign(new Error('HTTP 402: Insufficient credits'), { status: 402 }), expect: 'QUOTA_EXHAUSTED' },
    { input: Object.assign(new Error('HTTP 403: Permission denied for model'), { status: 403 }), expect: 'PERMISSION_DENIED' },
    { input: Object.assign(new Error('HTTP 404: Model not found'), { status: 404 }), expect: 'MODEL_OR_ENDPOINT_UNAVAILABLE' },
    { input: Object.assign(new Error('HTTP 408: Request timed out'), { status: 408 }), expect: 'TIMEOUT' },
    { input: Object.assign(new Error('HTTP 429: Rate limit exceeded'), { status: 429 }), expect: 'RATE_LIMITED' },
    { input: Object.assign(new Error('HTTP 503: Service unavailable'), { status: 503 }), expect: 'PROVIDER_TEMPORARY_ERROR' },
    { input: Object.assign(new Error('fetch failed ECONNRESET'), { code: 'ECONNRESET' }), expect: 'NETWORK_ERROR' },
    { input: new Error('Unexpected end of JSON input'), expect: 'MALFORMED_JSON' },
    { input: Object.assign(new Error('tool_use_failed: invalid tool arguments'), { code: 'TOOL_PROTOCOL_ERROR' }), expect: 'TOOL_GENERATION_FAILED', expectCategory: 'TOOL_PROTOCOL_ERROR' },
    { input: Object.assign(new Error('HTTP 413: prompt is too long, context_length_exceeded'), { status: 413 }), expect: 'CONTEXT_OVERFLOW' },
    { input: Object.assign(new Error('This model does not support tool calling'), { code: 'MODEL_TOOL_CALLING_UNSUPPORTED' }), expect: 'MODEL_TOOL_CALLING_UNSUPPORTED' },
    { input: Object.assign(new Error('Agent loop crashed unexpectedly'), { code: 'INTERNAL_AGENT_ERROR' }), expect: 'INTERNAL_AGENT_ERROR' },
  ];

  for (const c of cases) {
    const out = classifyProviderError(c.input, c.input.status || 0);
    assert.equal(out.code, c.expect, `Expected ${c.expect} for "${c.input.message}", got ${out.code}`);
    if (c.expectCategory) assert.equal(out.errorCategory, c.expectCategory);
  }

  // Must NOT falsely claim INVALID_CREDENTIAL on unrelated filenames or numbers containing "auth" or "401"
  for (const benign of [
    'SyntaxError in public/auth.js line 14',
    'Missing author field in package.json',
    'Order #40123 failed validation',
    'oauth callback route returned HTML instead of JSON',
  ]) {
    const out = classifyProviderError(new Error(benign), 0);
    assert.notEqual(out.code, 'INVALID_CREDENTIAL', `Benign message falsely classified as INVALID_CREDENTIAL: ${benign}`);
  }
});

test('v1610: public/app.js humanizeBuildError never blames API key on benign auth/digit text', () => {
  const { humanizeBuildError, formatLockedModelErrorUi } = loadUiErrorHelpers();
  const falseAuthPhrases = [
    'SyntaxError in src/auth.js at line 42',
    'Missing author metadata in package.json',
    'Failed to save record #40123',
    'oauth redirect mismatch',
    'HTTP 402: Insufficient credits',
    'HTTP 404: Model not found',
    'HTTP 429: Too many requests',
    'HTTP 503: Service unavailable',
    'CONTEXT_OVERFLOW: prompt is too long',
    'MALFORMED_JSON: unexpected end of JSON input',
    'TOOL_PROTOCOL_ERROR: invalid tool arguments',
    'INTERNAL_AGENT_ERROR: loop exception',
  ];
  for (const msg of falseAuthPhrases) {
    const en = humanizeBuildError(msg, false);
    const vi = humanizeBuildError(msg, true);
    assert.doesNotMatch(en, /invalid or unauthorized|verify your key|key was rejected|invalid credential/i, `EN falsely blamed key for: ${msg} -> ${en}`);
    assert.doesNotMatch(vi, /khóa không hợp lệ|chưa hợp lệ/i, `VI falsely blamed key for: ${msg} -> ${vi}`);
    assert.doesNotMatch(formatLockedModelErrorUi(null, msg), /is invalid or missing/i, `Locked helper falsely blamed key for: ${msg}`);
  }

  // Genuine 401 MUST clearly mention verifying key without deleting it
  const real401 = humanizeBuildError('HTTP 401: invalid api key', false);
  assert.match(real401, /401/);
  assert.match(real401, /not deleted/i);
});

test('v1610: Graduated recovery ladder T+1m -> T+3m -> T+10m, 8 explicit states, and no infinite 401/402/403 retry', () => {
  assert.deepEqual([...RETRY_SCHEDULE_MS], [60_000, 180_000, 600_000]);
  assert.equal(getRetryDelayForAttempt(0), 60_000);
  assert.equal(getRetryDelayForAttempt(1), 180_000);
  assert.equal(getRetryDelayForAttempt(2), 600_000);
  assert.equal(getRetryDelayForAttempt(9), 600_000);

  assert.equal(Object.keys(RECOVERY_STATES).length, 8);

  // 401, 402, 403 must STOP immediately (never auto-retry)
  const c401 = classifyJobFailure({ err: Object.assign(new Error('HTTP 401: Invalid API key'), { status: 401 }), retryCount: 0 });
  assert.equal(c401.shouldRetry, false);
  assert.equal(c401.recoveryState, RECOVERY_STATES.AUTH_ERROR);

  const c402 = classifyJobFailure({ err: Object.assign(new Error('HTTP 402: Insufficient credits'), { status: 402 }), retryCount: 0 });
  assert.equal(c402.shouldRetry, false);
  assert.equal(c402.recoveryState, RECOVERY_STATES.BILLING_LIMIT);

  const c403 = classifyJobFailure({ err: Object.assign(new Error('HTTP 403: Permission denied'), { status: 403 }), retryCount: 0 });
  assert.equal(c403.shouldRetry, false);
  assert.equal(c403.recoveryState, RECOVERY_STATES.WAITING_FOR_USER);

  // 429 schedules graduated delays T+1m -> T+3m -> T+10m
  const r0 = classifyJobFailure({ err: Object.assign(new Error('HTTP 429: Rate limit exceeded'), { status: 429 }), retryCount: 0 });
  assert.equal(r0.shouldRetry, true);
  assert.equal(r0.delayMs, 60_000);
  assert.equal(r0.recoveryState, RECOVERY_STATES.RETRY_SCHEDULED);

  const r1 = classifyJobFailure({ err: Object.assign(new Error('HTTP 429: Rate limit exceeded'), { status: 429 }), retryCount: 1 });
  assert.equal(r1.shouldRetry, true);
  assert.equal(r1.delayMs, 180_000);

  const r2 = classifyJobFailure({ err: Object.assign(new Error('HTTP 429: Rate limit exceeded'), { status: 429 }), retryCount: 2 });
  assert.equal(r2.shouldRetry, true);
  assert.equal(r2.delayMs, 600_000);

  const rExhausted = classifyJobFailure({ err: Object.assign(new Error('HTTP 429: Rate limit exceeded'), { status: 429 }), retryCount: 3 });
  assert.equal(rExhausted.shouldRetry, false);
  assert.equal(rExhausted.recoveryState, RECOVERY_STATES.WAITING_FOR_USER);

  // Partial writes promote recovery state to PARTIAL_CHECKPOINT when retries exhaust or pause occurs
  assert.equal(resolveRecoveryState({ canRetry: false, recoverable: true, hasPartialWrites: true, stopReason: 'max_retries_exceeded' }), RECOVERY_STATES.PARTIAL_CHECKPOINT);
  assert.equal(resolveRecoveryState({ productAccepted: true }), RECOVERY_STATES.PRODUCT_ACCEPTED);
});

test('v1610: renameProject preserves local folder & Git history, validates duplicates/busy state, and updates origin safely', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'rename-proj-test-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  await fsp.mkdir(projectsDir, { recursive: true });

  const rows = new Map();
  let busyJob = null;
  const mockDb = {
    get(sql, arg) {
      if (/FROM jobs/i.test(sql)) return busyJob;
      if (/FROM missions/i.test(sql)) return null;
      if (/WHERE id = \?/i.test(sql)) return rows.get(arg) || null;
      if (/WHERE slug = \?/i.test(sql)) return [...rows.values()].find((r) => r.slug === arg) || null;
      return null;
    },
    all() {
      return [...rows.values()].filter((r) => r.status !== 'ARCHIVED');
    },
    run(sql, ...params) {
      if (/INSERT INTO projects/i.test(sql)) {
        const [id, slug, name, idea, status, version, stack, manifest, created_at, updated_at] = params;
        rows.set(id, { id, slug, name, idea, status, version, stack, manifest, created_at, updated_at });
      } else if (/UPDATE projects SET name=\?/i.test(sql)) {
        const [name, manifest, updated_at, id] = params;
        const cur = rows.get(id);
        if (cur) rows.set(id, { ...cur, name, manifest, updated_at });
      }
    },
  };

  try {
    const pm = new ProjectManager({
      cfg: { projectsDir, workspaceDir: tmpRoot, limits: { maxProjectSizeMb: 50 }, ai: {} },
      db: mockDb,
      log: { info() {}, warn() {}, error() {} },
    });

    const p1 = await pm.create({ idea: 'Cafe ordering app with board', name: 'Original Cafe', forceNew: true });
    const p2 = await pm.create({ idea: 'Book tracking shelf app', name: 'Reading Shelf', forceNew: true });

    // Initialize a real git repo inside p1/source with a commit and origin remote
    const srcDir = pm.sourceDir(p1.slug);
    await fsp.writeFile(path.join(srcDir, 'index.html'), '<h1>Cafe</h1>', 'utf8');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: srcDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: srcDir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: srcDir });
    await execFileAsync('git', ['remote', 'add', 'origin', `https://github.com/acme/${p1.slug}.git`], { cwd: srcDir });
    await execFileAsync('git', ['add', '.'], { cwd: srcDir });
    await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: srcDir });
    const { stdout: headBefore } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: srcDir });

    // 1. Reject duplicate display name
    await assert.rejects(
      () => pm.renameProject(p1, { displayName: 'reading shelf' }),
      (err) => err.code === 'DUPLICATE_PROJECT_NAME' && err.status === 409,
    );

    // 2. Reject rename while job is active
    busyJob = { id: 'job_1', type: 'improve', status: 'running' };
    await assert.rejects(
      () => pm.renameProject(p1, { displayName: 'Renamed Cafe' }),
      (err) => err.code === 'PROJECT_BUSY' && err.status === 409,
    );
    busyJob = null;

    // 3. Reject invalid GitHub repo name & missing confirmation
    await assert.rejects(
      () => pm.renameProject(p1, { displayName: 'Renamed Cafe', githubRepoName: 'bad repo!', confirmGithubRename: true }),
      (err) => err.code === 'INVALID_GITHUB_REPO_NAME' && err.status === 400,
    );
    await assert.rejects(
      () => pm.renameProject(p1, { displayName: 'Renamed Cafe', githubRepoName: 'new-cafe-repo', confirmGithubRename: false }),
      (err) => err.code === 'GITHUB_RENAME_CONFIRM_REQUIRED' && err.status === 400,
    );

    // 4. Successful display rename + optional confirmed GitHub rename preserves slug, files, and Git commit SHA!
    const fakeGithub = {
      cfg: { github: { owner: 'acme', token: 'fake' } },
      configured: () => true,
      renameRepo: async (oldName, newName) => ({
        ok: true,
        owner: 'acme',
        oldName,
        name: newName,
        htmlUrl: `https://github.com/acme/${newName}`,
        cloneUrl: `https://github.com/acme/${newName}.git`,
      }),
    };

    const res = await pm.renameProject(p1, {
      displayName: 'Roastery Cafe Pro',
      githubRepoName: 'roastery-cafe-pro',
      confirmGithubRename: true,
      github: fakeGithub,
    });

    assert.equal(res.ok, true);
    assert.equal(res.displayName, 'Roastery Cafe Pro');
    assert.equal(res.localFolderName, p1.slug);
    assert.equal(res.localFolderPreserved, true);
    assert.equal(res.githubRepoRenamed, true);
    assert.equal(res.githubRepoName, 'roastery-cafe-pro');
    assert.equal(res.gitRemoteUpdated, true);

    const { stdout: headAfter } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: srcDir });
    const { stdout: originAfter } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: srcDir });
    assert.equal(headAfter.trim(), headBefore.trim(), 'Git commit history must stay intact');
    assert.equal(originAfter.trim(), 'https://github.com/acme/roastery-cafe-pro.git');

    // 5. Verify p2 untouched
    assert.equal(pm.get(p2.id).name, 'Reading Shelf');

    // 6. Verify failure on GitHub rename leaves DB metadata untouched
    const failingGithub = {
      cfg: { github: { owner: 'acme', token: 'fake' } },
      configured: () => true,
      renameRepo: async () => {
        const err = new Error('GitHub 403: Admin permission required');
        err.status = 403;
        err.code = 'GITHUB_PERMISSION_DENIED';
        throw err;
      },
    };
    await assert.rejects(
      () => pm.renameProject(pm.get(p1.id), {
        displayName: 'Should Not Persist',
        githubRepoName: 'denied-repo',
        confirmGithubRename: true,
        github: failingGithub,
      }),
      (err) => err.code === 'GITHUB_PERMISSION_DENIED',
    );
    assert.equal(pm.get(p1.id).name, 'Roastery Cafe Pro');
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('v1610: computeProjectPreviewReadiness blocks incomplete UI when frontend HTML is missing or checklist failed', async () => {
  const { computeProjectPreviewReadiness } = await import('../src/projects/preview-readiness.js');
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'preview-gate-test-'));
  const slug = 'bare-backend-app';
  const sourceDir = path.join(tmpRoot, slug, 'source');
  const metaDir = path.join(tmpRoot, slug, 'metadata');
  await fsp.mkdir(path.join(sourceDir, 'src'), { recursive: true });
  await fsp.mkdir(metaDir, { recursive: true });
  try {
    await fsp.writeFile(path.join(sourceDir, 'src', 'server.js'), "app.get('/api/logs', (req, res) => res.json([])); app.post('/api/logs', (req, res) => res.json({}));", 'utf8');
    await fsp.writeFile(path.join(metaDir, 'test-plan.json'), JSON.stringify({ static: { status: 'passed' } }), 'utf8');
    await fsp.writeFile(path.join(metaDir, 'product-checklist.json'), JSON.stringify({
      ok: false,
      score: 40,
      issues: ['ui_unprofessional_bare'],
      metrics: { htmlChars: 0 },
    }), 'utf8');

    const proj = { id: 'p_bare', slug, name: 'Bare App', status: 'REPAIRING' };
    const helpers = {
      sourceDir: () => sourceDir,
      projectDir: () => path.join(tmpRoot, slug),
    };
    const rBare = computeProjectPreviewReadiness(proj, { projects: helpers });
    assert.equal(rBare.previewReady, false);
    assert.equal(rBare.previewStatus, 'incomplete_ui');

    // Now add real HTML + passing checklist -> must unlock Preview Gate!
    await fsp.mkdir(path.join(sourceDir, 'public'), { recursive: true });
    await fsp.writeFile(path.join(sourceDir, 'public', 'index.html'), '<!doctype html><html><body><h1>Water Tracker</h1></body></html>', 'utf8');
    await fsp.writeFile(path.join(metaDir, 'product-checklist.json'), JSON.stringify({
      ok: true,
      score: 88,
      issues: [],
      metrics: { htmlChars: 64 },
    }), 'utf8');
    const rReady = computeProjectPreviewReadiness(proj, { projects: helpers });
    assert.equal(rReady.previewReady, true);
    assert.equal(rReady.previewStatus, 'ready');
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

