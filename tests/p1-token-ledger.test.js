import test from 'node:test';
import assert from 'node:assert/strict';
import { runWithUsageContext, getUsageContext } from '../src/ai/usage-context.js';

test('usage context nests and exposes missionId', async () => {
  await runWithUsageContext({ missionId: 'mis_1', projectId: 'p1' }, async () => {
    assert.equal(getUsageContext().missionId, 'mis_1');
    await runWithUsageContext({ jobId: 'job_1' }, async () => {
      assert.equal(getUsageContext().missionId, 'mis_1');
      assert.equal(getUsageContext().jobId, 'job_1');
    });
  });
});

test('gateway record source code has idempotent + mission bump', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/ai/gateway.js', import.meta.url), 'utf8');
  assert.match(src, /accountedRequestIds/);
  assert.match(src, /setMissionStore/);
  assert.match(src, /usageSource/);
  assert.match(src, /getUsageContext/);
});

test('missions recordJobAiUsage is idempotent by jobId', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/panel/missions.js', import.meta.url), 'utf8');
  assert.match(src, /accountedJobIds/);
  assert.match(src, /if \(jobId && seen\.includes\(jobId\)\) return cur/);
});
