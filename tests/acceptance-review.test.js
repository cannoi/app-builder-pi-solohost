import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import {
  buildAcceptanceMatrix,
  summarizeAcceptanceMatrix,
  acceptanceDisposition,
  formatAcceptanceReport,
} from '../src/panel/acceptance-matrix.js';
import { runVerifiedRepairLoop } from '../src/engineering/orchestrator/repair-loop.js';
import { STATUS } from '../src/engineering/validation/status.js';

test('P4 Acceptance Review: detects PARTIAL/FAIL gaps, avoids silent mechanical auto-accept, caps adjustment rounds at 3, supports acceptPartial, and localizes report', async (t) => {
  const partialRows = buildAcceptanceMatrix(
    {
      title: 'Todo App',
      goal: 'Todo with export',
      planSpec: {
        requirementsMatrix: [
          { id: 'REQ-1', requirement: 'Add todo', level: 'MUST', taskIds: ['t1'] },
          { id: 'REQ-2', requirement: 'Export CSV', level: 'MUST', taskIds: ['t2'] },
        ],
      },
      tasks: [
        { id: 't1', status: 'passed', acceptance: ['Add todo passes'], result: { filesChanged: ['app.js'], summary: 'done', checks: [{ name: 'unit', pass: true }] } },
        { id: 't2', status: 'skipped', acceptance: ['Export CSV passes'], result: null },
        { id: 't3', kind: 'verify', title: 'Verify', status: 'passed', acceptance: ['All checks pass'], result: { unverified: true, summary: 'browser skipped', checks: [{ name: 'browser', pass: false, skipped: true }] } },
      ],
    },
    { openTopics: [{ id: 'top1', topic: 'CSV delimiter preference', status: 'open' }] },
  );

  const summary = summarizeAcceptanceMatrix(partialRows);
  assert.ok(['PARTIAL', 'FAIL'].includes(summary.status));
  assert.equal(summary.fullPass, false);

  // Must NOT auto-accept mechanically when MUST partial/fail exists
  const d0 = acceptanceDisposition(summary, { maxAdjustmentRounds: 3, adjustmentRound: 0, language: 'Vietnamese' });
  assert.equal(d0.nextStatus, 'acceptance_review');
  assert.equal(d0.action, 'adjust_plan');
  assert.match(d0.reason, /Cần nghiệm thu/);

  const viReport = formatAcceptanceReport(summary, partialRows, 'Vietnamese');
  const enReport = formatAcceptanceReport(summary, partialRows, 'English');
  assert.match(viReport, /Báo cáo nghiệm thu/);
  assert.match(enReport, /Acceptance Review/);

  // Round cap at 3 transitions to blocked stop
  const d3 = acceptanceDisposition(summary, { maxAdjustmentRounds: 3, adjustmentRound: 3, language: 'English' });
  assert.equal(d3.nextStatus, 'blocked');
  assert.equal(d3.action, 'stop');

  // Dispatcher acceptPartial transitions acceptance_review -> done and records gap in Project Memory
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-acc-partial-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const savedMeta = new Map();
  const proj = { id: 'p_acc', slug: 'acc-app', name: 'Acc App', status: 'ready' };
  const projects = {
    list: () => [proj],
    get: (id) => (id === 'p_acc' ? proj : null),
    sourceDir: (s) => path.join(dir, 'projects', s),
    projectDir: (p) => path.join(dir, 'projects', typeof p === 'string' ? p : p.slug),
    readMetadata: async (_p, name, fb = null) => savedMeta.get(name) ?? fb,
    saveMetadata: async (_p, name, val) => { savedMeta.set(name, val); },
  };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai: { status: () => ({ configured: false }) }, projects });
  const m = await svc.createMission({
    projectKey: 'p_acc',
    title: 'Partial flow',
    goal: 'Build feature',
    tasks: [{ id: 't1', title: 'Step 1', goal: 'Code', kind: 'code', scope: { allowedPaths: ['app.js'] }, acceptance: ['Works'] }],
  });
  svc.store.updateMission(m.id, {
    status: 'acceptance_review',
    acceptance: { status: summary.status, matrix: partialRows, reportText: enReport },
  });

  const doneMission = await svc.dispatcher.acceptPartial(m.id, { expectedProjectKey: 'p_acc', reason: 'Ship MVP first' });
  assert.equal(doneMission.status, 'done');
  assert.equal(doneMission.acceptance.acceptedPartial, true);
  assert.ok(svc.memory.getProjectMemory('p_acc').knownIssues.length >= 1);
  assert.ok(savedMeta.has(`acceptance-partial-${m.id}.json`));
});

test('Phase 3 Unified Engineering Repair Loop blocks ENV failures and rolls back failing AI repairs', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-repair-loop-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  // 1. ENV_* failure never triggers AI repair
  let aiCalled = false;
  const envRes = await runVerifiedRepairLoop({
    sourceDir: dir,
    initialReport: {
      status: STATUS.TIMEOUT,
      steps: [{ id: 'runtime', status: STATUS.TIMEOUT, evidence: { classification: { class: 'ENV_NETWORK', aiRepair: false } } }],
    },
    validate: async () => ({ status: STATUS.TIMEOUT, steps: [] }),
    aiRepair: async () => { aiCalled = true; return null; },
  });
  assert.equal(aiCalled, false);
  assert.match(envRes.stopReason, /ENV_\*/);

  // 2. Regression during AI repair rolls back cleanly
  let rolledBackTo = null;
  let stepNum = 0;
  const rollbackRes = await runVerifiedRepairLoop({
    sourceDir: dir,
    validate: async () => {
      stepNum += 1;
      if (stepNum === 1) {
        return { status: STATUS.FAIL, steps: [{ id: 'unit', status: STATUS.FAIL, findings: [{ kind: 'error', file: 'a.js', line: 1, message: 'bug' }] }] };
      }
      // Regresses with a NEW failing step 'syntax'
      return {
        status: STATUS.FAIL,
        steps: [
          { id: 'unit', status: STATUS.FAIL },
          { id: 'syntax', status: STATUS.FAIL },
        ],
      };
    },
    aiRepair: async () => ({ files: [{ path: 'a.js', content: 'broken((' }] }),
    applyFiles: async () => ({ checkpointId: 'cp_before_ai' }),
    restore: async (id) => { rolledBackTo = id; },
    budget: { deterministic: 0, ai: 1 },
  });
  assert.equal(rolledBackTo, 'cp_before_ai');
  assert.equal(rollbackRes.rolledBack, 1);
});
