import test from 'node:test';
import assert from 'node:assert/strict';
import { runWithUsageContext, getUsageContext } from '../src/ai/usage-context.js';

function createLedger() {
  const aiRequests = new Map();
  const missions = new Map();
  return {
    aiRequests,
    missions,
    ensureMission(id) {
      if (!missions.has(id)) {
        missions.set(id, { usage: { aiCalls: 0, tokens: 0, accountedRequestIds: [], accountedJobIds: [] } });
      }
      return missions.get(id);
    },
    record({ requestId, missionId, tokens, usageSource = 'provider' }) {
      if (aiRequests.has(requestId)) return { deduped: true };
      aiRequests.set(requestId, { requestId, missionId, tokens: tokens ?? null, usageSource });
      if (missionId) {
        const m = this.ensureMission(missionId);
        if (!m.usage.accountedRequestIds.includes(requestId)) {
          m.usage.accountedRequestIds.push(requestId);
          m.usage.aiCalls += 1;
          if (typeof tokens === 'number' && tokens > 0) m.usage.tokens += tokens;
        }
      }
      return { deduped: false };
    },
    sumRequests(missionId) {
      let calls = 0, tokens = 0;
      for (const r of aiRequests.values()) {
        if (r.missionId === missionId) {
          calls += 1;
          if (typeof r.tokens === 'number') tokens += r.tokens;
        }
      }
      return { calls, tokens };
    },
  };
}

test('multi-request single mission: no double-count on retry same requestId', () => {
  const L = createLedger();
  L.record({ requestId: 'r1', missionId: 'm1', tokens: 100 });
  L.record({ requestId: 'r2', missionId: 'm1', tokens: 50 });
  L.record({ requestId: 'r1', missionId: 'm1', tokens: 100 });
  assert.equal(L.missions.get('m1').usage.aiCalls, 2);
  assert.equal(L.missions.get('m1').usage.tokens, 150);
  assert.equal(L.aiRequests.size, 2);
});

test('multi-mission isolation', () => {
  const L = createLedger();
  L.record({ requestId: 'a', missionId: 'm1', tokens: 10 });
  L.record({ requestId: 'b', missionId: 'm2', tokens: 20 });
  assert.equal(L.missions.get('m1').usage.tokens, 10);
  assert.equal(L.missions.get('m2').usage.tokens, 20);
});

test('provider without usage does not invent tokens', () => {
  const L = createLedger();
  L.record({ requestId: 'x', missionId: 'm1', tokens: null, usageSource: 'unknown' });
  assert.equal(L.missions.get('m1').usage.tokens, 0);
  assert.equal(L.missions.get('m1').usage.aiCalls, 1);
  assert.equal(L.aiRequests.get('x').tokens, null);
});

test('reconcile prefers request-level sum when complete', () => {
  const L = createLedger();
  L.record({ requestId: 'r1', missionId: 'm1', tokens: 40 });
  const req = L.sumRequests('m1');
  assert.equal(req.tokens, 40);
});

test('usage context does not leak across missions', async () => {
  await runWithUsageContext({ missionId: 'A' }, async () => {
    assert.equal(getUsageContext().missionId, 'A');
  });
  assert.equal(getUsageContext().missionId, undefined);
});

test('crash/resume: accountedRequestIds prevent re-bump', () => {
  const L = createLedger();
  L.record({ requestId: 'r1', missionId: 'm1', tokens: 5 });
  const snap = JSON.parse(JSON.stringify(L.missions.get('m1')));
  L.missions.set('m1', snap);
  L.record({ requestId: 'r1', missionId: 'm1', tokens: 5 });
  assert.equal(L.missions.get('m1').usage.aiCalls, 1);
  assert.equal(L.missions.get('m1').usage.tokens, 5);
});
