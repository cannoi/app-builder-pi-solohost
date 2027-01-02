import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSoloHostReleaseGate } from '../src/release/solohost-lint.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('runSoloHostReleaseGate scores 100 on compliant SoloHost domain pack with live 0.0.0.0 bind check and honest Docker NOT_TESTED', async () => {
  const clinicDir = path.join(ROOT, 'templates', 'domains', 'clinic');
  const gate = await runSoloHostReleaseGate(clinicDir, { checkLiveBind: true });
  assert.equal(gate.passed, true, JSON.stringify(gate.failedChecks));
  assert.equal(gate.status, 'PASS');
  assert.equal(gate.score, 100);
  assert.equal(gate.bindCheck.status, 'PASS');
  assert.equal(gate.bindCheck.healthStatus, 200);
  assert.ok(['NOT_TESTED', 'PASS'].includes(gate.dockerSmoke.status));
});

test('runSoloHostReleaseGate fails cleanly when /data volume is missing, privileged: true is set, or HEALTHCHECK is absent', async () => {
  const badDir = await fs.mkdtemp(path.join(os.tmpdir(), 'solohost-bad-'));
  try {
    await fs.writeFile(path.join(badDir, 'package.json'), '{"name":"bad-app"}', 'utf8');
    await fs.writeFile(path.join(badDir, 'Dockerfile'), 'FROM node:22-alpine\nCMD ["node","index.js"]\n', 'utf8');
    await fs.writeFile(path.join(badDir, 'docker-compose.yml'), `services:
  app:
    image: ghcr.io/demo/bad:1.0.0
    privileged: true
    ports:
      - "8080:8080"
`, 'utf8');
    await fs.writeFile(path.join(badDir, 'config_options.yml'), 'title: "Bad"\noutput_file: .env\nfields: []\n', 'utf8');

    const gate = await runSoloHostReleaseGate(badDir, { checkLiveBind: false });
    assert.equal(gate.passed, false);
    assert.equal(gate.status, 'FAIL');
    assert.ok(gate.score < 100);
    assert.ok(gate.failedChecks.some((c) => c.startsWith('namedDataVolume:')));
    assert.ok(gate.failedChecks.some((c) => c.startsWith('unprivilegedPosture:')));
    assert.ok(gate.failedChecks.some((c) => c.startsWith('dockerfileHealthcheck:')));
    assert.ok(gate.failedChecks.some((c) => c.startsWith('dockerfileNonRootUser:')));
  } finally {
    await fs.rm(badDir, { recursive: true, force: true });
  }
});
