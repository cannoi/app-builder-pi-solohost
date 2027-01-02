import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IncrementalBlockParser, applyArtifactPreview, parseBuilderArtifacts } from '../src/ai/streaming/incremental-block-parser.js';
import { normalizeModelRef, normalizeMessages, streamWithFirstByteFailover } from '../src/ai/streaming/contracts.js';
import { parseSseStream } from '../src/ai/streaming/sse.js';
import { TurnStreamRegistry, StreamFrameBatcher } from '../src/ai/streaming/turn-stream.js';
import { OpenAICompatProvider } from '../src/ai/hub/openai-compat.js';
import { parseUnifiedToolResponse } from '../src/agent/tool-adapter.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';

function chunks(bytes, size) { const out = []; for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size)); return out; }

test('ModelRef normalizes Auto and explicit provider/model choices', () => {
  assert.deepEqual(normalizeModelRef('Auto'), { mode: 'auto', provider: null, model: null, connectionId: null });
  assert.deepEqual(normalizeModelRef('ollama/qwen2.5:7b'), { mode: 'manual', provider: 'ollama', model: 'qwen2.5:7b', connectionId: null });
});

test('MessageNormalizer preserves system and recent tool structure within token budget', () => {
  const result = normalizeMessages([
    { role: 'user', content: 'old '.repeat(1000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call-1', content: 'ok' },
    { role: 'user', content: 'latest' },
  ], { system: 'system', maxContextTokens: 500, reserveTokens: 100 });
  assert.equal(result[0].role, 'system');
  assert.ok(result.some((m) => m.content === 'latest'));
  assert.ok(!result.some((m) => m.content.startsWith('old')));
});

test('IncrementalBlockParser handles arbitrary 1–7 byte splits including multibyte UTF-8', () => {
  const source = 'Trước <builder-write path="src/hello.txt">Xin chào 🌍\nOK</builder-write> sau';
  for (let size = 1; size <= 7; size += 1) {
    const parser = new IncrementalBlockParser();
    const bytes = Buffer.from(source, 'utf8');
    const events = [];
    for (const part of chunks(bytes, size)) events.push(...parser.push(part));
    events.push(...parser.finish());
    const diff = parser.previewDiff();
    assert.equal(diff.length, 1, `chunk=${size}`);
    assert.equal(diff[0].content, 'Xin chào 🌍\nOK', `chunk=${size}`);
    const prose = events.filter((e) => e.type === 'prose').map((e) => e.text).join('');
    assert.ok(prose.includes('Trước'));
    assert.ok(prose.includes('sau'));
  }
});

test('Incomplete builder block is never included in previewDiff after Stop', () => {
  const parser = new IncrementalBlockParser();
  parser.push(Buffer.from('<builder-write path="a.txt">partial content'));
  parser.finish();
  assert.equal(parser.previewDiff().length, 0);
  assert.equal(parser.artifacts[0].status, 'error');
});

test('builder-delete requires explicit approval and command remains deferred', async () => {
  const parsed = parseBuilderArtifacts('<builder-delete path="old.txt"></builder-delete><builder-cmd>npm test</builder-cmd>');
  assert.equal(parsed.artifacts.length, 2);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-artifact-'));
  await assert.rejects(() => applyArtifactPreview(root, parsed.artifacts, { fs }), /explicit allowDelete/);
});

test('explicit apply writes atomically and returns commands only after preceding writes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-apply-'));
  const result = await applyArtifactPreview(root, [
    { kind: 'write', path: 'src/a.txt', content: 'hello', status: 'diff_ready' },
    { kind: 'cmd', content: 'npm test', status: 'diff_ready' },
  ], { fs });
  assert.equal(await fs.readFile(path.join(root, 'src/a.txt'), 'utf8'), 'hello');
  assert.deepEqual(result.commands, ['npm test']);
});


