/**
 * Reliability: parallel capacity, leases, merge, governor stop, no infinite retry.
 * Uses real modules — not mocked policy/governor.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JobQueue } from '../../src/jobs/queue.js';
import { acquireLeases, releaseLeases, merge3Way, resetAllLeases } from '../../src/agent/file-lease.js';
import { decide, errorSignature } from '../../src/agent/governor.js';
import { planWaves } from '../../src/agent/scheduler.js';
import { getAgentRuntime } from '../../src/agent/runtime-mode.js';

/** Minimal in-memory db stub matching queue usage */
function memDb() {
  const jobs = new Map();
  const events = [];
  let seq = 1;
  return {
    run(sql, ...params) {
      if (/INSERT INTO jobs/i.test(sql)) {
        const [id, project_id, type, status, stage, payload, result, error, created_at, updated_at] = params;
        jobs.set(id, { id, project_id, type, status, stage, payload, result, error, created_at, updated_at });
      } else if (/INSERT INTO job_events/i.test(sql)) {
        events.push({ id: seq++, job_id: params[0], stage: params[1], status: params[2], message: params[3], created_at: params[4] });
      } else if (/UPDATE jobs SET/i.test(sql)) {
        // best-effort status updates used by finish/fail
        const id = params[params.length - 1];
        const row = jobs.get(id);
        if (row && /status/.test(sql)) {
          // order varies; handle finish patterns loosely
        }
      }
    },
    get(sql, id) {
      if (/FROM jobs WHERE id/i.test(sql)) return jobs.get(id) || null;
      return null;
    },
    all(sql, ...params) {
      if (/FROM jobs WHERE project_id/i.test(sql)) {
        const pid = params[0];
        return [...jobs.values()].filter((j) => j.project_id === pid && ['queued', 'running'].includes(j.status));
      }
      if (/FROM jobs WHERE project_id IS NULL/i.test(sql)) {
        return [...jobs.values()].filter((j) => !j.project_id && ['queued', 'running'].includes(j.status));
      }
      if (/FROM jobs WHERE status IN/i.test(sql)) {
        return [...jobs.values()].filter((j) => ['queued', 'running'].includes(j.status));
      }
      if (/FROM job_events/i.test(sql)) return events.filter((e) => e.job_id === params[0]);
      return [];
    },
    _jobs: jobs,
  };
}

describe('Reliability parallel + leases', () => {
  beforeEach(() => resetAllLeases());

  it('default runtime is unified', () => {
    assert.equal(getAgentRuntime(), 'unified');
  });

  it('JobQueue allows up to maxParallel concurrent slots per project', () => {
    process.env.AGENT_PARALLEL = '1';
    process.env.AGENT_MAX_PARALLEL = '2';
    const db = memDb();
    const q = new JobQueue({ db, log: { error() {}, info() {} } });
    assert.equal(q.maxParallelFor('p1'), 2);
    // Simulate 2 active
    q.active.add('j1');
    q.active.add('j2');
    db._jobs.set('j1', { id: 'j1', project_id: 'p1', type: 'mission_task', status: 'running', created_at: new Date().toISOString() });
    db._jobs.set('j2', { id: 'j2', project_id: 'p1', type: 'mission_task', status: 'running', created_at: new Date().toISOString() });
    assert.equal(q.countActiveForProject('p1'), 2);
    assert.equal(q.isProjectBusy('p1'), true);
    q.active.delete('j2');
    // DB row still running with fresh heartbeat → still counts until status changes
    assert.equal(q.countActiveForProject('p1'), 2);
    db._jobs.get('j2').status = 'done';
    assert.equal(q.countActiveForProject('p1'), 1);
    assert.equal(q.isProjectBusy('p1'), false); // one slot free under maxParallel=2
  });

  it('leases serialize writers; release allows next', () => {
    const a = acquireLeases('t1', ['src/a.js', 'src/b.js']);
    assert.equal(a.ok, true);
    const b = acquireLeases('t2', ['src/a.js']);
    assert.equal(b.ok, false);
    releaseLeases('t1', ['src/a.js']);
    const c = acquireLeases('t2', ['src/a.js']);
    assert.equal(c.ok, true);
    // b.js still held by t1
    const d = acquireLeases('t3', ['src/b.js']);
    assert.equal(d.ok, false);
    releaseLeases('t1');
    releaseLeases('t2');
  });

  it('merge3Way conflicts force sequential re-run path', () => {
    const r = merge3Way('base\nline\n', 'base\nOURS\n', 'base\nTHEIRS\n');
    assert.equal(r.conflict, true);
    assert.equal(r.ok, false);
  });

  it('waves serialize conflicting writes', () => {
    const { waves, conflicts } = planWaves([
      { id: '1', writes: ['shared.js'] },
      { id: '2', writes: ['shared.js'] },
      { id: '3', writes: ['other.js'] },
    ], { maxParallel: 2 });
    assert.ok(conflicts.length >= 1);
    // 1 and 2 must not share a wave
    const sameWave = waves.some((w) => w.includes('1') && w.includes('2'));
    assert.equal(sameWave, false);
    assert.ok(waves.flat().includes('3'));
  });

  it('Governor stops quota and repeat failures (no infinite retry)', () => {
    assert.equal(decide({ providerBlocked: true }).action, 'wait_provider');
    const s = errorSignature({ code: 'E', message: 'x' });
    assert.equal(decide({ errorSignatures: [s, s, s], budgetRemaining: 9 }).action, 'stop_no_progress');
    assert.equal(decide({ budgetRemaining: 0 }).action, 'stop_budget');
  });
});
