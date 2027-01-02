import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createLogger } from '../src/utils/logger.js';
import { runWithUsageContext } from '../src/ai/usage-context.js';
import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import { AIGateway } from '../src/ai/gateway.js';
import { OpenAICompatProvider } from '../src/ai/hub/openai-compat.js';
import { GeminiProvider } from '../src/ai/providers/gemini.js';
import { DeepSeekProvider } from '../src/ai/providers/deepseek.js';

function captureConsole(fn) {
  const origLog = console.log;
  const origErr = console.error;
  const lines = [];
  console.log = (s) => lines.push(String(s));
  console.error = (s) => lines.push(String(s));
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = origLog;
      console.error = origErr;
    })
    .then((res) => ({ res, lines: lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }) }));
}

test('S1: createLogger auto-attaches correlation IDs from usage context and masks secrets', async () => {
  const log = createLogger('info');
  const { lines } = await captureConsole(() =>
    runWithUsageContext(
      { jobId: 'job-corr-1', missionId: 'mis-corr-2', projectId: 'proj-corr-3', aiRequestId: 'req-corr-4' },
      () => {
        log.info('step running sk-or-v1-1234567890abcdef1234567890abcdef', { note: 'ok' });
      },
    ),
  );
  assert.equal(lines.length, 1);
  assert.equal(lines[0].jobId, 'job-corr-1');
  assert.equal(lines[0].missionId, 'mis-corr-2');
  assert.equal(lines[0].projectId, 'proj-corr-3');
  assert.equal(lines[0].aiRequestId, 'req-corr-4');
  assert.ok(!lines[0].message.includes('1234567890abcdef1234567890abcdef'));
});

test('S1: JobQueue propagates jobId/projectId/missionId through kick() execution context', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's1-job-'));
  const db = openDb(dir);
  const log = createLogger('info');
  const queue = new JobQueue({ db, log });
  let capturedCtx = null;

  try {
    queue.on('demo_task', async () => {
      const { getUsageContext } = await import('../src/ai/usage-context.js');
      capturedCtx = { ...getUsageContext() };
      log.info('inside job handler');
      return { ok: true };
    });

    const { res: job, lines } = await captureConsole(async () => {
      const j = queue.enqueue({
        type: 'demo_task',
        projectId: 'proj-42',
        payload: { missionId: 'mis-42' },
      });
      await queue.kick(j);
      return queue.get(j.id);
    });

    assert.equal(job.status, 'done');
    assert.equal(capturedCtx?.jobId, job.id);
    assert.equal(capturedCtx?.projectId, 'proj-42');
    assert.equal(capturedCtx?.missionId, 'mis-42');
    assert.ok(lines.some((l) => l.message === 'inside job handler' && l.jobId === job.id && l.projectId === 'proj-42'));
  } finally {
    queue.stopRetryScheduler();
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S1/E8: providers read responseModel and AIGateway compares responseModel against requestedModel', async () => {
  const origFetch = global.fetch;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's1-gw-'));
  const db = openDb(dir);
  const log = createLogger('info');

  try {
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('generateContent')) {
        return new Response(JSON.stringify({
          modelVersion: 'gemini-2.5-flash-001',
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { totalTokenCount: 12 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        model: 'deepseek-chat-actual',
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { total_tokens: 15, prompt_tokens: 5, completion_tokens: 10 },
      }), { status: 200 });
    };

    const oa = new OpenAICompatProvider({ id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'test-key-1234567890' });
    const oaRes = await oa.complete({ prompt: 'hi', model: 'requested-model-a' });
    assert.equal(oaRes.responseModel, 'deepseek-chat-actual');
    assert.equal(oaRes.requestedModel, 'requested-model-a');

    const gem = new GeminiProvider({ apiKey: 'AIzaSyTestKey1234567890123456789012345', model: 'gemini-2.5-flash' });
    const gemRes = await gem.complete({ prompt: 'hi', model: 'gemini-2.5-flash' });
    assert.equal(gemRes.responseModel, 'gemini-2.5-flash-001');

    const ds = new DeepSeekProvider({ apiKey: 'sk-test-deepseek-123456789012345678', model: 'deepseek-chat' });
    const dsRes = await ds.complete({ prompt: 'hi', model: 'deepseek-chat' });
    assert.equal(dsRes.responseModel, 'deepseek-chat-actual');

    const cfg = { ai: { provider: 'gemini', geminiKey: '', deepseekKey: '', mode: 'single' }, dataDir: dir };
    const gw = new AIGateway({ cfg, db, log });
    gw.hub = {
      execute: async () => ({
        provider: 'openrouter',
        model: 'qwen/qwen3-coder',
        requestedModel: 'qwen/qwen3-coder',
        responseModel: 'unexpected/other-model',
        text: 'hello',
        durationMs: 10,
        tokens: 20,
      }),
    };

    const { res: out, lines } = await captureConsole(() =>
      gw.complete({ task: 'CODING', prompt: 'build app', modelRef: 'qwen/qwen3-coder' }),
    );
    assert.ok(out.aiRequestId, 'AIGateway.complete should attach aiRequestId');
    assert.equal(out.responseModel, 'unexpected/other-model');
    assert.equal(out.modelMismatch, true);
    assert.ok(lines.some((l) => l.level === 'warn' && l.aiRequestId === out.aiRequestId));

    gw.hub.execute = async () => ({
      provider: 'openrouter',
      model: 'nvidia/nemotron-3.5-super-vl:free',
      requestedModel: 'nvidia/nemotron-3.5-super-vl:free',
      responseModel: 'nvidia/nemotron-3.5-super-vl:free',
      text: 'ok', durationMs: 1, tokens: 1,
    });
    const exactOpenRouter = await gw.complete({ task: 'CODING', prompt: 'check model identity', modelRef: 'nvidia/nemotron-3.5-super-vl:free' });
    assert.equal(exactOpenRouter.modelMismatch, false, 'OpenRouter :free suffix must not create a false model mismatch');
  } finally {
    global.fetch = origFetch;
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
