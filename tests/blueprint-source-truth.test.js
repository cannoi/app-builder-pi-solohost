import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildProjectModel, detectBlueprintDrift } from '../src/agent/project-model.js';

async function fixture(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'builder-blueprint-truth-'));
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body, 'utf8');
  }
  return root;
}

test('detectBlueprintDrift catches stale imported API routes and reports live source routes', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'paiart', type: 'module' }),
    'src/server.js': `const routes = ['/api/photos'];\napp.get('/api/photos', handler);\napp.post('/api/photos', handler);`,
  });
  try {
    const model = await buildProjectModel(root, { force: true });
    const drift = detectBlueprintDrift({
      appName: 'Tasks Studio',
      api: [
        { method: 'GET', path: '/api/tasks' },
        { method: 'POST', path: '/api/tasks' },
        { method: 'PUT', path: '/api/tasks/:id' },
      ],
    }, model);
    assert.equal(drift.checked, true);
    assert.equal(drift.drifted, true);
    assert.ok(drift.missingRoutes.some((r) => r.includes('/api/tasks')));
    assert.ok(drift.actualRoutes.some((r) => r.includes('/api/photos')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('detectBlueprintDrift accepts source routes with ANY method and does not flag matching blueprints', async () => {
  const drift = detectBlueprintDrift({
    api: [{ method: 'POST', path: '/api/photos' }],
  }, { routes: { hasApiRoutes: true, server: [{ method: 'ANY', path: '/api/photos' }] } });
  assert.equal(drift.checked, true);
  assert.equal(drift.drifted, false);
});

test('detectBlueprintDrift does not penalize blueprints without API route evidence', () => {
  const drift = detectBlueprintDrift({ appName: 'Simple Notes', entities: [] }, {
    routes: { hasApiRoutes: true, server: [{ method: 'GET', path: '/api/notes' }] },
  });
  assert.equal(drift.drifted, false);
});
