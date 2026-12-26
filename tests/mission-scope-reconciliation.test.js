import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileAllowedPaths } from '../src/panel/scope.js';
import { ProjectManager } from '../src/projects/manager.js';
import path from 'node:path';

test('planned basename scope also covers the actual nested product file when a root twin exists', () => {
  const result = reconcileAllowedPaths(
    { allowedPaths: ['server.js'], forbiddenPaths: ['.env*'] },
    ['server.js', 'src/server.js', 'src/routes/products.js'],
  );

  assert.deepEqual(result.allowedPaths, ['server.js', 'src/server.js']);
  assert.deepEqual(result.reconciledAliases, [{ from: 'server.js', to: 'src/server.js' }]);
  assert.deepEqual(result.forbiddenPaths, ['.env*']);
});

test('planned basename scope resolves a unique nested product file', () => {
  const result = reconcileAllowedPaths(
    { allowedPaths: ['server.js'] },
    ['src/server.js', 'src/db.js'],
  );

  assert.deepEqual(result.allowedPaths, ['server.js', 'src/server.js']);
  assert.deepEqual(result.reconciledAliases, [{ from: 'server.js', to: 'src/server.js' }]);
});

test('scope reconciliation never adds forbidden paths or widens to wildcards', () => {
  const result = reconcileAllowedPaths(
    { allowedPaths: ['server.js', '.env'] },
    ['src/server.js', '.env', 'node_modules/pkg/server.js'],
  );

  assert.deepEqual(result.allowedPaths, ['server.js', 'src/server.js', '.env']);
  assert.equal(result.allowedPaths.some((p) => p === '*' || p === '**/*'), false);
  assert.equal(result.reconciledAliases.some((a) => a.to === '.env'), false);
  assert.equal(result.reconciledAliases.some((a) => a.to.includes('node_modules')), false);
});

test('product code workspace is rooted under the configured projects data directory, not the Builder source tree', () => {
  const projectsDir = path.resolve('/var/lib/app-builder/data/projects');
  const manager = new ProjectManager({ cfg: { projectsDir }, db: {}, log: {} });
  const sourceDir = manager.sourceDir('shop-e8b1');

  assert.equal(sourceDir, path.join(projectsDir, 'shop-e8b1', 'source'));
  assert.equal(sourceDir.startsWith(path.resolve('/app/src') + path.sep), false);
});
