import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAcceptancePlan } from '../src/jobs/acceptance.js';

test('shop/form bug does not require Play/keyboard game criteria', () => {
  const plan = buildAcceptancePlan({
    feedback: 'UI app bị chặn bởi một form — ẩn modal khi khởi động',
    project: { idea: 'simple sales small shop' },
    language: 'Vietnamese',
  });
  const ids = (plan.criteria || []).map((c) => c.id);
  assert.ok(!ids.includes('interactive_start'), ids);
  assert.ok(ids.includes('boot_ui'));
});

test('real game request keeps interactive_start', () => {
  const plan = buildAcceptancePlan({
    feedback: 'game snake không chơi được khi bấm start',
    project: { idea: 'snake arcade game canvas' },
    language: 'Vietnamese',
  });
  const ids = (plan.criteria || []).map((c) => c.id);
  assert.ok(ids.includes('interactive_start') || ids.includes('interactive_smoke'), ids);
});
