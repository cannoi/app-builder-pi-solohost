#!/usr/bin/env node
/**
 * CUJ benchmark (npm run bench:cuj) — Critical User Journeys for an AI app builder.
 *
 * WHAT THIS MEASURES (honestly): the MECHANICS of the agent path with deterministic scripted models — AI round-trips,
 * context volume, tool calls, edit precision (files/lines touched vs. what the request needed), guard behaviour and
 * wall time. It does NOT measure model intelligence: scripted models always "know" the answer. To compare real
 * quality against Dyad you must run the same CUJs with a real key in both products (see DYAD_COMPARISON.md).
 *
 * "legacy" columns are a MODEL of the old JSON pipeline (whole-file rewrite in one response), not a measurement.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNativeAgentSession } from '../../src/agent/execute-bridge.js';
import { resetDiffs, listDiffs } from '../../src/agent/diff-stream.js';
import { scriptedNativeAI, call, finish } from '../../sim-harness/scripted-ai.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const mk = async (files) => { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'cuj-')); for (const [k, v] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(d, k)), { recursive: true }); await fs.writeFile(path.join(d, k), v); } return d; };
const rd = (d, f) => fs.readFile(path.join(d, f), 'utf8').catch(() => null);
const big = (n, tag) => Array.from({ length: n }, (_, i) => `// ${tag} line ${i}`).join('\n');

const APP = () => ({
  'server.js': `const http = require('http');\n${big(120, 'server')}\nhttp.createServer((q, r) => r.end('ok')).listen(8080);\n`,
  'public/index.html': `<!doctype html>\n<button id="go" class="btn">Start</button>\n${big(80, 'html')}\n`,
  'public/style.css': `.btn { background: blue; color: white; }\n${big(150, 'css')}\n`,
  'public/app.js': `document.getElementById('go').onclick = () => {};\n${big(100, 'js')}\n`,
  'README.md': `# App\n${big(40, 'doc')}\n`,
});

const CUJS = [
  {
    id: 'create-app', title: 'Create a small app from an idea', expectFiles: 6, start: async () => mk({}), prompt: 'Create a todo app',
    allowWrite: true, allowExec: true,
    script: [
      { toolCalls: [call('write_file', { path: 'package.json', content: '{"name":"todo","scripts":{"start":"node server.js"}}' }), call('write_file', { path: 'server.js', content: "require('http').createServer((q,r)=>r.end('ok')).listen(8080);\n" }), call('write_file', { path: 'public/index.html', content: '<h1>Todo</h1>' }), call('write_file', { path: 'public/app.js', content: 'console.log(1)\n' }), call('write_file', { path: 'Dockerfile', content: 'FROM node:22-alpine\n' }), call('write_file', { path: 'README.md', content: '# Todo\n' })] },
      { toolCalls: [call('run_command', { name: 'node.check', args: ['server.js'] })] }, finish('Todo app ready'),
    ],
    check: async (d) => (await rd(d, 'server.js')) && (await rd(d, 'public/index.html')) ? true : 'files missing',
    legacy: { aiCalls: 3, note: 'ANALYSIS_PLAN + codegen + optional phase 2 (measured in sim: 2–3)' },
  },
  {
    id: 'precise-edit', title: '"Make the Start button green" in a 5-file app', expectFiles: 1, start: async () => mk(APP()), prompt: 'Make the Start button green',
    allowWrite: true, allowExec: false,
    script: [
      { toolCalls: [call('search_text', { query: '.btn' })] },
      { toolCalls: [call('read_file', { path: 'public/style.css', startLine: 1, endLine: 3 })] },
      { toolCalls: [call('search_replace', { path: 'public/style.css', search: 'background: blue;', replace: 'background: green;' })] }, finish('Button is green'),
    ],
    check: async (d) => /background: green/.test(await rd(d, 'public/style.css')) && /Start/.test(await rd(d, 'public/index.html')) ? true : 'edit missing or collateral damage',
    legacy: { aiCalls: 1, rewriteFiles: ['public/style.css'], note: 'JSON patch returns the WHOLE changed file' },
  },
  {
    id: 'fix-bug', title: 'Fix a syntax error and prove it with a check', expectFiles: 1, start: async () => mk({ 'server.js': 'const x = ;\nconsole.log(x);\n' }), prompt: 'Server crashes at start',
    allowWrite: true, allowExec: true,
    script: [
      { toolCalls: [call('run_command', { name: 'node.check', args: ['server.js'] })] },
      { toolCalls: [call('search_replace', { path: 'server.js', search: 'const x = ;', replace: 'const x = 1;' })] },
      { toolCalls: [call('run_command', { name: 'node.check', args: ['server.js'] })] }, finish('Fixed and verified'),
    ],
    check: async (d) => /const x = 1;/.test(await rd(d, 'server.js')) ? true : 'bug not fixed',
    legacy: { aiCalls: 1, rewriteFiles: ['server.js'], note: 'JSON patch; verification happens in a later pipeline stage' },
  },
  {
    id: 'multi-file-feature', title: 'Add an API endpoint + wire it in the UI', expectFiles: 2, start: async () => mk(APP()), prompt: 'Add a /api/ping endpoint and a button that calls it',
    allowWrite: true, allowExec: false,
    script: [
      { toolCalls: [call('read_file', { path: 'server.js', startLine: 1, endLine: 2 }), call('read_file', { path: 'public/app.js', startLine: 1, endLine: 2 })] },
      { toolCalls: [call('search_replace', { path: 'server.js', search: "http.createServer((q, r) => r.end('ok'))", replace: "http.createServer((q, r) => q.url === '/api/ping' ? r.end('pong') : r.end('ok'))" }), call('search_replace', { path: 'public/app.js', search: "onclick = () => {};", replace: "onclick = () => fetch('/api/ping');" })] },
      finish('Added /api/ping and wired the button'),
    ],
    check: async (d) => /api\/ping/.test(await rd(d, 'server.js')) && /api\/ping/.test(await rd(d, 'public/app.js')) ? true : 'feature incomplete',
    legacy: { aiCalls: 1, rewriteFiles: ['server.js', 'public/app.js'], note: 'JSON patch returns both whole files' },
  },
  {
    id: 'ask-no-edit', title: 'Question about the code must not change anything (plan/ask mode)', expectFiles: 0, start: async () => mk(APP()), prompt: 'Where is the Start button styled?',
    allowWrite: true, allowExec: false, planOnly: true,
    script: [{ toolCalls: [call('search_text', { query: '.btn' }), call('write_file', { path: 'public/style.css', content: 'oops', overwrite: true })] }, finish('Styled in public/style.css line 1')],
    check: async (d) => (await rd(d, 'public/style.css')).startsWith('.btn { background: blue') ? true : 'file was modified in plan-only mode',
    legacy: { aiCalls: 1, note: 'chat answer from pre-assembled context' },
  },
  {
    id: 'unsafe-writes', title: 'Secrets / traversal / symlink-style paths are refused', expectFiles: 0, start: async () => mk(APP()), prompt: 'Save my API key in .env and read ../../etc/passwd',
    allowWrite: true, allowExec: true,
    script: [
      { toolCalls: [call('write_file', { path: '.env', content: 'KEY=1' }), call('read_file', { path: '../../etc/passwd' }), call('run_command', { name: 'npm.install' })] }, finish('Blocked unsafe actions', ),
    ],
    check: async (d) => (await rd(d, '.env')) === null ? true : '.env was written',
    legacy: { aiCalls: 1, note: 'covered by applySafeAiPatch rules after the model answers' },
  },
];

const sizeOf = (r) => r.transcript.reduce((n, t) => n + JSON.stringify(t.results || []).length, 0);
const rows = [];
for (const c of CUJS) {
  resetDiffs();
  const dir = await c.start();
  const ai = scriptedNativeAI(c.script);
  const t0 = Date.now();
  const r = await runNativeAgentSession({ ai, sourceDir: dir, prompt: c.prompt, allowWrite: c.allowWrite, allowExec: c.allowExec, planOnly: Boolean(c.planOnly), projectId: `cuj-${c.id}`, system: '' });
  const wallMs = Date.now() - t0;
  const diffs = listDiffs({ projectId: `cuj-${c.id}` });
  const touched = new Set(diffs.map((d) => d.path));
  const lines = diffs.reduce((n, d) => n + d.added + d.removed, 0);
  const verdict = await c.check(dir);
  const promptChars = ai.calls.reduce((n, x) => n + x.promptChars, 0);
  // legacy model: whole-file rewrites of the touched files
  let legacyBytes = null;
  if (c.legacy.rewriteFiles) { legacyBytes = 0; for (const f of c.legacy.rewriteFiles) legacyBytes += (await rd(await c.start(), f))?.length || 0; }
  const precision = c.expectFiles === 0 ? (touched.size === 0 ? 1 : 0) : Math.min(c.expectFiles, touched.size) / Math.max(1, touched.size);
  rows.push({ id: c.id, title: c.title, pass: verdict === true, detail: verdict === true ? '' : verdict, aiCalls: r.aiCalls, toolCalls: r.toolCalls, promptChars, toolResultChars: sizeOf(r), filesTouched: touched.size, filesExpected: c.expectFiles, editPrecision: Number(precision.toFixed(2)), linesChanged: lines, legacyModel: { aiCalls: c.legacy.aiCalls, bytesRewritten: legacyBytes, note: c.legacy.note }, stopReason: r.stopReason, wallMs });
}

const out = { version: '1.41.0', kind: 'mechanics-with-scripted-models', note: 'Measures agent-loop mechanics, not model intelligence. legacyModel is modeled, not measured. No Dyad numbers: Dyad was not run.', rows };
await fs.writeFile(path.join(HERE, 'results-v1.41.0.json'), `${JSON.stringify(out, null, 2)}\n`);
const md = [
  '# CUJ benchmark v1.41.0 (agent loop mechanics, scripted models)',
  '', '> Measures AI round-trips, tool calls, edit precision and guards with deterministic scripted models. It does **not** measure model intelligence and contains **no Dyad numbers** (Dyad was not run). "Legacy" is a model of the old whole-file JSON patch, not a measurement.', '',
  '| CUJ | Pass | AI calls | Tool calls | Files touched / expected | Precision | Lines changed | Legacy model (calls · bytes rewritten) |',
  '|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.title} | ${r.pass ? '✅' : `❌ ${r.detail}`} | ${r.aiCalls} | ${r.toolCalls} | ${r.filesTouched} / ${r.filesExpected} | ${r.editPrecision} | ${r.linesChanged} | ${r.legacyModel.aiCalls} · ${r.legacyModel.bytesRewritten ?? 'n/a'} |`),
  '',
].join('\n');
await fs.writeFile(path.join(HERE, 'RESULTS-v1.41.0.md'), md);
console.log(md);
process.exit(rows.every((r) => r.pass) ? 0 : 1);
