/**
 * Project data protection vault (FINAL HARDENING).
 * - Full and per-project backups under <workspace>/project-vault/
 * - Verified restore (manifest hash check — not "file exists only")
 * - Accidental deletion detection for projectsDir / project roots
 * - Safe guards: never delete vault during cleanup; refuse AI paths into vault
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { copyDir, ensureDir, listFiles, dirSizeBytes } from '../utils/fsx.js';

const VAULT_NAME = 'project-vault';
const MANIFEST = 'vault-manifest.json';
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'logs', '.next']);

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function hashBuf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function fileHash(abs) {
  const buf = await fs.readFile(abs);
  return hashBuf(buf);
}

async function walkHashed(root, rel = '', out = [], depth = 0) {
  if (out.length > 5000 || depth > 14) return out;
  let entries = [];
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') && ent.name !== '.env.example') continue;
    if (SKIP.has(ent.name)) continue;
    const next = rel ? `${rel}/${ent.name}` : ent.name;
    const abs = path.join(root, next);
    if (ent.isDirectory()) {
      await walkHashed(root, next, out, depth + 1);
    } else if (ent.isFile()) {
      try {
        const st = await fs.stat(abs);
        if (st.size > 2_000_000) {
          out.push({ path: next.replace(/\\/g, '/'), size: st.size, sha256: `size:${st.size}` });
        } else {
          out.push({ path: next.replace(/\\/g, '/'), size: st.size, sha256: await fileHash(abs) });
        }
      } catch { /* skip */ }
    }
  }
  return out;
}

export function vaultRoot(cfg) {
  return path.join(cfg.workspaceDir || cfg.dataDir || process.cwd(), VAULT_NAME);
}

export function isVaultPath(cfg, absPath) {
  const v = path.resolve(vaultRoot(cfg));
  const a = path.resolve(absPath);
  return a === v || a.startsWith(v + path.sep);
}

/**
 * Backup one project (source + metadata + versions, not node_modules).
 * @returns {{ ok, backupId, path, fileCount, manifestPath }}
 */
export async function backupProject(cfg, project, { reason = 'manual' } = {}) {
  const slug = project?.slug || project;
  if (!slug) throw new Error('backupProject: missing slug');
  const srcRoot = path.join(cfg.projectsDir, slug);
  const id = `${stamp()}-${reason}`.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const dest = path.join(vaultRoot(cfg), 'projects', slug, id);
  await ensureDir(dest);

  // Copy selective trees
  for (const sub of ['source', 'metadata', 'versions', 'snapshots']) {
    const from = path.join(srcRoot, sub);
    try {
      await fs.access(from);
      await copyDir(from, path.join(dest, sub), {
        filter: (rel) => {
          const n = String(rel).replace(/\\/g, '/');
          if (n.includes('node_modules')) return false;
          if (n.endsWith('.log')) return false;
          return true;
        },
      });
    } catch { /* optional subdir */ }
  }
  // Project-level json files
  for (const f of ['versions.json', 'project.json']) {
    const from = path.join(srcRoot, f);
    try {
      await fs.copyFile(from, path.join(dest, f));
    } catch { /* optional */ }
  }

  const files = await walkHashed(dest);
  const manifest = {
    version: 1,
    backupId: id,
    slug,
    reason,
    at: new Date().toISOString(),
    fileCount: files.length,
    files,
  };
  const manifestPath = path.join(dest, MANIFEST);
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  // Verify: re-hash a sample of files and require 100% match for hashed entries
  const verified = await verifyBackupDir(dest);
  if (!verified.ok) {
    throw new Error(`Backup verification failed: ${verified.errors.slice(0, 3).join('; ')}`);
  }

  await pruneProjectVault(cfg, slug, Number(cfg?.vaultKeepPerProject || 8));
  return { ok: true, backupId: id, path: dest, fileCount: files.length, manifestPath, verified };
}

/**
 * Full vault of entire projectsDir (emergency).
 */
export async function backupAllProjects(cfg, { reason = 'full' } = {}) {
  const id = `full-${stamp()}-${reason}`.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const dest = path.join(vaultRoot(cfg), 'full', id);
  await ensureDir(dest);
  const root = cfg.projectsDir;
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return { ok: false, error: 'projectsDir missing' };
  }
  const projects = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith('.')) continue;
    try {
      const r = await backupProject(cfg, { slug: ent.name }, { reason: `full-${reason}` });
      projects.push({ slug: ent.name, backupId: r.backupId, fileCount: r.fileCount });
    } catch (e) {
      projects.push({ slug: ent.name, error: String(e.message || e).slice(0, 160) });
    }
  }
  const index = { id, at: new Date().toISOString(), reason, projects };
  await fs.writeFile(path.join(dest, 'index.json'), JSON.stringify(index, null, 2), 'utf8');
  return { ok: true, backupId: id, path: dest, projects };
}

