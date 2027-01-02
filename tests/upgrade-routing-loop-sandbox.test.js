import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AIProviderHub, COOLDOWN_QUOTA_MS, COOLDOWN_TRANSIENT_MS } from '../src/ai/hub/hub.js';
import { isWeakCodingModel } from '../src/ai/hub/model-strength.js';
import { ProviderRateTracker } from '../src/ai/hub/rate-limiter.js';
import { compactToolTranscriptSemantic } from '../src/agent/context-compaction.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { runInTaskSandbox } from '../src/projects/task-sandbox.js';

function memDb() {
  const m = new Map();
  return {
    setting(k, d) { return m.has(k) ? m.get(k) : d; },
    setSetting(k, v) { m.set(k, v); },
  };
}

function makeHub(dir) {
  return new AIProviderHub({
    cfg: { dataDir: dir, ai: {} },
    db: memDb(),
    log: { info() {}, warn() {}, error() {} },
  });
}

test('Upgrade 1: weak models are hard-blocked across coding/planning/analysis even when verified', async () => {
  const weakIds = [
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash-lite-preview',
    'gpt-4o-mini',
    'gpt-4.1-nano',
    'qwen2.5-coder:1.5b',
    'qwen2.5-coder:7b',
    'qwen2.5-coder:14b',
    'koboldcpp/llama-3-8b',
    'command-a-reasoning',
    'gemma-2-9b-it',
    'claude-3-5-haiku-20241022',
  ];
  for (const id of weakIds) {
    assert.equal(isWeakCodingModel(id), true, `expected weak model blocked: ${id}`);
  }
  assert.equal(isWeakCodingModel('auto'), false);
  assert.equal(isWeakCodingModel('gemini-2.5-pro'), false);
  assert.equal(isWeakCodingModel('gemini-2.5-flash'), false);
  assert.equal(isWeakCodingModel('claude-sonnet-4-5'), false);
  assert.equal(isWeakCodingModel('deepseek-chat'), false);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upg-weak-'));
  try {
    const hub = makeHub(dir);
    // Gemini with only flash-lite verified must NOT pick flash-lite — it must auto-upgrade to Tier A (gemini-2.5-flash).
    hub.upsertConnection({
      id: 'gm-only-weak',
      provider: 'gemini',
      apiKey: 'AIzaWeakOnlyKey1234567890',
      models: [{ id: 'gemini-2.5-flash-lite', verified: true }],
    });
    for (const task of ['AGENT_CREATE', 'CODING', 'PRODUCT_PLANNING', 'PROJECT_ANALYSIS']) {
      const cands = hub.candidates(task, '', { includeFallbacks: true, requireTools: true });
      assert.ok(cands.every((c) => !isWeakCodingModel(c.model)), `${task} must never select weak model`);
      assert.equal(cands[0]?.model, 'gemini-2.5-flash', `${task} must auto-upgrade weak Gemini connection to Tier A`);
    }

    // Custom/local connection with only weak models (no S/A fallback) must return 0 candidates and throw AI_WEAK_MODEL_BLOCKED.
    const hub2 = makeHub(path.join(dir, 'hub2'));
    hub2.upsertConnection({
      id: 'local-weak',
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'ollama',
      models: [{ id: 'qwen2.5-coder:1.5b', verified: true }, { id: 'koboldcpp/llama-3-8b', verified: true }],
    });
    assert.equal(hub2.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).length, 0);
    await assert.rejects(
      () => hub2.execute({ task: 'AGENT_CREATE', prompt: 'build app', requireTools: true }),
      (err) => err.code === 'AI_WEAK_MODEL_BLOCKED',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Upgrade 2: half-open circuit breaker uses 10m transient and 15m quota cooldowns and recovers to CLOSED', async () => {
  assert.equal(COOLDOWN_TRANSIENT_MS, 10 * 60 * 1000);
  assert.equal(COOLDOWN_QUOTA_MS, 15 * 60 * 1000);

  const rt = new ProviderRateTracker();
  const baseNow = 1_700_000_000_000;
  rt.setCooldown('conn-a:model-s', { retryAfterMs: COOLDOWN_TRANSIENT_MS, reason: 'transient_503' });
  const keyEntry = rt.cooldowns.get('conn-a:model-s');
  assert.equal(keyEntry.state, 'OPEN');
  assert.equal(rt.circuitState('conn-a:model-s', Date.now()), 'OPEN');

  // After cooldown expiry, transitions to HALF_OPEN instead of vanishing immediately.
  keyEntry.until = baseNow - 1;
  assert.equal(rt.isCoolingDown('conn-a:model-s', baseNow), false);
  assert.equal(rt.circuitState('conn-a:model-s', baseNow), 'HALF_OPEN');

  // After a successful probe clears connection cooldown, returns to CLOSED.
  rt.clearConnection('conn-a:model-s');
  assert.equal(rt.circuitState('conn-a:model-s', baseNow), 'CLOSED');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'upg-halfopen-'));
  try {
    const hub = makeHub(dir);
    hub.upsertConnection({
      id: 'gm-main',
      provider: 'gemini',
      apiKey: 'AIzaProbeKey1234567890',
      pricingTier: 'PAID',
      models: [
        { id: 'gemini-2.5-pro', verified: true },
        { id: 'gemini-2.5-flash', verified: true },
      ],
    });
    hub.adapter = () => ({
      complete: async ({ model }) => {
        if (model === 'gemini-2.5-pro') {
          throw Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503 });
        }
        return { text: 'ok from flash', provider: 'gemini', model };
      },
    });
    const r1 = await hub.execute({ task: 'CODING', prompt: 'hello' });
    assert.equal(r1.model, 'gemini-2.5-flash');
    const proState = hub.state().connections[0].models.find((m) => m.id === 'gemini-2.5-pro');
    const cooldownMs = Number(proState.quotaCooldownUntil || 0) - Date.now();
    assert.ok(cooldownMs > 9 * 60 * 1000 && cooldownMs <= 10 * 60 * 1000 + 2000, `expected ~10m cooldown, got ${cooldownMs}ms`);

    // Simulate 10m elapsed -> half-open probe picks gemini-2.5-pro again and succeeds -> CLOSED.
    const st = hub.state();
    const pro = st.connections[0].models.find((m) => m.id === 'gemini-2.5-pro');
    pro.quotaCooldownUntil = Date.now() - 1000;
    hub.save(st);
    for (const [k, entry] of hub.rateTracker.cooldowns.entries()) {
      if (k.includes('gemini-2.5-pro')) entry.until = Date.now() - 1000;
    }

    hub.adapter = () => ({
      complete: async ({ model }) => ({ text: 'recovered', provider: 'gemini', model }),
    });
    const r2 = await hub.execute({ task: 'CODING', prompt: 'probe' });
    assert.equal(r2.model, 'gemini-2.5-pro');
    const recoveredPro = hub.state().connections[0].models.find((m) => m.id === 'gemini-2.5-pro');
    assert.equal(recoveredPro.circuitState, 'CLOSED');
    assert.equal(recoveredPro.quotaCooldownUntil, undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Upgrade 3: semantic transcript compaction preserves inspected/written sets and errors', () => {
  const compacted = compactToolTranscriptSemantic([
    {
      iteration: 1,
      actions: [{ tool: 'read_file', path: 'package.json' }],
      results: [{ ok: true, content: 'x'.repeat(2500) }],
    },
    {
      iteration: 2,
      actions: [{ tool: 'read_file', path: 'src/app.js' }],
      results: [{ ok: false, error: 'ENOENT: missing file' }],
    },
    {
      iteration: 3,
      actions: [{ tool: 'write_file', path: 'public/index.html', content: '<html></html>' }],
      results: [{ ok: true, content: 'written' }],
    },
  ], { keepRecent: 1, resultCharCap: 200 });

  assert.deepEqual(compacted.digest.alreadyInspected, ['package.json', 'src/app.js']);
  assert.deepEqual(compacted.digest.alreadyWritten, ['public/index.html']);
  assert.deepEqual(compacted.digest.recentErrors, ['ENOENT: missing file']);
  assert.equal(compacted.digest.omittedTurns, 2);
  assert.equal(compacted.recent.length, 1);
  assert.equal(compacted.recent[0].calls[0].content, '[13 chars]');
});

