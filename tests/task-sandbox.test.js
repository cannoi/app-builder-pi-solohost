import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-task-sandbox-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const snapshotRows = new Map();
  const db = {
    run(sql, ...args) { if (/INSERT INTO snapshots/i.test(sql)) snapshotRows.set(args[0], { id: args[0], project_id: args[1], reason: args[2], path: args[3], created_at: args[4] }); },
    all() { return []; },
    get(sql, id) { return snapshotRows.get(id) || null; },
  };
  const cfg = { projectsDir: path.join(root, 'projects'), snapshotsKeep: 10 };
  const snapshots = new SnapshotStore({ cfg, db, log: { info() {}, warn() {} } });
  const projects = new ProjectManager({ cfg, db, log: { info() {}, warn() {} }, snapshots });
  const project = { slug: 'product-one' };
  const source = projects.sourceDir(project.slug);
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'server.js'), 'module.exports = 1;\n');
  await fs.writeFile(path.join(source, '.env'), 'SECRET=keep-out\n');
  return { projects, project, source, snapshots };
}

test('task sandbox isolates writes until successful promotion', async (t) => {
  const { projects, project, source } = await fixture(t);
  const result = await projects.withTaskSandbox(project, { jobId: 'job-pass' }, async () => {
    const isolated = projects.sourceDir(project.slug);
    assert.notEqual(isolated, source);
    assert.match(isolated, /\.builder-sandboxes/);
    assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'module.exports = 1;\n');
    await fs.writeFile(path.join(isolated, 'server.js'), 'module.exports = 2;\n');
    await fs.writeFile(path.join(isolated, 'routes.js'), 'export const ok = true;\n');
    assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'module.exports = 1;\n');
    return { status: 'passed' };
  });
  assert.equal(result.workspaceSandbox.promoted, true);
  assert.deepEqual(result.workspaceSandbox.changedFiles.sort(), ['routes.js', 'server.js']);
  assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(await fs.readFile(path.join(source, '.env'), 'utf8'), 'SECRET=keep-out\n');
  assert.equal(await fs.access(path.join(projects.projectRoot(project.slug), '.builder-sandboxes')).then(() => true).catch(() => false), false);
});

test('failed task discards all staged changes and leaves product source untouched', async (t) => {
  const { projects, project, source } = await fixture(t);
  const result = await projects.withTaskSandbox(project, { jobId: 'job-fail' }, async () => {
    await fs.writeFile(path.join(projects.sourceDir(project.slug), 'server.js'), 'broken();\n');
    await fs.writeFile(path.join(projects.sourceDir(project.slug), 'new.js'), 'new file\n');
    return { status: 'failed', ok: false };
  });
  assert.equal(result.workspaceSandbox.promoted, false);
  assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(await fs.access(path.join(source, 'new.js')).then(() => true).catch(() => false), false);
});

test('sandbox never copies .env, node_modules, git data, or follows project symlinks', async (t) => {
  const { projects, project, source } = await fixture(t);
  await fs.mkdir(path.join(source, 'node_modules', 'secret-pkg'), { recursive: true });
  await fs.writeFile(path.join(source, 'node_modules', 'secret-pkg', 'index.js'), 'secret');
  await fs.mkdir(path.join(source, '.git'), { recursive: true });
  await fs.writeFile(path.join(source, '.git', 'config'), 'secret');
  const outside = path.join(path.dirname(source), 'outside-secret.txt');
  await fs.writeFile(outside, 'outside');
  await fs.symlink(outside, path.join(source, 'linked-secret.txt'));
  await projects.withTaskSandbox(project, { jobId: 'job-safe' }, async () => {
    const isolated = projects.sourceDir(project.slug);
    for (const rel of ['.env', 'node_modules/secret-pkg/index.js', '.git/config', 'linked-secret.txt']) {
      assert.equal(await fs.access(path.join(isolated, rel)).then(() => true).catch(() => false), false, `${rel} must not be copied`);
    }
    await fs.writeFile(path.join(isolated, 'safe.js'), 'safe');
    return { status: 'passed' };
  });
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside');
});

test('sandbox promotion refuses to write through a pre-existing symlink', async (t) => {
  const { projects, project, source } = await fixture(t);
  const outsideDir = path.join(path.dirname(source), 'outside-dir');
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.symlink(outsideDir, path.join(source, 'linked-dir'), 'dir');
  await assert.rejects(() => projects.withTaskSandbox(project, { jobId: 'job-symlink' }, async () => {
    const isolated = projects.sourceDir(project.slug);
    await fs.mkdir(path.join(isolated, 'linked-dir'), { recursive: true });
    await fs.writeFile(path.join(isolated, 'linked-dir', 'escape.txt'), 'must not escape');
    return { status: 'passed' };
  }), /symlink/i);
  assert.equal(await fs.access(path.join(outsideDir, 'escape.txt')).then(() => true).catch(() => false), false);
  assert.equal((await fs.lstat(path.join(source, 'linked-dir'))).isSymbolicLink(), true);
});


test('snapshot create and restore resolve to the active isolated source, not the main project source', async (t) => {
  const { projects, project, source, snapshots } = await fixture(t);
  await projects.withTaskSandbox(project, { jobId: 'job-snapshot' }, async () => {
    const isolated = projects.sourceDir(project.slug);
    await fs.writeFile(path.join(isolated, 'server.js'), 'sandbox version\n');
    const snapshot = await snapshots.create(project, 'sandbox-checkpoint');
    await fs.writeFile(path.join(isolated, 'server.js'), 'later staged version\n');
    await snapshots.restore(project, snapshot.id);
    assert.equal(await fs.readFile(path.join(isolated, 'server.js'), 'utf8'), 'sandbox version\n');
    assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'module.exports = 1;\n');
    return { status: 'failed' };
  });
  assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'module.exports = 1;\n');
});


test('partial or unverified results are not promoted', async (t) => {
  const { projects, project, source } = await fixture(t);
  const result = await projects.withTaskSandbox(project, { jobId: 'job-partial' }, async () => {
    await fs.writeFile(path.join(projects.sourceDir(project.slug), 'server.js'), 'partial version\n');
    return { outcome: 'PARTIAL' };
  });
  assert.equal(result.workspaceSandbox.promoted, false);
  assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'module.exports = 1;\n');
});


test('concurrent edits to the canonical product source block promotion instead of overwriting user changes', async (t) => {
  const { projects, project, source } = await fixture(t);
  await assert.rejects(() => projects.withTaskSandbox(project, { jobId: 'job-conflict' }, async () => {
    await fs.writeFile(path.join(projects.sourceDir(project.slug), 'server.js'), 'AI staged version\n');
    await fs.writeFile(path.join(source, 'server.js'), 'user concurrent version\n');
    return { status: 'passed' };
  }), /TASK_SANDBOX_CONFLICT/);
  assert.equal(await fs.readFile(path.join(source, 'server.js'), 'utf8'), 'user concurrent version\n');
});
