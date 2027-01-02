import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlanSchema, PanelPlanner } from '../src/panel/planner.js';

test('validatePlanSchema rejects cycles, unknown deps, missing fields, and exceeds maxTasks', () => {
  assert.equal(validatePlanSchema({ tasks: [] }).ok, false);
  assert.equal(validatePlanSchema({ tasks: [{ id: 't1', title: 'Only title' }] }).ok, false);
  assert.equal(validatePlanSchema({
    tasks: [
      { id: 't1', title: 'Step 1', goal: 'Do step 1', dependsOn: ['t2'] },
      { id: 't2', title: 'Step 2', goal: 'Do step 2', dependsOn: ['t1'] },
    ],
  }).ok, false);
  assert.equal(validatePlanSchema({
    tasks: [{ id: 't1', title: 'Step 1', goal: 'Do step 1', dependsOn: ['missing'] }],
  }).ok, false);
  assert.equal(validatePlanSchema({
    tasks: [
      { id: 't1', title: 'A', goal: 'G1' },
      { id: 't2', title: 'B', goal: 'G2' },
    ],
  }, 1).ok, false);
});

test('PanelPlanner appends final verify task, uses template hints, and replan preserves passed tasks + produces diff', async () => {
  const planner = new PanelPlanner({
    async aiComplete({ task }) {
      assert.equal(task, 'PANEL_PLANNING');
      return {
        json: {
          title: 'Kế hoạch app',
          tasks: [
            { id: 't1', title: 'Tạo API chính', displayGoal: 'Tạo backend', goal: 'Create backend API routes', scope: { allowedPaths: ['src/**'], forbiddenPaths: ['.env*'] }, dependsOn: [], acceptance: ['Routes respond 200'], risk: 'low' },
          ],
        },
        provider: 'gemini',
        model: 'gemini-2.5-flash',
      };
    },
  });

  const plan = await planner.createPlan({
    brief: { goal: 'Build a small store inventory tracker with REST API' },
    language: 'Vietnamese',
    maxTasks: 6,
  });
  assert.equal(plan.tasks.length, 2);
  assert.equal(plan.tasks[plan.tasks.length - 1].kind, 'verify');

  const replanPlanner = new PanelPlanner({ aiComplete: null });
  const replanned = await replanPlanner.replan({
    mission: { planVersion: 1, budget: { maxTasks: 8 } },
    failedTask: { id: 't2', title: 'Build UI', spec: { goal: 'Create UI', scope: { allowedPaths: ['public/**'], forbiddenPaths: [] } }, result: { errors: ['Syntax error'] } },
    evaluation: { hint: 'Fix JSX/HTML syntax in index.html', reason: 'Syntax failure' },
    completedTasks: [{ id: 't1', title: 'Tạo API chính', spec: { goal: 'Create API' }, status: 'passed' }],
    remainingTasks: [{ id: 't2', title: 'Build UI' }],
    language: 'Vietnamese',
  });

  assert.equal(replanned.tasks[0].id, 't1');
  assert.equal(replanned.tasks[0].status, 'passed');
  assert.deepEqual(replanned.diff.keptPassed, ['t1']);
  assert.ok(replanned.diff.added.length >= 1);
});
