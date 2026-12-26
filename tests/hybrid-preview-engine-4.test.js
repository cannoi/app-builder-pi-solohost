import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  SUPPORT_STATUS,
  detectDatabaseRequirements,
  mandatoryStagesForProfile,
  evaluateAcceptanceGate,
  GATE_OUTCOMES,
  verifySqlite,
  validateSoloHostPackage,
} from '../src/runtime/index.js';

test('SUPPORT_STATUS exposes four explicit values', () => {
  assert.equal(SUPPORT_STATUS.FULLY_SUPPORTED, 'FULLY_SUPPORTED');
  assert.equal(SUPPORT_STATUS.PARTIALLY_SUPPORTED, 'PARTIALLY_SUPPORTED');
  assert.equal(SUPPORT_STATUS.UNSUPPORTED, 'UNSUPPORTED');
  assert.equal(SUPPORT_STATUS.RUNTIME_UNAVAILABLE, 'RUNTIME_UNAVAILABLE');
});

test('mandatoryStagesForProfile does not force DATABASE on static frontend', () => {
  const stages = mandatoryStagesForProfile({
    runtime_id: 'static-web',
    preview_supported: true,
    database_requirements: [],
  });
  assert.ok(stages.includes('HTTP_VERIFIED'));
  assert.ok(!stages.includes('DATABASE_VERIFIED'));
});

test('mandatoryStagesForProfile requires DATABASE when postgres required', () => {
  const stages = mandatoryStagesForProfile({
    runtime_id: 'nodejs',
    preview_supported: true,
    database_requirements: [{ id: 'postgresql', required: true }],
  });
  assert.ok(stages.includes('DATABASE_VERIFIED'));
  assert.ok(stages.includes('API_VERIFIED'));
});

test('evaluateAcceptanceGate never lets score override mandatory FAIL', () => {
  const out = evaluateAcceptanceGate({
    SOURCE_VALIDATED: { status: 'PASS' },
    RUNTIME_PASSED: { status: 'PASS' },
    HTTP_VERIFIED: { status: 'FAIL', summary: 'health down' },
    score: 0.99,
  }, { runtime_id: 'static-web', preview_supported: true, database_requirements: [] });
  assert.equal(out.outcome, GATE_OUTCOMES.FAILED);
  assert.ok(out.mandatory_failures.includes('HTTP_VERIFIED'));
});

test('evaluateAcceptanceGate returns NOT_VERIFIED when mandatory stages untested', () => {
  const out = evaluateAcceptanceGate({}, {
    runtime_id: 'nodejs',
    preview_supported: true,
    database_requirements: [],
  });
  assert.equal(out.outcome, GATE_OUTCOMES.NOT_VERIFIED);
  assert.equal(out.production_deployment_verified, false);
});

test('verifySqlite real mode CRUD probe', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-sqlite-'));
  const res = await verifySqlite({ sourceDir: dir });
  if (res.mode === 'unavailable') {
    assert.equal(res.ok, false);
  } else {
    assert.equal(res.mode, 'real');
    assert.equal(res.ok, true);
  }
});

test('validateSoloHostPackage is static_config only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-solo-'));
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\n');
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `
services:
  app:
    image: example:1.0.0
    labels:
      pi.ui.primary: "true"
    ports:
      - "8080:8080"
    volumes:
      - data:/data
volumes:
  data:
`);
  const res = await validateSoloHostPackage(dir);
  assert.equal(res.mode, 'static_config');
  assert.equal(res.production_deployment_verified, false);
  assert.equal(res.ok, true);
});

test('detectDatabaseRequirements finds sqlite from package.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-dbreq-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { 'better-sqlite3': '11.0.0' } }));
  const reqs = await detectDatabaseRequirements(dir);
  assert.ok(reqs.some((r) => r.id === 'sqlite'));
});
