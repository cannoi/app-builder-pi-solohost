import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadAgentSkillsForTask, parseAgentSkillFrontmatter } from '../src/agent/skills-loader.js';
import { createAgentLifecycleHooks } from '../src/agent/lifecycle-hooks.js';
import { runUnifiedAgentTask, TASK_MODES } from '../src/agent/unified-runtime.js';

test('Agent Skills: validates standard required frontmatter and rejects malformed metadata', () => {
  const good = parseAgentSkillFrontmatter('---\nname: api-testing\ndescription: "Use for testing API routes and contracts."\n---\n\nRun focused API tests.');
  assert.equal(good.ok, true);
  assert.equal(good.metadata.name, 'api-testing');
  assert.match(good.body, /Run focused API tests/);
  assert.equal(parseAgentSkillFrontmatter('---\nname: Bad Name\ndescription: x\n---\n').ok, false);
  assert.equal(parseAgentSkillFrontmatter('# no frontmatter').ok, false);
});

test('Agent Skills: discovers project .agents/skills and loads only relevant instruction bodies', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-skills-'));
  try {
    const dir = path.join(root, '.agents', 'skills', 'api-testing');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: api-testing\ndescription: "Use when testing API routes, HTTP handlers, and request validation."\n---\n\nUse real HTTP assertions and verify error contracts.');
    const selected = await loadAgentSkillsForTask({ sourceDir: root, packageRoot: root, prompt: 'Test API routes and request validation' });
    assert.equal(selected.length, 1);
    assert.equal(selected[0].id, 'api-testing');
    assert.equal(selected[0].source, 'project');
    assert.equal(selected[0].trusted, false);
    assert.match(selected[0].instructions, /real HTTP assertions/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Lifecycle hooks: run by priority, isolate failures, and enforce timeout', async () => {
  const bus = createAgentLifecycleHooks({ defaultTimeoutMs: 100 });
  const order = [];
  bus.on('stage:start', () => order.push('low'), { priority: 1 });
  bus.on('stage:start', () => order.push('high'), { priority: 5 });
  bus.on('stage:start', () => { throw new Error('observer failed'); });
  bus.on('stage:start', () => new Promise(() => {}), { timeoutMs: 50 });
  const result = await bus.emit('stage:start', { stage: 'CODE_EXECUTION' });
  assert.deepEqual(order, ['high', 'low']);
  assert.equal(result.errors.length, 2);
  assert.ok(result.errors.some((x) => x.code === 'HOOK_TIMEOUT'));
});

test('Unified Agent Runtime emits task and stage lifecycle events without changing task result', async () => {
  const bus = createAgentLifecycleHooks();
  const seen = [];
  for (const event of ['task:start', 'stage:start', 'stage:complete', 'task:complete']) {
    bus.on(event, (payload) => seen.push(`${event}:${payload.stage || payload.mode}`));
  }
  const result = await runUnifiedAgentTask({
    mode: TASK_MODES.IMPROVE,
    request: 'Update a small UI label',
    lifecycleHooks: bus,
    handlers: {
      execute: async () => ({ ok: true, filesChanged: ['public/app.js'] }),
      verify: async () => ({ ok: true, overallStatus: 'PASS', evidenceIds: ['test_real_1'] }),
      reason: async () => ({ retry: false, status: 'completed' }),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.verificationStatus, 'PASS');
  assert.ok(seen.some((x) => x.startsWith('task:start:')));
  assert.ok(seen.some((x) => x === 'stage:start:CODE_EXECUTION'));
  assert.ok(seen.some((x) => x === 'stage:complete:VERIFICATION'));
  assert.ok(seen.some((x) => x.startsWith('task:complete:')));
});
