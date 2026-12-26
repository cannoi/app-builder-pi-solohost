import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { runInTaskSandbox } from '../src/projects/task-sandbox.js';
import { inferAction } from '../src/scripts/ops.js';

function createTempHub(connections) {
  const dir = path.join(os.tmpdir(), `pi-p0-hub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const settingsData = {
    aiHub: {
      mode: 'SELECTED',
      routingMode: 'AUTO',
      preferredProvider: '',
      preferredModel: '',
      preferredModels: [],
      allowPaidFallback: false,
      allowSensitiveOnTrainingProviders: false,
      taskRouting: {},
      budget: { dailyCalls: null, dailyTokens: null },
      catalogUpdateEnabled: false,
      connections,
    },
  };
  const db = {
    setting(key, fallback) {
      return Object.prototype.hasOwnProperty.call(settingsData, key) ? settingsData[key] : fallback;
    },
    setSetting(key, val) {
      settingsData[key] = val;
    },
    list() { return []; },
  };
  const cfg = {
    dataDir: dir,
    ai: { provider: 'gemini', geminiKey: 'test-key-fake-1234567890', deepseekKey: '', geminiModel: 'gemini-2.5-flash' },
  };
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const hub = new AIProviderHub({ cfg, db, log });
  hub.vault.set('gem-cred', 'test-key-fake-1234567890');
  return { hub, dir };
}

test('Phase 0(a): AGENT_CREATE must not force verified flash-lite over unverified strong models', () => {
  const { hub } = createTempHub([
    {
      id: 'gem-1',
      provider: 'gemini',
      credentialRef: 'gem-cred',
      status: 'CONNECTED',
      healthState: 'HEALTHY',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'gemini-2.5-flash-lite', family: 'gemini', available: true, verified: true, capabilities: { chat: true, tools: { value: true, source: 'name-heuristic' } } },
        { id: 'gemini-2.5-flash', family: 'gemini', available: true, verified: false, capabilities: { chat: true, tools: { value: true, source: 'name-heuristic' } } },
        { id: 'gemini-2.5-pro', family: 'gemini', available: true, verified: false, capabilities: { chat: true, tools: { value: true, source: 'name-heuristic' } } },
      ],
    },
  ]);

  const picks = hub.candidates('AGENT_CREATE', '', { requireTools: true, includeFallbacks: true });
  assert.ok(picks.length > 0, 'Expected at least one candidate');
  assert.notEqual(
    picks[0].model,
    'gemini-2.5-flash-lite',
    `AGENT_CREATE must prefer strong model over verified flash-lite, got: ${picks[0].model}`,
  );
  assert.ok(
    picks.some((p) => p.model === 'gemini-2.5-flash' || p.model === 'gemini-2.5-pro'),
    `Expected unverified strong models to remain in candidate pool, got: ${picks.map((p) => p.model).join(', ')}`,
  );
});

test('Phase 0(b): runNativeToolLoop nudges plain text before finishing and fails if incomplete', async () => {
  let calls = 0;
  const ai = {
    async complete() {
      calls += 1;
      // Model keeps answering with plain text instead of calling tools / finish
      return {
        text: 'I will now create the files for your application.',
        toolCalls: [],
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };
  const res = await runNativeToolLoop({
    ai,
    executeTools: async () => [],
    prompt: 'Build a complete app with package.json and server.js',
    allowWrite: true,
    strictTools: true,
    requireCompletion: true,
    limits: { maxIterations: 6, maxToolCalls: 20, maxWrites: 10 },
  });

  // Must nudge up to 2 times (total >= 3 calls) instead of quitting on turn 1
  assert.ok(calls >= 3, `Expected at least 3 AI turns (1 initial + 2 nudges), got ${calls}`);
  // Must NOT report ok=true when task is incomplete and model returned plain text
  assert.equal(res.ok, false, `Expected ok=false when no finish/work completed, got ok=${res.ok}, stopReason=${res.stopReason}`);
  assert.equal(res.stopReason, 'no_tool_call', `Expected stopReason='no_tool_call', got '${res.stopReason}'`);
});

test('Phase 0(c): paused/step-limit build preserves syntax-valid checkpoint files instead of leaving source/ empty', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-p0-sandbox-'));
  const projectRoot = tmp;
  const sourceRoot = path.join(tmp, 'source');
  await fs.mkdir(sourceRoot, { recursive: true });
  try {
    const res = await runInTaskSandbox({
      projectRoot,
      sourceRoot,
      jobId: 'job-paused-1',
      run: async ({ sourcePath }) => {
        await fs.writeFile(path.join(sourcePath, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', dependencies: { express: '^4.21.2' } }));
        await fs.writeFile(path.join(sourcePath, 'server.js'), 'import http from "node:http";\nexport const ok = true;\n');
        return {
          status: 'paused',
          outcome: 'paused',
          workPlan: { status: 'paused' },
          errors: [{ code: 'STEP_LIMIT', message: 'Reached step limit before finishing UI' }],
        };
      },
    });

    const sourceFiles = await fs.readdir(sourceRoot);
    assert.ok(sourceFiles.includes('server.js'), `Expected syntax-valid server.js checkpoint to be promoted into source/, got files: [${sourceFiles.join(', ')}]`);
    assert.equal(res.workspaceSandbox?.promoted, true, 'Expected partial syntax-valid checkpoint to be promoted');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Phase 0(d): "Lỗi mất giao diện" must classify as improve, never read-only analyze', () => {
  const action = inferAction('Lỗi mất giao diện');
  assert.equal(action, 'improve', `Expected inferAction("Lỗi mất giao diện") to return 'improve', got '${action}'`);
});
