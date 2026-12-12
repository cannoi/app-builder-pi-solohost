import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RemoteSandboxWorker, shouldFallbackToLocalSandbox } from '../src/runtime/remote-sandbox-worker.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-worker-'));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'app.js'), 'old');
  await fs.mkdir(path.join(root, 'data'));
  await fs.writeFile(path.join(root, 'data', 'seed.json'), '{\"seed\":true}');
  await fs.writeFile(path.join(root, 'data', 'local.db'), 'private-db-bytes');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=do-not-send');
  await fs.writeFile(path.join(root, '.npmrc'), '//registry.example/:_authToken=do-not-send');
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'node_modules', 'hidden.js'), 'do-not-send');
  return root;
}

test('remote worker sends only staged product source and applies explicit patch', async () => {
  const root = await fixture();
  let request;
  const worker = new RemoteSandboxWorker({
    url: 'https://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789',
    fetchImpl: async (url, options) => {
      request = { url: String(url), options, body: JSON.parse(options.body) };
      return { ok: true, status: 200, json: async () => ({
        protocol: 'pi-solohost-sandbox-worker/v1', status: 'completed', workerId: 'w-1',
        result: { ok: true, status: 'passed', tests: { passed: 2 } },
        patch: [{ path: 'src/app.js', contentBase64: Buffer.from('new').toString('base64') }], deletedPaths: [],
        evidence: { build: 'passed' },
      }) };
    },
  });
  try {
    const result = await worker.execute({ sourcePath: root, projectSlug: 'demo', timeout: 30, envOverrides: { SHOP_NAME: 'Tea House', GEMINI_API_KEY: 'do-not-send', DATABASE_URL: 'postgres://secret', PORT: '9999' } });
    assert.equal(result.ok, true);
    assert.equal(result.workerExecution.mode, 'remote-ephemeral');
    assert.equal(await fs.readFile(path.join(root, 'src', 'app.js'), 'utf8'), 'new');
    const sentPaths = request.body.files.map((f) => f.path);
    assert.deepEqual(sentPaths, ['data/seed.json', 'src/app.js']);
    assert.equal(sentPaths.includes('data/local.db'), false);
    assert.equal(JSON.stringify(request.body).includes('do-not-send'), false);
    assert.equal(request.options.headers.authorization, 'Bearer test-token-that-is-long-enough-for-authentication-123456789');
    assert.equal(request.body.protocol, 'pi-solohost-sandbox-worker/v1');
    assert.deepEqual(request.body.env, { SHOP_NAME: 'Tea House' });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('remote worker rejects insecure non-loopback URLs', async () => {
  const root = await fixture();
  const worker = new RemoteSandboxWorker({ url: 'http://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789', fetchImpl: async () => { throw new Error('must not fetch'); } });
  try {
    const result = await worker.execute({ sourcePath: root, projectSlug: 'demo' });
    assert.equal(result.ok, false);
    assert.match(result.error, /REMOTE_WORKER_TLS_REQUIRED/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('remote worker rejects unsafe patch paths without modifying source', async () => {
  const root = await fixture();
  const worker = new RemoteSandboxWorker({ url: 'https://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789', fetchImpl: async () => ({
    ok: true, status: 200, json: async () => ({ protocol: 'pi-solohost-sandbox-worker/v1', status: 'completed', result: { ok: true }, evidence: { build: 'passed' }, patch: [{ path: '../server.js', contentBase64: Buffer.from('bad').toString('base64') }], deletedPaths: [] }),
  }) });
  try {
    const result = await worker.execute({ sourcePath: root, projectSlug: 'demo' });
    assert.equal(result.ok, false);
    assert.match(result.error, /unsafe, duplicate, or malformed patch/);
    assert.equal(await fs.readFile(path.join(root, 'src', 'app.js'), 'utf8'), 'old');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('remote worker timeout is reported as a failed verification', async () => {
  const root = await fixture();
  const worker = new RemoteSandboxWorker({ url: 'https://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789', timeoutMs: 1000, fetchImpl: async (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))) ) });
  try {
    const result = await worker.execute({ sourcePath: root, projectSlug: 'demo', timeout: 10 });
    assert.equal(result.ok, false);
    assert.match(result.error, /REMOTE_WORKER_TIMEOUT/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('remote worker refuses success without structured verification evidence', async () => {
  const root = await fixture();
  const worker = new RemoteSandboxWorker({ url: 'https://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789', fetchImpl: async () => ({
    ok: true, status: 200, json: async () => ({ protocol: 'pi-solohost-sandbox-worker/v1', status: 'completed', result: { ok: true }, patch: [{ path: 'src/app.js', contentBase64: Buffer.from('unverified').toString('base64') }], deletedPaths: [] }),
  }) });
  try {
    const result = await worker.execute({ sourcePath: root, projectSlug: 'demo' });
    assert.equal(result.ok, false);
    assert.match(result.error, /REMOTE_WORKER_UNVERIFIED/);
    assert.equal(await fs.readFile(path.join(root, 'src', 'app.js'), 'utf8'), 'old');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});


test('remote worker reads an auto-generated token file and permits private Compose HTTP only', async () => {
  const root = await fixture();
  const tokenFile = path.join(root, 'worker-token');
  await fs.writeFile(tokenFile, 'auto-generated-worker-token-12345678901234567890');
  let fetched = false;
  const worker = new RemoteSandboxWorker({
    url: 'http://sandbox-egress:3128/worker', tokenFile,
    fetchImpl: async (_url, options) => {
      fetched = true;
      assert.match(options.headers.authorization, /^Bearer auto-generated-worker-token-/);
      return { ok: true, status: 200, json: async () => ({ protocol: 'pi-solohost-sandbox-worker/v1', status: 'completed', result: { ok: true, status: 'passed' }, evidence: { health: true }, patch: [], deletedPaths: [] }) };
    },
  });
  try {
    const result = await worker.execute({ sourcePath: root, projectSlug: 'demo' });
    assert.equal(fetched, true);
    assert.equal(result.ok, true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('remote worker waits and retries while the single worker slot is busy', async () => {
  const root = await fixture();
  let calls = 0;
  const worker = new RemoteSandboxWorker({
    url: 'https://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789',
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) return { ok: false, status: 429, body: { cancel: async () => {} } };
      return { ok: true, status: 200, json: async () => ({ protocol: 'pi-solohost-sandbox-worker/v1', status: 'completed', result: { ok: true, status: 'passed' }, evidence: { health: true }, patch: [], deletedPaths: [] }) };
    },
  });
  try {
    const result = await worker.execute({ sourcePath: root, projectSlug: 'queued-demo', timeout: 30 });
    assert.equal(result.ok, true);
    assert.equal(calls, 3);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('auto mode visibly falls back only when the remote worker is unavailable', () => {
  assert.equal(shouldFallbackToLocalSandbox('auto', { ok: false, reasonCode: 'REMOTE_WORKER_UNAVAILABLE' }), true);
  assert.equal(shouldFallbackToLocalSandbox('required', { ok: false, reasonCode: 'REMOTE_WORKER_UNAVAILABLE' }), false);
  assert.equal(shouldFallbackToLocalSandbox('auto', { ok: false, reasonCode: 'REMOTE_WORKER_AUTH_FAILED' }), false);
  assert.equal(shouldFallbackToLocalSandbox('auto', { ok: false, reasonCode: 'REMOTE_WORKER_VERIFICATION_FAILED' }), false);
  assert.equal(shouldFallbackToLocalSandbox('auto', { ok: false, reasonCode: 'REMOTE_WORKER_TIMEOUT' }), false);
});

test('missing auto worker token is classified as unavailable, while invalid source is not', async () => {
  const root = await fixture();
  const missing = new RemoteSandboxWorker({ url: 'http://sandbox-egress:3128/worker', tokenFile: path.join(root, 'not-mounted-token'), timeoutMs: 1000 });
  const missingResult = await missing.execute({ sourcePath: root, projectSlug: 'no-worker', timeout: 10 });
  assert.equal(missingResult.reasonCode, 'REMOTE_WORKER_UNAVAILABLE');
  const network = new RemoteSandboxWorker({ url: 'https://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  const networkResult = await network.execute({ sourcePath: root, projectSlug: 'network-down', timeout: 10 });
  assert.equal(networkResult.reasonCode, 'REMOTE_WORKER_UNAVAILABLE');
  const invalid = new RemoteSandboxWorker({ url: 'https://sandbox.example.test', token: 'test-token-that-is-long-enough-for-authentication-123456789', fetchImpl: async () => { throw new Error('must not be called'); } });
  const invalidResult = await invalid.execute({ sourcePath: path.join(root, 'missing-source'), projectSlug: 'invalid-source', timeout: 10 });
  assert.equal(invalidResult.reasonCode, 'REMOTE_WORKER_FAILED');
  await fs.rm(root, { recursive: true, force: true });
});

test('auto fallback policy distinguishes unavailable worker from authentication and worker errors', async () => {
  const root = await fixture();
  const token = 'test-token-that-is-long-enough-for-authentication-123456789';
  const results = {};
  for (const status of [503, 401, 500]) {
    const worker = new RemoteSandboxWorker({
      url: 'https://sandbox.example.test', token,
      fetchImpl: async () => ({ ok: false, status, statusText: 'test', json: async () => ({ error: 'test error' }) }),
    });
    results[status] = await worker.execute({ sourcePath: root, projectSlug: `http-${status}`, timeout: 10 });
  }
  assert.equal(results[503].reasonCode, 'REMOTE_WORKER_UNAVAILABLE');
  assert.equal(results[401].reasonCode, 'REMOTE_WORKER_AUTH_FAILED');
  assert.equal(results[500].reasonCode, 'REMOTE_WORKER_FAILED');
  await fs.rm(root, { recursive: true, force: true });
});
