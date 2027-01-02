#!/usr/bin/env node
/**
 * LIVE AI Panel run: starts the REAL Builder server (mock AI), creates a Mission through the HTTP API,
 * lets the Panel dispatch real Builder jobs, injects a failure, and prints what the Panel did.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIM = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-panel-live-'));
const PORT = 19000 + Math.floor(Math.random() * 800);
const B = `http://127.0.0.1:${PORT}`;
for (const d of ['data', 'ws', 'projects']) fs.mkdirSync(path.join(SIM, d), { recursive: true });
fs.writeFileSync(path.join(SIM, 'scenario.json'), process.env.LIVE_SCENARIO || '{}');
const server = spawn(process.execPath, ['--import', path.join(ROOT, 'sim-harness/mockai-panel.mjs'), 'src/server.js'], {
  cwd: ROOT, stdio: ['ignore', fs.openSync(path.join(SIM, 'server.log'), 'w'), 'inherit'],
  env: { ...process.env, SIM_DIR: SIM, npm_config_offline: 'true', PORT: String(PORT), BIND: '127.0.0.1', DATA_DIR: path.join(SIM, 'data'), WORKSPACE_DIR: path.join(SIM, 'ws'), PROJECTS_DIR: path.join(SIM, 'projects'), DEEPSEEK_API_KEY: 'sk-fake', AI_PROVIDER: 'deepseek', PREVIEW_REQUIRE_INTERNET: 'false', PREVIEW_REQUIRE_BROWSER_TEST: 'false', SHFH_ENABLED: '0' },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (p, b) => { const r = await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
const get = async (p) => (await fetch(B + p)).json();
let code = 0;
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch {} await sleep(500); }
  console.log('server up', B);
  const m = await post('/api/panel/missions', { projectKey: '_general', goal: 'Focus timer with tasks and CSV export', uiLocale: 'vi' });
  console.log('create mission ->', m.status, m.mission?.tasks?.map((t) => `${t.id}:${t.title}`).join(' | '));
  const id = m.mission.id;
  await post(`/api/panel/missions/${id}/approve`, { autoRun: true, approvedByUser: true, planHash: m.mission.planHash });
  const t0 = Date.now(); let cur;
  while (Date.now() - t0 < 240000) {
    cur = (await get(`/api/panel/missions/${id}`)).mission;
    if (['done', 'failed', 'cancelled', 'blocked'].includes(cur.status)) break;
    await sleep(1500);
  }
  if (cur.status === 'blocked') { await sleep(6000); cur = (await get(`/api/panel/missions/${id}`)).mission; }
  console.log(`\nFINAL mission status=${cur.status} planVersion=${cur.planVersion} replans=${cur.usage?.replans || 0} aiCalls=${cur.usage?.aiCalls || 0} elapsed=${Math.round((Date.now() - t0) / 1000)}s`);
  console.log('tasks:', cur.tasks.map((t) => `${t.id}:${t.status}(att${t.attempts})`).join('  '));
  const ev = (await get(`/api/panel/missions/${id}/events`)).events || cur.events || [];
  console.log('event kinds:', ev.map((e) => e.kind).filter((k) => k !== 'builder_progress').join(' > '));
  for (const e of ev.filter((e) => /replanned|diagnosed|transient|needs_decision|budget|mission_done|task_passed/.test(e.kind))) console.log(`  [${e.kind}] ${String(e.message).replace(/\n/g, ' ').slice(0, 220)}`);
  try { console.log('panel AI calls:', fs.readFileSync(path.join(SIM, 'panel-ai.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).kind).join(',')); } catch {}
} catch (e) { console.error('LIVE RUN ERROR', e); code = 1; } finally { server.kill(); }
console.log('logs:', SIM);
process.exit(code);
