import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { taskComplexity } from '../src/ai/hub/catalog.js';
import { probeModelCapabilities, isToolCallingModelId } from '../src/ai/hub/registry.js';
import { OpenAICompatProvider } from '../src/ai/hub/openai-compat.js';
import { GeminiProvider } from '../src/ai/providers/gemini.js';
import { DeepSeekProvider } from '../src/ai/providers/deepseek.js';
import { runAgentEdit } from '../src/agent/agent-create.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';

const read = (p) => fs.readFile(path.resolve(p), 'utf8');

test('taskComplexity treats all agent and improve tasks as high complexity', () => {
  for (const task of ['AGENT_CREATE', 'AGENT_EDIT', 'AGENT_REPAIR', 'AGENT_LOOP', 'AGENT_EXPLORER', 'IMPROVE', 'CODING', 'DEBUGGING', 'ARCHITECTURE', 'SECURITY']) {
    assert.equal(taskComplexity(task), 'high', `${task} must route as high complexity`);
  }
});

test('probeModelCapabilities never marks text-only "ping" reply as tool-capable', async () => {
  const fakeAdapter = {
    async complete({ tools }) {
      if (tools) return { text: 'I cannot call ping tool directly', toolCalls: [] };
      return { text: '{"ok":true}' };
    },
  };
  const res = await probeModelCapabilities(fakeAdapter, 'text-only-model');
  assert.equal(res.chat, true);
  assert.equal(res.tools, false, 'text matching /ping/ without toolCalls must be false');
});

test('probeModelCapabilities marks real toolCalls response as tool-capable', async () => {
  let sawRequireTools = false;
  const fakeAdapter = {
    async complete({ tools, requireTools }) {
      if (tools) {
        sawRequireTools = Boolean(requireTools);
        return { text: '', toolCalls: [{ name: 'ping', args: {} }] };
      }
      return { text: '{"ok":true}' };
    },
  };
  const res = await probeModelCapabilities(fakeAdapter, 'real-tool-model');
  assert.equal(res.tools, true);
  assert.equal(sawRequireTools, true);
});

test('isToolCallingModelId excludes koboldcpp and realtime models', () => {
  assert.equal(isToolCallingModelId('koboldcpp/llama-3.1-8b'), false);
  assert.equal(isToolCallingModelId('gpt-4o-realtime-preview'), false);
  assert.equal(isToolCallingModelId('gemini-2.5-flash'), true);
});

