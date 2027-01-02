import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  isOutsideWorkspacePath,
  isForbiddenWorkspacePath,
  validateWorkspaceWriteAccess,
  validatePatchWithinScope,
} from '../src/panel/scope.js';

test('1. Frontend task fixing backend: public/app.js focus may edit src/server.js and src/routes/items.js', () => {
  const res = validateWorkspaceWriteAccess(
    [{ path: 'public/app.js' }, { path: 'src/server.js' }, { path: 'src/routes/items.js' }],
    { workspaceRoot: '/tmp/proj-a', focusPaths: ['public/*'], forbiddenPaths: ['.env*', '.git/**'] },
  );
  assert.equal(res.ok, true);
  assert.equal(res.allowed, true);
  assert.deepEqual(res.outOfScope, []);
  assert.deepEqual(res.forbiddenHits, []);
  assert.deepEqual(res.outsideWorkspaceHits, []);
  assert.deepEqual(res.outsideFocusPaths, ['src/server.js', 'src/routes/items.js']);
});

test('2. Backend task fixing database and API: src/server.js focus may edit src/db.js and schema/init.sql', () => {
  const res = validatePatchWithinScope(
    [{ path: 'src/server.js' }, { path: 'src/db.js' }, { path: 'schema/init.sql' }],
    ['src/server.js'],
    ['.env*', '.git/**'],
    { workspaceRoot: '/tmp/proj-b' },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.outsideFocusPaths, ['src/db.js', 'schema/init.sql']);
});

test('3. Multi-folder changes across frontend, backend, runtime, and deploy files succeed inside workspace', () => {
  const files = [
    'public/index.html',
    'public/app.js',
    'src/server.js',
    'src/db.js',
    'Dockerfile',
    'solohost/manifest.json',
    '.env.example',
  ];
  const res = validateWorkspaceWriteAccess(files, {
    workspaceRoot: '/tmp/proj-c',
    focusPaths: ['public/index.html'],
    forbiddenPaths: ['.env*', '.git/**'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.allowedFiles.length, files.length);
  assert.deepEqual(res.forbiddenHits, []);
});

test('4. Updating package.json and tests from a narrow backend task focus is permitted', () => {
  const res = validateWorkspaceWriteAccess(
    [{ path: 'src/server.js' }, { path: 'package.json' }, { path: 'tests/api.test.js' }],
    { workspaceRoot: '/tmp/proj-d', focusPaths: ['src/server.js'], forbiddenPaths: ['.env*'] },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.outsideFocusPaths, ['package.json', 'tests/api.test.js']);
});

test('5. Blocking access outside workspace: traversal, external absolute paths, and file:// URIs require approval', () => {
  assert.equal(isOutsideWorkspacePath('../etc/passwd', '/tmp/proj-e'), true);
  assert.equal(isOutsideWorkspacePath('/etc/hosts', '/tmp/proj-e'), true);
  assert.equal(isOutsideWorkspacePath('file:///etc/passwd', '/tmp/proj-e'), true);
  assert.equal(isOutsideWorkspacePath('/tmp/proj-e/src/server.js', '/tmp/proj-e'), false);

  const res = validateWorkspaceWriteAccess(
    [
      { path: 'src/server.js' },
      { path: '../other-project/secret.js' },
      { path: '/etc/passwd' },
    ],
    { workspaceRoot: '/tmp/proj-e', focusPaths: ['src/server.js'] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.requiresApproval, true);
  assert.equal(res.errorCode, 'OUTSIDE_WORKSPACE_APPROVAL_REQUIRED');
  assert.deepEqual(res.outsideWorkspaceHits, ['../other-project/secret.js', '/etc/passwd']);
});

test('6. Blocking access to secrets, .git, .ssh, keys, credentials, and node_modules', () => {
  const dangerous = [
    '.env',
    '.env.local',
    '.env.production',
    '.git/config',
    '.ssh/id_rsa',
    'certs/private.key',
    'certs/server.pem',
    'config/secrets.json',
    'config/credentials.yaml',
    'node_modules/evil/index.js',
  ];
  for (const p of dangerous) {
    assert.equal(isForbiddenWorkspacePath(p, ['.env*']), true, `Expected ${p} to be forbidden`);
  }
  const res = validateWorkspaceWriteAccess(
    [{ path: 'src/server.js' }, ...dangerous.map((p) => ({ path: p }))],
    { workspaceRoot: '/tmp/proj-f', focusPaths: ['src/server.js'], forbiddenPaths: ['.env*'] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'FORBIDDEN_SCOPE');
  assert.equal(res.forbiddenHits.length, dangerous.length);
});

test('7. Replan within workspace does not require plan_reapproval_required & pipeline has no strict ALLOWED_SCOPE_VIOLATION block', async (t) => {
  const pipelineSrc = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  assert.equal(/SCOPE CONSTRAINT \(STRICT\)/.test(pipelineSrc), false);
  assert.equal(/errors:\s*\[\{\s*code:\s*'ALLOWED_SCOPE_VIOLATION'/.test(pipelineSrc), false);
  assert.match(pipelineSrc, /validateWorkspaceWriteAccess/);

  const dispatcherSrc = await fs.readFile(path.resolve('src/panel/dispatcher.js'), 'utf8');
  assert.match(dispatcherSrc, /isForbiddenWorkspacePath/);
  assert.match(dispatcherSrc, /isOutsideWorkspacePath/);

  let PanelDispatcher;
  try {
    ({ PanelDispatcher } = await import('../src/panel/dispatcher.js'));
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && /acorn/.test(String(err?.message || ''))) {
      t.skip('Skipping PanelDispatcher runtime check because node_modules (acorn) is not installed in sandbox');
      return;
    }
    throw err;
  }
  assert.ok(PanelDispatcher);
});
