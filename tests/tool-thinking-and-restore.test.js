import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PROVIDER_CATALOG, FULL_PROVIDER_CATALOG } from '../src/ai/hub/catalog.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { OpenAICompatProvider } from '../src/ai/hub/openai-compat.js';
import { GeminiProvider } from '../src/ai/providers/gemini.js';
import { DeepSeekProvider } from '../src/ai/providers/deepseek.js';

test('Current 20-provider UI, #stAiNoKey opens 90+ catalog, Auto model label restored', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const pc = fs.readFileSync('public/provider-center.js', 'utf8');
  const app = fs.readFileSync('public/app.js', 'utf8');

  // Keep the Settings dropdown aligned with the built-in provider catalog.
  const selectMatch = html.match(/<select id="hubProvider">([\s\S]*?)<\/select>/);
  assert.ok(selectMatch, '#hubProvider dropdown must exist');
  const options = [...selectMatch[1].matchAll(/<option\b/g)];
  assert.equal(options.length, 20, `Expected 20 options in #hubProvider, got ${options.length}`);

  // Phase 3 UI blocks removed
  assert.ok(!html.includes('id="pcPopularGrid"'), '#pcPopularGrid should be removed');
  assert.ok(!html.includes('id="aiUsageLevelSelect"'), '#aiUsageLevelSelect should be removed');
  assert.ok(!html.includes('id="pcDiscoverMoreBtn"'), '#pcDiscoverMoreBtn should be removed');
  assert.ok(!html.includes('id="stCrossProviderToggle"'), '#stCrossProviderToggle should be removed');

  // Clicking "I don't have a key yet" opens full 90+ catalog modal
  assert.ok(html.includes('id="stAiNoKey"'), '#stAiNoKey button must exist');
  assert.ok(pc.includes("getElementById('stAiNoKey')?.addEventListener('click', () => openAiCatalog())"));
  assert.equal(PROVIDER_CATALOG.length, 20);
  assert.ok(FULL_PROVIDER_CATALOG.length >= 90, `Expected >= 90 providers, got ${FULL_PROVIDER_CATALOG.length}`);

  // Auto model trigger & popover restored
  assert.ok(html.includes('data-i18n="ai.autoLabel"'));
  assert.ok(app.includes("uiT('ai.autoLabel', 'AI: Auto')"));
  assert.ok(app.includes('renderToolThoughtStep'));
});

