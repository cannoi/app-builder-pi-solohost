import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAcceptanceMatrix,
  summarizeAcceptanceMatrix,
  acceptanceDisposition,
} from '../src/panel/acceptance-matrix.js';

describe('Phase 5 acceptance matrix', () => {
  it('builds rows from tasks', () => {
    const mission = {
      tasks: [
        {
          id: 't1', title: 'Code', status: 'passed', kind: 'code',
          acceptance: ['Feature works'],
          result: { summary: 'ok', checks: [{ name: 'build', pass: true }] },
        },
        {
          id: 't2', title: 'Verify', status: 'passed', kind: 'verify',
          acceptance: ['Tests pass'],
          result: { summary: 'verified', checks: [{ name: 'test', pass: true }] },
        },
      ],
      brief: { requirements: ['Must boot'] },
    };
    const rows = buildAcceptanceMatrix(mission);
    assert.ok(rows.length >= 3);
    const sum = summarizeAcceptanceMatrix(rows);
    assert.equal(sum.mechanicalOk, true);
    const d = acceptanceDisposition(sum);
    assert.ok(['done'].includes(d.nextStatus) || d.action.includes('accept'));
  });

  it('fails disposition when MUST verify fails', () => {
    const mission = {
      tasks: [
        { id: 't1', title: 'V', status: 'failed', kind: 'verify', acceptance: ['must pass'], result: { summary: 'fail' } },
      ],
    };
    const sum = summarizeAcceptanceMatrix(buildAcceptanceMatrix(mission));
    assert.equal(sum.mechanicalOk, false);
    const d = acceptanceDisposition(sum, { adjustmentRound: 0 });
    assert.equal(d.action, 'adjust_plan');
  });

  it('stops after max adjustment rounds', () => {
    const sum = { fullPass: false, mechanicalOk: false, mustFail: 1 };
    const d = acceptanceDisposition(sum, { adjustmentRound: 3, maxAdjustmentRounds: 3 });
    assert.equal(d.nextStatus, 'blocked');
  });
});
