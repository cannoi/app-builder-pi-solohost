import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTaskContract,
  validateTaskContract,
  validateBuilderResponse,
  computePlanHash,
  taskIdempotencyKey,
  CONTRACT_VERSION,
} from '../src/agent/task-contract.js';
import { assembleFromMission } from '../src/agent/uptc.js';

describe('Task Contract Protocol v1', () => {
  it('builds and validates a valid code contract', () => {
    const mission = {
      id: 'mis_1',
      projectId: 'proj_1',
      title: 'Demo',
      goal: 'Build demo',
      planVersion: 1,
      language: 'English',
      tasks: [
        { id: 't1', title: 'Step 1', kind: 'code', goal: 'Implement', dependsOn: [] },
        { id: 't2', title: 'Verify', kind: 'verify', goal: 'Verify' },
      ],
    };
    const task = {
      id: 't1',
      title: 'Step 1',
      kind: 'code',
      spec: {
        goal: 'Implement feature X',
        scope: { allowedPaths: ['src/**'], forbiddenPaths: ['.env*'] },
        acceptance: ['tests pass'],
        targets: [{ path: 'src/app.js', lines: '1-10' }],
      },
    };
    const contract = buildTaskContract({ mission, task, attempt: 1 });
    assert.equal(contract.contractVersion, CONTRACT_VERSION);
    assert.ok(contract.planHash);
    const v = validateTaskContract(contract);
    assert.equal(v.ok, true);
  });

  it('rejects code task without allowedPaths', () => {
    const contract = buildTaskContract({
      mission: { id: 'm', projectId: 'p', title: 'T', goal: 'G', tasks: [] },
      task: { id: 't1', title: 'X', kind: 'code', spec: { goal: 'do', scope: { allowedPaths: [] }, acceptance: ['ok'] } },
    });
    const v = validateTaskContract(contract);
    assert.equal(v.ok, false);
    assert.match(v.reason, /allowedPaths/i);
  });

  it('validates builder response statuses', () => {
    assert.equal(validateBuilderResponse({ status: 'passed', summary: 'ok' }).ok, true);
    assert.equal(validateBuilderResponse({ status: 'weird' }).ok, false);
  });

  it('idempotency key is stable', () => {
    const a = taskIdempotencyKey({ missionId: 'm', taskId: 't', attempt: 1, planHash: 'abc' });
    const b = taskIdempotencyKey({ missionId: 'm', taskId: 't', attempt: 1, planHash: 'abc' });
    assert.equal(a, b);
  });
});

describe('UPTC assembleFromMission', () => {
  it('returns ctx + contract + validation', () => {
    const mission = {
      id: 'mis_2',
      projectId: 'proj_2',
      title: 'App',
      goal: 'Ship app',
      planVersion: 1,
      tasks: [{ id: 't1', title: 'Code', status: 'ready' }],
    };
    const task = {
      id: 't1',
      title: 'Code',
      kind: 'code',
      spec: {
        goal: 'Write index',
        scope: { allowedPaths: ['**/*'], forbiddenPaths: [] },
        acceptance: ['build ok'],
      },
    };
    const out = assembleFromMission({ mission, task, attempt: 1 });
    assert.equal(out.validation.ok, true);
    assert.equal(out.ctx.missionId, 'mis_2');
    assert.equal(out.ctx.taskId, 't1');
    assert.ok(out.idempotencyKey);
  });
});
