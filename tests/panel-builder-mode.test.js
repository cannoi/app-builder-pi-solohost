import test from 'node:test';
import assert from 'node:assert/strict';
import { builderModeForMissionTask, isMissionVerificationTask } from '../src/panel/builder-mode.js';

test('mission retries switch AI Builder to Diagnose & Fix mode', () => {
  assert.equal(builderModeForMissionTask({
    missionTitle: 'Create a dashboard',
    task: { title: 'Implement the dashboard', spec: { goal: 'Build the UI' } },
    attempt: 1,
  }), 'IMPLEMENT');
  assert.equal(builderModeForMissionTask({
    missionTitle: 'Create a dashboard',
    task: { title: 'Run unit tests', spec: { goal: 'Run the suite', kind: 'verify' } },
    attempt: 2,
  }), 'DIAGNOSE_AND_FIX');
});

test('explicit repair requests use Diagnose & Fix mode on the first attempt', () => {
  assert.equal(builderModeForMissionTask({
    missionTitle: 'Fix startup error',
    task: { title: 'Run checks', spec: { goal: 'Verify the app starts' } },
    attempt: 1,
  }), 'DIAGNOSE_AND_FIX');
});

test('a verification task runs normally before switching to repair on retry', () => {
  const task = { title: 'Run checks', spec: { goal: 'Run the suite', kind: 'verify' } };
  assert.equal(builderModeForMissionTask({
    missionTitle: 'Fix startup error',
    task,
    attempt: 1,
  }), 'IMPLEMENT');
  assert.equal(builderModeForMissionTask({
    missionTitle: 'Fix startup error',
    task,
    attempt: 2,
  }), 'DIAGNOSE_AND_FIX');
});

test('a failed verification retry runs the Builder repair instead of verification-only mode', () => {
  assert.equal(isMissionVerificationTask('verify', 'IMPLEMENT'), true);
  assert.equal(isMissionVerificationTask('verify', 'DIAGNOSE_AND_FIX'), false);
  assert.equal(isMissionVerificationTask('code', 'DIAGNOSE_AND_FIX'), false);
});
