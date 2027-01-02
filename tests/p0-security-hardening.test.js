import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, listen } from '../src/http.js';
import { loadConfig, publicConfig } from '../src/config/loader.js';

function startServer({ cfg, publicDir }) {
  const app = createApp();
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ready', (_req, res) => res.json({ ready: true }));
  app.get('/api/secret-data', (_req, res) => res.json({ secret: 'top-secret' }));
  app.post('/api/mutate', (_req, res) => res.json({ mutated: true }));
  const server = listen(app, { port: 0, bind: '127.0.0.1', publicDir, cfg, log: { info() {}, warn() {}, error() {} } });
  return new Promise((resolve) => {
    server.once('listening', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe('P0 Security Hardening', () => {
  it('removes hardcoded SHFH_INGEST_TOKEN literals from loader.js and mount-universal.js and respects cfg.dataDir', () => {
    const loaderSrc = fs.readFileSync('src/config/loader.js', 'utf8');
    const mountSrc = fs.readFileSync('src/universal/mount-universal.js', 'utf8');
    assert.doesNotMatch(loaderSrc, /cannoi_[A-Za-z0-9]{12,}/);
    assert.doesNotMatch(mountSrc, /cannoi_[A-Za-z0-9]{12,}/);
    assert.match(mountSrc, /cfg\?\.dataDir/);

    const prev = process.env.SHFH_INGEST_TOKEN;
    delete process.env.SHFH_INGEST_TOKEN;
    try {
      const cfg = loadConfig();
      assert.equal(cfg.feedbackHub.ingestToken, '');
      assert.equal(publicConfig(cfg).feedbackHub.configured, false);
    } finally {
      if (prev !== undefined) process.env.SHFH_INGEST_TOKEN = prev;
    }
  });

  it('enforces BUILDER_ACCESS_PASSWORD on API/preview/downloads while leaving /health open and unlocking via cookie or Bearer', async () => {
    const pub = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-auth-pub-'));
    fs.writeFileSync(path.join(pub, 'index.html'), '<html><body>Main App</body></html>');
    fs.mkdirSync(path.join(pub, 'assets/aistudio'), { recursive: true });
    fs.writeFileSync(path.join(pub, 'assets/aistudio/internal.txt'), 'secret-prompt');
    fs.writeFileSync(path.join(pub, '.env'), 'SECRET=1');

    const { server, baseUrl } = await startServer({ cfg: { accessPassword: 'test-strong-pass-123' }, publicDir: pub });
    try {
      // 1) /health stays 200
      assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
      assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);
      // 2) /api/secret-data blocked without auth
      assert.equal((await fetch(`${baseUrl}/api/secret-data`)).status, 401);
      // 3) Browser root shows login page instead of Main App
      const rootHtml = await (await fetch(`${baseUrl}/`)).text();
      assert.match(rootHtml, /Unlock workspace/);
      assert.doesNotMatch(rootHtml, /Main App/);
      // 4) Wrong password rejected
      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      assert.equal(badLogin.status, 401);
      // 5) Bearer works
      const bearerRes = await fetch(`${baseUrl}/api/secret-data`, {
        headers: { Authorization: 'Bearer test-strong-pass-123' },
      });
      assert.equal(bearerRes.status, 200);
      // 6) Correct login sets HttpOnly cookie and unlocks API + UI
      const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-strong-pass-123' }),
      });
      assert.equal(goodLogin.status, 200);
      const setCookie = goodLogin.headers.get('set-cookie') || '';
      assert.match(setCookie, /HttpOnly/i);
      const cookiePair = setCookie.split(';')[0];
      assert.equal((await fetch(`${baseUrl}/api/secret-data`, { headers: { Cookie: cookiePair } })).status, 200);
      assert.match(await (await fetch(`${baseUrl}/`, { headers: { Cookie: cookiePair } })).text(), /Main App/);
      // 7) Cross-origin mutation with cookie rejected
      const csrfRes = await fetch(`${baseUrl}/api/mutate`, {
        method: 'POST',
        headers: { Cookie: cookiePair, Origin: 'https://evil.example' },
      });
      assert.equal(csrfRes.status, 401);
      // 8) Internal prompt assets and dotfiles are blocked even with auth
      assert.equal((await fetch(`${baseUrl}/assets/aistudio/internal.txt`, { headers: { Cookie: cookiePair } })).status, 404);
      assert.equal((await fetch(`${baseUrl}/.env`, { headers: { Cookie: cookiePair } })).status, 404);
    } finally {
      server.close();
      fs.rmSync(pub, { recursive: true, force: true });
    }
  });

  it('keeps zero-login access open when BUILDER_ACCESS_PASSWORD is empty and still blocks /assets/aistudio/', async () => {
    const pub = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-open-pub-'));
    fs.writeFileSync(path.join(pub, 'index.html'), '<html><body>Open App</body></html>');
    fs.mkdirSync(path.join(pub, 'assets/aistudio'), { recursive: true });
    fs.writeFileSync(path.join(pub, 'assets/aistudio/internal.txt'), 'secret-prompt');

    const { server, baseUrl } = await startServer({ cfg: { accessPassword: '' }, publicDir: pub });
    try {
      assert.equal((await fetch(`${baseUrl}/api/secret-data`)).status, 200);
      assert.equal((await fetch(`${baseUrl}/assets/aistudio/internal.txt`)).status, 404);
    } finally {
      server.close();
      fs.rmSync(pub, { recursive: true, force: true });
    }
  });
});
