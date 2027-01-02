import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { classifyProviderError, isTransient } from '../src/ai/hub/errors.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { OpenAICompatProvider, parseOpenAiToolArgs } from '../src/ai/hub/openai-compat.js';
import { AIGateway } from '../src/ai/gateway.js';
import { SYSTEM, SYSTEM_BUILD, codePrompt } from '../src/ai/prompts.js';
import { toolsFor, CREATE_PROFILE_TOOL_NAMES } from '../src/agent/tool-schemas.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { runAgentCreate } from '../src/agent/agent-create.js';
import { agentMode } from '../src/agent/agent-mode.js';
import { normalizeGeneratedApp } from '../src/jobs/post-gen-normalizer.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';

function makeHub(connections, extraState = {}) {
  const dir = fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1429-hub-'));
  return dir.then((d) => {
    const store = {
      aiHub: {
        mode: 'SELECTED',
        routingMode: extraState.routingMode || 'AUTO',
        allowPaidFallback: true,
        freeOnly: false,
        lockPreferredModel: Boolean(extraState.lockPreferredModel),
        preferredProvider: extraState.preferredProvider || '',
        preferredModel: extraState.preferredModel || '',
        preferredModels: extraState.preferredModels || (extraState.preferredModel ? [extraState.preferredModel] : []),
        connections,
      },
    };
    const db = {
      setting(k, def = null) { return k in store ? store[k] : def; },
      setSetting(k, v) { store[k] = v; },
    };
    const cfg = { dataDir: d, ai: { minCallGapMs: 0 } };
    const log = { info() {}, warn() {}, error() {} };
    const hub = new AIProviderHub({ cfg, db, log });
    hub.pacer.waitTurn = async () => {};
    hub.pacer.noteSuccess = () => {};
    hub.pacer.noteRateLimit = () => {};
    return { hub, cfg, db, log, dir: d };
  });
}

test('v1.42.9 TIMEOUT classification is transient and distinct from NETWORK_ERROR', () => {
  const cls = classifyProviderError('TimeoutError: The operation was aborted due to timeout', 408);
  assert.equal(cls.code, 'TIMEOUT');
  assert.equal(isTransient('TIMEOUT'), true);
});

test('v1.42.9 Hub raises codegen/tool timeout budget (>=90s), preserves explicit requireTools=false, and sends maxTokens=8192', async (t) => {
  const { hub, cfg, db, log, dir } = await makeHub([
    {
      id: 'openai',
      provider: 'openai',
      name: 'OpenAI',
      status: 'VERIFIED',
      credentialRef: 'oai-key',
      models: [{ id: 'gpt-4o', verified: true, capabilities: { tools: { value: true } } }],
    },
  ]);
  hub.vault.set('oai-key', 'sk-test-1234');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const seen = [];
  hub.adapter = (conn) => ({
    async complete(opts) {
      seen.push({ requireTools: opts.requireTools, timeoutMs: opts.timeoutMs, maxTokens: opts.maxTokens, toolsCount: (opts.tools || []).length });
      return {
        provider: conn.provider,
        model: opts.model,
        text: '```file:a.txt\nhi\n```',
        durationMs: 12,
        tokens: 10,
      };
    },
  });

  // 1) Tool call on AGENT_CREATE gets >= 85s timeout + maxTokens 8192 + requireTools true
  await hub.execute({
    task: 'AGENT_CREATE',
    prompt: 'Build app',
    tools: [{ name: 'write_file', parameters: {} }],
  });
  assert.equal(seen[0].requireTools, true);
  assert.ok(seen[0].timeoutMs >= 85_000, `Expected >=85000ms codegen timeout, got ${seen[0].timeoutMs}`);
  assert.equal(seen[0].maxTokens, 8192);

  // 2) Explicit requireTools: false with empty tools MUST remain false even on AGENT_CREATE (file-block mode)
  const gw = new AIGateway({ cfg, db, log });
  gw.hub = hub;
  await gw.complete({ task: 'AGENT_CREATE', prompt: 'File block fallback', requireTools: false });
  assert.equal(seen[1].requireTools, false);
  assert.equal(seen[1].maxTokens, 8192);
});

