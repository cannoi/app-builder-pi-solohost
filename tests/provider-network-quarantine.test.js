import test from 'node:test';
import assert from 'node:assert/strict';
import { AIProviderHub } from '../src/ai/hub/hub.js';

function memDb() {
  const values = new Map();
  return { setting(k, fallback = null) { return values.has(k) ? values.get(k) : fallback; }, setSetting(k, v) { values.set(k, v); } };
}

test('AUTO routing skips sibling models on a connection after a transport network failure', async () => {
  const hub = new AIProviderHub({ cfg: { ai: {} }, db: memDb(), log: { info() {}, warn() {}, error() {} } });
  hub.upsertConnection({ id: 'gemini-net', provider: 'gemini', apiKey: 'AIza-network-test-key', status: 'VERIFIED', models: [
    { id: 'gemini-3.5-flash-lite', verified: true },
    { id: 'gemini-2.5-flash', verified: true },
  ] });
  hub.upsertConnection({ id: 'deepseek-ok', provider: 'deepseek', apiKey: 'sk-network-test-key', status: 'VERIFIED', models: [
    { id: 'deepseek-chat', verified: true },
  ] });
  hub.setRouting({ preferredProvider: 'gemini', preferredModels: [], lockPreferredModel: false });
  const attempts = [];
  hub.adapter = (conn) => ({ complete: async ({ model }) => {
    attempts.push(`${conn.id}:${model}`);
    if (conn.id === 'gemini-net') throw Object.assign(new Error('fetch failed: ECONNRESET'), { code: 'ECONNRESET' });
    return { text: 'fallback ok', provider: conn.provider, model, durationMs: 1, tokens: 1 };
  } });
  const result = await hub.execute({ task: 'USER_CHAT', prompt: 'hello', timeoutMs: 5000, allowPaidFallback: true });
  assert.equal(result.text, 'fallback ok');
  assert.equal(attempts.filter((x) => x.startsWith('gemini-net:')).length, 1, `attempts: ${attempts.join(', ')}`);
  assert.ok(attempts.some((x) => x.startsWith('deepseek-ok:')));
});
