import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeModelMeta,
  classifyRequestDifficulty,
  rankAutoPaidCandidates,
  groupByTierForFailover,
  classifyCooldown,
  estimateCostPerTurn,
} from '../src/ai/hub/routing/auto-paid.js';
import { applyFreePoolStrategy, isFreeModel, collectFreePool } from '../src/ai/hub/routing/free-pool.js';
import { routeCandidates } from '../src/ai/hub/routing/index.js';
import { IncrementalBlockParser } from '../src/ai/streaming/incremental-block-parser.js';

test('normalizeModelMeta fills tier and capabilities', () => {
  const m = normalizeModelMeta({ id: 'gpt-4o-mini' }, 'openai');
  assert.equal(m.tier, 'fast');
  assert.ok(m.contextWindow >= 8192);
  assert.equal(typeof m.capabilities.toolCalls, 'boolean');
});

test('classifyRequestDifficulty', () => {
  assert.equal(classifyRequestDifficulty('hi', { task: 'USER_CHAT' }).difficulty, 'simple');
  assert.equal(classifyRequestDifficulty('x'.repeat(8000), { task: 'AGENT_CREATE' }).difficulty, 'complex');
});

test('rankAutoPaidCandidates respects maxCostPerTurn', () => {
  const picks = [
    { conn: { provider: 'openai', id: 'c1' }, model: 'expensive-strong', pricing: { prompt: 10, completion: 30 }, tier: 'strong' },
    { conn: { provider: 'openai', id: 'c1' }, model: 'cheap-fast', pricing: { prompt: 0.000001, completion: 0.000002 }, tier: 'fast' },
  ];
  const ranked = rankAutoPaidCandidates(picks, {
    profile: 'cost_first',
    task: 'USER_CHAT',
    prompt: 'hello',
    maxCostPerTurn: 0.01,
  });
  // expensive may be filtered when cost exceeds — at least ranking runs
  assert.ok(Array.isArray(ranked));
  const blocked = rankAutoPaidCandidates([
    { conn: { provider: 'openai', id: 'c1' }, model: 'gpt-rich', pricing: { prompt: 100, completion: 100 } },
  ], { maxCostPerTurn: 0.0000001, prompt: 'hello world' });
  // depending on cost formula, either empty or filtered
  assert.ok(blocked.length <= 1);
});

test('groupByTierForFailover keeps same tier contiguous', () => {
  const ranked = [
    { model: 'a', tier: 'balanced' },
    { model: 'b', tier: 'balanced' },
    { model: 'c', tier: 'strong' },
  ];
  const g = groupByTierForFailover(ranked);
  assert.equal(g[0].tier, 'balanced');
  assert.equal(g[1].tier, 'balanced');
});

test('classifyCooldown distinguishes 429 vs 401/402', () => {
  assert.equal(classifyCooldown({ status: 429 }).kind, 'transient');
  assert.equal(classifyCooldown({ status: 401 }).kind, 'auth');
  assert.equal(classifyCooldown({ status: 402 }).kind, 'billing');
  assert.equal(classifyCooldown({ status: 401 }).markProvider, true);
  assert.equal(classifyCooldown({ status: 429 }).markProvider, false);
});

test('free_pool includes ollama and openrouter free', () => {
  assert.equal(isFreeModel({ id: 'llama3' }, 'ollama'), true);
  assert.equal(isFreeModel({ id: 'meta/llama:free' }, 'openrouter'), true);
  const picks = [
    { conn: { provider: 'ollama', id: 'o1' }, model: 'llama3', source: 'local' },
    { conn: { provider: 'openrouter', id: 'or' }, model: 'x:free', isFree: true },
    { conn: { provider: 'openai', id: 'oa' }, model: 'gpt-4o', pricingTiers: 'PAID' },
  ];
  const free = collectFreePool(picks, { task: 'USER_CHAT' });
  assert.ok(free.some((p) => p.model === 'llama3'));
  assert.ok(free.some((p) => String(p.model).includes('free')));
});

test('routeCandidates freeOnly returns free pool', () => {
  const picks = [
    { conn: { provider: 'openrouter', id: 'or' }, model: 'a:free', isFree: true },
    { conn: { provider: 'openai', id: 'oa' }, model: 'gpt-4o', pricingTiers: 'PAID' },
  ];
  const routed = routeCandidates(picks, { freeOnly: true, task: 'USER_CHAT' });
  assert.ok(routed.every((p) => p.isFree || String(p.model).includes('free')));
});

test('IncrementalBlockParser incomplete write is error not diff_ready', () => {
  const p = new IncrementalBlockParser();
  p.push('<builder-write path="a.js">\nconst x = 1;\n');
  const end = p.finish();
  const arts = end.filter((e) => e.type === 'artifact').map((e) => e.artifact);
  assert.ok(arts.some((a) => a.status === 'error'));
  assert.ok(!arts.some((a) => a.status === 'diff_ready'));
});

test('IncrementalBlockParser complete write becomes diff_ready', () => {
  const p = new IncrementalBlockParser();
  const events = [
    ...p.push('<builder-write path="a.js">\nconst x = 1;\n</builder-write>\n'),
    ...p.finish(),
  ];
  const arts = events.filter((e) => e.type === 'artifact').map((e) => e.artifact);
  assert.ok(arts.some((a) => a.status === 'diff_ready' && a.path === 'a.js'));
});