export async function verifyBackupDir(dest) {
  const manifestPath = path.join(dest, MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch {
    return { ok: false, errors: ['manifest missing or invalid'] };
  }
  const errors = [];
  let checked = 0;
  for (const f of (manifest.files || []).slice(0, 2000)) {
    const abs = path.join(dest, f.path);
    try {
      const st = await fs.stat(abs);
      if (String(f.sha256 || '').startsWith('size:')) {
        if (st.size !== f.size) errors.push(`${f.path}: size mismatch`);
      } else {
        const h = await fileHash(abs);
        if (h !== f.sha256) errors.push(`${f.path}: hash mismatch`);
      }
      checked += 1;
    } catch {
      errors.push(`${f.path}: missing`);
    }
  }
  return { ok: errors.length === 0 && checked > 0, checked, errors, fileCount: manifest.fileCount };
}

export async function listProjectBackups(cfg, slug) {
  const dir = path.join(vaultRoot(cfg), 'projects', slug);
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const manifestPath = path.join(dir, ent.name, MANIFEST);
    try {
      const m = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      out.push({
        backupId: ent.name,
        path: path.join(dir, ent.name),
        at: m.at,
        reason: m.reason,
        fileCount: m.fileCount,
      });
    } catch {
      out.push({ backupId: ent.name, path: path.join(dir, ent.name), corrupt: true });
    }
  }
  return out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

/**
 * Restore project from vault backup. Verifies backup first.
 * Creates a safety backup of current tree before overwrite.
 */
export async function restoreProject(cfg, slug, backupId, { safetyBackup = true } = {}) {
  const destProj = path.join(cfg.projectsDir, slug);
  const srcBackup = path.join(vaultRoot(cfg), 'projects', slug, backupId);
  const v = await verifyBackupDir(srcBackup);
  if (!v.ok) {
    return { ok: false, error: 'Backup failed verification', details: v };
  }
  if (safetyBackup) {
    try {
      await backupProject(cfg, { slug }, { reason: 'pre-restore-safety' });
    } catch { /* still allow restore if current tree broken */ }
  }
  // Replace source/metadata from backup
  for (const sub of ['source', 'metadata', 'versions']) {
    const from = path.join(srcBackup, sub);
    const to = path.join(destProj, sub);
    try {
      await fs.access(from);
      await fs.rm(to, { recursive: true, force: true }).catch(() => {});
      await ensureDir(path.dirname(to));
      await copyDir(from, to);
    } catch { /* optional */ }
  }
  // Post-restore verify against backup manifest for source files
  const post = await verifyRestoredSource(destProj, srcBackup);
  return { ok: post.ok, verified: post, backupId, slug };
}

async function verifyRestoredSource(projectRoot, backupRoot) {
  const manifestPath = path.join(backupRoot, MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch {
    return { ok: false, errors: ['no manifest'] };
  }
  const errors = [];
  let checked = 0;
  for (const f of (manifest.files || []).filter((x) => String(x.path).startsWith('source/')).slice(0, 500)) {
    const abs = path.join(projectRoot, f.path);
    try {
      if (String(f.sha256 || '').startsWith('size:')) {
        const st = await fs.stat(abs);
        if (st.size !== f.size) errors.push(f.path);
      } else {
        const h = await fileHash(abs);
        if (h !== f.sha256) errors.push(f.path);
      }
      checked += 1;
    } catch {
      errors.push(`${f.path}: missing after restore`);
    }
  }
  return { ok: errors.length === 0 && checked >= 0, checked, errors: errors.slice(0, 20) };
}

export async function detectMissingProjects(cfg, expectedSlugs = []) {
  const missing = [];
  for (const slug of expectedSlugs) {
    const p = path.join(cfg.projectsDir, slug, 'source');
    try {
      await fs.access(p);
    } catch {
      missing.push(slug);
    }
  }
  return { missing, ok: missing.length === 0 };
}

async function pruneProjectVault(cfg, slug, keep = 8) {
  const list = await listProjectBackups(cfg, slug);
  const protectedRe = /before-improve|pre-archive|pre-restore|safety|manual|release/i;
  const removable = list.filter((row) => !protectedRe.test(String(row.reason || row.backupId || '')));
  const protectedRows = list.filter((row) => protectedRe.test(String(row.reason || row.backupId || '')));
  // Always keep all protected + newest removable up to `keep`
  const drop = removable.slice(Math.max(0, keep - Math.min(protectedRows.length, keep)));
  for (const row of drop) {
    await fs.rm(row.path, { recursive: true, force: true }).catch(() => {});
  }
}

/** Guard: refuse destructive ops targeting vault or outside projectsDir */
export function assertSafeProjectPath(cfg, absPath) {
  if (isVaultPath(cfg, absPath)) {
    const e = new Error('Refusing to modify project-vault path');
    e.code = 'VAULT_PROTECTED';
    throw e;
  }
  const root = path.resolve(cfg.projectsDir);
  const a = path.resolve(absPath);
  if (a !== root && !a.startsWith(root + path.sep)) {
    const e = new Error('Path outside projectsDir');
    e.code = 'PATH_OUTSIDE_PROJECTS';
    throw e;
  }
}

export default {
  vaultRoot,
  isVaultPath,
  backupProject,
  backupAllProjects,
  verifyBackupDir,
  listProjectBackups,
  restoreProject,
  detectMissingProjects,
  assertSafeProjectPath,
};
