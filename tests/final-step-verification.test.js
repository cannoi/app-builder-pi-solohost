import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { getVerifyProfile } from '../src/jobs/verify-mode.js';
import { planVerificationScope } from '../src/qa/orchestrator.js';
import { runInitQualityLoop } from '../src/templates/init-loop.js';

test('getVerifyProfile defers heavy runtime/unit/browser checks when deferFinalVerify=true on coding steps', () => {
  const deferred = getVerifyProfile({
    specKind: 'code',
    builderMode: 'improve',
    filesChanged: ['src/server.js', 'public/app.js'],
    isFinalVerify: false,
    deferFinalVerify: true,
    goal: 'Build backend routes and UI controls',
  });

  assert.equal(deferred.mode, 'deferred_final');
  assert.equal(deferred.deferredToFinalStep, true);
  assert.equal(deferred.runApiRoundTrip, false);
  assert.equal(deferred.runRestartPersistence, false);
  assert.equal(deferred.runSecurity, false);
  assert.equal(deferred.runFullTestSuite, false);
  assert.equal(deferred.runIntentFunctionalTest, false);
  assert.equal(deferred.viewportMode, 'none');

  const finalVerify = getVerifyProfile({
    specKind: 'verify',
    builderMode: 'verify',
    filesChanged: ['src/server.js', 'public/app.js'],
    isFinalVerify: true,
    deferFinalVerify: true,
    goal: 'Run final verification',
  });

  assert.equal(finalVerify.mode, 'full_verify');
  assert.equal(finalVerify.deferredToFinalStep, false);
  assert.equal(finalVerify.runApiRoundTrip, true);
  assert.equal(finalVerify.runFullTestSuite, true);
  assert.equal(finalVerify.runSecurity, true);
  assert.equal(finalVerify.viewportMode, 'matrix_3');
});

test('planVerificationScope runs static checks only during deferred coding steps and full QA on final_mission', () => {
  const deferredScope = planVerificationScope({
    changedFiles: ['src/server.js'],
    trigger: 'task',
    deferFinalVerify: true,
    feedback: 'Add API endpoint',
  });

  assert.equal(deferredScope.mode, 'deferred_final');
  assert.equal(deferredScope.deferredToFinalStep, true);
  assert.equal(deferredScope.runStatic, true);
  assert.equal(deferredScope.runUnit, false);
  assert.equal(deferredScope.runSecurity, false);
  assert.equal(deferredScope.runBrowser, false);
  assert.equal(deferredScope.runBackendQa, false);
  assert.equal(deferredScope.runApiRoundTrip, false);
  assert.equal(deferredScope.runIntentFunctionalTest, false);

  const finalScope = planVerificationScope({
    changedFiles: ['src/server.js', 'public/app.js'],
    trigger: 'final_mission',
    deferFinalVerify: true,
    feedback: 'Final mission check',
  });

  assert.notEqual(finalScope.mode, 'deferred_final');
  assert.equal(finalScope.deferredToFinalStep, false);
  assert.equal(finalScope.runStatic, true);
  assert.equal(finalScope.runUnit, true);
  assert.equal(finalScope.runSecurity, true);
  assert.equal(finalScope.runBrowser, true);
});

test('runInitQualityLoop with deferFinalVerify=true skips per-round testAndMaybeFix and passes deferFinalVerify to improveProject', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'init-loop-defer-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'sample', version: '1.0.0' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'Dockerfile'), 'FROM node:22-alpine\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'config_options.yml'), 'name: Sample\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), 'export const health = "/health";\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'public', 'index.html'), '<!doctype html><html><body>Hello</body></html>\n', 'utf8');

    const project = { id: 'p-defer-test', slug: 'sample', name: 'Sample', idea: 'Test app' };
    const projects = {
      sourceDir: () => tmpDir,
      get: () => project,
    };

    const improveCalls = [];
    let testCalls = 0;

    await runInitQualityLoop({
      project,
      projects,
      idea: 'Build a clean app',
      templateId: 'hello-ai-app',
      emit: () => {},
      hasAi: true,
      maxRounds: 1,
      deferFinalVerify: true,
      improveProject: async (_proj, _prompt, _emit, opts) => {
        improveCalls.push(opts);
        return { files: ['public/index.html'], outcome: 'partial' };
      },
      testAndMaybeFix: async () => {
        testCalls += 1;
        return { ok: true };
      },
    });

    assert.equal(improveCalls.length, 1);
    assert.equal(improveCalls[0].deferFinalVerify, true);
    assert.equal(improveCalls[0].skipIndependentQa, true);
    assert.equal(testCalls, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
