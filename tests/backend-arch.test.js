import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  selectBackendArchitecture,
  generateSqlSchemaFromBlueprint,
  validateAgainstBlueprintEntity,
  scaffoldCoreAppFromBlueprint,
} from '../src/backend-arch/architect.js';
import { buildDeterministicBlueprint } from '../src/blueprint/generate.js';

test('selectBackendArchitecture picks small vs medium tiers based on auth and entity complexity', () => {
  const simpleBp = buildDeterministicBlueprint({ idea: 'Personal task tracker', language: 'English' });
  const smallArch = selectBackendArchitecture(simpleBp);
  assert.equal(smallArch.tier, 'small');
  assert.equal(smallArch.database, 'node:sqlite');
  assert.equal(smallArch.storagePath, '/data/app.db');

  const authBp = buildDeterministicBlueprint({ idea: 'Hospital clinic portal with multi-user login & auth', language: 'English' });
  const medArch = selectBackendArchitecture(authBp);
  assert.equal(medArch.tier, 'medium');
  assert.equal(medArch.auth.enabled, true);
  assert.equal(medArch.auth.algorithm, 'node:crypto/scrypt');
});

test('generateSqlSchemaFromBlueprint emits SQLite tables and migrations cleanly', () => {
  const bp = buildDeterministicBlueprint({ idea: 'Pet clinic management', language: 'English' });
  const schema = generateSqlSchemaFromBlueprint(bp);
  assert.match(schema.sql, /CREATE TABLE IF NOT EXISTS schema_migrations/);
  assert.match(schema.sql, /CREATE TABLE IF NOT EXISTS app_records/);
  assert.match(schema.sql, /CREATE TABLE IF NOT EXISTS entity_patients/);
});

test('validateAgainstBlueprintEntity returns structured { error: { code, message, fields } } on invalid input', () => {
  const entity = {
    name: 'patients',
    fields: [
      { name: 'name', label: 'Pet Name', type: 'text', required: true },
      { name: 'email', label: 'Owner Email', type: 'email', required: true },
      { name: 'age', label: 'Age', type: 'number', required: false },
      { name: 'status', label: 'Status', type: 'enum', options: ['waiting', 'done'], required: true },
    ],
  };
  const bad = validateAgainstBlueprintEntity(entity, { email: 'not-an-email', age: 'abc', status: 'invalid' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'VALIDATION_ERROR');
  assert.ok(bad.error.fields.name);
  assert.ok(bad.error.fields.email);
  assert.ok(bad.error.fields.age);
  assert.ok(bad.error.fields.status);

  const good = validateAgainstBlueprintEntity(entity, { name: 'Milo', email: 'owner@vet.io', age: 3, status: 'waiting' });
  assert.equal(good.ok, true);
});

test('scaffoldCoreAppFromBlueprint materializes complete zero-build _core project', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'core-scaffold-'));
  try {
    const bp = buildDeterministicBlueprint({ idea: 'Vet clinic Happy Paws', language: 'Vietnamese' });
    const res = await scaffoldCoreAppFromBlueprint({ blueprint: bp, targetDir: tmpDir, appSlug: 'happy-paws' });
    assert.equal(res.ok, true);
    assert.equal(res.blueprintHash, bp.blueprintHash);

    const pkg = JSON.parse(await fs.readFile(path.join(tmpDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'happy-paws');

    for (const rel of ['Dockerfile', 'docker-compose.yml', 'config_options.yml', 'metadata/blueprint.json', 'public/tokens.css', 'public/components.css', 'public/layout.css', 'src/server.js', 'src/db.js']) {
      await fs.access(path.join(tmpDir, rel));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
