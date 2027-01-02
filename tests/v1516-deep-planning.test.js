import test from 'node:test';
import assert from 'node:assert/strict';

import { PanelPlanner, validatePlanSchema } from '../src/panel/planner.js';
import { DEFAULT_BUDGET, normalizeBudget, budgetForPlan } from '../src/panel/budget.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';

test('Coordinator plan parser no longer truncates numbered steps at nine', async () => {
  const source = await fs.readFile(new URL('../src/panel/service.js', import.meta.url), 'utf8');
  assert.match(source, /const finalSteps = codingFiltered\.length \? codingFiltered : deduped;/);
  assert.doesNotMatch(source, /\.slice\(0,\s*9\)/);
  assert.match(source, /ensureFinalVerificationTask\(codingTasks, language, Math\.max\(2, codingTasks\.length \+ 1\)\)/);
});

test('PanelPlanner keeps adaptive plans above six tasks and runs one independent critic pass', async () => {
  let criticCalls = 0;
  const planner = new PanelPlanner({
    async aiComplete({ task, prompt }) {
      assert.equal(task, 'PANEL_PLANNING');
      assert.match(prompt, /independent engineering QA reviewer|plan critic/i);
      criticCalls += 1;
      return { json: { ok: true, issues: [] }, provider: 'test', model: 'test-planner' };
    },
  });
  const tasks = Array.from({ length: 12 }, (_, index) => ({
    id: `t${index + 1}`,
    title: `Implement area ${index + 1}`,
    goal: `Implement area ${index + 1} with concrete behavior`,
    targets: [{ path: `src/area-${index + 1}.js`, create: true }],
    scope: { allowedPaths: [`src/area-${index + 1}.js`], forbiddenPaths: ['.env*'] },
    dependsOn: [],
    acceptance: [`Area ${index + 1} passes its checks`],
    risk: 'low',
  }));

  const reviewed = await planner.reviewCoordinatorPlan({
    title: 'Twelve-area plan',
    tasks,
    language: 'English',
    maxTasks: 120,
  });

  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.tasks.length, 13);
  assert.equal(reviewed.criticApplied, true);
  assert.equal(criticCalls, 1);
  assert.equal(reviewed.tasks.at(-1).kind, 'verify');
});

test('Planning budget has no small 5/6/9-step default and expands with task count', () => {
  assert.ok(DEFAULT_BUDGET.maxTasks >= 100);
  assert.equal(normalizeBudget({}).maxTasks, DEFAULT_BUDGET.maxTasks);
  const tasks = Array.from({ length: 88 }, (_, index) => ({ id: `t${index + 1}`, estimate: { minutes: 1 } }));
  const budget = budgetForPlan(tasks);
  assert.ok(budget.maxTasks >= tasks.length + 1);
});

test('PANEL_PLANNING locks tasks to the latest user goal and prevents unrelated scope expansion', async () => {
  const source = await fs.readFile(new URL('../src/panel/planner.js', import.meta.url), 'utf8');
  assert.match(source, /USER-GOAL SCOPE LOCK \(HARD RULE\)/);
  assert.match(source, /Do NOT add opportunistic cleanup, dependency pinning/);
  assert.match(source, /SCOPE-BOUNDED COMPLETENESS/);
  assert.doesNotMatch(source, /There is NO preferred short plan length/);
});

test('Coordinator auto-approval is a distinct trusted approval source, not a fake user approval', async () => {
  const source = await fs.readFile(new URL('../src/panel/dispatcher.js', import.meta.url), 'utf8');
  assert.match(source, /approvedByCoordinator = false/);
  assert.match(source, /by: coordinatorOwnsPlan \? 'coordinator' : 'user'/);
  assert.match(source, /approvedByUser: approvedByUser === true/);
  assert.match(source, /approvedByCoordinator: true/);
  assert.match(source, /function hasExecutionApproval\(mission\)/);
  assert.match(source, /mission\?\.approval\?\.by === 'coordinator'/);
});


test('PANEL_PLANNING receives the 90-second per-call ceiling and expanded output token budget', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1516-planning-hub-'));
  const db = openDb(dir);
  try {
    db.setSetting('aiHub', {
      version: 1,
      routingMode: 'AUTO',
      freeOnly: false,
      connections: [{
        id: 'oa-plan',
        provider: 'openai',
        credentialRef: 'oa-plan',
        status: 'VERIFIED',
        healthState: 'HEALTHY',
        models: [{ id: 'gpt-4o', verified: true, tools: true }],
      }],
    });
    const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: null });
    hub.vault.set('oa-plan', 'sk-test-valid-format-123456');
    let seen = null;
    hub.adapter = () => ({
      async complete(args) {
        seen = { timeoutMs: args.timeoutMs, maxTokens: args.maxTokens };
        return { text: '{"ok":true}', provider: 'openai', model: args.model, durationMs: 10, tokens: 10 };
      },
    });

    await hub.execute({ task: 'PANEL_PLANNING', prompt: 'Create a thorough plan', system: '' });
    assert.ok(seen.timeoutMs >= 89_000 && seen.timeoutMs <= 90_000, `expected timeoutMs near 90000, got ${seen.timeoutMs}`);
    assert.equal(seen.maxTokens, 12_288);
  } finally {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test('Deep investigation budgets are adaptive and cover more source files before planning', async () => {
  const [service, recon, tools, inspector] = await Promise.all([
    fs.readFile(new URL('../src/panel/service.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/panel/recon.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/panel/tools.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/panel/template-inspector.js', import.meta.url), 'utf8'),
  ]);
  assert.match(service, /Math\.max\(this\.maxToolCalls, 48\)/);
  assert.match(service, /context\?\.clarificationRequired === true/);
  assert.doesNotMatch(service, /context\?\.requireBriefConfirmation === true/);
  assert.match(service, /approvedByCoordinator: true/);
  assert.match(service, /tools: toolSteps < toolCallLimit \? passTools : null/);
  assert.match(recon, /candidateFiles\.slice\(0, isComplexRecon \? 16 : 12\)/);
  assert.match(recon, /targetCharBudget = 16000/);
  assert.match(tools, /args\.paths\.filter\(Boolean\)\.slice\(0, 16\)/);
  assert.match(tools, /args\.paths\.slice\(0, 12\)/);
  assert.match(inspector, /MAX_INSPECT_TOOL_CALLS = 24/);
  assert.match(inspector, /MAX_SNAPSHOT_CHARS = 36000/);
});