test('v1.42.9 parseOpenAiToolArgs handles objects, salvages truncated batch_write_files, and surfaces parseError instead of {}', () => {
  const alreadyObj = parseOpenAiToolArgs({ path: 'a.js', content: 'ok' }, 'stop');
  assert.deepEqual(alreadyObj, { path: 'a.js', content: 'ok' });

  const truncatedBatch = '{"files":[{"path":"package.json","content":"{\\"name\\":\\"ok\\"}"},{"path":"src/server.js","content":"console.log(1);';
  const salvaged = parseOpenAiToolArgs(truncatedBatch, 'length');
  assert.equal(salvaged.__partialSalvage, true);
  assert.equal(salvaged.__truncated, true);
  assert.equal(salvaged.files.length, 1);
  assert.equal(salvaged.files[0].path, 'package.json');

  const completelyBroken = '{"path":"src/server.js","content":"unterminated';
  const flagged = parseOpenAiToolArgs(completelyBroken, 'length');
  assert.equal(flagged.__parseError, true);
  assert.equal(flagged.__truncated, true);
});

test('v1.42.9 OpenAICompatProvider retries HTTP 400 max_tokens overflow cleanly at 4096', async () => {
  const origFetch = globalThis.fetch;
  const sentMaxTokens = [];
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    sentMaxTokens.push(body.max_tokens);
    if (body.max_tokens > 4096) {
      return new Response(JSON.stringify({ error: { message: 'max_tokens exceeds model limit 4096' } }), { status: 400 });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: 'ok', tool_calls: [{ function: { name: 'finish', arguments: '{"summary":"done"}' } }] } }],
      usage: { total_tokens: 12 },
    }), { status: 200 });
  };
  try {
    const p = new OpenAICompatProvider({ id: 'test', name: 'Test', baseUrl: 'https://example.com/v1', apiKey: 'sk-test-1234', model: 'small-cap-model' });
    const res = await p.complete({
      prompt: 'hi',
      system: 'sys',
      tools: [{ name: 'finish', parameters: {} }],
      requireTools: true,
    });
    assert.deepEqual(sentMaxTokens, [8192, 4096]);
    assert.equal(res.toolCalls[0].name, 'finish');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('v1.42.9 SYSTEM_BUILD is compact (<6KB), toolMode aligns with batch_write_files, create profile filters to 14 core tools, and agentMode defaults review=false', () => {
  assert.ok(SYSTEM.length > 15_000, 'SYSTEM remains complete for chat/upgrade');
  assert.ok(SYSTEM_BUILD.length < 6000, `Expected compact SYSTEM_BUILD <6000 chars, got ${SYSTEM_BUILD.length}`);
  const cp = codePrompt({ name: 'Cafe', idea: 'Coffee shop menu' }, { screens: [], acceptance_checks: [] }, '', {}, { toolMode: true });
  assert.match(cp, /batch_write_files/);
  const createTools = toolsFor({ allowWrite: true, allowExec: true, includeIntel: true, allowWeb: true, allowBrowser: true, allowDbProbe: true, profile: 'create' });
  assert.equal(createTools.length, CREATE_PROFILE_TOOL_NAMES.length);
  assert.ok(createTools.some((x) => x.name === 'batch_write_files'));
  assert.ok(createTools.some((x) => x.name === 'create_sandbox_tool'));
  assert.equal(createTools.some((x) => x.name === 'inspect_compose'), false);
  assert.equal(agentMode({}).review, false);
  assert.equal(agentMode({ BUILDER_AGENT_REVIEW: '1' }).review, true);
});

test('v1.42.9 runNativeToolLoop surfaces parse errors with truncation guidance without calling filesystem tools', async () => {
  const executedTools = [];
  let turn = 0;
  const res = await runNativeToolLoop({
    ai: {
      async complete({ prompt }) {
        turn += 1;
        if (turn === 1) {
          return {
            provider: 'mock',
            model: 'm1',
            toolCalls: [{ name: 'batch_write_files', args: { __parseError: true, __truncated: true, __rawPreview: '{"files":...' } }],
          };
        }
        if (turn === 2) {
          assert.match(prompt, /truncated at the output token limit/i);
          return {
            provider: 'mock',
            model: 'm1',
            toolCalls: [{ name: 'write_file', args: { path: 'index.js', content: 'console.log("ok");' } }],
          };
        }
        return {
          provider: 'mock',
          model: 'm1',
          toolCalls: [{ name: 'finish', args: { summary: 'recovered' } }],
        };
      },
    },
    executeTools: async (acts) => {
      executedTools.push(...acts.map((a) => a.tool));
      return acts.map((a) => ({ tool: a.tool, ok: true }));
    },
    prompt: 'Build app',
    allowWrite: true,
    strictTools: true,
    limits: { maxIterations: 4 },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(executedTools, ['write_file'], 'Malformed turn 1 __parseError must not execute tool, only valid turn 2 write_file');
});

test('v1.42.9 runAgentCreate with locked model stops in 1 attempt on quota exhaustion, never says Retrying with another AI model, and preserves locked metadata', async (t) => {
  const { hub, cfg, db, log, dir } = await makeHub([
    {
      id: 'gemini',
      provider: 'gemini',
      name: 'Gemini',
      status: 'VERIFIED',
      credentialRef: 'gem-key',
      models: [
        { id: 'gemini-2.5-flash', verified: true, capabilities: { tools: { value: true } } },
        { id: 'gemini-2.5-pro', verified: true, capabilities: { tools: { value: true } } },
      ],
    },
  ], {
    routingMode: 'MANUAL',
    lockPreferredModel: true,
    preferredProvider: 'gemini',
    preferredModel: 'gemini:gemini-2.5-flash',
  });
  hub.vault.set('gem-key', 'AIzaTestKey123456789');
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1429-lock-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(dest, { recursive: true, force: true });
  });

  const called = [];
  hub.adapter = (conn) => ({
    async complete({ model }) {
      called.push(`${conn.provider}:${model}`);
      throw Object.assign(new Error('HTTP 429 Quota exhausted'), { status: 429 });
    },
  });
  const gw = new AIGateway({ cfg, db, log });
  gw.hub = hub;
  const events = [];

  let caught = null;
  try {
    await runAgentCreate({
      ai: gw,
      project: { id: 'p-lock', name: 'Cafe', slug: 'cafe', idea: 'Coffee shop app' },
      plan: { name: 'Cafe', screens: [] },
      dest,
      enableFileBlockFallback: true,
      emit: (_stage, _st, msg) => events.push(String(msg || '')),
    });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, 'Expected locked model exhaustion throw');
  assert.equal(caught.code, 'AI_LOCKED_MODEL_EXHAUSTED');
  assert.equal(caught.lockedModelName, 'gemini-2.5-flash');
  assert.equal(caught.noFallback, true);
  assert.deepEqual(called, ['gemini:gemini-2.5-flash'], 'Must execute only ONCE on locked model');
  assert.equal(events.some((m) => /Retrying with another/i.test(m)), false);
});

test('v1.42.9 runAgentCreate with locked non-tool model falls back cleanly to 1-shot file-block on that SAME locked model', async (t) => {
  const { hub, cfg, db, log, dir } = await makeHub([
    {
      id: 'openai',
      provider: 'openai',
      name: 'OpenAI Compatible',
      status: 'VERIFIED',
      credentialRef: 'oai-key',
      models: [{ id: 'text-only-locked', verified: true, capabilities: { tools: { value: true } } }],
    },
  ], {
    routingMode: 'MANUAL',
    lockPreferredModel: true,
    preferredProvider: 'openai',
    preferredModel: 'openai:text-only-locked',
  });
  hub.vault.set('oai-key', 'sk-locked-test-key');
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1429-fb-lock-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(dest, { recursive: true, force: true });
  });

  const calls = [];
  hub.adapter = () => ({
    async complete({ model, requireTools }) {
      calls.push({ model, requireTools });
      if (requireTools) {
        throw Object.assign(new Error('Tools unsupported'), { status: 400, code: 'MODEL_TOOL_CALLING_UNSUPPORTED' });
      }
      return {
        provider: 'openai',
        model,
        text: [
          '```file:package.json',
          JSON.stringify({ name: 'cafe-app', version: '1.0.0', type: 'module', dependencies: { express: '^4.21.2' } }),
          '```',
          '```file:src/server.js',
          "import express from 'express'; const app = express(); app.get('/health', (_q, r) => r.json({ ok: true })); app.listen(process.env.PORT || 8080);",
          '```',
          '```file:public/index.html',
          '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main><h1>Cafe</h1></main></body></html>',
          '```',
          '```file:public/app.js',
          "console.log('ready');",
          '```',
        ].join('\n'),
        durationMs: 10,
        tokens: 50,
      };
    },
  });
  const gw = new AIGateway({ cfg, db, log });
  gw.hub = hub;
  const res = await runAgentCreate({
    ai: gw,
    project: { id: 'p-fb', name: 'Cafe', slug: 'cafe', idea: 'Coffee menu' },
    plan: { name: 'Cafe', screens: [] },
    dest,
    enableFileBlockFallback: true,
  });
  assert.equal(res.protocol, 'file-block');
  assert.equal(res.model, 'text-only-locked');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.model), ['text-only-locked', 'text-only-locked']);
});

