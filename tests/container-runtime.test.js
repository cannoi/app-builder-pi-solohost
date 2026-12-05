import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BuildRunner } from '../src/docker/runner.js';
import { PodmanClient } from '../src/sandbox/podman.js';
import { detectRuntimeProfile } from '../src/runtime/runtime-orchestrator.js';
import { loadConfig } from '../src/config/loader.js';

test('compose-only app returns preview_limited in native preview without falling into Node/index error', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-compose-'));
  await fs.writeFile(path.join(dir, 'docker-compose.yml'), `services:\n  browser:\n    image: mrcolorrain/vnc-browser:debian\n    ports:\n      - "6080:6080"\n`);
  const runner = new BuildRunner({ cfg: { limits: { sandboxTimeoutSec: 2 } } });
  const profile = await detectRuntimeProfile(dir);
  assert.equal(profile.runtime_id, 'container-app');
  assert.equal(profile.preview_supported, false);
  const result = await runner.runApp({ sourcePath: dir, projectSlug: 'browser', timeout: 2, keepRunning: false });
  assert.equal(result.status, 'preview_limited');
  assert.equal(result.reasonCode, 'CONTAINER_ONLY');
  await fs.rm(dir, { recursive: true, force: true });
});

test('Podman endpoint aliases are accepted in config loader without changing native defaults', () => {
  const old = process.env.PODMAN_API_URL;
  const old2 = process.env.SANDBOX_PODMAN_API_URL;
  const old3 = process.env.CONTAINER_SANDBOX_PODMAN_API_URL;
  delete process.env.PODMAN_API_URL;
  process.env.SANDBOX_PODMAN_API_URL = 'http://sandbox';
  delete process.env.CONTAINER_SANDBOX_PODMAN_API_URL;
  const cfg = loadConfig();
  assert.equal(cfg.runtime.podman.apiUrl, 'http://sandbox');
  if (old == null) delete process.env.PODMAN_API_URL; else process.env.PODMAN_API_URL = old;
  if (old2 == null) delete process.env.SANDBOX_PODMAN_API_URL; else process.env.SANDBOX_PODMAN_API_URL = old2;
  if (old3 == null) delete process.env.CONTAINER_SANDBOX_PODMAN_API_URL; else process.env.CONTAINER_SANDBOX_PODMAN_API_URL = old3;
});

test('container-only Run reports preview_limited (CONTAINER_ONLY) instead of blocked or missing index', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-container-only-'));
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM alpine:latest\nEXPOSE 6080\n');
  const runner = new BuildRunner({ cfg: { runtime: { mode: 'auto', podman: { apiUrl: '' } }, limits: { sandboxTimeoutSec: 1 } } });
  const result = await runner.runApp({ sourcePath: dir, projectSlug: 'chrome-novnc', timeout: 1, keepRunning: false });
  assert.equal(result.status, 'preview_limited');
  assert.equal(result.reasonCode, 'CONTAINER_ONLY');
  assert.equal(result.runtime, 'native-preview');
  await fs.rm(dir, { recursive: true, force: true });
});

test('nested compose browser app is detected cleanly and buildImage explains GitHub Actions publish path', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-nested-compose-'));
  await fs.mkdir(path.join(dir, 'Chrome-novnc-master'), { recursive: true });
  await fs.writeFile(path.join(dir, 'Chrome-novnc-master', 'docker-compose.yml'), 'services:\n  browser:\n    image: mrcolorrain/vnc-browser:debian\n    ports:\n      - "6080:6080"\n');
  const runner = new BuildRunner({ cfg: { limits: { buildTimeoutSec: 1 } } });
  const build = await runner.buildImage({ sourcePath: dir, projectSlug: 'nested-browser', timeout: 1 });
  assert.equal(build.status, 'skipped');
  assert.equal(build.engine, 'native-preview');
  assert.match(build.reason, /Publish|GitHub Actions/i);
  await fs.rm(dir, { recursive: true, force: true });
});

