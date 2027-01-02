/**
 * Project vault: backup must restore real content (hash verified), not merely exist.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  backupProject,
  verifyBackupDir,
  restoreProject,
  listProjectBackups,
  detectMissingProjects,
  isVaultPath,
  assertSafeProjectPath,
} from '../../src/projects/protection.js';

describe('Project protection vault', () => {
  let cfg;
  let tmp;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-'));
    cfg = {
      projectsDir: path.join(tmp, 'projects'),
      workspaceDir: path.join(tmp, 'workspace'),
      vaultKeepPerProject: 5,
    };
    const src = path.join(cfg.projectsDir, 'demo', 'source');
    await fs.mkdir(src, { recursive: true });
    await fs.mkdir(path.join(cfg.projectsDir, 'demo', 'metadata'), { recursive: true });
    await fs.writeFile(path.join(src, 'app.js'), 'export const n = 42;\n', 'utf8');
    await fs.writeFile(path.join(src, 'readme.md'), '# demo\n', 'utf8');
    await fs.writeFile(path.join(cfg.projectsDir, 'demo', 'metadata', 'meta.json'), '{"ok":true}\n', 'utf8');
  });

  after(async () => {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  it('backup verifies hashes (not existence-only)', async () => {
    const r = await backupProject(cfg, { slug: 'demo' }, { reason: 'test' });
    assert.equal(r.ok, true);
    assert.ok(r.fileCount >= 2);
    const v = await verifyBackupDir(r.path);
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    assert.ok(v.checked >= 2);
  });

  it('restore recovers content after destructive wipe', async () => {
    const list = await listProjectBackups(cfg, 'demo');
    assert.ok(list.length >= 1);
    const bid = list[0].backupId;
    // Destroy source
    await fs.rm(path.join(cfg.projectsDir, 'demo', 'source'), { recursive: true, force: true });
    await fs.mkdir(path.join(cfg.projectsDir, 'demo', 'source'), { recursive: true });
    await fs.writeFile(path.join(cfg.projectsDir, 'demo', 'source', 'app.js'), 'CORRUPTED\n', 'utf8');
    const rest = await restoreProject(cfg, 'demo', bid, { safetyBackup: true });
    assert.equal(rest.ok, true, JSON.stringify(rest));
    const body = await fs.readFile(path.join(cfg.projectsDir, 'demo', 'source', 'app.js'), 'utf8');
    assert.match(body, /export const n = 42/);
    assert.ok(rest.verified?.ok);
  });

  it('detects missing projects', async () => {
    const d = await detectMissingProjects(cfg, ['demo', 'no-such-project']);
    assert.ok(d.missing.includes('no-such-project'));
    assert.ok(!d.missing.includes('demo'));
  });

  it('refuses vault path mutation', () => {
    assert.equal(isVaultPath(cfg, path.join(cfg.workspaceDir, 'project-vault', 'x')), true);
    assert.throws(() => assertSafeProjectPath(cfg, path.join(cfg.workspaceDir, 'project-vault', 'x')));
  });
});