test('Upgrade 4: runNativeToolLoop forces write gate after 2 read-only turns and stops on no_progress at iteration 3', async () => {
  const seenCalls = [];
  const guardEvents = [];
  const session = await runNativeToolLoop({
    prompt: 'Build an app',
    system: 'Be concise',
    allowWrite: true,
    strictTools: true,
    limits: { maxIterations: 8, maxReadOnlyConsecutive: 2, maxNoWriteIterations: 3 },
    ai: {
      async complete({ tools, toolChoice }) {
        seenCalls.push({ toolNames: tools.map((t) => t.name), toolChoice });
        return {
          provider: 'mock',
          model: 'mock-pro',
          text: '',
          toolCalls: [{ name: 'read_file', args: { path: `file-${seenCalls.length}.js` } }],
        };
      },
    },
    async executeTools(actions) {
      return actions.map((a) => ({ ok: true, tool: a.tool, content: `contents of ${a.path}` }));
    },
    onProgress(evt) {
      if (evt?.type === 'agent_guard') guardEvents.push(evt);
    },
  });

  assert.equal(seenCalls.length, 3, 'must stop at 3 no-write iterations');
  assert.equal(seenCalls[0].toolChoice, 'auto');
  assert.equal(seenCalls[1].toolChoice, 'auto');
  assert.equal(seenCalls[2].toolChoice, 'required', '3rd turn after 2 read-only turns must force required toolChoice');
  assert.ok(!seenCalls[2].toolNames.includes('read_file'), '3rd turn must lock read-only tools');
  assert.ok(seenCalls[2].toolNames.includes('write_file'), '3rd turn must keep write_file available');
  assert.equal(guardEvents.some((e) => e.reason === 'forced_write_gate'), true);
  assert.equal(session.stopReason, 'no_progress');
});

