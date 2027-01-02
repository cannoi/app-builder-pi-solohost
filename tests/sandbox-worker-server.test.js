import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSandboxWorkerServer } from '../src/runtime/sandbox-worker-server.js';

async function withServer(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-worker-test-'));
  const tokenFile = path.join(root, 'auth', 'worker-token');
  const token = 'test-token-that-is-long-enough-for-authentication-123456789';
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, token, { mode: 0o600 });
  const server = createSandboxWorkerServer({
    tokenFile,
    workspaceRoot: path.join(root, 'jobs'),
    previewFactory: () => ({
      async run({ sourcePath, envOverrides }) {
        assert.equal(envOverrides.SHOP_NAME, 'Tea House');
        assert.equal('GEMINI_API_KEY' in envOverrides, false);
        assert.equal('DATABASE_URL' in envOverrides, false);
        const wrapper = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
        assert.equal(path.basename(wrapper), 'chromium-wrapper.sh');
        assert.match(await fs.readFile(wrapper, 'utf8'), /su-exec 10001:10001/);
        const before = await fs.readFile(path.join(sourcePath, 'index.html'), 'utf8');
        await fs.writeFile(path.join(sourcePath, 'index.html'), `${before}\n<!-- worker verified -->`);
        return {
          status: 'passed', health: true, verificationStatus: 'VERIFIED_HTTP', gateStatus: 'preview_verified',
          runtime: 'test', runtimeProfile: { framework: 'vite', entrypoint: '/tmp/pi-solohost-sandbox-worker/job-private/src/server.js', buildCommand: 'echo API_KEY=should-not-leak' }, durationMs: 12, browser: { status: 'passed', evidence: { browserAvailable: true } },
        };
      },
      async stopAll() {},
    }),
    log: { error() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try { await fn({ url, token, root }); }
  finally { await new Promise((resolve) => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); }
}

test('worker health endpoint exposes only service readiness metadata', async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/health`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.protocol, 'pi-solohost-sandbox-worker/v1');
    assert.equal('token' in body, false);
  });
});

test('worker authenticates, runs ephemeral verification, and returns only source patch', async () => {
  await withServer(async ({ url, token, root }) => {
    const response = await fetch(`${url}/v1/execute`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        protocol: 'pi-solohost-sandbox-worker/v1',
        job: { projectSlug: 'demo', timeoutSec: 30 },
        env: { SHOP_NAME: 'Tea House', GEMINI_API_KEY: 'secret', DATABASE_URL: 'postgres://secret', PORT: '9999' },
        files: [{ path: 'index.html', contentBase64: Buffer.from('<h1>demo</h1>').toString('base64') }],
      }),
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.status, 'completed');
    assert.equal(body.result.ok, true);
    assert.equal(body.patch.length, 1);
    assert.equal(Buffer.from(body.patch[0].contentBase64, 'base64').toString().includes('worker verified'), true);
    assert.equal(body.evidence.health, true);
    assert.equal(body.result.runtimeProfile.entrypoint, 'server.js');
    assert.equal(JSON.stringify(body).includes('/tmp/pi-solohost-sandbox-worker/job-'), false);
    assert.equal(JSON.stringify(body).includes('should-not-leak'), false);
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const authDir = await fs.stat(path.join(root, 'auth'));
      const authFile = await fs.stat(path.join(root, 'auth', 'worker-token'));
      assert.equal(authDir.gid, 1000, 'shared auth directory must be readable by the Builder node group');
      assert.equal(authDir.mode & 0o777, 0o750, 'shared auth directory must not be world-accessible');
      assert.equal(authFile.gid, 1000, 'worker token must belong to the Builder node group');
      assert.equal(authFile.mode & 0o777, 0o640, 'worker token must be group-readable only');
    }
  });
});

test('worker rejects unauthenticated and unsafe source requests', async () => {
  await withServer(async ({ url, token }) => {
    const unauthorized = await fetch(`${url}/v1/execute`, { method: 'POST', body: '{}' });
    assert.equal(unauthorized.status, 401);
    const unsafe = await fetch(`${url}/v1/execute`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 'pi-solohost-sandbox-worker/v1', job: {}, files: [{ path: '../escape', contentBase64: Buffer.from('x').toString('base64') }] }),
    });
    assert.equal(unsafe.status, 400);
  });
});

test('worker aborts an active verification and removes the temporary job workspace when the client disconnects', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-worker-cancel-'));
  const tokenFile = path.join(root, 'auth', 'worker-token');
  const workspaceRoot = path.join(root, 'jobs');
  const token = 'cancel-test-token-that-is-long-enough-1234567890';
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, token);
  let stopped = false;
  const server = createSandboxWorkerServer({
    tokenFile,
    workspaceRoot,
    previewFactory: () => ({
      run: ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'failed', health: false, error: 'cancelled' }), { once: true })),
      async stopAll() { stopped = true; },
    }),
    log: { error() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  try {
    const request = fetch(`${url}/v1/execute`, {
      method: 'POST', signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 'pi-solohost-sandbox-worker/v1', job: { timeoutSec: 30 }, files: [{ path: 'index.html', contentBase64: Buffer.from('<h1>cancel</h1>').toString('base64') }] }),
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    await request.catch(() => {});
    for (let i = 0; i < 30 && !stopped; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(stopped, true);
    assert.deepEqual(await fs.readdir(workspaceRoot), []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
