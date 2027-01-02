import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/db.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { normalizeAutoTier, compareModelsForTask } from '../src/ai/hub/model-strength.js';
import { runInTaskSandbox } from '../src/projects/task-sandbox.js';
import { runAgentTools } from '../src/ai/agent-tools.js';
import { runSandboxTool } from '../src/agent/tools/sandbox-tools.js';
import { JobQueue } from '../src/jobs/queue.js';

async function makeTempDir(t, prefix = 'v1516-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

async function makeTempHub(t, connections = [], extra = {}) {
  const dir = await makeTempDir(t, 'v1516-hub-');
  const db = openDb(dir);
  t.after(() => db.close());
  db.setSetting('aiHub', {
    version: 1,
    routingMode: 'AUTO',
    freeOnly: false,
    allowPaidFallback: true,
    ...extra,
    connections,
  });
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: null });
  for (const c of connections) {
    hub.vault.set(c.credentialRef || c.id, 'sk-test-key-invalid-123456');
  }
  return { hub, db, dir };
}

test('v1.51.6 autoTier defaults to medium across normalizer and fresh Hub', async (t) => {
  assert.equal(normalizeAutoTier(undefined), 'medium');
  assert.equal(normalizeAutoTier(''), 'medium');
  assert.equal(normalizeAutoTier('unknown-value'), 'medium');

  const dir = await makeTempDir(t, 'v1516-fresh-');
  const db = openDb(dir);
  t.after(() => db.close());
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: null });
  assert.equal(hub.publicState().autoTier, 'medium');
});

test('v1.51.6 routing softly prefers fast healthy peer over severely slow peer without dropping slow models', () => {
  const slowStrong = {
    model: 'gemini-2.5-pro',
    verified: true,
    score: 100,
    ewma: { calls: 4, latencyMs: 42000, errorRate: 0.1 },
  };
  const fastHealthy = {
    model: 'gemini-2.5-flash',
    verified: true,
    score: 85,
    ewma: { calls: 6, latencyMs: 3200, errorRate: 0.0 },
  };
  const ranked = [slowStrong, fastHealthy].sort((a, b) => compareModelsForTask(a, b, {
    task: 'PANEL_PLANNING',
    hasEwma: true,
    autoTier: 'strong',
  }));
  assert.equal(ranked.length, 2, 'slow free model must remain available as fallback');
  assert.equal(ranked[0].model, 'gemini-2.5-flash');
  assert.equal(ranked[1].model, 'gemini-2.5-pro');
});

test('v1.51.6 hub persists INVALID/AUTH_ERROR on HTTP 400 API key not valid and skips retries', async (t) => {
  const { hub } = await makeTempHub(t, [
    {
      id: 'gm-dead',
      provider: 'gemini',
      credentialRef: 'gm-dead',
      status: 'UNVERIFIED',
      healthState: 'UNKNOWN',
      models: [
        { id: 'gemini-2.5-flash', verified: false },
        { id: 'gemini-2.5-pro', verified: false },
      ],
    },
  ]);

  let calls = 0;
  hub.adapter = () => ({
    async complete() {
      calls += 1;
      const err = new Error('HTTP 400: API key not valid. Please pass a valid API key.');
      err.status = 400;
      throw err;
    },
  });

  await assert.rejects(
    () => hub.execute({ task: 'PANEL_CHAT', prompt: 'hello', system: '', timeoutMs: 5000 }),
    (err) => err && (err.code === 'AI_AUTH' || /API key not valid/i.test(String(err.message || ''))),
  );
  assert.equal(calls, 1, 'should stop retrying immediately after HTTP 400 invalid API key');
  const conn = hub.state().connections.find((c) => c.id === 'gm-dead');
  assert.equal(conn.status, 'INVALID');
  assert.equal(conn.healthState, 'AUTH_ERROR');
});

