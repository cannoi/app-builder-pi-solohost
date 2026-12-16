import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { packZip } from '../src/utils/zip.js';
import { importZipBuffer, normalizeRootDockerfile, detectStack } from '../src/projects/importer.js';
import { validateProjectForPublish } from '../src/github/manager.js';
import { validateReleaseProject } from '../src/github/git-publisher.js';
import { prepareReleaseContract } from '../src/release/preflight.js';
import { dockerfileForProject } from '../src/docker/runner.js';
import { detectRuntimeProfile } from '../src/runtime/runtime-orchestrator.js';
import { snapshotTree, stripSnapshotText, diffTrees, formatDiffBrief } from '../src/projects/import-diff.js';
import { inventoryFields } from '../src/release/solohost-fields.js';
import { resolveFieldPolicy } from '../src/release/field-gate.js';
import { stripOmittedEnvLinesFromCompose } from '../src/release/solohost.js';
import { normalizeFinding, collectNormalizedFindings } from '../src/diagnose/findings.js';
import { assessRepairEligibility } from '../src/jobs/repair-guard.js';
import { runPlaywrightE2E } from '../src/testing/playwright.js';
import { createTaskContext, runWithTaskContext, saveTaskCheckpoint, loadTaskCheckpoint, updateTaskProgress } from '../src/agent/task-context.js';

