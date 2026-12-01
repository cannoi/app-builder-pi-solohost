import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runStaticTests } from '../src/testing/engine.js';

test('static checks accept a SoloHost config_options.yml instead of requiring .env.example', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-imported-env-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'solohost'));
  await fs.writeFile(path.join(dir, 'package.json'), '{"name":"imported-app"}');
  await fs.writeFile(path.join(dir, 'README.md'), '# Imported app');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20\nEXPOSE 8080');
  await fs.writeFile(path.join(dir, 'solohost', 'config_options.yml'), 'fields: []\n');

  const result = await runStaticTests(dir);
  const envCheck = result.checks.find((check) => check.name === 'Environment configuration template present');
  assert.equal(envCheck?.ok, true);
});
