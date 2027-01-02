import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runAgentTools } from '../src/ai/agent-tools.js';
import { runSandboxTool } from '../src/agent/tools/sandbox-tools.js';
import { applyEdits } from '../src/jobs/edits.js';
import { runInTaskSandbox } from '../src/projects/task-sandbox.js';
import { assessRepairEligibility } from '../src/jobs/repair-guard.js';
import { StreamFrameBatcher } from '../src/ai/streaming/turn-stream.js';
import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import { createLogger } from '../src/utils/logger.js';
import { classifyError, call as aiClientCall, resetBreakers } from '../src/ai/client.js';
import { classifyProviderError } from '../src/ai/hub/errors.js';
import { createApp, listen } from '../src/http.js';
import { registerRoutes } from '../src/api/routes.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix = 'paf-repro-') {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('Scenario A REPRO: duplicate declaration / import conflict in src/server.js blocked before write', async () => {
  const dir = await makeTempDir('repro-a-');
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    const initialServer = [
      "import express from 'express';",
      'const app = express();',
      'function validatePayload(body) {',
      '  return Boolean(body && body.name);',
      '}',
      "app.get('/health', (_req, res) => res.json({ ok: true }));",
      'export default app;',
      '',
    ].join('\n');
    await fs.writeFile(path.join(dir, 'src/server.js'), initialServer, 'utf8');

    const [res] = await runAgentTools({
      sourceDir: dir,
      allowWrite: true,
      actions: [{
        tool: 'search_replace',
        path: 'src/server.js',
        search: "app.get('/health', (_req, res) => res.json({ ok: true }));",
        replace: [
          'function validatePayload(body) {',
          '  return Boolean(body && body.title);',
          '}',
          "app.get('/health', (_req, res) => res.json({ ok: true }));",
        ].join('\n'),
      }],
    });

    assert.equal(res.ok, false, `Expected AST/symbol guard to block duplicate declaration validatePayload, but got ok=${res.ok}`);
    const afterDisk = await fs.readFile(path.join(dir, 'src/server.js'), 'utf8');
    assert.equal(afterDisk, initialServer, 'Rejected edit should not mutate src/server.js on disk');
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Scenario A2 REPRO: sandbox batch_write_files & applyEdits reject broken import conflict / duplicate const', async () => {
  const dir = await makeTempDir('repro-a2-');
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/a.js'), 'export const x = 1;\n', 'utf8');
    const sbRes = await runSandboxTool({
      tool: 'batch_write_files',
      overwrite: true,
      files: [{
        path: 'src/a.js',
        content: [
          "import { helper } from './does-not-exist.js';",
          "import { helper } from './other.js';",
          'export const val = helper();',
        ].join('\n'),
      }],
    }, { sourceDir: dir, allowWrite: true });
    assert.equal(sbRes.ok, false, `Expected batch_write_files to reject duplicate import / missing relative module, got ok=${sbRes.ok}`);

    const editRes = await applyEdits({
      sourceDir: dir,
      edits: [{
        path: 'src/a.js',
        search: 'export const x = 1;',
        replace: 'const x = 1;\nconst x = 2;\nexport { x };',
      }],
    });
    assert.equal(editRes.ok, false, `Expected applyEdits to reject duplicate declaration, got ok=${editRes.ok}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Scenario B REPRO: runInTaskSandbox must NOT promote syntax-broken JS even when result.ok !== false on existing project', async () => {
  const projRoot = await makeTempDir('repro-b-');
  try {
    const srcRoot = path.join(projRoot, 'source');
    await fs.mkdir(path.join(srcRoot, 'src'), { recursive: true });
    await fs.writeFile(path.join(srcRoot, 'src/server.js'), 'export const ok = 1;\n', 'utf8');
    await fs.writeFile(path.join(srcRoot, 'src/notes.js'), 'export const notes = [];\n', 'utf8');

    const res = await runInTaskSandbox({
      projectRoot: projRoot,
      sourceRoot: srcRoot,
      jobId: 'repro-b-job',
      run: async ({ sourcePath }) => {
        await fs.writeFile(path.join(sourcePath, 'src/notes.js'), 'export const notes = ["ok"];\n', 'utf8');
        await fs.writeFile(path.join(sourcePath, 'src/server.js'), 'export function broken( {\n', 'utf8');
        return { ok: true, status: 'done', files: ['src/notes.js', 'src/server.js'] };
      },
    });

    const liveServer = await fs.readFile(path.join(srcRoot, 'src/server.js'), 'utf8');
    assert.equal(liveServer, 'export const ok = 1;\n', 'Broken syntax file was promoted into live sourceRoot!');
    assert.equal(res.workspaceSandbox.promoted, true, 'Expected valid partial diff src/notes.js to promote safely');
    assert.equal(res.workspaceSandbox.productAccepted, false, 'Partial promote with invalid syntax file must NOT mark productAccepted');
  } finally {
    await fs.rm(projRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('Scenario C REPRO: invalid=0 + parityWarnings=1 classifies warning explicitly as NON_BLOCKING_WARNING and promotes valid diff safely without marking PRODUCT_ACCEPTED', async () => {
  const projRoot = await makeTempDir('repro-c-');
  try {
    const srcRoot = path.join(projRoot, 'source');
    await fs.mkdir(path.join(srcRoot, 'public'), { recursive: true });
    await fs.writeFile(path.join(srcRoot, 'public/index.html'), '<div id="mainApp"></div>\n', 'utf8');
    await fs.writeFile(path.join(srcRoot, 'public/app.js'), 'const el = document.getElementById("mainApp");\n', 'utf8');

    const res = await runInTaskSandbox({
      projectRoot: projRoot,
      sourceRoot: srcRoot,
      jobId: 'repro-c-job',
      run: async ({ sourcePath }) => {
        await fs.writeFile(
          path.join(sourcePath, 'public/app.js'),
          [
            'const el = document.getElementById("mainApp");',
            'const w = document.getElementById("missingOne");',
            'const x = document.getElementById("missingTwo");',
            'const y = document.getElementById("missingThree");',
          ].join('\n'),
          'utf8',
        );
        return {
          ok: false,
          status: 'partial',
          partialPromoteEligible: true,
          runtime: { status: 'not_tested' },
        };
      },
    });

    assert.equal(res.workspaceSandbox.promoted, true);
    assert.equal(res.workspaceSandbox.productAccepted, false);
    assert.ok(Array.isArray(res.workspaceSandbox.domParityWarnings) && res.workspaceSandbox.domParityWarnings.length > 0, 'Expected domParityWarnings on non-conflict partial promote too');
    assert.ok(res.workspaceSandbox.gateVerdict, 'Expected explicit Promote Gate verdict classification');
  } finally {
    await fs.rm(projRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('Scenario D REPRO: Repair guard remembers failed patch fingerprints and prevents repeating identical failing patches', () => {
  const seenErrors = new Set();
  const seenPatches = new Set();
  const sampleError = 'SyntaxError: Identifier validatePayload has already been declared';
  const samePatch = 'diff --git a/src/server.js\n+function validatePayload() {}';

  const first = assessRepairEligibility({
    errorText: sampleError,
    seenFingerprints: seenErrors,
    seenPatchFingerprints: seenPatches,
    patchContent: samePatch,
    attempt: 0,
    maxAttempts: 3,
  });
  assert.equal(first.allowAi, true);
  assert.ok(typeof first.patchFingerprint === 'string' && first.patchFingerprint.length > 0, 'Expected patchFingerprint in repair guard');

  seenPatches.add(first.patchFingerprint);
  const repeatSamePatch = assessRepairEligibility({
    errorText: 'TypeError: validatePayload conflict line 42',
    seenFingerprints: seenErrors,
    seenPatchFingerprints: seenPatches,
    patchContent: samePatch,
    attempt: 1,
    maxAttempts: 3,
  });
  assert.equal(repeatSamePatch.allowAi, false, 'Expected repeated identical failed patch to be blocked even if error text shifts');
});

test('Scenario E REPRO: StreamFrameBatcher, logger pipe, /api/ai/stream disconnect, & upstream write EOF retry work safely', async () => {
  // 1) StreamFrameBatcher must absorb EPIPE / write EOF throws from sink without crashing
  let attempts = 0;
  const batcher = new StreamFrameBatcher(() => {
    attempts += 1;
    const err = Object.assign(new Error('write EOF'), { code: 'EPIPE' });
    throw err;
  });
  batcher.push({ type: 'text', delta: 'hello' });
  batcher.close();
  assert.equal(attempts, 1);
  assert.equal(batcher.closed, true);

  // 2) Logger must absorb console pipe EOF cleanly
  const log = createLogger('info');
  log.info('scenario-e-logger-check', { ok: true });

  // 3) Hub + client classify write EOF / EPIPE as transient retryable network error
  assert.equal(classifyProviderError(Object.assign(new Error('write EOF'), { code: 'EPIPE' })).code, 'NETWORK_ERROR');
  assert.equal(classifyError(new Error('write EOF')), 'AI_UNAVAILABLE');

  resetBreakers();
  let upstreamCalls = 0;
  const aiOut = await aiClientCall({
    async complete() {
      upstreamCalls += 1;
      if (upstreamCalls === 1) throw Object.assign(new Error('write EOF'), { code: 'EPIPE' });
      return { text: 'recovered response', provider: 'test', model: 'm1' };
    },
  }, { task: 'USER_CHAT', prompt: 'hi' });
  assert.equal(upstreamCalls, 2);
  assert.equal(aiOut.text, 'recovered response');

  // 4) Real production POST /api/ai/stream route must handle mid-stream client disconnect without uncaught error
  const dir = await makeTempDir('repro-e-srv-');
  const db = openDb(path.join(dir, 'data'));
  const cfg = { port: 0, bind: '127.0.0.1', dataDir: path.join(dir, 'data'), projectsDir: path.join(dir, 'projects'), workspaceDir: dir, logLevel: 'error', limits: { maxProjectSizeMb: 50 }, ai: {}, github: {}, runtime: { mode: 'native-preview', podman: {} }, feedbackHub: {} };
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log, cfg });
  const mockApp = createApp();
  const fakeAi = {
    hub: {
      async *stream() {
        yield { type: 'text', delta: 'chunk-1' };
        await new Promise((r) => setTimeout(r, 40));
        yield { type: 'text', delta: 'chunk-2' };
        yield { type: 'done' };
      },
    },
    stream(opts) { return this.hub.stream(opts); },
  };
  registerRoutes(mockApp, { cfg, db, jobs, projects, snapshots, github: { configured: () => false }, releases: {}, runner: {}, ai: fakeAi, engineering: null, log, panel: null });
  const server = listen(mockApp, { port: 0, bind: '127.0.0.1', publicDir: path.join(dir, 'public'), log, cfg });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/ai/stream',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    req.on('error', () => {});
    req.write(JSON.stringify({ turnId: 'turn-eof-1', prompt: 'hello' }));
    req.end();
    await new Promise((r) => setTimeout(r, 25));
    req.destroy(new Error('write EOF'));
    await new Promise((r) => setTimeout(r, 90));

    // Also verify normal completion works cleanly right after a client EOF
    const res2 = await fetch(`http://127.0.0.1:${port}/api/ai/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId: 'turn-eof-2', prompt: 'hello again' }),
    });
    assert.equal(res2.status, 200);
    const sseText = await res2.text();
    assert.match(sseText, /event: ready/);
    assert.match(sseText, /chunk-2/);
  } finally {
    await new Promise((r) => server.close(r));
    db.close?.();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Scenario F REPRO: JobQueue & /resume / /improve/resume deduplicate double-triggers and preserve drafts & checkpoints', async () => {
  const dbDir = await makeTempDir('repro-f-db-');
  const db = openDb(dbDir);
  try {
    const q = new JobQueue({ db });
    const j1 = q.enqueue({
      projectId: 'proj-resume-1',
      type: 'improve',
      idempotencyKey: 'resume:proj-resume-1:session-1',
      payload: { prompt: 'fix it' },
    });
    const j2 = q.enqueue({
      projectId: 'proj-resume-1',
      type: 'improve',
      idempotencyKey: 'resume:proj-resume-1:session-1',
      payload: { prompt: 'fix it' },
    });
    assert.equal(j2.id, j1.id, 'Duplicate resume enqueue with same idempotencyKey must return the existing job instead of spawning a second job');
    assert.equal(j2.deduplicated, true);

    // Also test HTTP /improve/resume deduplication across repeated requests even after job finishes within dedupe window
    const log = createLogger('error');
    const cfg = { port: 0, bind: '127.0.0.1', dataDir: dbDir, projectsDir: path.join(dbDir, 'projects'), workspaceDir: dbDir, logLevel: 'error', limits: { maxProjectSizeMb: 50, maxRetries: 2 }, ai: {}, github: {}, runtime: { mode: 'native-preview', podman: {} }, feedbackHub: {} };
    const snapshots = new SnapshotStore({ cfg, db, log });
    const projects = new ProjectManager({ cfg, db, log, snapshots });
    const project = await projects.create({ idea: 'Resume test app', name: 'ResumeApp' });
    await projects.saveMetadata(project, 'action-session.json', {
      feedback: 'Keep existing steps',
      checkpointStep: 'verify_routes',
      completedSteps: ['scaffold', 'api'],
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
    let kickedCount = 0;
    q.on('improve', async () => { kickedCount += 1; return { ok: true, status: 'done' }; });

    const mockApp = createApp();
    registerRoutes(mockApp, { cfg, db, jobs: q, projects, snapshots, github: { configured: () => false }, releases: {}, runner: {}, ai: {}, engineering: null, log, panel: null });
    const server = listen(mockApp, { port: 0, bind: '127.0.0.1', publicDir: path.join(dbDir, 'public'), log, cfg });
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/api/projects/${project.id}/improve/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const b1 = await r1.json();
      await new Promise((r) => setTimeout(r, 40));
      const r2 = await fetch(`http://127.0.0.1:${port}/api/projects/${project.id}/improve/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const b2 = await r2.json();
      assert.equal(b1.jobId, b2.jobId, 'Repeated /improve/resume calls must reuse the same jobId');
      assert.equal(b2.deduplicated, true);
      assert.equal(kickedCount, 1, 'Duplicate /improve/resume must NOT re-execute the job handler');
      const savedJob = q.get(b1.jobId);
      assert.deepEqual(savedJob.payload.completedSteps, ['scaffold', 'api']);
      assert.equal(savedJob.payload.checkpointStep, 'verify_routes');

      // Also test POST /api/projects/:id/resume deduplication and non-destructive draft recovery
      const pBuild = await projects.create({ idea: 'Empty draft build app', name: 'DraftResumeApp' });
      const draftTokenDir = path.join(projects.projectDir(pBuild), 'metadata', 'drafts', 'draft-1');
      await fs.mkdir(path.join(draftTokenDir, 'public'), { recursive: true });
      await fs.writeFile(path.join(draftTokenDir, 'public', 'index.html'), '<h1>Draft Saved</h1>\n', 'utf8');
      let continueKicked = 0;
      q.on('continue_build', async () => { continueKicked += 1; return { ok: true, status: 'done' }; });

      const bRes1 = await fetch(`http://127.0.0.1:${port}/api/projects/${pBuild.id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Resume build cleanly' }),
      });
      const bBody1 = await bRes1.json();
      await new Promise((r) => setTimeout(r, 40));
      const bRes2 = await fetch(`http://127.0.0.1:${port}/api/projects/${pBuild.id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Resume build cleanly' }),
      });
      const bBody2 = await bRes2.json();
      assert.equal(bBody1.jobId, bBody2.jobId, 'Repeated /resume calls must reuse the same jobId');
      assert.equal(bBody2.deduplicated, true);
      assert.equal(continueKicked, 1, 'Duplicate /resume must NOT re-execute continue_build');
      assert.equal(bBody1.recoveredFiles, 1);
      const recoveredHtml = await fs.readFile(path.join(projects.sourceDir(pBuild.slug), 'public', 'index.html'), 'utf8');
      assert.match(recoveredHtml, /Draft Saved/);
      const preservedDraft = await fs.readFile(path.join(draftTokenDir, 'public', 'index.html'), 'utf8');
      assert.match(preservedDraft, /Draft Saved/, 'Draft backup must remain preserved after recovery');
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    db.close?.();
    await fs.rm(dbDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Windows path-with-spaces & Node ESM safe check on Linux', async () => {
  const base = await makeTempDir('repro win spaces ');
  try {
    const spacedDir = path.join(base, 'app with spaces');
    await fs.mkdir(path.join(spacedDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(spacedDir, 'src/mod.mjs'), 'export const value = 42;\n', 'utf8');
    const [res] = await runAgentTools({
      sourceDir: spacedDir,
      allowWrite: true,
      actions: [{
        tool: 'search_replace',
        path: 'src/mod.mjs',
        search: 'export const value = 42;',
        replace: 'export const value = 43;',
      }],
    });
    assert.equal(res.ok, true);
    const { stdout } = await execFileAsync(process.execPath, ['-e', `import { pathToFileURL } from 'node:url'; import(pathToFileURL(${JSON.stringify(path.join(spacedDir, 'src/mod.mjs'))}).href).then(m => console.log(m.value))`]);
    assert.equal(stdout.trim(), '43');
    const ps1 = await fs.readFile(path.resolve('start window.ps1'), 'utf8');
    assert.doesNotMatch(ps1, /node_modules\/express/);
    assert.match(ps1, /node_modules\/acorn/);
    assert.match(ps1, /Test-Path -LiteralPath \$composeBase/);
    assert.match(ps1, /UTF8Encoding/);
  } finally {
    await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  }
});