test('Free-first strict defaults retain single-attempt locked-model rate-limit behavior', async () => {
  const hubSrc = fs.readFileSync('src/ai/hub/hub.js', 'utf8');
  assert.ok(hubSrc.includes("p.type === 'thinking' && p.thinking"), 'Anthropic thinking extraction present');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-restore-hub-'));
  const settings = new Map();
  const db = {
    setting(key, fallback = null) { return settings.has(key) ? structuredClone(settings.get(key)) : fallback; },
    setSetting(key, value) { settings.set(key, structuredClone(value)); },
    all() { return []; },
  };
  try {
    const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {} } });
    assert.equal(hub.publicState().allowPaidFallback, false);
    assert.equal(hub.publicState().strictProvider, true);
    hub.upsertConnection({
      id: 'gemini-lock-test',
      provider: 'gemini',
      apiKey: 'synthetic-test-key',
      status: 'VERIFIED',
      models: [{ id: 'gemini-2.5-flash', verified: true }],
    });
    hub.setRouting({
      preferredProvider: 'gemini',
      preferredModels: ['gemini:gemini-2.5-flash'],
      lockPreferredModel: true,
    });

    const calls = [];
    hub.adapter = () => ({
      async complete({ model }) {
        calls.push(model);
        throw Object.assign(new Error('HTTP 429 rate limit'), { status: 429 });
      },
    });
    await assert.rejects(
      hub.execute({ task: 'USER_CHAT', prompt: 'synthetic locked-model regression' }),
      (error) => /^AI_LOCKED_MODEL_/.test(error.code) && error.noFallback === true,
    );
    assert.deepEqual(calls, ['gemini-2.5-flash']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('All 14 locales are valid JSON with restored Auto note and chat.thinking keys', () => {
  const locales = ['ar', 'de', 'en', 'es', 'fil', 'fr', 'hi', 'id', 'ja', 'ko', 'pt-BR', 'tr', 'vi', 'zh'];
  for (const loc of locales) {
    const raw = fs.readFileSync(`public/locales/${loc}.json`, 'utf8');
    const doc = JSON.parse(raw);
    assert.ok(doc['st.autoModelNote'], `${loc}: missing st.autoModelNote`);
    assert.ok(doc['chat.thinkingTitle'], `${loc}: missing chat.thinkingTitle`);
    assert.ok(doc['chat.thinkingStep'], `${loc}: missing chat.thinkingStep`);
    assert.ok(doc['chat.thinkingNative'], `${loc}: missing chat.thinkingNative`);
    assert.ok(doc['chat.thinkingToolsOnly'], `${loc}: missing chat.thinkingToolsOnly`);
    assert.ok(doc['pc.tab.marketplace'], `${loc}: missing original pc.tab.marketplace`);
    assert.ok(!doc['pc.discoverMore'], `${loc}: unexpected Phase 3 pc.discoverMore key`);
    assert.ok(!doc['pc.popularTitle'], `${loc}: unexpected Phase 3 pc.popularTitle key`);
    assert.ok(!doc['pc.usageLevel.label'], `${loc}: unexpected Phase 3 pc.usageLevel.label key`);
  }
});

test('Zero-cost reasoning extraction works across providers without extra API calls', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  try {
    // OpenAI-compat reasoning_content + <think> + tool_calls
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              content: '<think>Check package.json first.</think>',
              reasoning_content: 'Need to inspect dependencies.',
              tool_calls: [{ function: { name: 'read_file', arguments: '{"path":"package.json"}' } }],
            },
          }],
          usage: { total_tokens: 42 },
        }),
      };
    };
    const oai = new OpenAICompatProvider({ id: 'openrouter', name: 'OpenRouter', apiKey: 'test', baseUrl: 'https://example.test/v1' });
    const oaiRes = await oai.complete({ prompt: 'hi', model: 'm1', tools: [{ name: 'read_file', parameters: { type: 'object', properties: {} } }] });
    assert.equal(calls, 1);
    assert.match(oaiRes.reasoning || '', /Need to inspect dependencies/);
    assert.match(oaiRes.reasoning || '', /Check package\.json first/);
    assert.equal(oaiRes.toolCalls.length, 1);

    // Gemini thought part + functionCall
    calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          candidates: [{
            finishReason: 'STOP',
            content: {
              parts: [
                { thought: true, text: 'Let me update index.html.' },
                { functionCall: { name: 'write_file', args: { path: 'public/index.html', content: '<html/>' } } },
              ],
            },
          }],
          usageMetadata: { totalTokenCount: 55 },
        }),
      };
    };
    const gem = new GeminiProvider({ apiKey: 'test', model: 'gemini-2.5-flash' });
    const gemRes = await gem.complete({ prompt: 'hi', tools: [{ name: 'write_file', parameters: { type: 'object', properties: {} } }] });
    assert.equal(calls, 1);
    assert.equal(gemRes.reasoning, 'Let me update index.html.');
    assert.equal(gemRes.toolCalls.length, 1);

    // DeepSeek reasoning_content
    calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          choices: [{
            finish_reason: 'stop',
            message: {
              reasoning_content: 'Plan minimal patch.',
              content: 'Done',
            },
          }],
          usage: { total_tokens: 15 },
        }),
      };
    };
    const ds = new DeepSeekProvider({ apiKey: 'test', model: 'deepseek-reasoner' });
    const dsRes = await ds.complete({ prompt: 'hi' });
    assert.equal(calls, 1);
    assert.equal(dsRes.reasoning, 'Plan minimal patch.');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('runNativeToolLoop emits agent_thinking with redacted reasoning and compact tool labels', async () => {
  const events = [];
  let turn = 0;
  const ai = {
    async complete() {
      turn += 1;
      if (turn === 1) {
        return {
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          text: '',
          reasoning: 'Inspect server using key sk-1234567890abcdef1234',
          toolCalls: [{ name: 'read_file', args: { path: 'src/server.js' } }],
        };
      }
      return {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        text: 'All done',
        toolCalls: [{ name: 'finish', args: { summary: 'Done' } }],
      };
    },
  };
  const res = await runNativeToolLoop({
    ai,
    executeTools: async () => [{ tool: 'read_file', ok: true, content: 'ok' }],
    prompt: 'check server',
    allowWrite: false,
    onProgress: (ev) => events.push(ev),
  });
  assert.equal(res.ok, true);
  assert.equal(res.aiCalls, 2);
  const think = events.find((e) => e.type === 'agent_thinking');
  assert.ok(think, 'agent_thinking event must be emitted');
  assert.equal(think.native, true);
  assert.equal(think.provider, 'deepseek');
  assert.ok(think.reasoning.includes('[redacted]'), 'secrets must be redacted from reasoning');
  assert.ok(!think.reasoning.includes('sk-1234567890abcdef1234'));
  assert.deepEqual(think.tools, ['read_file(src/server.js)']);
});
