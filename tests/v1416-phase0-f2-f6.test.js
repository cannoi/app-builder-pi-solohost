import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { runInTaskSandbox } from '../src/projects/task-sandbox.js';
import { classifyFailureLayer, inferAction } from '../src/scripts/ops.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';

function makeTempHub() {
  const store = new Map();
  const db = {
    setting(k, def = null) { return store.has(k) ? structuredClone(store.get(k)) : def; },
    setSetting(k, v) { store.set(k, structuredClone(v)); },
    all() { return []; },
  };
  const dir = path.join(os.tmpdir(), `paf-f-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  return { dir, hub: new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {} } }) };
}

test('F2: model selection must rank S/A strong coding models above verified flash-lite for AGENT_CREATE', () => {
  const { hub, dir } = makeTempHub();
  try {
    hub.upsertConnection({
      id: 'gm-1',
      provider: 'gemini',
      apiKey: 'AIzaTestFakeKey000000000000000',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'gemini-2.5-flash-lite', verified: true },
        { id: 'gemini-2.5-flash', verified: false },
        { id: 'gemini-2.5-pro', verified: false },
      ],
    });
    const cands = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true });
    assert.ok(cands.length >= 2, 'should return multiple candidates');
    assert.ok(!/flash-lite/i.test(cands[0].model), `first candidate should not be flash-lite, got ${cands[0].model}`);
    assert.equal(cands[0].model, 'gemini-2.5-pro', `expected S-tier gemini-2.5-pro first, got ${cands[0].model}`);
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('F3: checkStagedJsSyntax must accept browser ES modules and ignore public/vendor/*', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-f3-'));
  const sourceRoot = path.join(tmp, 'source');
  await fs.mkdir(path.join(sourceRoot, 'public', 'vendor'), { recursive: true });
  try {
    const res = await runInTaskSandbox({
      projectRoot: tmp,
      sourceRoot,
      jobId: 'f3-esm',
      run: async ({ sourcePath }) => {
        await fs.mkdir(path.join(sourcePath, 'public', 'vendor'), { recursive: true });
        await fs.writeFile(path.join(sourcePath, 'public', 'app.js'), 'export function hello() { return "hi"; }\n', 'utf8');
        await fs.writeFile(path.join(sourcePath, 'public', 'vendor', 'broken.js'), 'export default { bad syntax (\n', 'utf8');
        await fs.writeFile(path.join(sourcePath, 'server.js'), 'import http from "node:http"; http.createServer(()=>{}).listen(0);\n', 'utf8');
        return { ok: true, status: 'done' };
      },
    });
    assert.equal(res.workspaceSandbox?.promoted, true, `expected browser ESM + ignored vendor to promote, got ${JSON.stringify(res.workspaceSandbox)}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('F4: thrown error inside runInTaskSandbox must still preserve valid partial files in source/ (or draft) when creating', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-f4-'));
  const sourceRoot = path.join(tmp, 'source');
  await fs.mkdir(sourceRoot, { recursive: true });
  try {
    await assert.rejects(() => runInTaskSandbox({
      projectRoot: tmp,
      sourceRoot,
      jobId: 'f4-throw',
      run: async ({ sourcePath }) => {
        await fs.writeFile(path.join(sourcePath, 'package.json'), JSON.stringify({ name: 'partial-app', type: 'module' }), 'utf8');
        await fs.writeFile(path.join(sourcePath, 'server.js'), 'console.log("ok");\n', 'utf8');
        throw new Error('Agent stopped halfway (STEP_LIMIT)');
      },
    }), /STEP_LIMIT/);
    const kept = await fs.readdir(sourceRoot);
    assert.ok(kept.includes('server.js') && kept.includes('package.json'), `expected valid partial files kept in source/, got: ${JSON.stringify(kept)}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('F5: domain_not_customized must warn rather than hard-fail product checklist', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-f5-'));
  await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
  try {
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'my-app', type: 'module', scripts: { start: 'node src/server.js' } }), 'utf8');
    await fs.writeFile(path.join(tmp, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node","src/server.js"]\n', 'utf8');
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'src', 'server.js'), `
      import http from 'node:http'; import fs from 'node:fs';
      const DB = './data/items.json';
      const load = () => { try { return JSON.parse(fs.readFileSync(DB, 'utf8')); } catch { return []; } };
      const save = (x) => fs.writeFileSync(DB, JSON.stringify(x));
      http.createServer((req, res) => {
        if (req.url === '/health') return res.end('{"ok":true}');
        if (req.url === '/api/items' && req.method === 'POST') { const d = load(); d.push({id:1}); save(d); return res.end('{}'); }
        res.end('ok');
      }).listen(8080);
    `, 'utf8');
    await fs.writeFile(path.join(tmp, 'public', 'index.html'), `<!doctype html><html lang="vi"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>App</title></head><body><header><h1>App</h1><p>Quản lý dữ liệu hàng ngày đơn giản</p></header><main><form><label for="n">Tên</label><input id="n"><button type="submit">Lưu</button></form></main><script>fetch('/api/items');</script></body></html>`, 'utf8');
    await fs.writeFile(path.join(tmp, 'public', 'styles.css'), 'body{font-family:system-ui;margin:0;padding:16px}@media(max-width:640px){body{padding:8px}}.card{display:grid;gap:12px}', 'utf8');
    await fs.writeFile(path.join(tmp, 'public', 'app.js'), 'const i18n = { vi: { save: "Lưu" }, en: { save: "Save" } }; document.querySelector("form")?.addEventListener("submit", async (e) => { e.preventDefault(); await fetch("/api/items", { method: "POST" }); });', 'utf8');
    await fs.writeFile(path.join(tmp, '.env.example'), 'PORT=8080\n', 'utf8');
    await fs.writeFile(path.join(tmp, 'README.md'), '# App\n', 'utf8');
    const depth = await evaluateProductDepth(tmp, { name: 'App', idea: 'Ứng dụng theo dõi phong thủy sân vườn cá koi' });
    assert.ok(depth.issues.includes('domain_not_customized'), 'should still flag domain_not_customized warning');
    assert.equal(depth.ok, true, `domain_not_customized should be a warning (not hard-fail), got issues=${depth.issues.join(',')} score=${depth.score}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('F6: Vietnamese UI failure report classifies as GENERATED_APP / improve, and text-only tool loop nudges twice before failing', async () => {
  const layer = classifyFailureLayer('Lỗi mất giao diện, màn hình đen');
  assert.equal(layer.layer, 'GENERATED_APP');
  assert.equal(layer.codeChange, true);
  assert.equal(inferAction('Lỗi mất giao diện, màn hình đen'), 'improve');

  let calls = 0;
  const res = await runNativeToolLoop({
    ai: {
      complete: async () => {
        calls += 1;
        return { text: 'Tôi đang chuẩn bị tạo file cho bạn...', toolCalls: [], provider: 'mock', model: 'mock-a' };
      },
    },
    executeTools: async () => [],
    prompt: 'Tạo app chi tiêu',
    allowWrite: true,
    strictTools: true,
    requireCompletion: true,
    maxPlainTextNudges: 2,
    limits: { maxIterations: 6 },
  });
  assert.equal(res.ok, false);
  assert.equal(res.stopReason, 'no_tool_call');
  assert.equal(calls, 3, '1 initial + 2 nudges = 3 calls');
});

test('F7: importing model list via /api/ai/hub/models/import must NOT auto-pin ids[0]', async () => {
  const src = await fs.readFile(path.resolve('src/api/routes.js'), 'utf8');
  const idx = src.indexOf('/api/ai/hub/models/import');
  assert.ok(idx > 0, 'import route exists');
  const block = src.slice(idx, idx + 1500);
  assert.ok(!/const preferredModels = \[`\$\{conn\.provider\}:\$\{ids\[0\]\}`\]/.test(block), 'must not auto-pin ids[0]');
});
