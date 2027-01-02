import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');

// Minimal valid 1x1 PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve(addr.port));
    });
    s.on('error', reject);
  });
}

async function startServer(port, dataDir) {
  const proc = spawn(process.execPath, ['src/server.js'], {
    cwd: APP_DIR,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return { proc, baseUrl };
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill('SIGTERM');
  throw new Error('Server failed to become healthy');
}

function buildMultipart(boundary, { fieldName = 'file', filename, contentType, content, title = '' }) {
  const parts = [];
  if (title) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${title}\r\n`));
  }
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  ));
  parts.push(Buffer.isBuffer(content) ? content : Buffer.from(content));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return Buffer.concat(parts);
}

test('gallery-upload behavioral contract: upload PNG, reject .txt, persist across restart, delete', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-contract-'));
  let srv = null;
  try {
    const port1 = await freePort();
    srv = await startServer(port1, dataDir);

    // 1. Valid PNG upload -> 201 and listed
    const b1 = '----TestBoundary1';
    const pngBody = buildMultipart(b1, { filename: 'pixel.png', contentType: 'image/png', content: PNG_1X1, title: 'Pixel' });
    const upRes = await fetch(`${srv.baseUrl}/api/photos`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${b1}` },
      body: pngBody,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(upRes.status, 201);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.photo.title, 'Pixel');
    const photoId = upJson.photo.id;
    const photoUrl = upJson.photo.url;

    const list1 = await (await fetch(`${srv.baseUrl}/api/photos`)).json();
    assert.equal(list1.photos.length, 1);
    assert.equal(list1.photos[0].id, photoId);

    // 2. Invalid .txt upload -> 400 INVALID_MIME without hanging
    const b2 = '----TestBoundary2';
    const txtBody = buildMultipart(b2, { filename: 'evil.txt', contentType: 'text/plain', content: 'hello world' });
    const badRes = await fetch(`${srv.baseUrl}/api/photos`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${b2}` },
      body: txtBody,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.equal(badJson.ok, false);
    assert.equal(badJson.error.code, 'INVALID_MIME');

    // Spoofed PNG extension with text bytes must also fail magic-byte check
    const b3 = '----TestBoundary3';
    const spoofBody = buildMultipart(b3, { filename: 'fake.png', contentType: 'image/png', content: 'not a real png' });
    const spoofRes = await fetch(`${srv.baseUrl}/api/photos`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${b3}` },
      body: spoofBody,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(spoofRes.status, 400);
    const spoofJson = await spoofRes.json();
    assert.equal(spoofJson.error.code, 'INVALID_MIME');

    // 3. Restart process with same DATA_DIR -> photo still listed and downloadable
    srv.proc.kill('SIGTERM');
    await new Promise((r) => srv.proc.once('exit', r));
    const port2 = await freePort();
    srv = await startServer(port2, dataDir);

    const list2 = await (await fetch(`${srv.baseUrl}/api/photos`)).json();
    assert.equal(list2.photos.length, 1);
    assert.equal(list2.photos[0].id, photoId);
    const dlRes = await fetch(`${srv.baseUrl}${photoUrl}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(dlBuf, PNG_1X1);

    // 4. Delete removes photo
    const delRes = await fetch(`${srv.baseUrl}/api/photos/${photoId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const list3 = await (await fetch(`${srv.baseUrl}/api/photos`)).json();
    assert.equal(list3.photos.length, 0);
  } finally {
    if (srv?.proc) {
      srv.proc.kill('SIGTERM');
      await new Promise((r) => srv.proc.once('exit', r));
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
