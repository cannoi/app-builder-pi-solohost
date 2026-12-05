import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

test('Server restart marks interrupted running missions and running tasks cleanly as paused', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-recover-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // First boot: leave a mission and a task in running state
  const db1 = openDb(dir);
  const svc1 = new PanelService({ cfg: { dataDir: dir }, db: db1 });
  const m = svc1.store.createMission({
    projectId: 'p_rec',
    title: 'Crash Test Mission',
    goal: 'Test recovery',
    status: 'running',
    tasks: [
      { id: 't1', title: 'Passed Task', goal: 'Step 1', status: 'passed', dependsOn: [] },
      { id: 't2', title: 'Interrupted Task', goal: 'Step 2', status: 'running', dependsOn: ['t1'] },
    ],
  });
  svc1.store.updateMission(m.id, { status: 'running' });
  svc1.store.updateTask(m.id, 't2', { status: 'running' });
  db1.close();

  // Simulated server restart with fresh DB/service instance
  const db2 = openDb(dir);
  const svc2 = new PanelService({ cfg: { dataDir: dir }, db: db2 });
  const recoveredCount = svc2.recoverOnStartup();
  assert.equal(recoveredCount, 1);

  const after = svc2.store.getMission(m.id);
  assert.equal(after.status, 'paused');
  assert.equal(after.tasks.find((x) => x.id === 't1').status, 'passed');
  assert.equal(after.tasks.find((x) => x.id === 't2').status, 'paused');
  assert.ok(after.events.some((ev) => ev.kind === 'mission_paused_restart'));
  db2.close();
});
