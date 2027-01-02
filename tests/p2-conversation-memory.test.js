import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMessages } from '../src/ai/streaming/contracts.js';
import { compactAgentMessages } from '../src/agent/context-compaction.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { AIGateway } from '../src/ai/gateway.js';

test('normalizeMessages preserves atomic assistant+tool groups and drops orphans', () => {
  const msgs = [
    { role: 'tool', tool_call_id: 'orphan_0', name: 'read_file', content: '{"ok":true}' },
    { role: 'user', content: 'Fix src/server.js' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', name: 'read_file', args: { path: 'src/server.js' } },
        { id: 'c2', name: 'read_file', args: { path: 'package.json' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: '{"ok":true,"content":"' + 'a'.repeat(400) + '"}' },
    { role: 'tool', tool_call_id: 'c2', name: 'read_file', content: '{"ok":true,"content":"' + 'b'.repeat(400) + '"}' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c3', name: 'search_replace', args: { path: 'src/server.js' } }],
    },
    { role: 'tool', tool_call_id: 'c3', name: 'search_replace', content: '{"ok":true}' },
  ];

  const out = normalizeMessages(msgs, { system: 'SYS', maxContextTokens: 450, reserveTokens: 50 });
  assert.equal(out[0].role, 'system');
  // No orphaned tool message may appear without a preceding assistant tool_calls containing its id
  let allowedIds = new Set();
  for (const m of out) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      allowedIds = new Set(m.tool_calls.map((tc) => tc.id));
    } else if (m.role === 'tool') {
      assert.ok(allowedIds.has(m.tool_call_id), `Orphaned tool reply detected: ${m.tool_call_id}`);
      allowedIds.delete(m.tool_call_id);
    } else {
      allowedIds = new Set();
    }
  }
});

test('compactAgentMessages keeps goal, keeps atomic tool groups, and summarizes edited files', () => {
  const messages = [{ role: 'user', content: 'Fix hanging handler in src/server.js' }];
  for (let i = 1; i <= 10; i += 1) {
    const idA = `call_${i}_a`;
    const idB = `call_${i}_b`;
    const toolName = i === 2 ? 'search_replace' : 'read_file';
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: idA, type: 'function', function: { name: toolName, arguments: JSON.stringify({ path: `src/file${i}.js` }) } },
        { id: idB, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'package.json' }) } },
      ],
    });
    messages.push({ role: 'tool', tool_call_id: idA, name: toolName, content: JSON.stringify({ ok: i !== 3, error: i === 3 ? 'ENOENT missing' : undefined, content: 'x'.repeat(2000) }) });
    messages.push({ role: 'tool', tool_call_id: idB, name: 'read_file', content: JSON.stringify({ ok: true, content: 'y'.repeat(1500) }) });
  }

  const res = compactAgentMessages(messages, { keepRecentGroups: 3, maxChars: 12000 });
  assert.equal(res.compacted, true);
  assert.ok(res.droppedGroups >= 7);
  assert.equal(res.messages[0].role, 'user');
  assert.match(res.messages[0].content, /Fix hanging handler/);
  assert.match(res.summary, /src\/file2\.js/);
  assert.match(res.summary, /ENOENT missing/);

  // Verify zero orphaned tool messages in compacted output
  let pending = new Set();
  for (const m of res.messages) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      pending = new Set(m.tool_calls.map((tc) => tc.id));
    } else if (m.role === 'tool') {
      assert.ok(pending.has(m.tool_call_id), `Compaction split tool reply ${m.tool_call_id}`);
      pending.delete(m.tool_call_id);
    } else {
      assert.equal(pending.size, 0, 'Unanswered tool_calls left before next non-tool message');
      pending = new Set();
    }
  }
});