test('OpenAICompatProvider throws MODEL_TOOL_CALLING_UNSUPPORTED instead of stripping tools when requireTools=true', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url, opts) => {
    calls += 1;
    const body = JSON.parse(opts.body);
    assert.ok(Array.isArray(body.tools) && body.tools.length > 0, 'tools must be sent');
    return new Response(JSON.stringify({ error: { message: 'Tools unsupported for this model' } }), { status: 400 });
  };
  try {
    const p = new OpenAICompatProvider({ id: 'test', name: 'Test', baseUrl: 'https://example.com/v1', apiKey: 'sk-test-1234', model: 'bad-model' });
    await assert.rejects(
      () => p.complete({ prompt: 'hi', system: 'sys', tools: [{ name: 'ping', parameters: {} }], requireTools: true }),
      (err) => err?.code === 'MODEL_TOOL_CALLING_UNSUPPORTED',
    );
    assert.equal(calls, 1, 'must NOT retry without tools when requireTools=true');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('GeminiProvider throws MODEL_TOOL_CALLING_UNSUPPORTED instead of stripping tools when requireTools=true', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'Function calling is not supported' } }), { status: 400 });
  };
  try {
    const p = new GeminiProvider({ apiKey: 'AIzaTestKey1234567890', model: 'gemini-test' });
    await assert.rejects(
      () => p.complete({ prompt: 'hi', system: 'sys', tools: [{ name: 'ping', parameters: {} }], requireTools: true }),
      (err) => err?.code === 'MODEL_TOOL_CALLING_UNSUPPORTED',
    );
    assert.equal(calls, 1, 'must NOT retry without tools when requireTools=true');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('DeepSeekProvider throws MODEL_TOOL_CALLING_UNSUPPORTED instead of stripping tools when requireTools=true', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'tool calling unsupported' } }), { status: 400 });
  };
  try {
    const p = new DeepSeekProvider({ apiKey: 'sk-deepseek-test', model: 'deepseek-test' });
    await assert.rejects(
      () => p.complete({ prompt: 'hi', system: 'sys', tools: [{ name: 'ping', parameters: {} }], requireTools: true }),
      (err) => err?.code === 'MODEL_TOOL_CALLING_UNSUPPORTED',
    );
    assert.equal(calls, 1, 'must NOT retry without tools when requireTools=true');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('runNativeToolLoop tracks provider and model from responses', async () => {
  const loop = await runNativeToolLoop({
    ai: {
      async complete() {
        return { text: '', provider: 'gemini', model: 'gemini-2.5-flash', toolCalls: [{ name: 'finish', args: { summary: 'Done' } }] };
      },
    },
    executeTools: async () => [],
    prompt: 'test',
    strictTools: true,
  });
  assert.equal(loop.ok, true);
  assert.equal(loop.protocol, 'native');
  assert.equal(loop.provider, 'gemini');
  assert.equal(loop.model, 'gemini-2.5-flash');
});

test('runAgentEdit executes native write_file tool and reports telemetry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-agent-edit-'));
  try {
    await fs.writeFile(path.join(dir, 'index.js'), 'export const msg = "old";\n', 'utf8');
    let step = 0;
    const res = await runAgentEdit({
      ai: {
        async complete({ tools, requireTools, task }) {
          step += 1;
          assert.equal(task, 'AGENT_EDIT');
          assert.equal(requireTools, true);
          const names = tools.map((t) => t.name);
          assert.ok(names.includes('search_replace'));
          assert.ok(names.includes('web_search'));
          assert.ok(names.includes('db_probe'));
          if (step === 1) {
            return {
              provider: 'openai',
              model: 'gpt-4o',
              toolCalls: [{ name: 'search_replace', args: { path: 'index.js', search: '"old"', replace: '"new"' } }],
            };
          }
          return {
            provider: 'openai',
            model: 'gpt-4o',
            toolCalls: [{ name: 'finish', args: { summary: 'Updated message.' } }],
          };
        },
      },
      project: { id: 'p1', name: 'Test', idea: 'Change msg' },
      sourceDir: dir,
      feedback: 'Change msg to new',
    });
    assert.equal(res.ok, true);
    assert.equal(res.applied, true);
    assert.deepEqual(res.files, ['index.js']);
    assert.equal(res.protocol, 'native');
    assert.equal(res.provider, 'openai');
    assert.equal(res.model, 'gpt-4o');
    const updated = await fs.readFile(path.join(dir, 'index.js'), 'utf8');
    assert.match(updated, /"new"/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Core workflow defaults to native tool calling (TEMP OFF) and removes legacy patchPrompt calls from pipeline', async () => {
  const [html, templatesJs, routesJs, pipelineJs, hubJs] = await Promise.all([
    read('public/index.html'),
    read('public/templates.js'),
    read('src/api/routes.js'),
    read('src/jobs/pipeline.js'),
    read('src/ai/hub/hub.js'),
  ]);
  assert.match(html, /id="templatesBtn"[^>]*templates-off[^>]*aria-pressed="false"/);
  assert.match(templatesJs, /if \(v === null \|\| v === undefined \|\| v === ''\) return false;/);
  const falseDefaults = routesJs.match(/if \(v === undefined \|\| v === null \|\| v === ''\) return false;/g) || [];
  assert.equal(falseDefaults.length, 2, '/api/chat and /api/projects must both default preferTemplate to false');
  assert.doesNotMatch(pipelineJs, /ai\.completeJson\(\{[\s\S]{0,180}patchPrompt\(/);
  assert.doesNotMatch(pipelineJs, /const patchReq = await requestImprovePatch\(/);
  assert.doesNotMatch(pipelineJs, /patchReq = await requestImprovePatch\(/);
  assert.match(hubJs, /const TOOL_CALLING_TASKS = new Set\(\[[^\]]*'AGENT_EXPLORER'[^\]]*'IMPROVE'[^\]]*'SECURITY'/);
  assert.match(hubJs, /markModelToolsUnsupported\(/);
  assert.match(hubJs, /adapter\.complete\(\{[^}]*requireTools/);
});