test('v1.51.6 hub does not silently fall back to weak models on explicit preferredTier=strong', async (t) => {
  const { hub } = await makeTempHub(t, [
    {
      id: 'ms-weak',
      provider: 'mistral',
      credentialRef: 'ms-weak',
      status: 'VERIFIED',
      healthState: 'HEALTHY',
      models: [
        { id: 'ministral-8b-2512', verified: true, tools: true },
        { id: 'ministral-3b-latest', verified: true, tools: true },
      ],
    },
  ], { allowWeakModel: true });

  hub.adapter = () => ({
    async complete({ model }) {
      return { text: `should-not-run:${model}`, provider: 'mistral', model, durationMs: 5, tokens: 1 };
    },
  });

  await assert.rejects(
    () => hub.execute({ task: 'DEBUGGING', prompt: 'repair', preferredTier: 'strong', requireTools: true, timeoutMs: 5000 }),
    (err) => err && err.code === 'AI_WEAK_MODEL_BLOCKED',
  );
});

test('v1.51.6 task-sandbox serializes concurrent jobs on the same projectRoot without conflict', async (t) => {
  const projectRoot = await makeTempDir(t, 'v1516-proj-');
  const sourceRoot = path.join(projectRoot, 'source');
  await fs.mkdir(sourceRoot, { recursive: true });
  await fs.writeFile(path.join(sourceRoot, 'app.js'), 'export const v = 0;\n', 'utf8');

  const runJob = (id, fileName, delayMs) => runInTaskSandbox({
    projectRoot,
    sourceRoot,
    jobId: id,
    run: async ({ sourcePath }) => {
      await new Promise((r) => setTimeout(r, delayMs));
      await fs.writeFile(path.join(sourcePath, fileName), `// from ${id}\n`, 'utf8');
      return { ok: true, status: 'done', id };
    },
  });

  const [a, b] = await Promise.all([
    runJob('job-a', 'a.js', 50),
    runJob('job-b', 'b.js', 20),
  ]);

  assert.equal(a.workspaceSandbox.promoted, true);
  assert.equal(b.workspaceSandbox.promoted, true);
  assert.equal(await fs.readFile(path.join(sourceRoot, 'a.js'), 'utf8'), '// from job-a\n');
  assert.equal(await fs.readFile(path.join(sourceRoot, 'b.js'), 'utf8'), '// from job-b\n');
});

test('v1.51.6 weak models are blocked from overwriting critical existing files wholesale but can use search_replace and create new files', async (t) => {
  const sourceDir = await makeTempDir(t, 'v1516-guard-');
  await fs.mkdir(path.join(sourceDir, 'src'), { recursive: true });
  const bigServer = `import express from 'express';\nconst app = express();\napp.get('/health', (_req, res) => res.json({ ok: true }));\n// ${'x'.repeat(500)}\nexport default app;\n`;
  await fs.writeFile(path.join(sourceDir, 'src/server.js'), bigServer, 'utf8');

  const [blockedWrite] = await runAgentTools({
    sourceDir,
    allowWrite: true,
    preferOverwrite: true,
    isWeakModel: true,
    actions: [{ tool: 'write_file', path: 'src/server.js', content: 'console.log("oops");\n' }],
  });
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.code, 'WEAK_MODEL_CRITICAL_OVERWRITE_BLOCKED');

  const batchBlocked = await runSandboxTool(
    { tool: 'batch_write_files', files: [{ path: 'src/server.js', content: 'console.log("oops");\n' }] },
    { sourceDir, allowWrite: true, preferOverwrite: true, isWeakModel: true },
  );
  assert.equal(batchBlocked.ok, false);
  assert.match(String(batchBlocked.failed?.[0]?.error || ''), /WEAK_MODEL_CRITICAL_OVERWRITE_BLOCKED/);

  const [editOk] = await runAgentTools({
    sourceDir,
    allowWrite: true,
    preferOverwrite: true,
    isWeakModel: true,
    actions: [{ tool: 'search_replace', path: 'src/server.js', search: "{ ok: true }", replace: "{ ok: true, v: 2 }" }],
  });
  assert.equal(editOk.ok, true);
  assert.match(await fs.readFile(path.join(sourceDir, 'src/server.js'), 'utf8'), /v: 2/);

  const [newFileOk] = await runAgentTools({
    sourceDir,
    allowWrite: true,
    preferOverwrite: true,
    isWeakModel: true,
    actions: [{ tool: 'write_file', path: 'src/helper.js', content: 'export const add = (a, b) => a + b;\n' }],
  });
  assert.equal(newFileOk.ok, true);
});

