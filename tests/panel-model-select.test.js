import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { AIGateway } from '../src/ai/gateway.js';
import { PanelService } from '../src/panel/service.js';

test('Panel model selector supports auto, follow_builder, and specific without mutating Builder Hub, plus one-shot fallback notice', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-model-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // Setup Hub locked to Gemini for Builder
  const cfg = { dataDir: dir, ai: { provider: 'gemini', geminiKey: 'AIzaSyFakeGeminiKey12345', deepseekKey: 'sk-fake-deepseek-12345' } };
  const gw = new AIGateway({ cfg, db, log: { info() {}, warn() {}, error() {} } });
  gw.hub.upsertConnection({
    id: 'conn-gemini',
    provider: 'gemini',
    apiKey: 'AIzaSyFakeGeminiKey12345',
    status: 'VERIFIED',
    models: [{ id: 'gemini-2.5-flash', verified: true }],
  });
  gw.hub.upsertConnection({
    id: 'conn-deepseek',
    provider: 'deepseek',
    apiKey: 'sk-fake-deepseek-12345',
    status: 'VERIFIED',
    models: [{ id: 'deepseek-chat', verified: true }],
  });
  gw.hub.setRouting({ preferredProvider: 'gemini', preferredModel: 'gemini-2.5-flash', preferredModels: ['gemini:gemini-2.5-flash'] });

  const calls = [];
  let failDeepSeek = false;
  gw.hub.adapter = (conn) => ({
    async complete({ model }) {
      calls.push({ provider: conn.provider, model });
      if (conn.provider === 'deepseek' && failDeepSeek) {
        const err = new Error('deepseek temporary rate limit');
        err.status = 429;
        throw err;
      }
      return { text: `Answered by ${conn.provider}:${model}`, provider: conn.provider, model, durationMs: 12, tokens: 10 };
    },
  });

  const svc = new PanelService({ cfg, db, ai: gw });

  // Verify Builder stays on gemini while Panel chooses specific deepseek:deepseek-chat
  svc.memory.updateWorkspace('proj_m', { modelMode: 'specific', modelRef: 'deepseek:deepseek-chat', fallbackAuto: true });

  const listed = svc.listAvailableModels({ projectKey: 'proj_m' });
  assert.equal(listed.models.length, 2);
  assert.equal(listed.panel.mode, 'specific');
  assert.equal(listed.panel.ref, 'deepseek:deepseek-chat');
  assert.deepEqual(listed.builder.selected, ['gemini:gemini-2.5-flash']);

  const chat1 = await svc.handleChat({ projectKey: 'proj_m', message: 'Check status' });
  assert.equal(chat1.body.provider, 'deepseek');
  assert.equal(chat1.body.model, 'deepseek-chat');
  assert.equal(chat1.body.usedFallback, false);

  // Builder Hub selection MUST NOT have been mutated
  assert.deepEqual(gw.hub.selectedModels(), ['gemini:gemini-2.5-flash']);
  // Direct Builder call still uses Gemini
  const builderOut = await gw.complete({ task: 'CODING', prompt: 'build' });
  assert.equal(builderOut.provider, 'gemini');

  // If explicit panel model fails with fallbackAuto=true, it falls back once and returns localized notice
  failDeepSeek = true;
  const chat2 = await svc.handleChat({ projectKey: 'proj_m', message: 'Hãy trả lời bằng tiếng Việt nhé' });
  assert.equal(chat2.status, 200);
  assert.equal(chat2.body.provider, 'gemini');
  assert.equal(chat2.body.usedFallback, true);
  assert.match(chat2.body.fallbackNotice, /Model deepseek:deepseek-chat lỗi, tạm dùng gemini:/);
});
