import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ensurePiIntegration, verifyPiIntegration } from '../src/pi-sdk/ensure-pi-integration.js';
import { wantsPiIntegration, PI_SDK_RULEBOOK_SNIPPET } from '../src/pi-sdk/rulebook-snippet.js';

describe('Pi SDK fail-proof integration', () => {
  it('detects Pi intent', () => {
    assert.equal(wantsPiIntegration('I want Pi login and payments'), true);
    assert.equal(wantsPiIntegration('just a todo list'), false);
  });

  it('rulebook is complete', () => {
    assert.match(PI_SDK_RULEBOOK_SNIPPET, /validation-key/);
    assert.match(PI_SDK_RULEBOOK_SNIPPET, /PI_API_KEY/);
    assert.match(PI_SDK_RULEBOOK_SNIPPET, /0\.0\.0\.0/);
  });

  it('injects visible login button + server mount (Sofi failure mode)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-failproof-'));
    try {
      await fs.mkdir(path.join(dir, 'public'), { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'commonjs' }));
      // Mimic Sofi: HTML without Pi, server with commented stubs only
      await fs.writeFile(path.join(dir, 'public/index.html'), `<!DOCTYPE html>
<html lang="vi"><head><title>POS</title></head>
<body><header><div class="flex items-center space-x-3 mt-2"><span>Lang</span></div></header>
<main>POS</main></body></html>`);
      await fs.writeFile(path.join(dir, 'server.js'), `
const express = require('express');
const app = express();
app.use(express.json());
// Initialize Pi authentication
// const piAuth = require('pi-auth');
// app.use(piAuth.initialize());
app.get('/api/products', (req,res)=>res.json([]));
app.listen(process.env.PORT||8080, '0.0.0.0');
`);
      // Before: must fail verify
      const before = await verifyPiIntegration(dir);
      assert.equal(before.ok, false);
      assert.ok(before.missing.length > 0);

      const written = await ensurePiIntegration(dir);
      assert.ok(written.length > 5);

      const after = await verifyPiIntegration(dir);
      assert.equal(after.ok, true, 'missing: ' + after.missing.join(', '));

      const html = await fs.readFile(path.join(dir, 'public/index.html'), 'utf8');
      assert.match(html, /pi-login-btn|Đăng nhập Pi|Sign in with Pi/);
      assert.match(html, /sdk\.minepi\.com\/pi-sdk\.js/);
      assert.match(html, /pi-connector\.js/);

      const server = await fs.readFile(path.join(dir, 'server.js'), 'utf8');
      assert.match(server, /\/api\/pi|PI_SDK_MOUNT_START/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