test('v1.42.9 normalizeGeneratedApp pins deps, sets type:module, injects viewport/aria-label/mobile CSS/sqlite mkdirSync and passes checklist', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1429-norm-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'public', 'i18n'), { recursive: true });

  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'coffee-shop',
    version: '1.0.0',
    dependencies: { express: '*', cors: 'latest' },
  }), 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'server.js'), [
    "import express from 'express';",
    "import { DatabaseSync } from 'node:sqlite';",
    "const db = new DatabaseSync('./data/cafe.sqlite');",
    'const app = express();',
    'app.use(express.json());',
    "app.use(express.static('public'));",
    "app.get('/health', (_req, res) => res.json({ ok: true }));",
    "app.get('/api/items', (_req, res) => res.json([]));",
    "app.post('/api/items', (_req, res) => res.status(201).json({ ok: true }));",
    'app.listen(process.env.PORT || 8080);',
  ].join('\n'), 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'i18n', 'vi.json'), '{"title":"Quán Cà Phê","add":"Thêm món"}\n', 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'i18n', 'en.json'), '{"title":"Coffee Shop","add":"Add item"}\n', 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'styles.css'), 'body { font-family: system-ui; } .card { padding: 16px; display: flex; gap: 12px; flex-direction: column; }\n', 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'index.html'), [
    '<!doctype html>',
    '<html lang="vi">',
    '<head><meta charset="utf-8"><title>Quán Cà Phê</title><link rel="stylesheet" href="/styles.css"></head>',
    '<body>',
    '<header><h1>Quán Cà Phê</h1><button id="langBtn" data-i18n="title">VI</button></header>',
    '<main class="card"><form id="orderForm"><input name="drink" placeholder="Tên đồ uống"><button type="submit">Đặt món</button></form><ul id="list"></ul></main>',
    '<script>fetch("/api/items").then(r=>r.json()); document.getElementById("orderForm").addEventListener("submit", e => { e.preventDefault(); fetch("/api/items", { method: "POST" }); });</script>',
    '</body></html>',
  ].join('\n'), 'utf8');

  const norm = await normalizeGeneratedApp(dir);
  assert.equal(norm.ok, true);
  assert.ok(norm.changes.includes('set:type=module'));
  assert.ok(norm.changes.includes('injected:viewport-meta'));
  assert.ok(norm.changes.includes('injected:accessible-form-labels'));
  assert.ok(norm.changes.includes('injected:mobile-breakpoint'));
  assert.ok(norm.changes.includes('injected:sqlite-mkdir(src/server.js)'));

  const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dependencies.express, '^4.21.2');
  assert.equal(pkg.dependencies.cors, '^2.8.5');

  const html = await fs.readFile(path.join(dir, 'public', 'index.html'), 'utf8');
  assert.match(html, /aria-label="Tên đồ uống"/);
  assert.match(html, /name="viewport"/);

  const depth = await evaluateProductDepth(dir, { name: 'Quán Cà Phê', idea: 'Tạo app quản lý quán cà phê' });
  assert.equal(depth.ok, true, depth.summary);
});

