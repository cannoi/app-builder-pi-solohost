import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

test('Windows launcher starts optional Sandbox Worker automatically without manual token entry', async () => {
  const launcher = await fs.readFile(path.resolve('start window.ps1'), 'utf8');
  assert.match(launcher, /docker compose -f \$composeBase -f \$composeWindows up -d sandbox-egress/);
  assert.match(launcher, /BUILDER_SANDBOX_WORKER_URL = \"http:\/\/127\.0\.0\.1:/);
  assert.match(launcher, /BUILDER_SANDBOX_WORKER_TOKEN = \$token/);
  assert.match(launcher, /visible local transactional sandbox fallback/);
  assert.match(launcher, /22\.5\.0/);
  assert.match(launcher, /\[int\]\$Port = 0/);
});

test('Windows worker Compose override publishes relay only on loopback and uses a host auth directory', async () => {
  const compose = await fs.readFile(path.resolve('docker-compose.windows-worker.yml'), 'utf8');
  assert.match(compose, /127\.0\.0\.1:\$\{BUILDER_SANDBOX_EGRESS_PORT/);
  assert.match(compose, /BUILDER_SANDBOX_AUTH_DIR/);
  assert.match(compose, /SANDBOX_WORKER_HOST_MOUNT: \"true\"/);
  const worker = await fs.readFile(path.resolve('src/runtime/sandbox-worker-server.js'), 'utf8');
  assert.match(worker, /SANDBOX_WORKER_HOST_MOUNT === 'true'/);
  assert.doesNotMatch(compose, /privileged:\s*true|docker\.sock|security_opt:/i);
});

test('Windows launcher keeps the legacy filename as a compatibility wrapper', async () => {
  const legacy = await fs.readFile(path.resolve('start-windows.ps1'), 'utf8');
  assert.match(legacy, /start window\.ps1/);
});