test('PodmanClient preserves basic environment and command without privileged access', async () => {
  let body = null;
  const client = new PodmanClient({
    baseUrl: 'http://sandbox',
    fetchImpl: async (_url, opts = {}) => {
      if (opts.body) body = JSON.parse(opts.body);
      return new Response(JSON.stringify({ Id: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const runtime = { env: ['STARTING_WEBSITE_URL=https://example.com', 'BROWSER_MODE=headful'], command: ['sh', '-lc', 'echo ready'] };
  const created = await client.createPreviewContainer({ image: 'test/browser:latest', name: 'paf-app-browser', port: 6080, runtime });
  assert.equal(created.Id, 'x');
  assert.ok(body.Env.includes('STARTING_WEBSITE_URL=https://example.com'));
  assert.deepEqual(body.Cmd, ['sh', '-lc', 'echo ready']);
});

test('PodmanClient exposes the target container port for preview mapping', async () => {
  let body = null;
  const client = new PodmanClient({
    baseUrl: 'http://sandbox',
    fetchImpl: async (_url, opts = {}) => {
      if (opts.body) body = JSON.parse(opts.body);
      return new Response(JSON.stringify({ Id: 'ctr-port' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const created = await client.createPreviewContainer({ image: 'nginx:alpine', name: 'paf-app-port-map', port: 80 });
  assert.equal(created.Id, 'ctr-port');
  assert.ok('80/tcp' in body.ExposedPorts);
  assert.ok('80/tcp' in body.HostConfig.PortBindings);
});

test('BuildRunner status remains Podman-free even if PODMAN_API_URL is set in env', () => {
  const old = process.env.PODMAN_API_URL;
  process.env.PODMAN_API_URL = 'http://sandbox-late';
  try {
    const runner = new BuildRunner({ cfg: { runtime: { mode: 'auto', podman: { apiUrl: '' } }, limits: { sandboxTimeoutSec: 1 } } });
    const st = runner.status();
    assert.equal(st.engine, 'native-preview');
    assert.equal(st.dockerSocket, false);
    assert.equal(st.container, false);
  } finally {
    if (old == null) delete process.env.PODMAN_API_URL; else process.env.PODMAN_API_URL = old;
  }
});

test('ordinary Node/static RUN stays native even when legacy Podman config is present', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-native-with-podman-'));
  await fs.writeFile(path.join(dir, 'index.html'), '<html><body>Native UI</body></html>');
  const runner = new BuildRunner({ cfg: { runtime: { mode: 'auto', podman: { apiUrl: 'http://sandbox' } }, limits: { sandboxTimeoutSec: 10 } } });
  const result = await runner.runApp({ sourcePath: dir, projectSlug: 'native-ui', timeout: 10, keepRunning: true });
  assert.equal(result.status, 'passed');
  const page = await fetch(`http://127.0.0.1:${result.hostPort}/`);
  assert.match(await page.text(), /Native UI/);
  await runner.native.stop({ projectSlug: 'native-ui' });
  await fs.rm(dir, { recursive: true, force: true });
});

test('ordinary generated SoloHost app with Dockerfile + HTML + Node package uses native preview profile', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-normal-app-'));
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:24-alpine\nEXPOSE 8080\n');
  await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    image: ghcr.io/demo/app:1.0.0\n    ports:\n      - "8080:8080"\n');
  await fs.mkdir(path.join(dir, 'public'));
  await fs.writeFile(path.join(dir, 'public', 'index.html'), '<h1>Hello</h1>');
  await fs.writeFile(path.join(dir, 'package.json'), '{"name":"hello","scripts":{"start":"node server.js"}}');
  const profile = await detectRuntimeProfile(dir);
  assert.equal(profile.runtime_id, 'nodejs');
  assert.equal(profile.preview_supported, true);
  const runner = new BuildRunner({ cfg: { runtime: { mode: 'auto', podman: { apiUrl: '' } }, limits: { sandboxTimeoutSec: 2 } } });
  const result = await runner.runApp({ sourcePath: dir, projectSlug: 'hello-app', timeout: 2, keepRunning: false });
  assert.notEqual(result.status, 'blocked');
  assert.equal(result.runtime, 'native-preview');
  await fs.rm(dir, { recursive: true, force: true });
});