test('Upgrade 5: runInTaskSandbox preserves valid staged files on fresh create failure without overwriting existing projects', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upg-sbx-'));
  try {
    // Fresh create (before.size === 0): PRODUCT_QUALITY_GATE_FAILED keeps runnable files.
    const freshProject = path.join(root, 'fresh');
    const freshSource = path.join(freshProject, 'source');
    await fs.mkdir(freshSource, { recursive: true });
    const freshRes = await runInTaskSandbox({
      projectRoot: freshProject,
      sourceRoot: freshSource,
      jobId: 'job-fresh-1',
      async run({ sourcePath }) {
        await fs.writeFile(path.join(sourcePath, 'index.html'), '<!doctype html><html><body>Hello</body></html>');
        await fs.writeFile(path.join(sourcePath, 'app.js'), 'console.log("ok");');
        return { ok: false, status: 'failed', code: 'PRODUCT_QUALITY_GATE_FAILED' };
      },
    });
    assert.equal(freshRes.workspaceSandbox.promoted, true);
    assert.equal(freshRes.workspaceSandbox.partialPreserved, true);
    assert.equal(await fs.readFile(path.join(freshSource, 'app.js'), 'utf8'), 'console.log("ok");');

    // Existing project (before.size > 0): failed edit is still discarded cleanly.
    const existingProject = path.join(root, 'existing');
    const existingSource = path.join(existingProject, 'source');
    await fs.mkdir(existingSource, { recursive: true });
    await fs.writeFile(path.join(existingSource, 'app.js'), 'console.log("original");');
    const existingRes = await runInTaskSandbox({
      projectRoot: existingProject,
      sourceRoot: existingSource,
      jobId: 'job-existing-1',
      async run({ sourcePath }) {
        await fs.writeFile(path.join(sourcePath, 'app.js'), 'console.log("broken edit");');
        return { ok: false, status: 'failed', code: 'PRODUCT_QUALITY_GATE_FAILED' };
      },
    });
    assert.equal(existingRes.workspaceSandbox.promoted, false);
    assert.equal(await fs.readFile(path.join(existingSource, 'app.js'), 'utf8'), 'console.log("original");');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
