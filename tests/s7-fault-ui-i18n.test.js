import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SUPPORTED_UI_LOCALES } from '../src/ai/language.js';
import { buildFaultSummary, buildFaultRecord } from '../src/jobs/fault.js';

const FAULT_UI_KEYS = [
  'fault.labelWhat',
  'fault.labelOrigin',
  'fault.labelTried',
  'fault.labelCheckpoint',
  'fault.labelAction',
  'fault.checkpointSafe',
  'fault.origin.provider',
  'fault.origin.tool',
  'fault.origin.product',
  'fault.origin.preview',
  'fault.origin.builder',
  'fault.origin.env',
  'fault.origin.state',
];

test('S7: buildFaultSummary produces all 5 user-facing fields without leaking raw stacks or secrets', () => {
  const fault = buildFaultRecord({
    origin: 'env',
    code: 'DISK_FULL',
    status: 'UNRESOLVED',
    evidence: 'ENOSPC: no space left on device (token=sk-secret-1234567890)',
    action: 'stop_notify_user',
    attempts: 0,
    verifyResult: { ok: false },
    userAction: 'Free disk space on the host volume, then run Re-check / Resume.',
  });
  const summary = buildFaultSummary({
    fault,
    job: {
      id: 'job-s7',
      status: 'failed',
      error: 'Disk space is full (ENOSPC).',
      retry_meta: { checkpointId: 'cp-s7-1', fileWrites: ['index.html'] },
    },
    lang: 'en',
  });
  assert.equal(summary.origin, 'env');
  assert.ok(summary.whatFailed && summary.whatFailed.length > 0);
  assert.ok(!summary.whatFailed.includes('sk-secret-1234567890'));
  assert.ok(summary.originLabel && summary.originLabel.length > 0);
  assert.ok(summary.tried && summary.tried.length > 0);
  assert.equal(summary.checkpointPreserved, true);
  assert.ok(summary.userAction && summary.userAction.includes('disk space'));

  // Vietnamese localization check
  const viSummary = buildFaultSummary({ fault, job: { id: 'job-s7', status: 'failed' }, lang: 'vi' });
  assert.notEqual(viSummary.originLabel, summary.originLabel);
});

test('S7: all 14 locales in public/locales and src/i18n/messages include every fault UI key with non-empty strings', async () => {
  assert.equal(SUPPORTED_UI_LOCALES.length, 14);
  for (const loc of SUPPORTED_UI_LOCALES) {
    const pub = JSON.parse(await fs.readFile(path.join(process.cwd(), 'public/locales', `${loc}.json`), 'utf8'));
    const srv = JSON.parse(await fs.readFile(path.join(process.cwd(), 'src/i18n/messages', `${loc}.json`), 'utf8'));
    for (const key of FAULT_UI_KEYS) {
      assert.equal(typeof pub[key], 'string', `Missing public locale key ${loc}:${key}`);
      assert.ok(pub[key].trim().length > 0, `Empty public locale key ${loc}:${key}`);
      assert.equal(typeof srv[key], 'string', `Missing server locale key ${loc}:${key}`);
      assert.ok(srv[key].trim().length > 0, `Empty server locale key ${loc}:${key}`);
    }
  }
});

test('S7: renderRecoveryCard renders compact fault summary without pills and wires faultSummary in routes.js', async () => {
  const appJs = await fs.readFile(path.join(process.cwd(), 'public/app.js'), 'utf8');
  const routesJs = await fs.readFile(path.join(process.cwd(), 'src/api/routes.js'), 'utf8');
  assert.match(routesJs, /buildFaultSummary/);
  assert.match(routesJs, /out\.faultSummary\s*=/);
  assert.match(appJs, /recoveryFaultGrid/);
  assert.match(appJs, /fault\.labelWhat/);
  assert.match(appJs, /faultSummary/);
});
