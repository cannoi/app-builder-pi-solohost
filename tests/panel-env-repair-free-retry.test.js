import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runDare } from '../src/dare/engine.js';

test('native dependency failure is repaired deterministically without an AI retry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-env-repair-'));
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { sqlite3: '^5.1.7' } }));
    await fs.writeFile(path.join(dir, 'server.js'), "const sqlite3 = require('sqlite3');\nnew sqlite3.Database(':memory:');\n");
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:18-bookworm-slim\nCOPY . .\nRUN npm install --ignore-scripts\n');
    const result = await runDare({ sourceDir: dir, logs: 'Could not locate the bindings file. node-gyp rebuild failed.' });
    assert.equal(result.ok, true);
    assert.equal(result.aiRequired, false);
    assert.ok(result.changed.includes('package.json'));
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).dependencies.sqlite3, 'file:vendor/sqlite3-shim');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
