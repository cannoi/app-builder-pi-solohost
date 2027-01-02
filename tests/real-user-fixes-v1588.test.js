import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { classifyProviderError } from '../src/ai/hub/errors.js';
import { isChatCapableModelId } from '../src/ai/hub/registry.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { runStaticTests } from '../src/testing/engine.js';

function memDb() {
  const m = new Map();
  return {
    setting(k, d) { return m.has(k) ? structuredClone(m.get(k)) : d; },
    setSetting(k, v) { m.set(k, structuredClone(v)); },
  };
}

test('v1.58.8 errors: OpenRouter HTTP 403 key limit classifies as account-wide QUOTA_EXHAUSTED', () => {
  const cls = classifyProviderError(new Error('Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys'), 403);
  assert.equal(cls.code, 'QUOTA_EXHAUSTED');
  assert.equal(cls.subCode, 'KEY_LIMIT_EXCEEDED');
  assert.equal(cls.accountWide, true);
});

test('v1.58.8 errors: Gemini per-model HTTP 429 stays RATE_LIMITED (429) instead of HTTP 402 or FREE_DAILY_LIMIT', () => {
  const msg = 'You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3-flash';
  const cls = classifyProviderError(new Error(msg), 429);
  assert.equal(cls.code, 'RATE_LIMITED');
  assert.equal(cls.errorCategory, 'HTTP_429_RATE_LIMIT');
  assert.ok(!cls.accountWide, 'per-model Gemini 429 must not poison sibling models');
});

test('v1.58.8 registry + errors: genie-4 is excluded from chat models and Interactions-only 400 classifies as MODEL_OR_ENDPOINT_UNAVAILABLE', () => {
  assert.equal(isChatCapableModelId('genie-4'), false);
  assert.equal(isChatCapableModelId('gemini-flash-lite-latest'), true);
  const cls = classifyProviderError(new Error('models/genie-4 is only available through the Interactions API.'), 400);
  assert.equal(cls.code, 'MODEL_OR_ENDPOINT_UNAVAILABLE');
});

test('v1.58.8 hub: last-resort runtime failover rescues call when stronger models fail at runtime', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-lr-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db: memDb(), log: { info() {}, warn() {}, error() {} } });
  hub.setRouting({ freeOnly: true, autoTier: 'medium' });
  hub.upsertConnection({
    id: 'gm-lr',
    provider: 'gemini',
    apiKey: 'AIzaTestLastResort1234567890',
    pricingTier: 'FREE TIER',
    models: [
      { id: 'gemini-3.5-flash', verified: true },
      { id: 'gemini-flash-lite-latest', verified: true },
    ],
  });
  const tried = [];
  hub.adapter = () => ({
    async complete({ model }) {
      tried.push(model);
      if (model !== 'gemini-flash-lite-latest') {
        throw Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503 });
      }
      return { text: '{"ok":true}', provider: 'gemini', model, durationMs: 12, tokens: 40 };
    },
  });
  const res = await hub.execute({ task: 'PANEL_PLANNING', prompt: 'plan', json: true, requireTools: true, timeoutMs: 5000 });
  assert.equal(res.model, 'gemini-flash-lite-latest');
  assert.equal(res.usedLastResortFallback, true);
  assert.ok(tried.includes('gemini-3.5-flash'), 'must try stronger model first');
  assert.equal(tried[tried.length - 1], 'gemini-flash-lite-latest');
});

test('v1.58.8 hub: cooldownProviders hiding all configured connections returns AI_RATE_LIMIT instead of AI_TOOL_CALLING_UNAVAILABLE', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-cd-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db: memDb(), log: { info() {}, warn() {}, error() {} } });
  hub.upsertConnection({
    id: 'gm-cd',
    provider: 'gemini',
    apiKey: 'AIzaTestCooldown1234567890',
    models: [{ id: 'gemini-3.5-flash', verified: true }],
  });
  await assert.rejects(
    () => hub.execute({ task: 'PANEL_PLANNING', prompt: 'hi', requireTools: true, cooldownProviders: ['gemini'] }),
    (err) => err?.code === 'AI_RATE_LIMIT',
  );
});

test('v1.58.8 static QA: detects missing <script src="/app.js"></script> in public/index.html', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-no-appjs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', main: 'src/server.js', scripts: { start: 'node src/server.js' } }));
  await fs.writeFile(path.join(dir, 'README.md'), '# Demo\n');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node", "src/server.js"]\n');
  await fs.writeFile(path.join(dir, '.env.example'), 'PORT=8080\n');
  await fs.writeFile(path.join(dir, 'src/server.js'), "const route = '/health';\nexport default route;\n");
  await fs.writeFile(path.join(dir, 'public/styles.css'), 'body{margin:0}\n');
  await fs.writeFile(path.join(dir, 'public/app.js'), 'console.log("loaded");\n');
  await fs.writeFile(path.join(dir, 'public/index.html'), '<!doctype html><html><head><title>x</title><link rel="stylesheet" href="/styles.css"></head><body><h1>Hi</h1></body></html>');
  const st = await runStaticTests(dir);
  const uiChk = st.checks.find((c) => c.name === 'Frontend HTML/JS syntax and handler integrity');
  assert.equal(uiChk?.ok, false);
  assert.match(uiChk?.detail || '', /missing <script src="\/app\.js">/);
});
