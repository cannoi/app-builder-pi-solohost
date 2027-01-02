#!/usr/bin/env node
/**
 * Self-contained simulation runner (npm run sim).
 * Starts the REAL Builder server against a scripted mock AI (mockai.mjs) in a temp dir and exercises
 * Create / Improve / Import / failure-recovery scenarios. Exit code 1 if any scenario fails.
 *   SIM_ZIP=/path/app.zip   optional: also import a zip with npm forced offline (env-failure scenario)
 */
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIM = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-sim-'));
const PORT = 18000 + Math.floor(Math.random() * 1500);
const B = `http://127.0.0.1:${PORT}`;
for (const d of ['data', 'ws', 'projects']) fs.mkdirSync(path.join(SIM, d), { recursive: true });
fs.writeFileSync(path.join(SIM, 'scenario.json'), '{}');

// Strip ambient API keys so the simulation strictly exercises mockai.mjs (zero real API calls).
const cleanEnv = { ...process.env };
for (const k of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'MISTRAL_API_KEY', 'COHERE_API_KEY']) {
  delete cleanEnv[k];
}

const server = spawn(process.execPath, ['--import', pathToFileURL(path.join(ROOT, 'sim-harness/mockai.mjs')).href, 'src/server.js'], {
  cwd: ROOT,
  env: { ...cleanEnv, SIM_DIR: SIM, npm_config_offline: 'true', PORT: String(PORT), BIND: '127.0.0.1', DATA_DIR: path.join(SIM, 'data'), WORKSPACE_DIR: path.join(SIM, 'ws'), PROJECTS_DIR: path.join(SIM, 'projects'), DEEPSEEK_API_KEY: 'sk-fake', AI_PROVIDER: 'deepseek', PREVIEW_REQUIRE_INTERNET: 'false', PREVIEW_REQUIRE_BROWSER_TEST: 'false', SHFH_ENABLED: '0' },
  stdio: ['ignore', fs.openSync(path.join(SIM, 'server.log'), 'w'), 'inherit'],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (p, body) => { const r = await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
const get = async (p) => (await fetch(B + p)).json();
const scenario = (o) => fs.writeFileSync(path.join(SIM, 'scenario.json'), JSON.stringify(o));
const aiCalls = () => { try { return fs.readFileSync(path.join(SIM, 'ai.jsonl'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
async function waitJob(id, max = 120000) {
  const t0 = Date.now();
  for (;;) {
    const j = await get('/api/jobs/' + id);
    if (['done', 'failed', 'cancelled', 'paused', 'needs_action', 'incomplete'].includes(String(j.status || '').toLowerCase())) return j;
    if (Date.now() - t0 > max) throw new Error('job timeout');
    await sleep(250);
  }
}
const projectBySlug = async (slug) => { const l = await get('/api/projects'); return (l.projects || l).find((x) => x.slug === slug); };
const src = (slug, rel) => path.join(SIM, 'projects', slug, 'source', rel);
const read = (slug, rel) => fs.readFileSync(src(slug, rel), 'utf8');
const hasServerEntry = (slug) => fs.existsSync(src(slug, 'src/server.js')) || fs.existsSync(src(slug, 'server.js'));
const results = [];
async function scn(name, fn) {
  const t0 = Date.now();
  try { const detail = await fn(); results.push({ name, ok: true, detail: detail || '', ms: Date.now() - t0 }); }
  catch (e) { results.push({ name, ok: false, detail: String(e.message || e).slice(0, 220), ms: Date.now() - t0 }); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
async function createApp(idea, slug) {
  const r = await post('/api/projects', { idea, autoBuild: true, preferTemplate: false, skipQuestions: true });
  const j = await waitJob(r.jobId);
  assert(j.status === 'done', `create job ${j.status}: ${j.error || ''}`);
  const l = await get('/api/projects');
  return (l.projects || l).find((x) => x.id === r.projectId) || (slug ? await projectBySlug(slug) : (l.projects || l).slice(-1)[0]);
}

try {
  for (let i = 0; i < 60; i++) { try { const h = await get('/health'); if (h.status === 'ok') break; } catch { /* starting */ } await sleep(300); }

  let app;
  await scn('create: well-behaved tool-calling AI', async () => {
    scenario({ mode: 'good', seqId: 'good1' });
    const before = aiCalls();
    app = await createApp('A focus timer app with a task list', 'focus-timer');
    assert(app && hasServerEntry(app.slug), 'server entry missing');
    assert(fs.existsSync(src(app.slug, 'public/index.html')), 'public/index.html missing');
    return `${aiCalls() - before} AI calls`;
  });

  await scn('create: Vietnamese app via tool_calls', async () => {
    scenario({ mode: 'good', seqId: 'vi1' });
    const vi = await createApp('Tạo app sổ chi tiêu gia đình đơn giản', 'so-chi-tieu');
    assert(vi && hasServerEntry(vi.slug), 'server entry missing');
    const html = read(vi.slug, 'public/index.html');
    assert(/lang="vi"/i.test(html), 'expected Vietnamese html lang');
    return `slug=${vi.slug}`;
  });

  await scn('create: AI omits Dockerfile/tests/api.test.js/.env.example → generated locally', async () => {
    scenario({ mode: 'good', seqId: 'omit1', omit: ['Dockerfile', 'tests/api.test.js', '.env.example', 'docker-compose.yml', 'config_options.yml'] });
    const r = await post('/api/projects', { idea: 'A notes app', autoBuild: true, preferTemplate: false, skipQuestions: true });
    const j = await waitJob(r.jobId);
    scenario({});
    const l = await get('/api/projects');
    const last = (l.projects || l).find((x) => x.id === r.projectId) || (l.projects || l).slice(-1)[0];
    assert(last && hasServerEntry(last.slug), 'server entry missing');
    for (const f of ['Dockerfile', '.env.example']) assert(fs.existsSync(src(last.slug, f)), `${f} missing`);
    return `status=${j.status}`;
  });

  await scn('create: text-only model is nudged & never fakes done', async () => {
    scenario({ mode: 'text-only', seqId: 'txtonly1' });
    const before = aiCalls();
    const r = await post('/api/projects', { idea: 'A reading list app', autoBuild: true, preferTemplate: false, skipQuestions: true });
    const j = await waitJob(r.jobId);
    scenario({});
    assert(j.status !== 'done', `expected non-done status, got ${j.status}`);
    const calls = aiCalls() - before;
    assert(calls >= 3, `expected nudges (>=3 calls), got ${calls}`);
    return `status=${j.status}, calls=${calls}`;
  });

  let halfProject = null;
  await scn('create: stops-halfway preserves partial files & never fakes done', async () => {
    scenario({ mode: 'stops-half', seqId: 'half1' });
    const r = await post('/api/projects', { idea: 'A habit tracker app', autoBuild: true, preferTemplate: false, skipQuestions: true });
    const j = await waitJob(r.jobId);
    scenario({});
    assert(j.status !== 'done', `expected non-done status, got ${j.status}`);
    const l = await get('/api/projects');
    const last = (l.projects || l).find((x) => x.id === r.projectId) || (l.projects || l).slice(-1)[0];
    halfProject = last;
    const srcDir = path.join(SIM, 'projects', last.slug, 'source');
    const draftDir = path.join(SIM, 'projects', last.slug, 'metadata', 'drafts');
    const srcCount = fs.existsSync(srcDir) ? fs.readdirSync(srcDir).length : 0;
    const draftCount = fs.existsSync(draftDir) ? fs.readdirSync(draftDir).length : 0;
    assert(srcCount > 0 || draftCount > 0, `expected partial checkpoint or draft saved, got src=${srcCount} draft=${draftCount}`);
    return `status=${j.status}, src=${srcCount}, drafts=${draftCount}`;
  });

  await scn('create: quota-429-on-model falls back to another model on same provider', async () => {
    scenario({ mode: 'quota-429-on-model-deepseek-chat', seqId: 'q429' });
    const p = await createApp('A quick checklist app', null);
    scenario({});
    assert(p && hasServerEntry(p.slug), 'expected fallback model to build app');
    return `slug=${p.slug}`;
  });

  await scn('security: blocks evil Host header (DNS rebinding) and cross-site CSRF POST', async () => {
    const evilHostStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: PORT,
        path: '/api/projects',
        method: 'GET',
        headers: { Host: 'evil.example' },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert(evilHostStatus === 403, `expected 403 for Host: evil.example, got ${evilHostStatus}`);
    const csrfRes = await fetch(B + '/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ idea: 'csrf probe' }),
    });
    assert(csrfRes.status === 403, `expected 403 for cross-origin POST, got ${csrfRes.status}`);
    return 'host=403, csrf=403';
  });

  await scn('improve: native tool-calling applies CSS update cleanly', async () => {
    assert(app && app.id, 'base app missing');
    scenario({ mode: 'improve-edit', seqId: 'imp1' });
    const r = await post(`/api/projects/${app.id}/improve`, { feedback: 'Add .sim-improved helper class to public/styles.css' });
    assert(r.jobId, `missing jobId: ${JSON.stringify(r)}`);
    const j = await waitJob(r.jobId);
    scenario({});
    assert(j.status === 'done', `improve job ${j.status}: ${j.error || ''}`);
    const css = read(app.slug, 'public/styles.css');
    assert(/\.sim-improved/.test(css), 'expected .sim-improved in public/styles.css');
    return `outcome=${j.result?.outcome || j.status}`;
  });

  await scn('repair: fixes broken server.js syntax back to passing node --check', async () => {
    assert(app && app.id, 'base app missing');
    fs.writeFileSync(src(app.slug, 'src/server.js'), 'import http from "node:http";\nconst broken = (\n');
    scenario({ mode: 'repair-fix', seqId: 'rep1' });
    const r = await post(`/api/projects/${app.id}/improve`, { feedback: 'Repair syntax error in src/server.js' });
    assert(r.jobId, `missing jobId: ${JSON.stringify(r)}`);
    const j = await waitJob(r.jobId);
    scenario({});
    assert(j.status === 'done', `repair job ${j.status}: ${j.error || ''}`);
    execFileSync(process.execPath, ['--check', src(app.slug, 'src/server.js')]);
    return `outcome=${j.result?.outcome || j.status}`;
  });

  await scn('upgrade: upgrade/inspect runs through unified UPGRADE mode without error', async () => {
    assert(app && app.id, 'base app missing');
    scenario({ mode: 'good', seqId: 'upg1' });
    const r = await post(`/api/projects/${app.id}/upgrade/inspect`, {});
    assert(r.jobId, `missing jobId: ${JSON.stringify(r)}`);
    const j = await waitJob(r.jobId);
    scenario({});
    assert(j.status === 'done', `upgrade/inspect ${j.status}: ${j.error || ''}`);
    assert(j.result?.unifiedRuntime?.mode === 'UPGRADE', `expected unifiedRuntime.mode=UPGRADE, got ${JSON.stringify(j.result?.unifiedRuntime)}`);
    return `mode=${j.result?.unifiedRuntime?.mode}`;
  });

  await scn('resume: partial build continues from saved checkpoint via /resume', async () => {
    assert(halfProject && halfProject.id, 'halfProject missing');
    scenario({ mode: 'good', seqId: 'res1' });
    const r = await post(`/api/projects/${halfProject.id}/resume`, { message: 'Continue building the app cleanly' });
    assert(r.jobId, `missing jobId: ${JSON.stringify(r)}`);
    const j = await waitJob(r.jobId);
    scenario({});
    assert(j.status === 'done', `resume job ${j.status}: ${j.error || ''}`);
    assert(hasServerEntry(halfProject.slug), 'server entry missing after resume');
    assert(fs.existsSync(src(halfProject.slug, 'public/index.html')), 'public/index.html missing after resume');
    return `status=${j.status}, resumed=true`;
  });

  await scn('preview: starts generated app preview and serves HTTP 200', async () => {
    assert(app && app.id, 'base app missing');
    const r = await post(`/api/projects/${app.id}/run`, {});
    assert(r.jobId || r.previewUrl || r.status === 200, `run failed: ${JSON.stringify(r)}`);
    let previewUrl = r.previewUrl || '';
    if (r.jobId) {
      const j = await waitJob(r.jobId);
      assert(j.status === 'done', `preview run job ${j.status}: ${j.error || ''}`);
      previewUrl = j.result?.previewUrl || j.result?.url || j.result?.runtime?.previewUrl || previewUrl;
    }
    const target = previewUrl ? (previewUrl.startsWith('http') ? previewUrl : B + previewUrl) : `${B}/preview/${app.slug}/`;
    const pr = await fetch(target);
    assert(pr.status === 200, `preview HTTP ${pr.status} at ${target}`);
    const html = await pr.text();
    assert(/<html|<!doctype/i.test(html), 'preview did not return HTML');
    return `http=200, ${target.replace(B, '')}`;
  });

  if (process.env.SIM_ZIP) {
    await scn('import: failing npm install (offline) → unverified, 0 AI repair calls, fast', async () => {
      scenario({}); const before = aiCalls(); const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(process.env.SIM_ZIP)]), 'app.zip'); fd.append('idea', 'Imported app');
      const t0 = Date.now(); const r = await (await fetch(B + '/api/projects/import', { method: 'POST', body: fd })).json(); const j = await waitJob(r.jobId, 90000);
      assert(j.status === 'done', `import ${j.status}`); assert(aiCalls() === before, `AI repair calls: ${aiCalls() - before}`); assert(Date.now() - t0 < 40000, 'too slow'); return `${((Date.now() - t0) / 1000).toFixed(1)}s, 0 AI calls`;
    });
  }
} finally {
  server.kill('SIGTERM');
}
const w = Math.max(...results.map((r) => r.name.length));
console.log(`\nBuilder simulation (${results.length} scenarios, mock AI, temp dir ${SIM})`);
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  ${r.detail}  (${(r.ms / 1000).toFixed(1)}s)`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n${failed} scenario(s) FAILED` : '\nAll scenarios passed');
process.exit(failed ? 1 : 0);