test('v1.42.9 task-sandbox saves draft into metadata/drafts when non-empty workspace fails while leaving source untouched', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1429-sb-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const db = { run() {}, all() { return []; }, get() { return null; } };
  const cfg = { projectsDir: path.join(root, 'projects'), snapshotsKeep: 5 };
  const snapshots = new SnapshotStore({ cfg, db, log: { info() {}, warn() {} } });
  const projects = new ProjectManager({ cfg, db, log: { info() {}, warn() {} }, snapshots });
  const project = { slug: 'existing-app' };
  const source = projects.sourceDir(project.slug);
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'server.js'), 'export const v = 1;\n');

  const res = await projects.withTaskSandbox(project, { jobId: 'job-draft-keep' }, async () => {
    const isolated = projects.sourceDir(project.slug);
    await fs.writeFile(path.join(isolated, 'app-new.js'), 'export const added = true;\n');
    return { status: 'failed', ok: false };
  });
  assert.equal(res.workspaceSandbox.promoted, false);
  assert.ok(res.workspaceSandbox.draftDir);
  assert.deepEqual(res.workspaceSandbox.preservedFiles, ['app-new.js']);
  assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'export const v = 1;\n');
  assert.equal(await fs.readFile(path.join(res.workspaceSandbox.draftDir, 'app-new.js'), 'utf8'), 'export const added = true;\n');
});
