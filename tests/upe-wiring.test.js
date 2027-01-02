import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyRequirementMatrixToPlan, detectRequestLanguage } from '../src/upe/create-engine.js';
import { runUnifiedChange, normalizeChangeMode } from '../src/upe/change-engine.js';
import { createTaskContext } from '../src/agent/task-context.js';
import { ProjectManager } from '../src/projects/manager.js';

test('chat request adds a MUST reply-in-user-language acceptance check (EN)', () => {
  const { plan, matrix } = applyRequirementMatrixToPlan({ acceptance_checks: ['Health OK'] }, 'Build a chat app where users can send messages and search history.');
  assert.ok(matrix.summary.must >= 1);
  assert.ok(plan.acceptance_checks.some((c) => /same language as the user message/i.test(c)));
  assert.ok(plan.acceptance_checks.includes('Health OK'));
});

test('chat request in Vietnamese is detected and keeps the language rule', () => {
  const idea = 'Tạo ứng dụng trò chuyện cho phép người dùng gửi tin nhắn và tìm kiếm.';
  assert.equal(detectRequestLanguage(idea), 'vi');
  const { plan } = applyRequirementMatrixToPlan({}, idea);
  assert.ok(plan.acceptance_checks.some((c) => /Vietnamese or English/.test(c)));
});

test('non-chat idea does not get a chat-language rule and empty idea is a no-op', () => {
  const { plan } = applyRequirementMatrixToPlan({}, 'A habit tracker where the user can create and delete habits.');
  assert.ok(!plan.acceptance_checks.some((c) => /same language as the user message/i.test(c)));
  const empty = applyRequirementMatrixToPlan({ a: 1 }, '');
  assert.equal(empty.matrix, null);
  assert.deepEqual(empty.plan, { a: 1 });
});

test('runUnifiedChange runs the callback under a UPE lifecycle and records the mode', async () => {
  const ctx = createTaskContext({ taskType: 'IMPROVE', originalRequest: 'x', projectId: 'p1' });
  const out = await runUnifiedChange({ context: ctx, mode: 'bogus', execute: async ({ mode }) => ({ ok: true, mode }) });
  assert.equal(out.mode, 'FUNCTIONAL_IMPROVEMENT');
  assert.equal(ctx.unifiedState.status, 'COMPLETED');
  assert.equal(normalizeChangeMode('upgrade'), 'UPGRADE');
  const failed = await runUnifiedChange({ context: createTaskContext({ taskType: 'IMPROVE', projectId: 'p2' }), mode: 'BUG_FIX', execute: async () => ({ ok: false }) });
  assert.equal(failed.ok, false);
});

test('pipeline routes Improve through the unified change engine with a nested guard', async () => {
  const src = await fs.readFile(new URL('../src/jobs/pipeline.js', import.meta.url), 'utf8');
  assert.match(src, /runUnifiedChange\(\{/);
  assert.match(src, /NESTED_IMPROVE_BLOCKED/);
  assert.match(src, /applyRequirementMatrixToPlan\(/);
});

test('ProjectManager.create works without cfg.ai and exposes updateMetadata', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-'));
  const rows = [];
  const db = { get: (_q, slug) => rows.find((r) => r.slug === slug) || rows.find((r) => r.id === slug) || null, run: (_q, id, slug, name, idea, status) => { rows.push({ id, slug, name, idea, status, stack: '{}', manifest: '{}' }); }, all: () => rows };
  const pm = new ProjectManager({ cfg: { projectsDir: dir, limits: {} }, db, log: console, snapshots: null });
  const created = await pm.create({ idea: 'demo', name: 'Demo App' });
  assert.ok(created);
  await pm.updateMetadata(created, 'x.json', { ok: 1 });
  assert.deepEqual(await pm.readMetadata(created, 'x.json'), { ok: 1 });
  await fs.rm(dir, { recursive: true, force: true });
});
