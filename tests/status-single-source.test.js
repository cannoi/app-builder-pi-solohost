import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePreviewGate } from '../src/runtime/native-preview.js';
import { buildQualityReport } from '../src/upe/quality-engine.js';

const profile = { preview_supported: true };

test('HTTP health without browser evidence is VERIFIED_HTTP, never preview_verified', () => {
  const gate = evaluatePreviewGate({ profile, health: true, browserResult: { status: 'skipped' } });
  assert.equal(gate.verificationStatus, 'VERIFIED_HTTP');
  assert.equal(gate.status, 'preview_limited');
});

test('browser pass and required browser failure map to UI pass and failure', () => {
  assert.equal(evaluatePreviewGate({ profile, health: true, browserResult: { status: 'passed', criteria: [] } }).verificationStatus, 'VERIFIED_UI');
  assert.equal(evaluatePreviewGate({ profile, health: true, browserResult: { status: 'passed', criteria: [{ required: true, status: 'failed' }] } }).verificationStatus, 'FAILED');
});

test('an empty required-check set cannot be reported as passed', () => {
  const report = buildQualityReport([]);
  assert.equal(report.verdict, 'NOT TESTED');
  assert.equal(report.complete, false);
});
