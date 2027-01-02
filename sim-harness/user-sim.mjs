#!/usr/bin/env node
/**
 * Non-technical user simulation against the real Builder server + mockai.mjs.
 * Scenarios:
 *   (A) Create app in Vietnamese ("Tạo app sổ chi tiêu gia đình đơn giản")
 *   (B) Model replies with text only (must NOT fake done, must fail honestly with NO_TOOL_CALL / retry message)
 *   (C) Model stops halfway (must preserve valid partial files and NOT mark done)
 *   (D) Template create + UI redesign request
 *   (E) Report "Lỗi mất giao diện, màn hình đen" (must route to improve/GENERATED_APP, never analyze)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIM = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-user-sim-'));
const PORT = 18500 + Math.floor(Math.random() * 1000);
const B = `http://127.0.0.1:${PORT}`;
for (const d of ['data', 'ws', 'projects']) fs.mkdirSync(path.join(SIM, d), { recursive: true });
fs.writeFileSync(path.join(SIM, 'scenario.json'), JSON.stringify({ mode: 'good' }));

// Strip ambient API keys so the simulation strictly talks to mockai.mjs
const cleanEnv = { ...process.env };
for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'MISTRAL_API_KEY', 'COHERE_API_KEY']) {
  delete cleanEnv[k];
}

const server = spawn(process.execPath, ['--import', pathToFileURL(path.join(ROOT, 'sim-harness/mockai.mjs')).href, 'src/server.js'], {
  cwd: ROOT,
  env: {
    ...cleanEnv,
    SIM_DIR: SIM,
    npm_config_offline: 'true',
    PORT: String(PORT),
    BIND: '127.0.0.1',
    DATA_DIR: path.join(SIM, 'data'),
    WORKSPACE_DIR: path.join(SIM, 'ws'),
    PROJECTS_DIR: path.join(SIM, 'projects'),
    DEEPSEEK_API_KEY: 'sk-fake-sim',
    AI_PROVIDER: 'deepseek',
    PREVIEW_REQUIRE_INTERNET: 'false',
    PREVIEW_REQUIRE_BROWSER_TEST: 'false',
    SHFH_ENABLED: '0',
  },
  stdio: ['ignore', fs.openSync(path.join(SIM, 'server.log'), 'w'), 'inherit'],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (p, body) => {
  const r = await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const get = async (p) => (await fetch(B + p)).json();
const scenario = (o) => fs.writeFileSync(path.join(SIM, 'scenario.json'), JSON.stringify(o));
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
async function waitJob(id, max = 90000) {
  const t0 = Date.now();
  for (;;) {
    const j = await get('/api/jobs/' + id);
    if (['done', 'failed', 'cancelled', 'paused', 'needs_action', 'incomplete'].includes(String(j.status || '').toLowerCase())) return j;
    if (Date.now() - t0 > max) throw new Error(`job ${id} timeout (last status=${j.status})`);
    await sleep(300);
  }
}

const results = [];
async function scn(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || '', ms: Date.now() - t0 });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message || err).slice(0, 260), ms: Date.now() - t0 });
  }
}

try {
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { const h = await get('/health'); if (h.status === 'ok') { ready = true; break; } } catch {}
    await sleep(300);
  }
  if (!ready) throw new Error('Builder server did not become healthy');

  let viProject = null;
  await scn('(A) Create app in Vietnamese with native tool_calls', async () => {
    scenario({ mode: 'good', seqId: 'A' });
    const r = await post('/api/projects', {
      idea: 'Tạo app sổ chi tiêu gia đình đơn giản',
      autoBuild: true,
      preferTemplate: false,
      skipQuestions: true,
    });
    assert(r.jobId, `no jobId: ${JSON.stringify(r)}`);
    const j = await waitJob(r.jobId);
    const list = await get('/api/projects');
    viProject = (list.projects || list).find((x) => x.id === r.projectId) || (list.projects || list).slice(-1)[0];
    assert(viProject, 'project not found');
    const srcDir = path.join(SIM, 'projects', viProject.slug, 'source');
    assert(fs.existsSync(path.join(srcDir, 'src/server.js')) || fs.existsSync(path.join(srcDir, 'server.js')), 'server entry missing');
    assert(fs.existsSync(path.join(srcDir, 'public/index.html')), 'public/index.html missing');
    const html = fs.readFileSync(path.join(srcDir, 'public/index.html'), 'utf8');
    assert(/lang="vi"/i.test(html), 'expected lang="vi" in generated HTML');
    return `status=${j.status}, slug=${viProject.slug}`;
  });

  await scn('(B) Text-only model never fakes done', async () => {
    scenario({ mode: 'text-only', seqId: 'B' });
    const r = await post('/api/projects', {
      idea: 'Tạo app quản lý sách cá nhân',
      autoBuild: true,
      preferTemplate: false,
      skipQuestions: true,
    });
    assert(r.jobId, 'no jobId');
    const j = await waitJob(r.jobId);
    assert(j.status !== 'done', `expected non-done status for text-only model, got ${j.status}`);
    return `honestly stopped with status=${j.status}`;
  });

  await scn('(C) Model stops halfway preserves partial files & never fakes done', async () => {
    scenario({ mode: 'stops-half', seqId: 'C' });
    const r = await post('/api/projects', {
      idea: 'Tạo app ghi chú công việc nhanh',
      autoBuild: true,
      preferTemplate: false,
      skipQuestions: true,
    });
    assert(r.jobId, 'no jobId');
    const j = await waitJob(r.jobId);
    const list = await get('/api/projects');
    const proj = (list.projects || list).find((x) => x.id === r.projectId) || (list.projects || list).slice(-1)[0];
    assert(j.status !== 'done', `expected non-done status when stopping halfway, got ${j.status}`);
    const srcDir = path.join(SIM, 'projects', proj.slug, 'source');
    const draftsDir = path.join(SIM, 'projects', proj.slug, 'metadata', 'drafts');
    const srcFiles = fs.existsSync(srcDir) ? fs.readdirSync(srcDir) : [];
    const hasDraft = fs.existsSync(draftsDir) && fs.readdirSync(draftsDir).length > 0;
    assert(srcFiles.length > 0 || hasDraft, `expected partial files preserved in source/ or drafts/, got src=${srcFiles.length} hasDraft=${hasDraft}`);
    return `status=${j.status}, src=${srcFiles.length}, hasDraft=${hasDraft}`;
  });

  await scn('(D) Template instantiate + UI redesign request stays intact', async () => {
    scenario({ mode: 'good', seqId: 'D' });
    const r = await post('/api/projects', {
      idea: 'Tạo app cửa hàng bánh ngọt thủ công',
      autoBuild: true,
      preferTemplate: true,
      templateId: 'commerce',
      skipQuestions: true,
    });
    assert(r.jobId, `no jobId: ${JSON.stringify(r)}`);
    const j = await waitJob(r.jobId);
    const list = await get('/api/projects');
    const proj = (list.projects || list).find((x) => x.id === r.projectId) || (list.projects || list).slice(-1)[0];
    const srcDir = path.join(SIM, 'projects', proj.slug, 'source');
    const hasPkg = fs.existsSync(path.join(srcDir, 'package.json'));
    assert(hasPkg, 'template package.json missing');
    return `status=${j.status}, slug=${proj.slug}`;
  });

  await scn('(E) Report "Lỗi mất giao diện, màn hình đen" routes to GENERATED_APP/improve', async () => {
    const { classifyFailureLayer, inferAction } = await import(pathToFileURL(path.join(ROOT, 'src/scripts/ops.js')).href);
    const layer = classifyFailureLayer('Lỗi mất giao diện, màn hình đen');
    assert(layer.layer === 'GENERATED_APP', `expected GENERATED_APP, got ${layer.layer}`);
    assert(layer.codeChange === true, 'expected codeChange=true');
    const act = inferAction('Lỗi mất giao diện, màn hình đen');
    assert(act === 'improve', `expected improve, got ${act}`);
    return `layer=${layer.layer}, action=${act}`;
  });
} finally {
  server.kill('SIGTERM');
}

const w = Math.max(...results.map((r) => r.name.length));
console.log(`\nUser simulation (${results.length} scenarios, temp dir ${SIM})`);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  ${r.detail}  (${(r.ms / 1000).toFixed(1)}s)`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n${failed} user scenario(s) FAILED` : '\nAll user scenarios passed');
process.exit(failed ? 1 : 0);
