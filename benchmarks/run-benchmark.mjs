#!/usr/bin/env node
/**
 * P0–P5 Behavioral Benchmark Runner.
 *
 * Modes:
 *   node benchmarks/run-benchmark.mjs --mode=baseline-verify
 *   node benchmarks/run-benchmark.mjs --mode=real-ai [--suite=main|hidden|all] [--limit=N]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/storage/db.js';
import { runStaticTests } from '../src/testing/engine.js';
import { BUGGY_APPS, CREATE_PROMPTS } from './fixtures.mjs';
import { HIDDEN_BUGGY_APPS, HIDDEN_CREATE_PROMPTS } from './hidden-holdout.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const mode = arg('mode', 'baseline-verify');
const suite = arg('suite', 'main');
const kindFilter = arg('kind', 'all');
const onlyId = arg('only', '');
const limit = Number(arg('limit', '0')) || 0;

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeZipBuffer(filesMap) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [rel, raw] of Object.entries(filesMap)) {
    const name = Buffer.from(rel.replace(/\\/g, '/'), 'utf8');
    const data = Buffer.from(String(raw ?? ''), 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  const count = Object.keys(filesMap).length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function bootFixtureApp(appDir) {
  let child = null;
  let port = await freePort();
  async function start() {
    port = await freePort();
    child = spawn(process.execPath, ['src/server.js'], {
      cwd: appDir,
      env: { PATH: process.env.PATH || '', PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    for (let i = 0; i < 30; i += 1) {
      if (child.exitCode != null) throw new Error(`App exited(${child.exitCode}): ${stderr.slice(0, 300)}`);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(400) });
        if (r.ok || r.status < 500) return `http://127.0.0.1:${port}`;
      } catch { /* waiting */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`App boot timeout on port ${port}: ${stderr.slice(0, 300)}`);
  }
  async function stop() {
    if (!child) return;
    try { child.kill('SIGTERM'); } catch {}
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      new Promise((r) => setTimeout(r, 800)),
    ]);
    try { child.kill('SIGKILL'); } catch {}
    child = null;
  }
  const url = await start();
  return {
    url,
    restartServer: async () => { await stop(); return start(); },
    stop,
  };
}

