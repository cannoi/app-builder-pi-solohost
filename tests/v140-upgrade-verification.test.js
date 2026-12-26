import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { isToolCallingModelId, modelSupportsTools } from '../src/ai/hub/registry.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { normalizeGeneratedPackageJson } from '../src/agent/agent-create.js';
import { runInTaskSandbox } from '../src/projects/task-sandbox.js';
import { createPreviewHandler } from '../src/preview.js';
import { checkGeneratedCodeSafety } from '../src/testing/engine.js';
import { inferAction } from '../src/scripts/ops.js';
import { classifyFriendlyAiError, stripInternalPromptPrefixes } from '../src/jobs/pipeline.js';

function makeHub(connections, { allowPaidFallback = false } = {}) {
  const dir = path.join(os.tmpdir(), `pi-v140-upg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const settingsData = {
    aiHub: {
      mode: 'SELECTED',
      routingMode: 'AUTO',
      preferredProvider: '',
      preferredModel: '',
      preferredModels: [],
      allowPaidFallback,
      allowSensitiveOnTrainingProviders: false,
      taskRouting: {},
      budget: { dailyCalls: null, dailyTokens: null },
      catalogUpdateEnabled: false,
      connections,
    },
  };
  const db = {
    setting: (k, fb) => (Object.prototype.hasOwnProperty.call(settingsData, k) ? settingsData[k] : fb),
    setSetting: (k, v) => { settingsData[k] = v; },
    list: () => [],
  };
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {}, debug() {} } });
  for (const c of connections) hub.vault.set(c.credentialRef, 'fake-key-1234567890');
  return hub;
}

test('P0.1: Tool capability marks pollinations & deepseek-reasoner false, penalizes command-a-reasoning, preserves paid fairness', () => {
  assert.equal(isToolCallingModelId('deepseek-reasoner'), false);
  assert.equal(isToolCallingModelId('deepseek-chat', { provider: 'pollinations' }), false);
  assert.equal(modelSupportsTools({ id: 'deepseek-chat', capabilities: { tools: { value: true, source: 'name-heuristic' } } }, { provider: 'pollinations' }), false);

  const hub = makeHub([
    {
      id: 'coh-1',
      provider: 'cohere',
      credentialRef: 'coh-cred',
      status: 'CONNECTED',
      healthState: 'HEALTHY',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'command-a-reasoning-08-2025', family: 'command', available: true, verified: true, capabilities: { chat: true, tools: { value: true, source: 'name-heuristic' } } },
        { id: 'command-a-03-2025', family: 'command', available: true, verified: false, capabilities: { chat: true, tools: { value: true, source: 'name-heuristic' } } },
      ],
    },
    {
      id: 'oai-1',
      provider: 'openai',
      credentialRef: 'oai-cred',
      status: 'CONNECTED',
      healthState: 'HEALTHY',
      pricingTier: 'PAID',
      models: [
        { id: 'gpt-4o', family: 'gpt', available: true, verified: true, capabilities: { chat: true, tools: { value: true, source: 'name-heuristic' } } },
      ],
    },
  ]);

  const picks = hub.candidates('AGENT_CREATE', '', { requireTools: true, includeFallbacks: true });
  assert.ok(picks.every((p) => !p.isPaid), 'Free->Paid auto-fallback must stay blocked without consent');
  assert.equal(picks[0].model, 'command-a-03-2025', 'command-a-reasoning must only be last-resort fallback');
});

test('P0.2: Embedded JSON toolCalls/tool_actions are executed in non-strict mode and stripped in strictTools mode; never leaked raw', async () => {
  let step = 0;
  const executed = [];
  const res = await runNativeToolLoop({
    ai: {
      async complete() {
        step += 1;
        if (step === 1) {
          return {
            text: 'Starting work {"toolCalls":[{"name":"list_files","args":{"path":"."}}]}',
            toolCalls: [],
          };
        }
        return {
          text: 'Done summary {"tool_actions":[{"tool":"finish","summary":"All done"}]}',
          toolCalls: [],
        };
      },
    },
    executeTools: async (actions) => {
      executed.push(...actions);
      return actions.map((a) => ({ tool: a.tool, ok: true, content: 'index.html' }));
    },
    prompt: 'Inspect project and finish',
    allowWrite: false,
    strictTools: false,
    limits: { maxIterations: 5, maxToolCalls: 10 },
  });

  assert.ok(executed.some((a) => a.tool === 'list_files'), 'Expected embedded toolCalls JSON to be executed in non-strict mode');
  assert.equal(res.ok, true);
  assert.ok(!res.summary.includes('toolCalls') && !res.summary.includes('tool_actions'), `Raw JSON leaked in summary: ${res.summary}`);

  // strictTools: true must NOT execute legacy JSON text fallback AND must strip raw JSON from summary/finalText
  let strictCalls = 0;
  const strictRes = await runNativeToolLoop({
    ai: {
      async complete() {
        return { text: 'Working {"toolCalls":[{"name":"write_file","args":{"path":"x.js","content":"1"}}]}', toolCalls: [] };
      },
    },
    executeTools: async () => { strictCalls += 1; return []; },
    prompt: 'Do work',
    allowWrite: false,
    strictTools: true,
    limits: { maxIterations: 2, maxToolCalls: 5 },
  });
  assert.equal(strictCalls, 0);
  assert.ok(!strictRes.summary.includes('toolCalls'), `Raw JSON leaked in strict summary: ${strictRes.summary}`);
});

test('P0.2: classifyFriendlyAiError separates NO_TOOL_CALL, STEP_LIMIT, MODEL_UNAVAILABLE, AUTH_ERROR', () => {
  const auth = classifyFriendlyAiError(Object.assign(new Error('HTTP 401 invalid api key'), { code: 'AUTH_ERROR' }));
  assert.equal(auth.code, 'AUTH_ERROR');
  assert.equal(auth.action, 'save_key');
  assert.match(auth.message, /valid key/i);

  const noTool = classifyFriendlyAiError(Object.assign(new Error('incomplete stop: no_tool_call'), { code: 'NO_TOOL_CALL' }));
  assert.equal(noTool.code, 'NO_TOOL_CALL');
  assert.equal(noTool.action, 'retry');
  assert.doesNotMatch(noTool.message, /valid key/i);

  const stepLim = classifyFriendlyAiError(Object.assign(new Error('STEP_LIMIT'), { code: 'STEP_LIMIT' }));
  assert.equal(stepLim.code, 'STEP_LIMIT');
  assert.equal(stepLim.action, 'retry');
  assert.doesNotMatch(stepLim.message, /valid key/i);

  const modelUnavail = classifyFriendlyAiError(Object.assign(new Error('HTTP 404 model not found'), { code: 'MODEL_UNAVAILABLE' }));
  assert.equal(modelUnavail.code, 'MODEL_UNAVAILABLE');
  assert.equal(modelUnavail.action, 'retry');
  assert.doesNotMatch(modelUnavail.message, /valid key/i);
});

test('P0.3: Syntax-invalid checkpoint is NOT promoted and IS saved under metadata/drafts/', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-v140-draft-'));
  const sourceRoot = path.join(tmp, 'source');
  await fs.mkdir(sourceRoot, { recursive: true });
  try {
    const res = await runInTaskSandbox({
      projectRoot: tmp,
      sourceRoot,
      jobId: 'job-bad-syntax',
      run: async ({ sourcePath }) => {
        await fs.writeFile(path.join(sourcePath, 'broken.js'), 'try { x(); } catch (err: any) { console.log(err); }\n');
        return { status: 'paused', errors: [{ code: 'STEP_LIMIT' }] };
      },
    });
    assert.equal(res.workspaceSandbox?.promoted, false);
    assert.ok(res.workspaceSandbox?.draftDir, 'Draft directory should be saved');
    const srcFiles = await fs.readdir(sourceRoot);
    assert.deepEqual(srcFiles, [], 'Broken syntax must NOT enter source/');
    const draftFiles = await fs.readdir(res.workspaceSandbox.draftDir);
    assert.ok(draftFiles.includes('broken.js'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('P0.4: Preview status page is bright, localized (VI), large-text with Auto-fix & Retry buttons', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-v140-prev-'));
  const sourceDir = path.join(tmp, 'source');
  await fs.mkdir(sourceDir, { recursive: true });
  try {
    const project = { id: 'p1', slug: 'my-app', name: 'My App', idea: 'Ứng dụng ghi chú' };
    const handler = createPreviewHandler({
      projects: {
        get: (s) => (s === 'my-app' ? project : null),
        list: () => [project],
        sourceDir: () => sourceDir,
        readMetadata: async () => ({ status: 'failed', error: 'SyntaxError: Unexpected token\nline 2\nline 3' }),
      },
    });
    let status = 0;
    let body = '';
    const req = { method: 'GET', headers: { 'accept-language': 'vi-VN,vi;q=0.9' } };
    const res = {
      headersSent: false,
      writeHead(code) { status = code; this.headersSent = true; },
      end(chunk) { body += String(chunk || ''); },
    };
    await handler(req, res, new URL('http://127.0.0.1:3000/preview/my-app/__app__/'));
    assert.equal(status, 503);
    assert.match(body, /#f8fafc|#ffffff/i, 'Must use bright background, not dark #0e1116');
    assert.doesNotMatch(body, /background:#0e1116/i);
    assert.match(body, /Chưa có file/i);
    assert.match(body, /Tự sửa lỗi/);
    assert.match(body, /Chạy lại/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('P0.5: normalizeGeneratedPackageJson & checkGeneratedCodeSafety catch *, latest, Express 5 app.get("*"), TS-in-JS, enum mismatch', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-v140-safe-'));
  try {
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'bad-app',
      type: 'module',
      dependencies: { express: '^5.1.0', cors: 'latest', uuid: '*' },
    }));
    await fs.writeFile(path.join(tmp, 'src/server.js'), `
      import express from 'express';
      const app = express();
      const valid = ['todo', 'doing', 'done'];
      app.get('*', (req, res) => { try { res.send(valid); } catch (err: any) { res.status(500).end(); } });
    `);
    await fs.writeFile(path.join(tmp, 'public/app.js'), `
      const status = 'in_progress';
      fetch('/api/tasks', { method: 'POST', body: JSON.stringify({ status }) });
    `);

    const issues = await checkGeneratedCodeSafety(tmp);
    assert.ok(issues.some((i) => /unpinned version/i.test(i)), `Missing unpinned dep check: ${issues.join(' | ')}`);
    assert.ok(issues.some((i) => /Express 5/i.test(i)), `Missing Express 5 wildcard check: ${issues.join(' | ')}`);
    assert.ok(issues.some((i) => /TypeScript type annotation/i.test(i)), `Missing TS-in-JS check: ${issues.join(' | ')}`);
    assert.ok(issues.some((i) => /Status enum mismatch/i.test(i)), `Missing status enum mismatch check: ${issues.join(' | ')}`);

    const norm = await normalizeGeneratedPackageJson(tmp);
    assert.equal(norm.changed, true);
    const fixedPkg = JSON.parse(await fs.readFile(path.join(tmp, 'package.json'), 'utf8'));
    assert.equal(fixedPkg.dependencies.express, '^4.21.2');
    assert.equal(fixedPkg.dependencies.cors, '^2.8.5');
    assert.notEqual(fixedPkg.dependencies.uuid, '*');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('P1.2: Multilingual UI-error sentences ALWAYS route to improve (never analyze)', () => {
  const cases = [
    'Lỗi mất giao diện',
    'App bị màn hình đen không thấy gì',
    'Trang web trắng trang không hiển thị nút bấm',
    'Blank screen after opening the app',
    'UI missing and page is empty',
    'Black screen, nothing shows',
  ];
  for (const phrase of cases) {
    assert.equal(inferAction(phrase), 'improve', `Expected "${phrase}" -> 'improve', got '${inferAction(phrase)}'`);
  }
});

test('P1.3: stripInternalPromptPrefixes removes User choices & PLAN MODE tags', () => {
  const raw = '[PLAN MODE strictly read-only] Quản lý chi tiêu gia đình\nUser choices: theme: sáng; lang: vi';
  assert.equal(stripInternalPromptPrefixes(raw), 'Quản lý chi tiêu gia đình');
});
