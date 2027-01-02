/**
 * v1.39.4 — Simplify mission failure loops & domain keyword extraction
 * Covers the exact root causes observed in mission mis_ae31e598-a42 ("Ghi chú đơn giản"):
 * 1. domainTermsFromIdea ignores Vietnamese filler syllables, prompt wrappers, and discovery questions.
 * 2. extractStructuredBrief drops bulleted unanswered clarifying questions.
 * 3. PanelEvaluator stops repeated NO_CODE_CHANGE failures cleanly (NO_CODE_CHANGE_STOP) instead of spawning *_deepfix1 clones.
 * 4. PanelDispatcher Full-Auto #blockForBudget never overrides REPEATED_FAILURE_STOP / NO_CODE_CHANGE_STOP.
 * 5. pipeline.js keeps non-NO_CODE_CHANGE targeted_repair intact and strips DIAGNOSE_AND_FIX wrappers from QA idea hints.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { domainTermsFromIdea } from '../src/jobs/product-checklist.js';
import { extractStructuredBrief } from '../src/panel/brief.js';
import { PanelEvaluator } from '../src/panel/evaluator.js';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

test('domainTermsFromIdea drops Vietnamese filler syllables and internal prompt wrappers', () => {
  const realBrief = [
    'Tạo app tạo ghi chú đơn giản nhiều màu sắc - biểu tượng',
    'Core features and screens:',
    '- Bạn có muốn người dùng có thể tạo, chỉnh sửa và xóa ghi chú không?',
    '- Bạn có muốn các ghi chú có thể được sắp xếp theo danh mục hoặc thẻ không?',
    '- **Tên ứng dụng:** Ghi chú đơn giản',
    '- **Mục tiêu:** Tạo một ứng dụng ghi chú đơn giản với nhiều màu sắc và biểu tượng.',
  ].join('\n');
  const terms = domainTermsFromIdea(realBrief);
  for (const noise of ['gian', 'nhieu', 'bieu', 'tuong', 'core', 'features', 'screens', 'muon', 'nguoi', 'chinh', 'khong', 'duoc']) {
    assert.ok(!terms.includes(noise), `Unexpected noise token "${noise}" in ${JSON.stringify(terms)}`);
  }

  const promptWrapper = [
    'DIAGNOSE_AND_FIX — AI BUILDER MODE',
    'Use the deterministic diagnosis and previous failed-attempt evidence when present.',
    '[MISSION TASK t4_deepfix1]',
    'Goal: Create UI for home page',
    'Guidance from Evaluator/User: Do NOT return empty files:[]',
  ].join('\n');
  const wrapperTerms = domainTermsFromIdea(promptWrapper);
  assert.deepEqual(wrapperTerms, []);

  // Real domain nouns stay preserved
  const vetTerms = domainTermsFromIdea('Tạo app quản lý bệnh viện thú cưng');
  assert.ok(vetTerms.includes('benh'));
  assert.ok(vetTerms.includes('vien'));
});

test('extractStructuredBrief drops unanswered clarifying question bullets', () => {
  const out = extractStructuredBrief({
    messages: [
      { role: 'user', content: 'Tạo app ghi chú đơn giản' },
      {
        role: 'assistant',
        content: [
          'Để thiết kế tốt hơn, bạn trả lời giúp nhé:',
          '- Bạn có muốn người dùng có thể tạo, chỉnh sửa và xóa ghi chú không?',
          '- Bạn có muốn ứng dụng có giao diện tối hay sáng không?',
          '- Tạo, chỉnh sửa và xóa ghi chú theo danh mục',
        ].join('\n'),
      },
    ],
    language: 'Vietnamese',
  });
  assert.ok(!out.goal.includes('Bạn có muốn'));
  assert.ok(out.goal.includes('Tạo, chỉnh sửa và xóa ghi chú theo danh mục'));
});

test('PanelEvaluator stops repeated NO_CODE_CHANGE instead of spawning targeted_repair', async () => {
  const evaluator = new PanelEvaluator({
    async aiComplete() {
      return { json: { decision: 'replan', hint: 'Try again.', reason: 'No edits produced.' } };
    },
  });
  const task = { id: 't4', title: 'Create UI', attempts: 2, spec: { goal: 'Create UI for home page', replanDepth: 0 } };
  const result = {
    status: 'failed',
    filesChanged: [],
    errors: [{ code: 'NO_CODE_CHANGE', message: 'Builder produced no concrete code changes for this task.' }],
    summary: 'No code change',
  };
  const first = await evaluator.evaluate({
    mission: { language: 'Vietnamese', budget: { maxAttemptsPerTask: 2, maxReplans: 3 }, usage: { replans: 0, fingerprints: [] } },
    task: { ...task, attempts: 1 },
    result,
  });
  assert.notEqual(first.decision, 'targeted_repair');

  const repeated = await evaluator.evaluate({
    mission: {
      language: 'Vietnamese',
      budget: { maxAttemptsPerTask: 2, maxReplans: 3 },
      usage: {
        replans: 0,
        fingerprints: [],
        failureIncidents: [{ key: first.incident.key, epochs: [{ ...first.incident, occurrences: 2 }] }],
      },
    },
    task,
    result,
  });
  assert.equal(repeated.decision, 'budget_blocked');
  assert.equal(repeated.code, 'NO_CODE_CHANGE_STOP');
});

test('PanelEvaluator deterministic fallback also stops repeated NO_CODE_CHANGE without targeted_repair', async () => {
  const evaluator = new PanelEvaluator({ aiComplete: null });
  const task = { id: 't4', title: 'Create UI', attempts: 2, spec: { goal: 'Create UI for home page', replanDepth: 0 } };
  const result = {
    status: 'failed',
    filesChanged: [],
    errors: [{ code: 'NO_CODE_CHANGE', message: 'Builder produced no concrete code changes for this task.' }],
    summary: 'No code change',
  };
  const first = await evaluator.evaluate({
    mission: { language: 'English', budget: { maxAttemptsPerTask: 2, maxReplans: 3 }, usage: { replans: 0, fingerprints: [] } },
    task: { ...task, attempts: 1 },
    result,
  });
  const repeated = await evaluator.evaluate({
    mission: {
      language: 'English',
      budget: { maxAttemptsPerTask: 2, maxReplans: 3 },
      usage: {
        replans: 0,
        fingerprints: [],
        failureIncidents: [{ key: first.incident.key, epochs: [{ ...first.incident, occurrences: 2 }] }],
      },
    },
    task,
    result,
  });
  assert.equal(repeated.decision, 'budget_blocked');
  assert.equal(repeated.code, 'NO_CODE_CHANGE_STOP');
});

test('PanelDispatcher Full-Auto does not override NO_CODE_CHANGE_STOP or REPEATED_FAILURE_STOP', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1394-'));
  const db = await openDb(path.join(dir, 'factory.db'));
  const store = new Map();
  let runs = 0;
  const jobs = {
    isBusy: () => false,
    enqueue({ type, projectId, payload }) {
      runs += 1;
      const id = `job-${runs}`;
      const rec = { id, project_id: projectId, type, payload, status: 'queued', events: [], result: null, error: null };
      store.set(id, rec);
      return rec;
    },
    kick: async (job) => {
      const rec = store.get(job.id);
      rec.status = 'done';
      rec.result = {
        status: 'failed',
        sourceHash: 'a53ebb9b382cd41d',
        filesChanged: [],
        checks: [{ name: 'ui', pass: false, detail: 'no changes' }],
        errors: [{ code: 'NO_CODE_CHANGE', message: 'Builder produced no concrete code changes for this task.' }],
        summary: 'No code change',
      };
    },
    get: (id) => store.get(id) || null,
    getJob: (id) => store.get(id) || null,
    events: () => [],
  };
  const svc = new PanelService({
    cfg: { dataDir: dir },
    db,
    ai: { status: () => ({ configured: true, primary: 'gemini' }), complete: async () => ({ json: { decision: 'retry_with_hint', hint: 'Edit public/app.js', reason: 'No code change' } }) },
    jobs,
  });
  svc.dispatcher.pollIntervalMs = 10;
  svc.memory.updateWorkspace?.('_general', { autonomyLevel: 'auto' });
  svc.memory.upsertWorkspace?.('_general', { autonomyLevel: 'auto' });

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Create UI for home page',
    tasks: [{ id: 't4', title: 'Create UI', goal: 'Create UI for home page', risk: 'low', dependsOn: [] }],
  });
  await svc.dispatcher.approve(mission.id, { approvedByUser: true, planHash: mission.planHash });

  await svc.dispatcher.runNextTask(mission.id);
  const second = await svc.dispatcher.runNextTask(mission.id);
  assert.equal(second.evaluation.decision, 'budget_blocked');
  assert.equal(second.evaluation.code, 'NO_CODE_CHANGE_STOP');
  const after = svc.store.getMission(mission.id);
  assert.equal(after.status, 'blocked');
  assert.equal(runs, 2, 'Should stop cleanly after 2 attempts instead of looping 4 times');
  assert.ok(!after.tasks.some((t) => /deepfix/.test(t.id)), 'Should not spawn a *_deepfix1 clone for NO_CODE_CHANGE');
});