async function verifyBaselineFixtures(list) {
  const rows = [];
  for (const fx of list) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p0-fx-${fx.id}-`));
    let appProc = null;
    try {
      for (const [rel, content] of Object.entries(fx.files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
      }
      const statRes = await runStaticTests(dir);
      let behaviorOk = false;
      let behaviorErr = '';
      try {
        appProc = await bootFixtureApp(dir);
        await fx.verify(appProc.url, { restartServer: appProc.restartServer });
        behaviorOk = true;
      } catch (e) {
        behaviorErr = String(e?.message || e).slice(0, 180);
      }
      const staticFalsePass = statRes?.status === 'passed' && !behaviorOk;
      rows.push({
        id: fx.id,
        behaviorOk,
        staticStatus: statRes?.status || 'unknown',
        staticIssues: statRes?.issues?.length || 0,
        staticFalsePass,
        behaviorErr,
      });
    } finally {
      await appProc?.stop?.().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return rows;
}

async function runRealAiBenchmark() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-realai-'));
  for (const d of ['data', 'ws', 'projects']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
  const srcDb = openDb(path.join(ROOT, 'data'));
  const settingsRows = srcDb.all('SELECT key, value FROM settings');
  srcDb.close();
  const dstDb = openDb(path.join(tmp, 'data'));
  for (const r of settingsRows) dstDb.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', r.key, r.value);
  dstDb.close();
  for (const f of ['ai-provider-hub.credentials.json', 'ai-provider-hub.key', 'ai-provider-hub.models-cache.json']) {
    const srcF = path.join(ROOT, 'data', f);
    if (fs.existsSync(srcF)) fs.copyFileSync(srcF, path.join(tmp, 'data', f));
  }

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND: '127.0.0.1',
      DATA_DIR: path.join(tmp, 'data'),
      WORKSPACE_DIR: path.join(tmp, 'ws'),
      PROJECTS_DIR: path.join(tmp, 'projects'),
      PREVIEW_REQUIRE_BROWSER_TEST: 'false',
      SHFH_ENABLED: '0',
    },
    stdio: ['ignore', fs.openSync(path.join(tmp, 'server.log'), 'w'), 'inherit'],
  });
  const post = async (p, body) => (await fetch(baseUrl + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();
  const get = async (p) => (await fetch(baseUrl + p)).json();
  async function waitJob(id, maxMs = 150000) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      const j = await get(`/api/jobs/${id}`);
      if (['done', 'failed', 'cancelled', 'paused', 'needs_action', 'incomplete', 'waiting_retry'].includes(String(j.status || '').toLowerCase())) return j;
      await new Promise((r) => setTimeout(r, 400));
    }
    return { status: 'timeout', error: 'benchmark timeout' };
  }

  try {
    for (let i = 0; i < 60; i += 1) {
      try { const h = await get('/health'); if (h.status === 'ok') break; } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    const rawBugs = suite === 'hidden' ? HIDDEN_BUGGY_APPS : (suite === 'all' ? [...BUGGY_APPS, ...HIDDEN_BUGGY_APPS] : BUGGY_APPS);
    let bugs = kindFilter === 'create' ? [] : (onlyId ? rawBugs.filter((x) => x.id === onlyId) : rawBugs);
    if (limit > 0) bugs = bugs.slice(0, limit);
    const rawCreates = suite === 'hidden' ? HIDDEN_CREATE_PROMPTS : (suite === 'all' ? [...CREATE_PROMPTS, ...HIDDEN_CREATE_PROMPTS] : CREATE_PROMPTS);
    let creates = kindFilter === 'bugfix' ? [] : (onlyId ? rawCreates.filter((x) => x.id === onlyId) : rawCreates);
    if (limit > 0) creates = creates.slice(0, Math.min(limit, creates.length));

    const results = [];
    for (const fx of bugs) {
      const started = Date.now();
      const fd = new FormData();
      fd.append('file', new Blob([makeZipBuffer(fx.files)], { type: 'application/zip' }), `${fx.id}.zip`);
      fd.append('idea', fx.title || fx.id);
      fd.append('improve', 'false');
      const impRes = await (await fetch(`${baseUrl}/api/projects/import`, { method: 'POST', body: fd })).json();
      const impJob = await waitJob(impRes.jobId, 60000);
      const projectList = await get('/api/projects');
      const arr = projectList.projects || projectList;
      const proj = arr.find((x) => x.id === impJob.project_id || x.id === impJob.result?.project?.id) || arr[arr.length - 1];
      const realSrc = path.join(tmp, 'projects', proj.slug, 'source');
      for (const [rel, content] of Object.entries(fx.files)) {
        const abs = path.join(realSrc, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
      }
      const run = await post(`/api/projects/${proj.id}/improve`, { feedback: fx.feedback, fastUiEdit: false });
      const job = await waitJob(run.jobId, 180000);
      const claimedSuccess = job.status === 'done' && job.result?.outcome !== 'FAILED' && job.result?.outcome !== 'NO_CHANGE';
      let verified = false;
      let verifyErr = '';
      let proc = null;
      try {
        proc = await bootFixtureApp(realSrc);
        await fx.verify(proc.url, { restartServer: proc.restartServer });
        verified = true;
      } catch (e) {
        verifyErr = String(e?.message || e).slice(0, 180);
      } finally {
        await proc?.stop?.().catch(() => {});
      }
      const rec = {
        kind: 'bugfix',
        id: fx.id,
        jobStatus: job.status,
        jobError: job.error ? String(job.error).slice(0, 120) : '',
        claimedSuccess,
        verified,
        falseSuccess: claimedSuccess && !verified,
        aiCalls: Number(job.result?.aiCalls || job.result?.execution?.aiCalls || job.result?.tokenSummary?.aiCalls || 0),
        tokens: Number(job.result?.tokensUsed || job.result?.tokenUsage || job.result?.tokenSummary?.totalTokens || 0),
        ms: Date.now() - started,
        verifyErr,
      };
      results.push(rec);
      console.error(`[bench] ${rec.id} status=${rec.jobStatus} verified=${rec.verified} ai=${rec.aiCalls} tok=${rec.tokens} ms=${rec.ms}`);
    }

    for (const c of creates) {
      const started = Date.now();
      const cr = await post('/api/projects', { idea: c.idea, autoBuild: true, preferTemplate: c.domain ? true : false, skipQuestions: true, uiLocale: c.locale });
      const job = await waitJob(cr.jobId, 180000);
      const projectList = await get('/api/projects');
      const arr = projectList.projects || projectList;
      const targetPid = job.project_id || job.result?.projectId || cr.projectId || null;
      const proj = targetPid ? arr.find((x) => x.id === targetPid) : null;
      const realSrc = proj ? path.join(tmp, 'projects', proj.slug, 'source') : null;
      const claimedSuccess = job.status === 'done';
      let verified = false;
      let verifyErr = '';
      let proc = null;
      if (realSrc && fs.existsSync(path.join(realSrc, 'src/server.js'))) {
        try {
          proc = await bootFixtureApp(realSrc);
          const rootRes = await fetch(proc.url);
          assert.equal(rootRes.status, 200);
          verified = true;
        } catch (e) {
          verifyErr = String(e?.message || e).slice(0, 180);
        } finally {
          await proc?.stop?.().catch(() => {});
        }
      } else {
        verifyErr = job.error ? String(job.error).slice(0, 140) : 'src/server.js missing';
      }
      const rec = {
        kind: 'create',
        id: c.id,
        jobStatus: job.status,
        jobError: job.error ? String(job.error).slice(0, 120) : '',
        claimedSuccess,
        verified,
        falseSuccess: claimedSuccess && !verified,
        aiCalls: Number(job.result?.aiCalls || job.result?.tokenSummary?.aiCalls || 0),
        tokens: Number(job.result?.tokensUsed || job.result?.tokenSummary?.totalTokens || 0),
        ms: Date.now() - started,
        verifyErr,
      };
      results.push(rec);
      console.error(`[bench] ${rec.id} status=${rec.jobStatus} verified=${rec.verified} ai=${rec.aiCalls} tok=${rec.tokens} ms=${rec.ms}`);
    }

    const passed = results.filter((r) => r.verified).length;
    const falseSuccess = results.filter((r) => r.falseSuccess).length;
    const summary = {
      mode: 'real-ai',
      suite,
      total: results.length,
      passed,
      passRate: +(passed / Math.max(1, results.length) * 100).toFixed(1),
      falseSuccess,
      falseSuccessRate: +(falseSuccess / Math.max(1, results.length) * 100).toFixed(1),
      totalAiCalls: results.reduce((s, r) => s + r.aiCalls, 0),
      totalTokens: results.reduce((s, r) => s + r.tokens, 0),
      avgDurationMs: Math.round(results.reduce((s, r) => s + r.ms, 0) / Math.max(1, results.length)),
      results,
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    server.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (mode === 'baseline-verify') {
  const mainBug = await verifyBaselineFixtures(BUGGY_APPS);
  const hiddenBug = await verifyBaselineFixtures(HIDDEN_BUGGY_APPS);
  const summary = {
    mode: 'baseline-verify',
    mainBugCount: mainBug.length,
    mainAllFailAsExpected: mainBug.every((r) => !r.behaviorOk),
    mainStaticFalsePasses: mainBug.filter((r) => r.staticFalsePass).length,
    hiddenBugCount: hiddenBug.length,
    hiddenAllFailAsExpected: hiddenBug.every((r) => !r.behaviorOk),
    hiddenStaticFalsePasses: hiddenBug.filter((r) => r.staticFalsePass).length,
    mainBug,
    hiddenBug,
  };
  console.log(JSON.stringify(summary, null, 2));
  assert.ok(summary.mainAllFailAsExpected, 'All 10 main buggy apps must initially fail behavioral verification');
  assert.ok(summary.hiddenAllFailAsExpected, 'All 5 hidden buggy apps must initially fail behavioral verification');
} else if (mode === 'real-ai') {
  await runRealAiBenchmark();
} else {
  console.error(`Unknown --mode=${mode}`);
  process.exit(2);
}
