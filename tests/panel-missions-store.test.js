import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { MissionStore } from '../src/panel/missions.js';

test('MissionStore manages missions, task dependency readiness, workspace isolation, and local metrics', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-store-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const store = new MissionStore({ db });
  const mission = store.createMission({
    projectId: 'proj_x',
    title: 'Add Dashboard',
    goal: 'Create analytics dashboard',
    language: 'English',
    tasks: [
      { id: 't1', title: 'Step 1', goal: 'Build stats endpoint', dependsOn: [], risk: 'low' },
      { id: 't2', title: 'Step 2', goal: 'Render stats UI', dependsOn: ['t1'], risk: 'medium' },
    ],
  });

  assert.equal(mission.tasks[0].status, 'ready');
  assert.deepEqual(mission.usage.failureIncidents, []);
  assert.equal(mission.tasks[1].status, 'pending');
  assert.equal(store.nextRunnableTask(mission.id).id, 't1');

  // Cross-workspace guard
  assert.throws(() => store.getMission(mission.id, { expectedProjectKey: 'proj_y' }), (err) => err.code === 'WORKSPACE_ISOLATION');

  // Completing t1 unlocks t2
  store.updateTask(mission.id, 't1', { status: 'passed', attempts: 1 });
  const next = store.nextRunnableTask(mission.id);
  assert.equal(next.id, 't2');
  assert.equal(store.getMission(mission.id).progressPercent, 50);

  store.updateTask(mission.id, 't2', { status: 'passed', attempts: 2 });
  store.updateMission(mission.id, { status: 'done' });

  const metrics = store.metrics('proj_x');
  assert.equal(metrics.totalMissions, 1);
  assert.equal(metrics.completedMissions, 1);
  assert.equal(metrics.completionRate, 100);
  assert.equal(metrics.totalRetries, 1);
});
