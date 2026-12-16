import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  inferDynamicFieldTypes,
  extractCleanBodyFields,
  isNumericField,
  adaptPayloadOn400,
} from '../src/testing/payload-infer.js';
import { runApiRoundTrip } from '../src/quality/skeleton-guard.js';
import { groundPanelClaims } from '../src/selftune/detectors.js';

test('1. extractCleanBodyFields ignores DOM/JS methods like innerHTML, length, forEach, appendChild', () => {
  const serverText = `
    app.post('/api/scores', (req, res) => {
      const { player_name, score } = req.body;
      const body = document.body;
      body.innerHTML = '';
      data.forEach((x) => list.appendChild(x));
      if (data.length === 0) return res.json([]);
    });
  `;
  const uiText = `<input name="playerName" type="text"><input name="calories" type="number">`;
  const fields = extractCleanBodyFields({ serverText, uiText });
  assert.ok(fields.includes('player_name'));
  assert.ok(fields.includes('score'));
  assert.ok(fields.includes('playerName'));
  assert.ok(fields.includes('calories'));
  for (const noise of ['innerHTML', 'length', 'forEach', 'appendChild']) {
    assert.equal(fields.includes(noise), false, `Noise key leaked: ${noise}`);
  }
});

test('2. inferDynamicFieldTypes detects numeric fields from SQL, JS, HTML, and seeded records', () => {
  const serverText = `
    CREATE TABLE telemetry (id INTEGER PRIMARY KEY, sensor_name TEXT NOT NULL, custom_voltage REAL NOT NULL);
    const reps = Number(req.body.custom_reps);
    if (!Number.isFinite(reps)) return res.status(400).json({ error: 'bad reps' });
  `;
  const uiText = `<input type="number" name="calories_burned">`;
  const types = inferDynamicFieldTypes({ serverText, uiText, seededItems: [{ id: 1, seeded_metric: 42 }] });

  assert.equal(isNumericField('custom_voltage', types), true);
  assert.equal(isNumericField('custom_reps', types), true);
  assert.equal(isNumericField('calories_burned', types), true);
  assert.equal(isNumericField('seeded_metric', types), true);
  assert.equal(isNumericField('score', types), true);
  assert.equal(isNumericField('sensor_name', types), false);
});

test('3. adaptPayloadOn400 flips synthetic rt_ string to number when server rejects non-numeric field', () => {
  const body = { player_name: 'rt_abc', mystery_val: 'rt_abc' };
  const adapted = adaptPayloadOn400(body, 'mystery_val must be a positive number');
  assert.ok(adapted);
  assert.equal(adapted.player_name, 'rt_abc');
  assert.equal(typeof adapted.mystery_val, 'number');
  assert.ok(adapted.mystery_val > 0);
});

test('4. E2E runApiRoundTrip passes on POST /api/scores (strict numeric score) + unknown custom numeric field via adaptive retry', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'payload-infer-e2e-'));
  try {
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'tmp-game', type: 'module' }));
    await fs.writeFile(path.join(tmp, 'src/server.js'), `
      import http from 'node:http';
      const rows = [];
      let nextId = 1;
      const server = http.createServer((req, res) => {
        if (req.url === '/health' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
        if (req.url === '/api/scores' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(rows));
        }
        if (req.url === '/api/scores' && req.method === 'POST') {
          let raw = '';
          req.on('data', (c) => { raw += c; });
          req.on('end', () => {
            const b = JSON.parse(raw || '{}');
            const name = String(b.player_name || b.playerName || '').trim();
            const score = Number(b.score);
            const customVal = b.custom_x !== undefined ? Number(b.custom_x) : 1;
            if (!name || !Number.isFinite(score)) {
              res.writeHead(400, { 'content-type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Player name and score are required and must be valid' }));
            }
            if (!Number.isFinite(customVal)) {
              res.writeHead(400, { 'content-type': 'application/json' });
              return res.end(JSON.stringify({ error: 'custom_x must be a valid number' }));
            }
            const item = { id: nextId++, player_name: name, score, custom_x: customVal };
            rows.push(item);
            res.writeHead(201, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(item));
          });
          return;
        }
        if (req.url.startsWith('/api/scores/') && req.method === 'DELETE') {
          const id = Number(req.url.split('/').pop());
          const idx = rows.findIndex((r) => r.id === id);
          if (idx >= 0) rows.splice(idx, 1);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
        res.writeHead(404); res.end();
      });
      server.listen(Number(process.env.PORT || 3000), '127.0.0.1');
    `, 'utf8');

    const rt = await runApiRoundTrip(tmp);
    assert.equal(rt.ok, true, `Expected runApiRoundTrip to pass, got: ${rt.summary}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('5. groundPanelClaims blocks hints advising to weaken server numeric validation for rt_ strings', () => {
  const res = groundPanelClaims({
    hint: 'Hãy nới lỏng điều kiện kiểm tra !isNaN(Number(score)) để chấp nhận chuỗi ngẫu nhiên rt_mxlb1koh.',
    diagnosis: 'POST /api/scores 400',
  });
  assert.equal(res.grounded, false);
  assert.match(res.cleanedHint, /DO NOT weaken server numeric validation/i);
});

test('6. backend-qa.js imports payload-infer helpers and loads cleanly without ReferenceError', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/testing/backend-qa.js', import.meta.url), 'utf8');
  assert.match(src, /import\s*\{[^}]*inferDynamicFieldTypes[^}]*\}\s*from\s*'\.\/payload-infer\.js'/);
  const mod = await import('../src/testing/backend-qa.js');
  assert.equal(typeof mod.runBackendQa, 'function');
});

test('7. transientBackoffMs applies 15s-60s cooldown for rate-limit errors while keeping fast backoff for normal/test cases', async () => {
  const { transientBackoffMs, isRateLimitFailure } = await import('../src/panel/failure-class.js');
  assert.equal(isRateLimitFailure('HTTP 429 rate-limited'), true);
  assert.equal(isRateLimitFailure('ECONNRESET socket hang up'), false);
  assert.equal(transientBackoffMs(1, 2000, { rateLimited: true }), 15000);
  assert.equal(transientBackoffMs(2, 2000, { rateLimited: true }), 30000);
  assert.equal(transientBackoffMs(3, 2000, { rateLimited: true }), 60000);
  assert.equal(transientBackoffMs(1, 2000, { rateLimited: false }), 2000);
  assert.equal(transientBackoffMs(1, 10, { rateLimited: true }), 10);
});
