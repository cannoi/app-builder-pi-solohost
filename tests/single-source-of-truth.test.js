import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function read(rel) { return fs.readFileSync(path.join(rootDir, rel), 'utf8'); }

test('hub.stream routes only via routeCandidates (no parallel openrouter-free import)', () => {
  const hub = read('src/ai/hub/hub.js');
  assert.equal(/from\s+['"]\.\/openrouter-free\.js['"]/.test(hub), false);
  assert.equal(/preferOpenRouterFreePicks\s*\(/.test(hub), false);
  assert.equal(/routeCandidates\s*\(/.test(hub), true);
  assert.equal(/classifyCooldown\s*\(/.test(hub), true);
});

test('openrouter-free.js is deprecated shim re-exporting free-pool', () => {
  const shim = read('src/ai/hub/openrouter-free.js');
  assert.equal(/@deprecated/.test(shim), true);
  assert.equal(/routing\/free-pool\.js/.test(shim), true);
  assert.equal(/function isOpenRouterFreeModel\s*\(/.test(shim), false);
});

test('provider-center connect goes through schema only', () => {
  const pc = read('public/provider-center.js');
  assert.equal(/connectViaSchemaOnly/.test(pc), true);
  const sel = pc.match(/function selectProviderInSettings\([^)]*\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(sel);
  assert.equal(/hubKey/.test(sel[0]), false);
  assert.equal(/connectViaSchemaOnly/.test(sel[0]), true);
});

test('artifact stream UI single entry PafArtifactStream', () => {
  const client = read('public/ai-stream-client.js');
  assert.equal(/PafArtifactStream/.test(client), true);
  const app = read('public/app.js');
  assert.equal(/function\s+parseBuilderWrite/.test(app), false);
  assert.equal(/new\s+IncrementalBlockParser/.test(app), false);
});
