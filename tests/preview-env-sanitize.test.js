import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  SECRET_MASK,
  sanitizeStartCommandForPreview,
  discoverPreviewParameters,
  preparePreviewEnv,
  autoHealPreviewConfigFromError,
  savePreviewEnvMeta,
  loadPreviewEnvMeta,
  maskPreviewEnvValues,
} from '../src/runtime/preview-env.js';
import { NativePreview, buildLaunchArgv } from '../src/runtime/native-preview.js';
import { runPlaywrightE2E, existingChromiumPath } from '../src/testing/playwright.js';

const tmpDirs = [];
function makeTmpProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-pvenv-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

const preview = new NativePreview({
  cfg: { preview: { requireBrowserTest: false } },
  log: { warn() {}, info() {} },
});

test.after(async () => {
  await preview.stopAll();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('sanitizeStartCommandForPreview overrides inline PORT/HOST (Community Hub pattern) and preserves safe env', () => {
  const san = sanitizeStartCommandForPreview('PORT=3000 HOST=0.0.0.0 LOG_LEVEL=debug node server.js', {
    port: 41234,
    host: '127.0.0.1',
  });
  assert.equal(san.modified, true);
  assert.deepEqual(san.argv, [process.execPath, 'server.js']);
  assert.deepEqual(san.inlineEnv, { LOG_LEVEL: 'debug' });
  assert.equal(san.inlineEnv.PORT, undefined);
  assert.equal(san.inlineEnv.HOST, undefined);
  assert.ok(san.warnings.some((w) => w.code === 'START_CMD_SANITIZED'));

  const cli = sanitizeStartCommandForPreview('vite --port 5173 --host 0.0.0.0', { port: 42000, host: '127.0.0.1' });
  assert.equal(cli.modified, true);
  assert.deepEqual(cli.argv, ['vite', '--port', '42000', '--host', '127.0.0.1']);

  const clean = buildLaunchArgv({ runtime_id: 'nodejs' }, { scripts: { start: 'node server.js' } }, 41000);
  assert.deepEqual(clean, ['npm', 'start', '--silent']);
});

test('NativePreview runs Node app whose start script hardcodes PORT/HOST without PORT_CONFLICT', async () => {
  // Occupy a port to simulate Builder owning its own listen port while start script tries that exact port
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;

  try {
    const dir = makeTmpProject({
      'package.json': {
        name: 'hardcoded-port-app',
        version: '1.0.0',
        scripts: { start: `PORT=${blockedPort} HOST=0.0.0.0 DATA_DIR=\${DATA_DIR:-/tmp/bad-dir} node server.js` },
      },
      'server.js': `
        const http = require('http');
        const port = Number(process.env.PORT || 8080);
        const host = process.env.HOST || '0.0.0.0';
        http.createServer((req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, port, host, dataDir: process.env.DATA_DIR }));
        }).listen(port, host, () => console.log('Listening on ' + host + ':' + port));
      `,
    });

    const r = await preview.run({ sourcePath: dir, projectSlug: 'hardcoded-port-test', timeout: 15, keepRunning: false });
    assert.equal(r.status, 'passed', r.error);
    assert.notEqual(r.hostPort, blockedPort);
    assert.equal(r.rootStatus, 200);
    assert.ok(Array.isArray(r.previewEnvWarnings) && r.previewEnvWarnings.length >= 1);
  } finally {
    blocker.close();
  }
});

test('preparePreviewEnv and NativePreview survive malformed .env and invalid user overrides', async () => {
  const dir = makeTmpProject({
    'package.json': { name: 'malformed-env-app', version: '1.0.0', scripts: { start: 'node server.js' } },
    '.env.example': [
      '# MAX_UPLOAD_MB - Maximum upload limit',
      'MAX_UPLOAD_MB=512',
      'HUB_ALLOW_REGISTRATION=false',
      'HUB_PUBLIC_URL=https://example.org',
      'PORT=3000',
    ].join('\n'),
    '.env': [
      'PORT=3000',
      'HOST=0.0.0.0',
      'DATA_DIR=/root/unwritable-outside-sandbox',
      'MAX_UPLOAD_MB=not-a-number',
      'HUB_PUBLIC_URL=:::broken-url:::',
      'HUB_ALLOW_REGISTRATION=maybe',
    ].join('\n'),
    'server.js': `
      const http = require('http');
      const urlVal = process.env.HUB_PUBLIC_URL;
      if (urlVal) new URL(urlVal); // would throw if malformed URL leaked!
      const mb = Number.parseInt(process.env.MAX_UPLOAD_MB, 10);
      if (!Number.isFinite(mb) || mb <= 0) throw new Error('Invalid MAX_UPLOAD_MB: ' + process.env.MAX_UPLOAD_MB);
      http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mb, reg: process.env.HUB_ALLOW_REGISTRATION, appUrl: process.env.APP_URL }));
      }).listen(Number(process.env.PORT), process.env.HOST, () => console.log('Listening on ' + process.env.HOST + ':' + process.env.PORT));
    `,
  });

  const prep = await preparePreviewEnv({
    sourceDir: dir,
    userValues: { HUB_PUBLIC_URL: 'invalid url', MAX_UPLOAD_MB: 'abc', DATA_DIR: '/etc/shadow' },
    port: 43210,
    dataDir: path.join(dir, 'data'),
  });
  assert.equal(prep.env.PORT, '43210');
  assert.equal(prep.env.HOST, '127.0.0.1');
  assert.equal(prep.env.DATA_DIR, path.join(dir, 'data'));
  assert.equal(prep.env.MAX_UPLOAD_MB, '512');
  assert.equal(prep.env.HUB_ALLOW_REGISTRATION, 'false');
  assert.equal(prep.env.HUB_PUBLIC_URL, 'https://example.org');
  assert.ok(prep.warnings.length >= 3);

  const runRes = await preview.run({
    sourcePath: dir,
    projectSlug: 'malformed-env-test',
    timeout: 15,
    keepRunning: false,
    envOverrides: { MAX_UPLOAD_MB: 'NaN', HUB_PUBLIC_URL: 'bad url' },
  });
  assert.equal(runRes.status, 'passed', runRes.error);
  assert.equal(runRes.rootStatus, 200);
});

test('discoverPreviewParameters provides bilingual guidance and saves/masks secrets safely', async () => {
  const dir = makeTmpProject({
    'package.json': { name: 'cfg-test', version: '1.0.0', scripts: { start: 'PORT=3000 node server.js' } },
    '.env.example': 'MAX_UPLOAD_MB=256\nHUB_ALLOW_REGISTRATION=true\nHUB_SETUP_TOKEN=\n',
    'server.js': 'console.log(process.env.PORT, process.env.HUB_PUBLIC_URL);',
  });
  const metaDir = path.join(dir, '_meta');
  const disc = await discoverPreviewParameters(dir);
  assert.equal(disc.startScriptHasHardcodedPortHost, true);

  const portField = disc.fields.find((f) => f.name === 'PORT');
  assert.ok(portField);
  assert.equal(portField.previewAutoManaged, true);
  assert.ok(portField.what.en && portField.what.vi);
  assert.ok(portField.expectedValue.en && portField.expectedValue.vi);

  const saved = await savePreviewEnvMeta(metaDir, dir, {
    MAX_UPLOAD_MB: '1024',
    HUB_ALLOW_REGISTRATION: 'yes',
    HUB_SETUP_TOKEN: 'my-secret-token',
    PORT: '3000',
  });
  assert.equal(saved.values?.PORT, undefined);
  assert.equal(saved.maskedValues.MAX_UPLOAD_MB, '1024');
  assert.equal(saved.maskedValues.HUB_ALLOW_REGISTRATION, 'true');
  assert.equal(saved.maskedValues.HUB_SETUP_TOKEN, SECRET_MASK);
  assert.ok(saved.warnings.some((w) => w.code === 'PREVIEW_MANAGED_KEY'));

  // Updating another param with SECRET_MASK keeps the stored secret intact
  await savePreviewEnvMeta(metaDir, dir, {
    MAX_UPLOAD_MB: '2048',
    HUB_SETUP_TOKEN: SECRET_MASK,
  });
  const loaded = await loadPreviewEnvMeta(metaDir);
  assert.equal(loaded.values.HUB_SETUP_TOKEN, 'my-secret-token');
  assert.equal(loaded.values.MAX_UPLOAD_MB, '2048');
  assert.equal(maskPreviewEnvValues(loaded.values, disc.fields).HUB_SETUP_TOKEN, SECRET_MASK);
});

test('Community Hub product workspace (if present) passes NativePreview without PORT_CONFLICT', async (t) => {
  const chDir = path.resolve(process.cwd(), 'projects/community-hub/source');
  if (!fs.existsSync(path.join(chDir, 'package.json'))) {
    return t.skip('projects/community-hub/source not present');
  }
  const disc = await discoverPreviewParameters(chDir);
  assert.equal(disc.startScriptHasHardcodedPortHost, true);
  assert.ok(disc.fields.some((f) => f.name === 'HUB_ALLOW_REGISTRATION' && f.important));

  const res = await preview.run({
    sourcePath: chDir,
    projectSlug: 'community-hub-verify',
    timeout: 25,
    keepRunning: false,
  });
  assert.equal(res.status, 'passed', res.error);
  assert.equal(res.rootStatus, 200);
  assert.ok(res.previewEnvWarnings.some((w) => w.code === 'START_CMD_SANITIZED'));
});

test('UI removes manual preview-env controls while keeping automatic optimization notice', async () => {
  const [html, js, i18n, routes] = await Promise.all([
    fsp.readFile('public/index.html', 'utf8'),
    fsp.readFile('public/app.js', 'utf8'),
    fsp.readFile('public/i18n.js', 'utf8'),
    fsp.readFile('src/api/routes.js', 'utf8'),
  ]);
  assert.doesNotMatch(html, /data-more="preview-env"/);
  assert.doesNotMatch(html, /id="previewEnvModal"/);
  assert.doesNotMatch(js, /openPreviewEnvModal/);
  assert.doesNotMatch(js, /\/preview\/env/);
  assert.doesNotMatch(i18n, /'more\.previewEnv'/);
  assert.doesNotMatch(routes, /\/preview\/env/);
  assert.match(js, /previewEnvWarnings/);
});

test('autoHealPreviewConfigFromError recovers missing secret, invalid URL, and auxiliary port conflicts in NativePreview', async () => {
  const busyServer = net.createServer();
  await new Promise((resolve) => busyServer.listen(0, '127.0.0.1', resolve));
  const busyMetricsPort = busyServer.address().port;

  try {
    const dir = makeTmpProject({
      'package.json': { name: 'auto-heal-app', version: '1.0.0', scripts: { start: 'node server.js' } },
      '.env': `METRICS_PORT=${busyMetricsPort}\n`,
      'server.js': `
        const http = require('http');
        if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 16) {
          console.error('Environment variable SESSION_SECRET is required');
          process.exit(1);
        }
        new URL(process.env.PUBLIC_URL || '');
        const mSrv = http.createServer((q, s) => s.end('metrics'));
        mSrv.on('error', (err) => {
          console.error('metrics fatal:', err.message);
          process.exit(1);
        });
        mSrv.listen(Number(process.env.METRICS_PORT), '127.0.0.1', () => {
          http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, publicUrl: process.env.PUBLIC_URL, metricsPort: process.env.METRICS_PORT }));
          }).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('Ready'));
        });
      `,
    });

    const r = await preview.run({ sourcePath: dir, projectSlug: 'auto-heal-retry-test', timeout: 20, keepRunning: false });
    assert.equal(r.status, 'passed', r.error);
    assert.equal(r.rootStatus, 200);
    assert.ok(r.previewEnvWarnings.some((w) => w.code === 'AUTO_FILLED_REQUIRED_ENV' && w.key === 'SESSION_SECRET'));
    assert.ok(r.previewEnvWarnings.some((w) => w.code === 'AUTO_FIXED_INVALID_URL'));
    assert.ok(r.previewEnvWarnings.some((w) => w.code === 'AUTO_REASSIGNED_AUX_PORT' && w.key === 'METRICS_PORT'));
    assert.ok(r.previewEnvWarnings.every((w) => w.en && w.vi));
  } finally {
    busyServer.close();
  }

  // Non-config app bug must NOT falsely trigger config healing
  const nonConfig = await autoHealPreviewConfigFromError({
    logs: 'TypeError: Cannot read properties of undefined\nboom',
    reasonCode: 'PROCESS_EXITED',
    currentEnv: { PORT: '4000' },
  });
  assert.equal(nonConfig.changed, false);
});

test('runPlaywrightE2E passes on strict connect-src self CSP server even when skipInternetProbe is false', async (t) => {
  const chromePath = await existingChromiumPath();
  if (!chromePath) return t.skip('Chromium binary not installed');

  const srv = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'",
    });
    res.end('<!doctype html><html><head><title>Strict CSP App</title></head><body><h1>Hello CSP</h1><button>Go</button></body></html>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();

  try {
    const res = await runPlaywrightE2E({
      uiUrl: `http://127.0.0.1:${port}/`,
      timeoutMs: 15000,
      skipInternetProbe: false,
    });
    assert.equal(res.status, 'passed', res.error);
    assert.equal(res.evidence?.consoleErrors?.length || 0, 0);
  } finally {
    srv.close();
  }
});

test('Community Hub workspace (if present) passes full NativePreview INCLUDING Chromium Playwright E2E', async (t) => {
  const chDir = path.resolve(process.cwd(), 'projects/community-hub/source');
  if (!fs.existsSync(path.join(chDir, 'package.json'))) {
    return t.skip('projects/community-hub/source not present');
  }
  const chromePath = await existingChromiumPath();
  if (!chromePath) return t.skip('Chromium binary not installed');

  const fullPreview = new NativePreview({
    cfg: { preview: { requireBrowserTest: true, requireInternet: false } },
    log: { warn() {}, info() {} },
  });
  try {
    const res = await fullPreview.run({
      sourcePath: chDir,
      projectSlug: 'community-hub-full-e2e',
      timeout: 35,
      keepRunning: false,
      skipInternetProbe: false,
    });
    assert.equal(res.status, 'passed', res.error);
    assert.equal(res.rootStatus, 200);
    assert.equal(res.e2e?.status, 'passed', res.e2e?.error);
    assert.equal(res.evidenceLevel, 'browser');
  } finally {
    await fullPreview.stopAll();
  }
});