async function tmpDir(prefix = 'v112-fix-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

// ---------------- Bug 1: ZIP import flattening & Dockerfile normalization ----------------
test('Bug 1: ZIP with __MACOSX junk, wrapper dir, and lowercase dockerfile flattens and validates cleanly', async () => {
  const work = await tmpDir('zip-src-');
  const zipPath = path.join(work, 'app.zip');
  const dest = await tmpDir('zip-dest-');
  try {
    const entries = [
      { name: 'my-app/package.json', data: Buffer.from('{"name":"demo","version":"1.0.0","scripts":{"start":"node server.js"}}') },
      { name: 'my-app/server.js', data: Buffer.from('console.log("ok");\n') },
      { name: 'my-app/dockerfile', data: Buffer.from('FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node","server.js"]\n') },
      { name: 'my-app/docker-compose.yml', data: Buffer.from('services:\n  app:\n    image: ghcr.io/demo/app:1\n') },
      { name: '__MACOSX/my-app/._dockerfile', data: Buffer.from('apple-junk') },
      { name: 'my-app/Thumbs.db', data: Buffer.from('win-junk') },
    ];
    const buf = await packZip(entries);
    await fs.writeFile(zipPath, buf);
    const stack = await importZipBuffer(buf, dest, { replace: true });
    assert.equal(stack.docker, true);

    await fs.access(path.join(dest, 'Dockerfile'));
    await fs.access(path.join(dest, 'server.js'));

    const pubCheck = await validateProjectForPublish(dest);
    assert.equal(pubCheck.ok, true, pubCheck.errors?.join('; '));

    const relCheck = await validateReleaseProject(dest, { context: 'source', upgradeOrigin: true });
    assert.equal(relCheck.ok, true, relCheck.errors?.join('; '));
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
  }
});

test('Bug 1: normalizeRootDockerfile promotes nested compose build.dockerfile and preflight prepares stack', async () => {
  const dir = await tmpDir('norm-df-');
  try {
    await fs.mkdir(path.join(dir, 'deploy'), { recursive: true });
    await fs.writeFile(path.join(dir, 'deploy/Dockerfile.prod'), 'FROM python:3.12-slim\nCMD ["python3","app.py"]\n');
    await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    build:\n      context: .\n      dockerfile: deploy/Dockerfile.prod\n');
    await fs.writeFile(path.join(dir, 'app.py'), 'print("ok")\n');
    const promoted = await normalizeRootDockerfile(dir);
    assert.equal(promoted.ok, true);
    await fs.access(path.join(dir, 'Dockerfile'));
    const stack = await detectStack(dir);
    assert.equal(stack.language, 'python');
    const pre = await prepareReleaseContract({ sourceDir: dir, owner: 'demo', repo: 'py-app', version: '1.0.0' });
    assert.equal(pre.ok, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------- Bug 2: Preview classification for Docker-equipped runnable apps ----------------
test('Bug 2: detectRuntimeProfile classifies Vite/Node/Static+Dockerfile apps as previewable, not container-app', async () => {
  const viteDir = await tmpDir('rt-vite-');
  const staticDir = await tmpDir('rt-static-');
  const nodeDir = await tmpDir('rt-node-');
  try {
    await fs.writeFile(path.join(viteDir, 'package.json'), JSON.stringify({ name: 'v', devDependencies: { vite: '^5.0.0' }, scripts: { dev: 'vite', build: 'vite build' } }));
    await fs.writeFile(path.join(viteDir, 'Dockerfile'), 'FROM node:22-alpine\n');
    await fs.writeFile(path.join(viteDir, 'index.html'), '<h1>Vite</h1>');
    const pVite = await detectRuntimeProfile(viteDir);
    assert.equal(pVite.runtime_id, 'vite-frontend');

    await fs.writeFile(path.join(staticDir, 'index.html'), '<h1>Static</h1>');
    await fs.writeFile(path.join(staticDir, 'Dockerfile'), 'FROM node:24-alpine\n');
    const pStatic = await detectRuntimeProfile(staticDir);
    assert.equal(pStatic.runtime_id, 'static-web');

    await fs.writeFile(path.join(nodeDir, 'package.json'), JSON.stringify({ name: 'n', dependencies: { express: '^4.0.0' }, scripts: { start: 'node server.js' } }));
    await fs.writeFile(path.join(nodeDir, 'server.js'), 'console.log(1);');
    await fs.writeFile(path.join(nodeDir, 'Dockerfile'), 'FROM node:24-alpine\n');
    const pNode = await detectRuntimeProfile(nodeDir);
    assert.equal(pNode.runtime_id, 'nodejs');
  } finally {
    await fs.rm(viteDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(staticDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(nodeDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------- Bug 3: Multi-stack production Dockerfiles ----------------
test('Bug 3: dockerfileForProject generates multi-stack Dockerfiles with label & healthcheck', async () => {
  const viteDir = await tmpDir('df-vite-');
  const nativeDir = await tmpDir('df-native-');
  const pyDir = await tmpDir('df-py-');
  const htmlDir = await tmpDir('df-html-');
  try {
    await fs.writeFile(path.join(viteDir, 'package.json'), JSON.stringify({ name: 'v', devDependencies: { vite: '^5.0.0' }, scripts: { build: 'vite build' } }));
    const dfVite = await dockerfileForProject({ sourceDir: viteDir });
    assert.match(dfVite, /FROM node:24-alpine AS builder/);
    assert.match(dfVite, /npm run build/);
    assert.match(dfVite, /LABEL org\.opencontainers\.image\.source="https:\/\/github\.com\/cannoi\/app-builder-pi-solohost"/);
    assert.match(dfVite, /HEALTHCHECK/);

    await fs.writeFile(path.join(nativeDir, 'package.json'), JSON.stringify({ name: 'db', dependencies: { 'better-sqlite3': '^9.0.0', express: '^4.0.0' }, scripts: { start: 'node server.js' } }));
    await fs.writeFile(path.join(nativeDir, 'server.js'), 'console.log(1);');
    const dfNative = await dockerfileForProject({ sourceDir: nativeDir });
    assert.match(dfNative, /python3 make g\+\+/);
    assert.match(dfNative, /npm ci --omit=dev \|\| npm install --omit=dev/);

    await fs.writeFile(path.join(pyDir, 'requirements.txt'), 'fastapi\nuvicorn\n');
    await fs.writeFile(path.join(pyDir, 'main.py'), 'app = object()\n');
    const dfPy = await dockerfileForProject({ sourceDir: pyDir });
    assert.match(dfPy, /FROM python:3\.12-slim/);
    assert.match(dfPy, /pip install --no-cache-dir -r requirements\.txt/);

    await fs.writeFile(path.join(htmlDir, 'index.html'), '<h1>Hi</h1>');
    const dfHtml = await dockerfileForProject({ sourceDir: htmlDir });
    assert.match(dfHtml, /\/health/);
    const b64 = dfHtml.match(/Buffer\.from\('([^']+)','base64'\)/)?.[1] || '';
    const decodedServer = Buffer.from(b64, 'base64').toString('utf8');
    assert.match(decodedServer, /index\.html/);
  } finally {
    await fs.rm(viteDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(nativeDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(pyDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(htmlDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------- Bug 4: Complete, snippet-rich ZIP import diff ----------------
test('Bug 4: snapshotTree withText captures snippets and formatDiffBrief({ full: true }) lists all files without truncation', async () => {
  const beforeDir = await tmpDir('diff-b-');
  const afterDir = await tmpDir('diff-a-');
  try {
    await fs.writeFile(path.join(beforeDir, 'keep.txt'), 'same\n');
    await fs.writeFile(path.join(beforeDir, 'old.js'), 'const a = 1;\n');
    await fs.writeFile(path.join(beforeDir, 'edit.js'), 'line1\noldLine\nline3\n');

    await fs.writeFile(path.join(afterDir, 'keep.txt'), 'same\n');
    await fs.writeFile(path.join(afterDir, 'edit.js'), 'line1\nnewLine\nline3\n');
    await fs.writeFile(path.join(afterDir, 'Thumbs.db'), 'junk');
    for (let i = 0; i < 12; i += 1) {
      await fs.writeFile(path.join(afterDir, `extra-${i}.js`), `export const x${i} = ${i};\n`);
    }

    const beforeSnap = await snapshotTree(beforeDir, { withText: true });
    const afterSnap = await snapshotTree(afterDir, { withText: true });
    assert.equal(stripSnapshotText(beforeSnap).entries['edit.js'].text, undefined);
    assert.equal(afterSnap.entries['Thumbs.db'], undefined);

    const diff = diffTrees(beforeSnap, afterSnap);
    assert.deepEqual(diff.removed.map((x) => x.path), ['old.js']);
    assert.equal(diff.modified.length, 1);
    assert.equal(diff.modified[0].path, 'edit.js');
    assert.match(String(diff.modified[0].snippet || ''), /\+ newLine/);
    assert.equal(diff.added.length, 12);

    const fullText = formatDiffBrief(diff, { locale: 'vi', full: true });
    assert.match(fullText, /extra-11\.js/);
    assert.match(fullText, /old\.js/);
  } finally {
    await fs.rm(beforeDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(afterDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------- Bug 5: SoloHost field explanations, interactive gate, and quoted omit stripping ----------------
test('Bug 5: inventoryFields attaches bilingual explanations and stripOmittedEnvLinesFromCompose strips quoted vars', async () => {
  const fields = inventoryFields(['APP_PASSWORD', 'API_TOKEN', 'ENABLE_SYNC'], {
    defaults: { ENABLE_SYNC: 'false' },
  });
  const pw = fields.find((f) => f.name === 'APP_PASSWORD');
  assert.ok(pw.what.en && pw.what.vi);
  assert.ok(pw.expectedValue.en && pw.expectedValue.vi);
  assert.ok(pw.example);

  const dir = await tmpDir('gate-ui-');
  try {
    await fs.mkdir(path.join(dir, 'metadata'), { recursive: true });
    const headless = await resolveFieldPolicy({ projectDir: dir, payload: {}, upgradeOrigin: true });
    assert.equal(headless.needsChoice, false);
    const uiGate = await resolveFieldPolicy({ projectDir: dir, payload: { interactiveFields: true }, upgradeOrigin: true });
    assert.equal(uiGate.needsChoice, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const compose = [
    'services:',
    '  app:',
    '    environment:',
    '      - APP_PASSWORD=${APP_PASSWORD:-changeme}',
    '      - OPTIONAL_FLAG="${OPTIONAL_FLAG:-off}"',
    '      OPTIONAL_OTHER: "${OPTIONAL_OTHER:-1}"',
    '      - PORT=8080',
  ].join('\n');
  const stripped = stripOmittedEnvLinesFromCompose(compose, new Set(['OPTIONAL_FLAG', 'OPTIONAL_OTHER']));
  assert.doesNotMatch(stripped, /OPTIONAL_FLAG/);
  assert.doesNotMatch(stripped, /OPTIONAL_OTHER/);
  assert.match(stripped, /APP_PASSWORD/);
});

// ---------------- Audit Phases 2-5 ----------------
test('Phase 2: collectNormalizedFindings produces canonical structured findings across stages', () => {
  const f = normalizeFinding({ stage: 'run', cls: 'CODE_RUNTIME', code: 'CRASH', file: 'server.js', line: '12', message: 'boom' });
  assert.equal(f.line, 12);
  assert.equal(f.severity, 'error');
  const list = collectNormalizedFindings({
    stage: 'test',
    staticResult: { status: 'failed', checks: [{ ok: false, name: 'Dockerfile', detail: 'missing', category: 'CONFIG' }] },
    nodeResult: { status: 'failed', failedLocations: [{ file: 'tests/a.test.js', line: 7, title: 'adds', message: 'AssertionError: 1 !== 2' }] },
  });
  assert.equal(list.length, 2);
  assert.ok(list.some((x) => x.code === 'TEST_FAIL' && x.file === 'tests/a.test.js' && x.line === 7));
});

test('Phase 3: repair-guard blocks ENV_*, auth/quota, and duplicate failure fingerprints', () => {
  const envCheck = assessRepairEligibility({ errorText: 'Error: EACCES: permission denied, open /data/db.sqlite' });
  assert.equal(envCheck.allowAi, false);
  assert.equal(envCheck.isEnvFailure, true);

  const authCheck = assessRepairEligibility({ errorText: 'broken', err: Object.assign(new Error('401 unauthorized'), { code: 'AI_AUTH' }) });
  assert.equal(authCheck.allowAi, false);
  assert.equal(authCheck.isProviderError, true);

  const seen = new Set();
  const first = assessRepairEligibility({ errorText: 'TypeError: Cannot read properties of undefined', seenFingerprints: seen, attempt: 0, maxAttempts: 2 });
  assert.equal(first.allowAi, true);
  seen.add(first.fingerprint);
  const second = assessRepairEligibility({ errorText: 'TypeError: Cannot read properties of undefined', seenFingerprints: seen, attempt: 1, maxAttempts: 2 });
  assert.equal(second.allowAi, false);
  assert.equal(second.duplicate, true);
});

test('Phase 4: runPlaywrightE2E validates API JSON bodies and flags malformed JSON', async () => {
  const handlers = {};
  const fakePage = {
    on: (ev, fn) => { handlers[ev] = fn; },
    setViewportSize: async () => {},
    goto: async () => {
      handlers.response?.({
        status: () => 200,
        url: () => 'http://localhost:3000/api/items',
        request: () => ({ method: () => 'GET', resourceType: () => 'fetch' }),
        headers: () => ({ 'content-type': 'application/json' }),
        text: async () => '{not-valid-json',
      });
    },
    waitForTimeout: async () => {},
    title: async () => 'Broken API JSON',
    evaluate: async () => ({ bodyTextLen: 20, bodyTextSample: 'ok', htmlLen: 20, htmlHash: 1, buttonCount: 1, inputCount: 0, canvasCount: 0, interactiveCount: 1 }),
    url: () => 'http://localhost:3000/',
    close: async () => {},
  };
  const browser = { newPage: async () => fakePage, close: async () => {} };
  const res = await runPlaywrightE2E({ uiUrl: 'http://localhost:3000/', browserFactory: async () => browser, skipInternetProbe: true });
  assert.equal(res.status, 'failed');
  assert.match(res.error || '', /Invalid JSON/i);
  assert.equal(res.evidence.apiInteractions.invalidJsonCount, 1);
});

test('Phase 5: task-context checkpoints persist and reload across run/upgrade stages', async () => {
  const meta = new Map();
  const projects = {
    saveMetadata: async (p, file, data) => meta.set(`${p.id}:${file}`, data),
    readMetadata: async (p, file, fallback = null) => meta.get(`${p.id}:${file}`) ?? fallback,
  };
  const project = { id: 'proj-1', slug: 'proj-1' };
  const ctx = createTaskContext({ taskType: 'UPGRADE', originalRequest: 'add export', projectId: project.id, projectSlug: project.slug });
  await runWithTaskContext(ctx, async () => {
    updateTaskProgress({ technicalDecisions: ['preserve sqlite schema'], modifiedFiles: ['server.js'] });
    await saveTaskCheckpoint(projects, project, ctx);
  });
  const loaded = await loadTaskCheckpoint(projects, project);
  assert.equal(loaded.taskType, 'UPGRADE');
  assert.ok(loaded.technicalDecisions.includes('preserve sqlite schema'));
  assert.ok(loaded.modifiedFiles.includes('server.js'));
});
