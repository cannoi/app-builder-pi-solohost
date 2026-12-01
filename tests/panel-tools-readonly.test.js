import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PanelReadTools } from '../src/panel/tools.js';

test('PanelReadTools is strictly read-only, blocks traversal/symlinks/secrets, allows .env.example, and enforces ~16KB cap', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-tools-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const projADir = path.join(dir, 'proj-a');
  const projBDir = path.join(dir, 'proj-b');
  const outsideFile = path.join(dir, 'host-secret.txt');
  await fs.mkdir(projADir, { recursive: true });
  await fs.mkdir(projBDir, { recursive: true });
  await fs.writeFile(outsideFile, 'OUTSIDE_SECRET_DO_NOT_READ', 'utf8');
  await fs.writeFile(path.join(projADir, '.env'), 'SECRET_KEY=sk-synthetic-secret-9999999', 'utf8');
  await fs.writeFile(path.join(projADir, 'id_rsa'), 'PRIVATE KEY', 'utf8');
  await fs.writeFile(path.join(projADir, '.env.example'), 'PORT=3000\nAPI_KEY=\n', 'utf8');
  await fs.writeFile(path.join(projADir, 'index.js'), 'export const hello = "world";\n// token cannoi_abc123456789\n', 'utf8');
  await fs.writeFile(path.join(projADir, 'huge.txt'), 'A'.repeat(40000), 'utf8');
  await fs.writeFile(path.join(projBDir, 'secret-b.js'), 'const bMarker = "ONLY_B_PROJECT";', 'utf8');
  await fs.symlink(outsideFile, path.join(projADir, 'escape-link.txt'));

  const projects = {
    list: () => [
      { id: 'projA', slug: 'proj-a', name: 'Project A', status: 'ready' },
      { id: 'projB', slug: 'proj-b', name: 'Project B', status: 'ready' },
    ],
    get: (id) => (id === 'projA'
      ? { id: 'projA', slug: 'proj-a', name: 'Project A', status: 'ready' }
      : id === 'projB'
        ? { id: 'projB', slug: 'proj-b', name: 'Project B', status: 'ready' }
        : null),
    sourceDir: (slug) => path.join(dir, slug),
  };

  const tools = new PanelReadTools({ projects });

  // No write or shell methods exist
  assert.equal(typeof tools.writeFile, 'undefined');
  assert.equal(typeof tools.exec, 'undefined');
  await assert.rejects(() => tools.run('write_file', {}), (err) => err.code === 'UNKNOWN_TOOL');

  // Traversal, symlink escape, and secrets blocked
  await assert.rejects(() => tools.run('read_file', { path: '../host-secret.txt' }, { boundProjectKey: 'projA' }), (err) => err.code === 'FORBIDDEN_PATH');
  await assert.rejects(() => tools.run('read_file', { path: 'escape-link.txt' }, { boundProjectKey: 'projA' }), (err) => err.code === 'SYMLINK_ESCAPE');
  await assert.rejects(() => tools.run('read_file', { path: '.env' }, { boundProjectKey: 'projA' }), (err) => err.code === 'SENSITIVE_PATH');
  await assert.rejects(() => tools.run('read_file', { path: 'id_rsa' }, { boundProjectKey: 'projA' }), (err) => err.code === 'SENSITIVE_PATH');

  // .env.example allowed & index.js redacts embedded tokens
  const envEx = await tools.run('read_file', { path: '.env.example' }, { boundProjectKey: 'projA' });
  assert.match(envEx.content, /PORT=3000/);

  const idx = await tools.run('read_file', { path: 'index.js' }, { boundProjectKey: 'projA' });
  assert.doesNotMatch(idx.content, /cannoi_abc123456789/);
  assert.match(idx.content, /\[REDACTED\]/);

  // tree skips sensitive files and symlinks escaping root
  const tree = await tools.run('tree', {}, { boundProjectKey: 'projA' });
  assert.ok(tree.files.includes('.env.example'));
  assert.ok(!tree.files.includes('.env'));
  assert.ok(!tree.files.includes('id_rsa'));
  assert.ok(!tree.files.includes('escape-link.txt'));

  // ~16KB cap enforced
  const huge = await tools.run('read_file', { path: 'huge.txt' }, { boundProjectKey: 'projA' });
  assert.equal(huge.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') <= 16 * 1024 + 256);

  // Cross-project isolation blocked unless explicitly requested
  await assert.rejects(
    () => tools.run('read_file', { projectId: 'projB', path: 'secret-b.js' }, { boundProjectKey: 'projA', allowCrossProject: false, userRequested: false }),
    (err) => err.code === 'WORKSPACE_ISOLATION',
  );
  const cross = await tools.run(
    'read_file',
    { projectId: 'projB', path: 'secret-b.js' },
    { boundProjectKey: 'projA', allowCrossProject: true, userRequested: true },
  );
  assert.equal(cross._sourceProject, 'Project B');
  assert.match(cross.content, /ONLY_B_PROJECT/);
});
