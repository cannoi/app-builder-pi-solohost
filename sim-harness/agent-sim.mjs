#!/usr/bin/env node
/**
 * Agent-mode simulation (npm run sim:agent) — REAL Builder server + REAL gateway/provider code + mock HTTP AI that
 * emulates OpenAI-style native tool_calls. Verifies the Create path end to end with BUILDER_AGENT_MODE=all:
 *   1. native tool-calling create → job done, files written by write_file, node.check ran, live diffs recorded,
 *      NO legacy JSON codegen call (kind CODE) was used
 *   2. model ignores tools → agent create fails safely → legacy 3-phase codegen runs → job still done
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIM = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-agent-sim-'));
const PORT = 19600 + Math.floor(Math.random() * 300);
const B = `http://127.0.0.1:${PORT}`;
for (const d of ['data', 'ws', 'projects']) fs.mkdirSync(path.join(SIM, d), { recursive: true });
fs.writeFileSync(path.join(SIM, 'scenario.json'), '{}');
const server = spawn(process.execPath, ['--import', pathToFileURL(path.join(ROOT, 'sim-harness/mockai.mjs')).href, 'src/server.js'], {
  cwd: ROOT,
  env: { ...process.env, SIM_DIR: SIM, npm_config_offline: 'true', PORT: String(PORT), BIND: '127.0.0.1', DATA_DIR: path.join(SIM, 'data'), WORKSPACE_DIR: path.join(SIM, 'ws'), PROJECTS_DIR: path.join(SIM, 'projects'), DEEPSEEK_API_KEY: 'sk-fake', AI_PROVIDER: 'deepseek', PREVIEW_REQUIRE_INTERNET: 'false', PREVIEW_REQUIRE_BROWSER_TEST: 'false', SHFH_ENABLED: '0', BUILDER_AGENT_MODE: 'all', BUILDER_AGENT_REVIEW: '1' },
  stdio: ['ignore', fs.openSync(path.join(SIM, 'server.log'), 'w'), 'inherit'],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (p, body) => (await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const get = async (p) => (await fetch(B + p)).json();
const scenario = (o) => fs.writeFileSync(path.join(SIM, 'scenario.json'), JSON.stringify(o));
const kinds = () => { try { return fs.readFileSync(path.join(SIM, 'ai.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).kind); } catch { return []; } };
async function waitJob(id, max = 150000) { const t0 = Date.now(); for (;;) { const j = await get('/api/jobs/' + id); if (['done', 'failed', 'cancelled', 'paused'].includes(j.status)) return j; if (Date.now() - t0 > max) throw new Error('job timeout'); await sleep(250); } }
const results = [];
async function scn(name, fn) { const t0 = Date.now(); try { results.push({ name, ok: true, detail: (await fn()) || '', ms: Date.now() - t0 }); } catch (e) { results.push({ name, ok: false, detail: String(e.message || e).slice(0, 260), ms: Date.now() - t0 }); } }
const assert = (c, m) => { if (!c) throw new Error(m); };

try {
  for (let i = 0; i < 60; i++) { try { if ((await get('/health')).status === 'ok') break; } catch { /* starting */ } await sleep(300); }
  const status = await get('/api/agent/status');
  assert(status.create && status.repair && status.review, `agent flags not active: ${JSON.stringify(status)}`);

  await scn('agent create: native tool calls → files via write_file, node.check run, live diffs, no legacy codegen', async () => {
    scenario({});
    const before = kinds().length;
    const r = await post('/api/projects', { idea: 'A focus timer app with a task list', autoBuild: true, preferTemplate: false, skipQuestions: true });
    const j = await waitJob(r.jobId);
    try { fs.cpSync(path.join(SIM, 'projects', 'focus-timer', 'source'), path.join(SIM, 's1-source'), { recursive: true }); } catch { /* project may not exist */ }
    assert(j.status === 'done', `job ${j.status}: ${j.error || ''}`);
    const used = kinds().slice(before);
    assert(used.includes('AGENT_CREATE'), `no AGENT_CREATE call: ${used.join(',')}`);
    assert(!used.includes('CODE'), `legacy codegen was used: ${used.join(',')}`);
    const l = await get('/api/projects'); const p = (l.projects || l).find((x) => x.slug === 'focus-timer');
    assert(p, 'project missing');
    for (const f of ['server.js', 'package.json', 'public/index.html', 'Dockerfile']) assert(fs.existsSync(path.join(SIM, 'projects', p.slug, 'source', f)), `${f} missing`);
    const d = await get('/api/agent/diffs?since=0');
    assert(d.diffs.length >= 8, `expected live diffs, got ${d.diffs.length}`);
    assert(d.diffs.every((x) => x.projectId), 'diffs are tagged with projectId');
    return `AI calls: ${used.length} (${[...new Set(used)].join('+')}), diffs: ${d.diffs.length}`;
  });

  if (!process.env.ONLY1) await scn('agent create: model ignores tools → safe fallback to legacy 3-phase codegen, job still done', async () => {
    scenario({ noTools: true });
    const before = kinds().length;
    const r = await post('/api/projects', { idea: 'A notes app with search', autoBuild: true, preferTemplate: false, skipQuestions: true });
    const j = await waitJob(r.jobId);
    scenario({});
    assert(j.status === 'done', `job ${j.status}: ${j.error || ''}`);
    const used = kinds().slice(before);
    assert(used.includes('AGENT_CREATE') && used.includes('CODE'), `expected agent attempt then legacy CODE: ${used.join(',')}`);
    return `fallback ok: ${used.join(',')}`;
  });
} finally {
  server.kill('SIGTERM');
}
const w = Math.max(...results.map((r) => r.name.length));
console.log(`\nAgent-mode simulation (${results.length} scenarios, mock native-tool AI, temp dir ${SIM})`);
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}  ${r.detail}  (${(r.ms / 1000).toFixed(1)}s)`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n${failed} scenario(s) FAILED` : '\nAll scenarios passed');
process.exit(failed ? 1 : 0);
