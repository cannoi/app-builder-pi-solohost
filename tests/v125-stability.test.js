// v1.25 — stability & quality upgrade: brief hygiene, template escaping, scope, redaction, skeleton guard,
// JobQueue abort, Pause/Resume state machine, and two sample apps (milk tea + POS) generated end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import { PanelService } from '../src/panel/service.js';
import { renderTemplateText, checkSyntaxFiles, jsSyntaxError } from '../src/templates/render.js';
import { scaffoldFromTemplate } from '../src/projects/generator.js';
import { copySourceTree, matchTemplates } from '../src/templates/library.js';
import { selectRealTemplate } from '../src/templates/select-real.js';
import { cleanBriefText, stripMetaPrefix, extractStructuredBrief, hasExplicitAiAppIntent } from '../src/panel/brief.js';
import { expandAllowedPaths, extractErrorFilePaths } from '../src/panel/scope.js';
import { redactDeep, redactText } from '../src/panel/redact.js';
import { detectSkeletonUi, runApiRoundTrip } from '../src/quality/skeleton-guard.js';
import { generateCodeMultiPhase } from '../src/jobs/multi-phase-codegen.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATES = path.join(ROOT, 'templates');
const tmp = (p = 'v125-') => fs.mkdtemp(path.join(os.tmpdir(), p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = { info() {}, warn() {}, error() {}, debug() {} };

// ───────────── 1. brief hygiene ─────────────
test('meta prefix and coordinator chatter never reach the technical brief', () => {
  const dirty = "Implement the user's request using the approach accepted in the AI Panel conversation: Build a milk tea shop app";
  assert.equal(cleanBriefText(dirty), 'Build a milk tea shop app');
  assert.doesNotMatch(stripMetaPrefix(dirty), /AI Panel|approach accepted/i);
  const brief = extractStructuredBrief({
    messages: [
      { role: 'user', content: 'I want an app to sell milk tea with toppings and a cart' },
      { role: 'assistant', content: "Hello! I'm your AI Panel Coordinator.\nGreat idea!\n- Menu screen with drinks\n- Topping picker\n- Cart and checkout\nWould you like to proceed?" },
    ],
    confirmMsg: 'ok do it',
  });
  assert.match(brief.goal, /milk tea/);
  assert.match(brief.goal, /Topping picker/);
  assert.doesNotMatch(brief.goal, /Coordinator|Hello|Would you like|Agreed direction/i);
  assert.equal(brief.domain, 'commerce-fnb');
  assert.equal(hasExplicitAiAppIntent("Implement the user's request using the approach accepted in the AI Panel conversation: sell milk tea"), false);
  assert.equal(hasExplicitAiAppIntent('Build an AI agent chatbot for support'), true);
});

// ───────────── 2. template engine ─────────────
test("template substitution with ' and \" keeps every generated JS file syntactically valid", async () => {
  const nasty = { name: "Tom's \"Best\" Tea </script>", slug: 'toms-tea', summary: "user's phone & `ticks` ${x}", idea: "line1\nuser's idea" };
  const dest = await tmp();
  const files = await scaffoldFromTemplate(TEMPLATES, dest, nasty);
  assert.ok(files.length > 0);
  assert.deepEqual(await checkSyntaxFiles(dest, files), []);
  for (const f of files.filter((x) => /\.html$/.test(x))) {
    const html = await fs.readFile(path.join(dest, f), 'utf8');
    assert.doesNotMatch(html, /<title>[^<]*<\/script>/i);
  }
  await fs.rm(dest, { recursive: true, force: true });
});

test('context-aware rendering: string literals, bare expressions, HTML, JSON', () => {
  const vars = { APP_NAME: "O'Neil \"Cafe\"" };
  const js = renderTemplateText("const a='{{APP_NAME}}'; const b=\"{{APP_NAME}}\"; const c={{APP_NAME}}; const d=`x {{APP_NAME}}`;", 'src/server.js', vars);
  assert.equal(jsSyntaxError(js), null);
  assert.equal(jsSyntaxError(renderTemplateText('{"name":"{{APP_NAME}}"}', 'package.json', vars).replace(/^/, 'x=')), null);
  assert.doesNotThrow(() => JSON.parse(renderTemplateText('{"name":"{{APP_NAME}}"}', 'package.json', vars)));
  assert.match(renderTemplateText('<h1>{{APP_NAME}}</h1>', 'public/index.html', vars), /O&#39;Neil &quot;Cafe&quot;/);
});

test('copySourceTree patches an unparsable template file in place instead of shipping a SyntaxError', async () => {
  const src = await tmp('v125-src-'); const dest = await tmp('v125-dst-');
  // Placeholder outside any string AND inside a regex literal: the scanner cannot see regexes, so rendering may break it.
  await fs.writeFile(path.join(src, 'server.js'), "const re = /{{APP_NAME}}'/;\nexport default re;\n");
  const files = await copySourceTree(src, dest, { APP_NAME: "it's \"x\"" });
  assert.deepEqual(files.syntaxErrors, []);
  assert.equal(jsSyntaxError(await fs.readFile(path.join(dest, 'server.js'), 'utf8')), null);
  await Promise.all([fs.rm(src, { recursive: true, force: true }), fs.rm(dest, { recursive: true, force: true })]);
});

test('selectRealTemplate: business apps never land on std-ai-agents because of "AI Panel" wording', async () => {
  const dirty = "Implement the user's request using the approach accepted in the AI Panel conversation: Create a milk tea shop app with menu, toppings and cart";
  const sel = await selectRealTemplate(TEMPLATES, dirty, { requireNetworkForThin: true });
  assert.notEqual(sel.templateId, 'std-ai-agents');
  assert.notEqual(sel.match?.selected_template_id, 'std-ai-agents');
  const pos = await selectRealTemplate(TEMPLATES, 'Quản lý bán hàng POS: sản phẩm, đơn hàng, tồn kho', {});
  assert.notEqual(pos.templateId, 'std-ai-agents');
  const m = await matchTemplates(TEMPLATES, dirty);
  assert.ok(!m.matched_requirements.some((x) => /ai-agents/.test(x)));
});

// ───────────── 3. scope & redaction ─────────────
test('repair tasks may touch the file named by their own error evidence', () => {
  const evidence = { summary: "SyntaxError: Unexpected identifier 's' at /app/data/projects/shop/src/server.js:14:20" };
  const scope = expandAllowedPaths({ allowedPaths: ['public/**'] }, { builderMode: 'DIAGNOSE_AND_FIX', evidence, allowEvidenceExpand: true });
  assert.ok(scope.allowedPaths.includes('src/server.js'));
  assert.deepEqual(extractErrorFilePaths('Error at .env:3 and node_modules/x/index.js:2'), []);
  const noRepair = expandAllowedPaths({ allowedPaths: ['public/**'] }, { builderMode: 'IMPLEMENT', allowEvidenceExpand: true });
  assert.deepEqual(noRepair.allowedPaths, ['public/**']);
});

test('redaction keeps ordinary plan text and keys, still masks real secrets', () => {
  const out = redactDeep({ passwordField: 'text', tokenRefreshScreen: 'Login screen', goal: 'login form with password and token fields', apiKey: 'abcdef123456', password: 'hunter22' });
  assert.equal(out.passwordField, 'text');
  assert.equal(out.tokenRefreshScreen, 'Login screen');
  assert.equal(out.goal, 'login form with password and token fields');
  assert.equal(out.apiKey, '[REDACTED]');
  assert.equal(out.password, '[REDACTED]');
  assert.match(redactText('key sk-abcdefghijklmnop1234 here'), /\[REDACTED\]/);
});

// ───────────── 4. skeleton guard + API round trip ─────────────
const MILK_TEA_FILES = [
  { path: 'package.json', content: '{"name":"milk-tea","type":"module","scripts":{"start":"node src/server.js"}}' },
  { path: 'src/server.js', content: crudServer('orders', 'menu') },
  { path: 'public/index.html', content: '<!doctype html><html lang="vi"><body><h1>Trà sữa</h1><form id="f"><input name="name"><input name="price"><button>Thêm món</button></form><ul id="list"></ul><script src="app.js"></script></body></html>' },
  { path: 'public/app.js', content: "async function load(){const r=await fetch('/api/menu');const d=await r.json();document.getElementById('list').innerHTML=d.map(x=>`<li>${x.name}</li>`).join('');}\ndocument.getElementById('f').onsubmit=async(e)=>{e.preventDefault();await fetch('/api/menu',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:e.target.name.value,price:Number(e.target.price.value)})});load();};load();" },
];
const POS_FILES = [
  { path: 'package.json', content: '{"name":"pos","type":"module","scripts":{"start":"node src/server.js"}}' },
  { path: 'src/server.js', content: crudServer('products', 'orders') },
  { path: 'public/index.html', content: '<!doctype html><html><body><h1>POS</h1><form id="f"><input name="name"><input name="price"><button>Add product</button></form><table id="t"></table><script src="app.js"></script></body></html>' },
  { path: 'public/app.js', content: "async function load(){const r=await fetch('/api/products');const d=await r.json();document.getElementById('t').innerHTML=d.map(x=>`<tr><td>${x.name}</td></tr>`).join('');}\ndocument.getElementById('f').onsubmit=async(e)=>{e.preventDefault();await fetch('/api/products',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:e.target.name.value,price:Number(e.target.price.value)})});load();};load();" },
];

function crudServer(...resources) {
  return `import http from 'node:http';
import fs from 'node:fs';
const FILE = new URL('../data/db.json', import.meta.url);
fs.mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
const db = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
const TMP = new URL('../data/db.json.tmp', import.meta.url);
const save = () => { fs.writeFileSync(TMP, JSON.stringify(db)); fs.renameSync(TMP, FILE); };
let seq = Date.now();
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('content-type', 'application/json');
  if (u.pathname === '/health') { res.end('{"ok":true}'); return; }
  const m = u.pathname.match(/^\\/api\\/(${resources.join('|')})(?:\\/(\\d+))?$/);
  if (!m) { res.statusCode = 404; res.end('{}'); return; }
  const [, name, id] = m; db[name] ||= [];
  if (req.method === 'GET') { res.end(JSON.stringify(db[name])); return; }
  if (req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const d = JSON.parse(b || '{}'); const it = { id: ++seq, name: d.name, price: d.price }; db[name].push(it); save(); res.statusCode = 201; res.end(JSON.stringify(it)); }); return; }
  if (req.method === 'DELETE' && id) { db[name] = db[name].filter((x) => String(x.id) !== id); save(); res.end('{"ok":true}'); return; }
  res.statusCode = 405; res.end('{}');
}).listen(Number(process.env.PORT) || 8080, '127.0.0.1');
`;
}

test('a status/"Checking health…" page is detected as a skeleton; a real UI is not', async () => {
  const skel = await tmp();
  await fs.mkdir(path.join(skel, 'public'), { recursive: true });
  await fs.writeFile(path.join(skel, 'public/index.html'), '<h1>App</h1><p id="s">Checking health...</p><script>fetch("/health")</script>');
  assert.equal((await detectSkeletonUi(skel)).skeleton, true);
  const real = await tmp();
  for (const f of MILK_TEA_FILES) { await fs.mkdir(path.dirname(path.join(real, f.path)), { recursive: true }); await fs.writeFile(path.join(real, f.path), f.content); }
  assert.equal((await detectSkeletonUi(real)).skeleton, false);
  await Promise.all([skel, real].map((d) => fs.rm(d, { recursive: true, force: true })));
});

for (const [label, files, idea, resource] of [
  ['milk tea shop (menu + toppings + cart)', MILK_TEA_FILES, 'Bán trà sữa có menu, topping và giỏ hàng', 'menu'],
  ['POS sales management (products + orders)', POS_FILES, 'Quản lý bán hàng POS: sản phẩm và đơn hàng', 'products'],
]) {
  test(`sample app "${label}": 2-call generation -> real UI/API, not a skeleton, API round-trip passes`, async (t) => {
    const dest = await tmp();
    t.after(() => fs.rm(dest, { recursive: true, force: true }));
    let aiCalls = 0;
    const ai = { completeJson: async () => { aiCalls += 1; return { json: { files }, provider: 'test' }; } };
    const out = await generateCodeMultiPhase({ ai, project: { id: 'p', name: label, idea }, plan: { screens: [], user_stories: [] }, dest, emit: () => {}, allowFallback: false });
    assert.ok(aiCalls <= 2, `at most 2 AI calls (got ${aiCalls})`);
    assert.ok(out.files.includes('public/index.html') && out.files.includes('src/server.js'));
    assert.equal((await detectSkeletonUi(dest)).skeleton, false);
    assert.deepEqual(await checkSyntaxFiles(dest, out.files), []);
    const rt = await runApiRoundTrip(dest);
    assert.equal(rt.ok, true, rt.summary);
    assert.equal(rt.status, 'PASSED');
    assert.ok(rt.steps.some((s) => s.step.startsWith('POST') && s.status === 201));
    assert.ok(rt.steps.some((s) => s.step.startsWith(`GET /api/${resource}`)));
  });
}

test('API round-trip fails when records are not persisted (GET does not return what POST created)', async (t) => {
  const dest = await tmp(); t.after(() => fs.rm(dest, { recursive: true, force: true }));
  await fs.mkdir(path.join(dest, 'src'), { recursive: true });
  await fs.writeFile(path.join(dest, 'src/server.js'), `import http from 'node:http';
http.createServer((req, res) => { res.setHeader('content-type','application/json');
  if (req.url === '/health') return res.end('{"ok":true}');
  if (req.url === '/api/notes' && req.method === 'POST') { res.statusCode = 201; return res.end('{"id":1}'); }
  if (req.url === '/api/notes') return res.end('[]');
  res.statusCode = 404; res.end('{}'); }).listen(Number(process.env.PORT) || 8080, '127.0.0.1');`);
  const rt = await runApiRoundTrip(dest);
  assert.equal(rt.ok, false);
  assert.equal(rt.code, 'API_ROUNDTRIP_FAILED');
});

// ───────────── 5. JobQueue abort ─────────────
test('JobQueue.requestCancel aborts the running job and frees isProjectBusy immediately', async (t) => {
  const prevParallel = process.env.AGENT_PARALLEL;
  process.env.AGENT_PARALLEL = '0';
  const dir = await tmp(); const db = openDb(dir);
  t.after(async () => {
    if (prevParallel === undefined) delete process.env.AGENT_PARALLEL;
    else process.env.AGENT_PARALLEL = prevParallel;
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const jobs = new JobQueue({ db, log });
  let sawAbort = false;
  jobs.on('slow', (job, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { sawAbort = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
    setTimeout(() => resolve({ ok: true }), 5000);
  }));
  const job = jobs.enqueue({ type: 'slow', projectId: 'p1', payload: {} });
  const running = jobs.kick(job);
  await sleep(40);
  assert.equal(jobs.countActiveForProject('p1'), 1);
  assert.equal(jobs.isProjectBusy('p1'), true);
  const cancelled = jobs.requestCancel(job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(jobs.countActiveForProject('p1'), 0);
  assert.equal(jobs.isProjectBusy('p1'), false, 'busy slot released at once, no zombie in `active`');
  await running;
  assert.equal(sawAbort, true);
  assert.equal(jobs.get(job.id).status, 'cancelled', 'abort-rejection must not overwrite the cancelled state with failed');
  assert.equal(jobs.controllers.size, 0);
});

// ───────────── 6. Pause / Resume ─────────────
test('Pause mid-task then Resume continues from the interrupted task without zombie jobs or duplicate loops', async (t) => {
  const dir = await tmp(); const db = openDb(dir);
  t.after(async () => { db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const jobs = new JobQueue({ db, log });
  const started = []; let slowRuns = 0;
  jobs.on('mission_task', (job, { signal }) => new Promise((resolve, reject) => {
    const id = job.payload.taskId; started.push([id, job.id]);
    const finish = () => resolve({ status: 'passed', filesChanged: [`${id}.js`], checks: [{ name: 'ok', pass: true }], errors: [] });
    if (id !== 't2') { setTimeout(finish, 10); return; }
    slowRuns += 1;
    if (slowRuns > 1) { setTimeout(finish, 20); return; }
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    setTimeout(finish, 3000);
  }));
  const ai = { status: () => ({ configured: true, primary: 'gemini', hub: { connections: [] } }), async complete({ task }) { return { json: task === 'PANEL_EVAL' ? { decision: 'passed' } : {}, text: 'ok', provider: 'gemini', model: 'm1' }; } };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  svc.dispatcher.pollIntervalMs = 10;
  const m = await svc.createMission({ projectKey: '_general', goal: 'Pause test', tasks: [
    { id: 't1', title: 'One', goal: 'one', risk: 'low', dependsOn: [] },
    { id: 't2', title: 'Two (slow)', goal: 'two', risk: 'low', dependsOn: ['t1'] },
    { id: 't3', title: 'Three', goal: 'three', risk: 'low', dependsOn: ['t2'] },
  ] });
  await svc.dispatcher.approve(m.id, { autoRun: true, approvedByUser: true, planHash: m.planHash });
  for (let i = 0; i < 100 && !svc.store.getMission(m.id).tasks.find((x) => x.id === 't2' && x.status === 'running'); i += 1) await sleep(20);
  const oldJob = svc.store.getMission(m.id).tasks.find((x) => x.id === 't2').jobId;
  assert.ok(oldJob);

  await svc.dispatcher.pause(m.id);
  const paused = svc.store.getMission(m.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.tasks.find((x) => x.id === 't2').status, 'paused');
  assert.equal(paused.tasks.find((x) => x.id === 't2').jobId, null, 'no cancelled jobId left on the paused task (UI would watch it forever)');
  assert.equal(jobs.get(oldJob).status, 'cancelled');
  assert.equal(jobs.isProjectBusy(null), false);

  await svc.dispatcher.resume(m.id, { autoRun: true });
  for (let i = 0; i < 200 && svc.store.getMission(m.id).status !== 'done'; i += 1) await sleep(25);
  const done = svc.store.getMission(m.id);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.tasks.map((x) => x.status), ['passed', 'passed', 'passed']);
  const t2Jobs = started.filter(([id]) => id === 't2');
  assert.equal(t2Jobs.length, 2, 'the interrupted task ran again exactly once after Resume');
  assert.notEqual(t2Jobs[1][1], oldJob, 'Resume uses a fresh job, never the cancelled one');
  assert.equal(started.filter(([id]) => id === 't1').length, 1, 'completed tasks are not re-run');
  assert.equal(svc.dispatcher.isLoopActive(m.id), false);
});

test('a quick Pause→Resume is not swallowed by the stopping loop', async (t) => {
  const dir = await tmp(); const db = openDb(dir);
  t.after(async () => { db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const jobs = new JobQueue({ db, log });
  let runs = 0;
  jobs.on('mission_task', (job, { signal }) => new Promise((resolve, reject) => {
    runs += 1;
    if (runs === 1) { signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); setTimeout(resolve, 3000); return; }
    setTimeout(() => resolve({ status: 'passed', filesChanged: ['a.js'], checks: [{ name: 'ok', pass: true }], errors: [] }), 10);
  }));
  const ai = { status: () => ({ configured: true, primary: 'gemini', hub: { connections: [] } }), async complete() { return { json: { decision: 'passed' }, text: 'ok', provider: 'gemini', model: 'm1' }; } };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  svc.dispatcher.pollIntervalMs = 10;
  const m = await svc.createMission({ projectKey: '_general', goal: 'Quick resume', tasks: [{ id: 't1', title: 'One', goal: 'one', risk: 'low', dependsOn: [] }] });
  await svc.dispatcher.approve(m.id, { autoRun: true, approvedByUser: true, planHash: m.planHash });
  for (let i = 0; i < 100 && runs < 1; i += 1) await sleep(10);
  await svc.dispatcher.pause(m.id);
  await svc.dispatcher.resume(m.id, { autoRun: true }); // immediately, while the old loop is still unwinding
  for (let i = 0; i < 200 && svc.store.getMission(m.id).status !== 'done'; i += 1) await sleep(25);
  assert.equal(svc.store.getMission(m.id).status, 'done');
  assert.equal(runs, 2);
});