test('explicit apply rejects symlink escape from project root', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-symlink-root-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-symlink-out-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  try {
    await fs.symlink(outside, path.join(root, 'escape'), 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      t.skip(`Symlink creation is unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  await assert.rejects(() => applyArtifactPreview(root, [
    { kind: 'write', path: 'escape/owned.txt', content: 'no', status: 'diff_ready' },
  ], { fs }), /symlink outside project root/);
});

test('builder tags integrate into unified tool adapter and ignore incomplete artifacts', () => {
  const complete = parseUnifiedToolResponse({ text: '<builder-write path="src/a.js">ok</builder-write>' });
  assert.equal(complete.source, 'builder_tags');
  assert.equal(complete.actions[0].files[0].content, 'ok');
  const partial = parseUnifiedToolResponse({ text: '<builder-write path="src/a.js">unfinished' });
  assert.equal(partial.source, 'none');
});

test('Auto stream failover retries only before first byte', async () => {
  const calls = [];
  const result = [];
  for await (const chunk of streamWithFirstByteFailover(['bad', 'good'], async (candidate) => {
    calls.push(candidate);
    if (candidate === 'bad') throw Object.assign(new Error('busy'), { status: 503 });
    return (async function* () { yield { type: 'text', delta: 'ok' }; })();
  })) result.push(chunk);
  assert.deepEqual(calls, ['bad', 'good']);
  assert.equal(result[0].delta, 'ok');
  await assert.rejects(async () => {
    for await (const _ of streamWithFirstByteFailover(['first', 'second'], async (candidate) => (async function* () {
      yield { type: 'text', delta: 'partial' };
      throw Object.assign(new Error('503 after first byte'), { status: 503 });
    })())) { /* consume */ }
  }, /503 after first byte/);
});

test('SSE decoder tolerates split UTF-8 and event boundaries', async () => {
  const bytes = Buffer.from('event: response.output_text.delta\ndata: {"delta":"xin chào 🌍"}\n\ndata: [DONE]\n\n');
  const stream = new ReadableStream({ start(controller) { for (const part of chunks(bytes, 3)) controller.enqueue(part); controller.close(); } });
  const events = [];
  for await (const item of parseSseStream(stream)) events.push(item);
  assert.equal(JSON.parse(events[0].data).delta, 'xin chào 🌍');
  assert.equal(events[1].data, '[DONE]');
});

test('Turn registry provides monotonic seq and Stop aborts only the target turn', () => {
  const registry = new TurnStreamRegistry();
  const a = registry.begin('a');
  const b = registry.begin('b');
  assert.equal(a.next({ type: 'text' }).seq, 1);
  assert.equal(a.next({ type: 'text' }).seq, 2);
  assert.equal(registry.cancel('a', 'user stop'), true);
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted, false);
  b.finish();
});

test('Frame batcher clamps cadence and flushes buffered deltas on close', () => {
  const sent = [];
  const batcher = new StreamFrameBatcher((batch) => sent.push(batch), { intervalMs: 1 });
  batcher.push({ delta: 'a' });
  batcher.push({ delta: 'b' });
  batcher.close();
  assert.equal(sent.flat().length, 2);
});


test('Provider Hub Auto stream uses ranked candidate chain and fails over before first byte', async () => {
  const hub = Object.create(AIProviderHub.prototype);
  const picks = [
    { conn: { id: 'c1', provider: 'openai', models: [{ id: 'gpt-a' }] }, model: 'gpt-a' },
    { conn: { id: 'c2', provider: 'ollama', models: [{ id: 'qwen-b' }] }, model: 'qwen-b' },
  ];
  hub.candidates = () => picks;
  hub.pacer = { waitTurn: async () => {} };
  hub.adapter = (conn) => conn.id === 'c1'
    ? { async *stream() { throw Object.assign(new Error('service unavailable'), { status: 503 }); } }
    : { async *stream() { yield { type: 'text', delta: 'local answer' }; } };
  const out = [];
  for await (const chunk of hub.stream({ prompt: 'hello', modelRef: 'Auto' })) out.push(chunk);
  assert.equal(out.length, 1);
  assert.equal(out[0].delta, 'local answer');
  assert.equal(out[0].modelRef.connectionId, 'c2');
});



test('Provider Hub selects the Responses event adapter when requested', async () => {
  const hub = Object.create(AIProviderHub.prototype);
  hub.candidates = () => [{ conn: { id: 'c-openai', provider: 'openai', models: [{ id: 'gpt-4.1' }] }, model: 'gpt-4.1' }];
  hub.pacer = { waitTurn: async () => {} };
  let selected = '';
  hub.adapter = () => ({
    async *streamResponses() { selected = 'responses'; yield { type: 'text', delta: 'response api' }; },
    async *stream() { selected = 'chat'; yield { type: 'text', delta: 'chat api' }; },
  });
  const out = [];
  for await (const chunk of hub.stream({ prompt: 'hello', streamApi: 'responses' })) out.push(chunk);
  assert.equal(selected, 'responses');
  assert.equal(out[0].delta, 'response api');
});

test('OpenAI Responses event stream maps text, reasoning, function arguments and completion', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const body = new ReadableStream({ start(controller) {
      const events = [
        { type: 'response.output_text.delta', delta: 'hello' },
        { type: 'response.reasoning_summary_text.delta', delta: 'thinking' },
        { type: 'response.output_item.added', item: { id: 'item-1', type: 'function_call', call_id: 'call-1', name: 'read_file' } },
        { type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '{"path":' },
        { type: 'response.function_call_arguments.done', item_id: 'item-1', arguments: '{"path":"a.txt"}' },
        { type: 'response.completed', response: { id: 'resp-1', usage: { total_tokens: 12 } } },
      ];
      for (const event of events) controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      controller.close();
    } });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const provider = new OpenAICompatProvider({ id: 'openai', name: 'OpenAI', apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1' });
    const out = [];
    for await (const chunk of provider.streamResponses({ prompt: 'hello', model: 'gpt-4.1' })) out.push(chunk);
    assert.ok(out.some((x) => x.type === 'text' && x.delta === 'hello'));
    assert.ok(out.some((x) => x.type === 'reasoning' && x.delta === 'thinking'));
    assert.ok(out.some((x) => x.type === 'tool_call' && x.complete === true && x.name === 'read_file'));
    assert.ok(out.some((x) => x.type === 'usage'));
    assert.equal(out.at(-1).type, 'done');
  } finally { globalThis.fetch = originalFetch; }
});

test('OpenAI-compatible streaming adapter emits normalized chunks and forwards AbortSignal', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (_url, options) => {
    request = options;
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    } });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const provider = new OpenAICompatProvider({ id: 'ollama', name: 'Ollama', apiKey: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', isLocalProvider: true });
    const controller = new AbortController();
    const out = [];
    for await (const chunk of provider.stream({ prompt: 'hello', model: 'llama3', signal: controller.signal })) out.push(chunk);
    assert.ok(request.signal);
    assert.equal(out[0].type, 'text');
    assert.equal(out[0].delta, 'hello');
    assert.equal(out.at(-1).type, 'done');
  } finally { globalThis.fetch = originalFetch; }
});
