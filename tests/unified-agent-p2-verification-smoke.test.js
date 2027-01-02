import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ur = readFileSync(path.join(root, 'src/agent/unified-runtime.js'), 'utf8');

test('defaultVerification and defaultFeedbackReasoning exist and are wired', () => {
  assert.match(ur, /async function defaultVerification/);
  assert.match(ur, /async function defaultFeedbackReasoning/);
  assert.match(ur, /defaultVerification\(state, outputs, ctx\)/);
  assert.match(ur, /defaultFeedbackReasoning\(state, outputs, ctx\)/);
});

test('VERIFICATION no longer only MISSING_STAGE_HANDLER when handler absent', () => {
  assert.match(ur, /defaultVerification/);
});

test('Unified loop defaultFeedbackReasoning retries with narrowPlan then completes on PASS', async () => {
  const { runUnifiedAgentTask } = await import('../src/agent/unified-runtime.js');
  const fs = await import('node:fs/promises');
  const http = await import('node:http');
  const os = await import('node:os');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'unified-p2-e2e-'));
  let uploadedBytes = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/api/upload' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        uploadedBytes = Buffer.concat(chunks).length;
        if (execAttempts < 2) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'upload bug before fix' }));
          return;
        }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bytes: uploadedBytes }));
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  let execAttempts = 0;
  try {
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'upload-demo', version: '1.0.0', type: 'module' }));
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), 'export const ready = true;\n');

    const project = { id: 'p2-e2e', slug: 'p2-e2e', dir: tmpDir };
    const projects = {
      async ensurePreview() {
        return { ok: true, port, url: `http://127.0.0.1:${port}/`, reused: true };
      },
      async getLivePreviewState() {
        return { running: true, port, url: `http://127.0.0.1:${port}/` };
      },
      async readMetadata() { return null; },
      async saveMetadata() {},
    };

    const narrowPlansSeen = [];
    const result = await runUnifiedAgentTask({
      mode: 'DEBUG',
      request: 'Fix multipart photo upload and verify live endpoint',
      project,
      projects,
      maxFeedbackRounds: 3,
      priorPlan: [{
        id: 'fix_upload',
        title: 'Fix multipart upload',
        goal: 'Repair /api/upload multipart upload handler',
        checks: [
          { id: 'syntax', type: 'syntax', tool: 'syntax_check' },
          { id: 'health_get', type: 'http', method: 'GET', path: '/health', expectedStatus: [200, 299] },
          {
            id: 'upload_post',
            type: 'http',
            method: 'POST',
            path: '/api/upload',
            expectedStatus: [201, 201],
            multipart: {
              fieldName: 'photo',
              fileName: 'pixel.png',
              contentBase64: Buffer.from([137, 80, 78, 71]).toString('base64'),
              contentType: 'image/png',
            },
          },
        ],
      }],
      handlers: {
        CODE_EXECUTION: async (state) => {
          execAttempts += 1;
          if (state.narrowPlan) narrowPlansSeen.push(state.narrowPlan);
          return { ok: true, filesChanged: ['src/server.js'] };
        },
      },
    });

    assert.equal(execAttempts, 2);
    assert.equal(narrowPlansSeen.length, 1);
    assert.equal(result.ok, true);
    assert.equal(result.verificationStatus, 'PASS');
    assert.equal(result.taskOutcome.status, 'PASS');
    assert.ok(uploadedBytes > 0);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('fingerprintError ignores generic localhost banner failures and extractor strips read-only placeholders', async () => {
  const { fingerprintError } = await import('../src/dare/fingerprint.js');
  const { extractCoordinatorPlanBundle } = await import('../src/panel/service.js');

  const fp = fingerprintError('Server listening on http://localhost:8080\nPOST /api/photos upload failed with HTTP 400');
  assert.notEqual(fp, 'DOCKER_LOCALHOST_BIND');

  const bundle = extractCoordinatorPlanBundle({
    goal: 'Fix photo upload in gallery app',
    replyText: '<plan_json>{"steps":[{"title":"Read main files"},{"title":"Fix multer upload handler in src/server.js","targets":["src/server.js"]}]}</plan_json>',
  });
  const codingTitles = bundle.tasks.filter((t) => t.kind !== 'verify').map((t) => t.title);
  assert.equal(codingTitles.some((t) => /^Read main files$/i.test(t)), false);
  assert.equal(codingTitles.some((t) => /Fix multer upload handler/i.test(t)), true);
});

test('verifyRealBackendContract strips query strings in template literal API helper calls', async () => {
  const { verifyRealBackendContract } = await import('../src/quality/backend-contract.js');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-contract-qs-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), [
      "import { DatabaseSync } from 'node:sqlite';",
      "const db = new DatabaseSync('./data/app.db');",
      "app.get('/api/notes', (req, res) => res.json({ notes: [] }));",
      "app.post('/api/notes', (req, res) => res.json({ ok: true }));",
    ].join('\n'));
    await fs.writeFile(path.join(tmpDir, 'public', 'index.html'), '<!doctype html><html><body><form id="noteForm"><input name="title"><button>Save</button></form></body></html>');
    await fs.writeFile(path.join(tmpDir, 'public', 'app.js'), [
      "async function api(p, opts = {}) { return fetch(p, opts); }",
      "async function load() { return api(`/api/notes?${new URLSearchParams({ q: 'a' })}`); }",
      "async function save(body) { return api('/api/notes', { method: 'POST', body: JSON.stringify(body) }); }",
    ].join('\n'));
    const report = await verifyRealBackendContract(tmpDir, { idea: 'Quick notes app' });
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.deepEqual(report.metrics.missingEndpoints, []);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