test('runNativeToolLoop sends multi-turn assistant.tool_calls + tool messages and deduplicates reused call ids', async () => {
  const seenRequests = [];
  let step = 0;
  const fakeAi = {
    async complete(req) {
      step += 1;
      seenRequests.push(req);
      if (step === 1) {
        return { provider: 'mock', model: 'mock-1', text: '', toolCalls: [{ id: 'dup_1', name: 'read_file', args: { path: 'src/server.js' } }] };
      }
      if (step === 2) {
        return { provider: 'mock', model: 'mock-1', text: '', toolCalls: [{ id: 'dup_1', name: 'search_replace', args: { path: 'src/server.js', search: 'a', replace: 'b' } }] };
      }
      return { provider: 'mock', model: 'mock-1', text: '', toolCalls: [{ id: 'dup_2', name: 'finish', args: { summary: 'Fixed cleanly' } }] };
    },
  };

  const out = await runNativeToolLoop({
    ai: fakeAi,
    prompt: 'Sửa lỗi server bị treo (vi)',
    allowWrite: true,
    allowExec: false,
    useNativeMessages: true,
    executeTools: async (actions) => actions.map((a) => ({ tool: a.tool, ok: true, path: a.path, content: 'const a = 1;' })),
  });

  assert.equal(out.ok, true);
  assert.equal(out.nativeMessages, true);
  assert.equal(seenRequests.length, 3);
  assert.ok(Array.isArray(seenRequests[1].messages));
  assert.ok(seenRequests[1].messages.some((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'dup_1'));
  assert.ok(seenRequests[1].messages.some((m) => m.role === 'tool' && m.tool_call_id === 'dup_1'));

  // Turn 3 must have two DISTINCT tool_call_ids even though the provider returned "dup_1" twice
  const turn3Ids = seenRequests[2].messages
    .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls.map((tc) => tc.id));
  assert.equal(turn3Ids.length, 2);
  assert.equal(new Set(turn3Ids).size, 2);
});

test('runNativeToolLoop supports BUILDER_NATIVE_MESSAGES=0 fallback and AIGateway forwards messages', async () => {
  const seen = [];
  const fakeAi = {
    async complete(req) {
      seen.push(req);
      return { provider: 'mock', model: 'mock-1', text: '', toolCalls: [{ name: 'finish', args: { summary: 'Done' } }] };
    },
  };
  const loopRes = await runNativeToolLoop({
    ai: fakeAi,
    prompt: 'Fix server hanging (en)',
    allowWrite: false,
    useNativeMessages: false,
    executeTools: async () => [],
  });
  assert.equal(loopRes.nativeMessages, false);
  assert.equal(seen[0].messages, undefined);

  // Verify AIGateway forwards messages into hub.execute
  let captured = null;
  const fakeGateway = Object.create(AIGateway.prototype);
  fakeGateway.hub = {
    async execute(args) {
      captured = args;
      return { provider: 'mock', model: 'mock-1', text: 'ok', durationMs: 1, tokens: 10 };
    },
  };
  fakeGateway.db = { get: () => null, run: () => {} };
  fakeGateway.log = { warn: () => {} };
  fakeGateway.missionStore = null;
  fakeGateway.jobBudgetStore = null;
  await fakeGateway.complete({
    task: 'AGENT_LOOP',
    prompt: 'repair',
    system: 'sys',
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
  });
  assert.ok(Array.isArray(captured?.messages));
  assert.equal(captured.messages.length, 2);
});

test('runNativeToolLoop preserves user prompt intent in vi/en/zh when using native messages', async () => {
  const prompts = [
    'Sửa lỗi route /api/health bị treo',
    'Fix hanging /api/health route',
    '修复 /api/health 路由卡住的问题',
  ];
  for (const p of prompts) {
    let firstMsg = '';
    const out = await runNativeToolLoop({
      ai: {
        async complete(req) {
          firstMsg = req.messages?.[0]?.content || '';
          return { provider: 'mock', model: 'mock-1', text: '', toolCalls: [{ name: 'finish', args: { summary: p } }] };
        },
      },
      prompt: p,
      useNativeMessages: true,
      executeTools: async () => [],
    });
    assert.equal(out.ok, true);
    assert.ok(firstMsg.includes(p));
  }
});
