import test from 'node:test';
import assert from 'node:assert/strict';
import { PanelPlanner, validatePlanSchema, buildPlanSpec } from '../src/panel/planner.js';
import { budgetForPlan } from '../src/panel/budget.js';

test('Plan Quality Gate: preserves coding tasks + final verify task under maxTasks, builds planSpec v2 & scaled budget, denies bad paths/cycles', async () => {
  // 1. validatePlanSchema denies unknown files, invalid deps, cycles, and missing verify
  const invalidPath = validatePlanSchema(
    {
      title: 'Bad path',
      tasks: [
        { id: 't1', title: 'Edit fake', goal: 'Edit', targets: [{ path: 'nonexistent/file.js' }] },
        { id: 't2', title: 'Verify', kind: 'verify', goal: 'Verify', dependsOn: ['t1'] },
      ],
    },
    6,
    { knownFiles: ['server.js', 'public/app.js'] },
  );
  assert.equal(invalidPath.ok, false);

  const cyclic = validatePlanSchema(
    {
      title: 'Cyclic',
      tasks: [
        { id: 't1', title: 'A', goal: 'A', dependsOn: ['t2'] },
        { id: 't2', title: 'B', goal: 'B', dependsOn: ['t1'] },
        { id: 't3', title: 'Verify', kind: 'verify', goal: 'V', dependsOn: ['t2'] },
      ],
    },
    6,
  );
  assert.equal(cyclic.ok, false);

  // 2. PanelPlanner.createPlan preserves coding tasks & final verify even when AI returns maxTasks coding tasks
  const planner = new PanelPlanner({
    aiComplete: async ({ prompt }) => {
      if (/plan critic/i.test(prompt)) {
        return { json: { ok: true, issues: [] } };
      }
      return {
        json: {
          title: 'Multi-feature Upgrade',
          tasks: [
            { id: 't1', title: 'Server route', goal: 'Add API', kind: 'code', targets: [{ path: 'server.js', lines: '1-20' }], acceptance: ['API responds 200'] },
            { id: 't2', title: 'Client view', goal: 'Add UI', kind: 'code', targets: [{ path: 'public/app.js', lines: '1-25' }], dependsOn: ['t1'], acceptance: ['UI renders'] },
            { id: 't3', title: 'Export handler', goal: 'Add export', kind: 'code', targets: [{ path: 'public/app.js', lines: '26-40' }], dependsOn: ['t2'], acceptance: ['Export works'] },
          ],
        },
      };
    },
  });

  const plan = await planner.createPlan({
    brief: { goal: 'Add API + UI + Export', mustHave: ['API endpoint', 'Export CSV'], niceToHave: ['Dark mode'] },
    knownFiles: ['server.js', 'public/app.js', 'package.json'],
    language: 'English',
    maxTasks: 3,
  });

  assert.equal(plan.tasks.length, 3);
  assert.ok(plan.tasks.some((t) => t.kind !== 'verify'), 'Must retain coding tasks');
  assert.equal(plan.tasks[plan.tasks.length - 1].kind, 'verify', 'Final task must be verification');
  assert.ok(plan.planSpec && Array.isArray(plan.planSpec.requirementsMatrix));
  assert.ok(plan.planSpec.requirementsMatrix.length >= 2);
  assert.ok(plan.planSpec.technicalSolution);
  assert.ok(plan.budgetEstimate && plan.budgetEstimate.maxAiCalls >= 15);

  // 3. fallbackPlan (no AI configured) preserves coding tasks + verify + planSpec v2
  const offlinePlanner = new PanelPlanner({ aiComplete: null });
  const fb = await offlinePlanner.createPlan({
    brief: { goal: 'Track habits', mustHave: ['Add habit', 'Toggle completion', 'Daily streak'] },
    knownFiles: ['server.js', 'public/index.html'],
    language: 'Vietnamese',
    maxTasks: 4,
  });
  assert.ok(fb.tasks.length >= 2 && fb.tasks.length <= 4);
  assert.ok(fb.tasks.filter((t) => t.kind !== 'verify').length >= 1);
  assert.equal(fb.tasks[fb.tasks.length - 1].kind, 'verify');
  assert.ok(fb.planSpec?.requirementsMatrix?.length >= 3);

  const scaledBudget = budgetForPlan(fb.tasks, { mustHave: ['A', 'B', 'C'] });
  const spec = buildPlanSpec({ title: 'T', brief: { goal: 'G', mustHave: ['A'] }, tasks: fb.tasks, budgetEstimate: scaledBudget });
  assert.equal(spec.requirementsMatrix.length >= 1, true);
});