test('v1.51.6 JobQueue marks discarded failed workspace result as failed instead of Job finished', async (t) => {
  const dir = await makeTempDir(t, 'v1516-queue-');
  const db = openDb(dir);
  t.after(() => db.close());
  const log = { info() {}, warn() {}, error() {} };
  const queue = new JobQueue({ db, log });

  queue.on('improve', async () => ({
    status: 'failed',
    discarded: true,
    discardReason: 'AI made 0 file edits before stopping.',
    brief: 'No verified edits.',
  }));

  const job = queue.enqueue({ type: 'improve', projectId: 'p1', payload: { feedback: 'edit heading' } });
  await queue.kick(job);

  const saved = queue.get(job.id);
  assert.equal(saved.status, 'failed');
  assert.match(String(saved.error || ''), /0 file edits/i);
  assert.ok(!saved.events.some((e) => /Job finished\./i.test(String(e.message || ''))), 'must never emit Job finished for a discarded failed job');
});

test('v1.51.7 backend-qa diagnoses empty HTTP 200 JSON (.all().rows) and SQL schema mismatch clearly', async () => {
  const { diagnoseApiContractFailure, diagnosePostCreateFailure } = await import('../src/testing/backend-qa.js');
  const emptyJson = diagnoseApiContractFailure({
    route: '/api/images',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    text: '',
    json: null,
  });
  assert.match(emptyJson, /empty body \(0 bytes\)/i);
  assert.match(emptyJson, /\.all\(\)\.rows/i);
  assert.match(emptyJson, /do NOT rewrite UI files/i);

  const badJson = diagnoseApiContractFailure({
    route: '/api/images',
    status: 200,
    headers: { 'content-type': 'application/json' },
    text: '{bad json',
    json: null,
  });
  assert.match(badJson, /invalid JSON body/i);

  const schemaMsg = diagnosePostCreateFailure({
    route: '/api/transactions',
    status: 500,
    errorText: 'table transactions has no column named description',
    logTail: '',
  });
  assert.match(schemaMsg, /SQL schema mismatch/i);
  assert.match(schemaMsg, /do NOT edit public\/\*/i);
});

test('v1.51.7 evaluateAcceptance exposes blockedByRuntime when UI criteria pass but backend/runtime fails', async () => {
  const { evaluateAcceptance } = await import('../src/jobs/acceptance.js');
  const evalRes = evaluateAcceptance({
    plan: {
      criteria: [
        { id: 'boot_ui', type: 'boot', required: true, label: 'Boot OK' },
        { id: 'no_runtime_errors', type: 'no_errors', required: true, label: 'No errors' },
      ],
    },
    e2e: {
      status: 'passed',
      evidence: {
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        initialMetrics: { bodyTextLen: 120, interactiveCount: 3 },
        afterMetrics: { visible: true, buttonCount: 3, horizontalOverflow: 0 },
      },
    },
    runtime: { status: 'failed', health: true, error: 'GET /api/images returned empty body' },
    language: 'Vietnamese',
    changedFilesCount: 2,
  });
  assert.equal(evalRes.passed, false);
  assert.equal(evalRes.blockedByRuntime, true);
  assert.equal(evalRes.passedCount, evalRes.totalCount);
  assert.match(evalRes.summaryText, /chỉ còn lỗi backend\/runtime/i);
});

test('v1.51.7 UI freeze (forbiddenPaths: public/**) protects passing UI files during backend-only repair', async () => {
  const { validateWorkspaceWriteAccess } = await import('../src/panel/scope.js');
  const uiTouch = validateWorkspaceWriteAccess(
    [{ path: 'public/styles.css', content: 'body{}' }],
    { workspaceRoot: '/tmp/proj', forbiddenPaths: ['public/**'] },
  );
  assert.equal(uiTouch.ok, false);

  const serverTouch = validateWorkspaceWriteAccess(
    [{ path: 'src/server.js', content: 'export default 1;' }],
    { workspaceRoot: '/tmp/proj', forbiddenPaths: ['public/**'] },
  );
  assert.equal(serverTouch.ok, true);
});

