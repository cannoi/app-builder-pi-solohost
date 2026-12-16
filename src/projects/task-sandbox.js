import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const EXCLUDED = new Set(['node_modules', '.git', '.builder-sandboxes', 'logs', 'tmp', '.tmp', '.cache']);
const VOLATILE_RUNTIME_FILE_RE = /(?:\.(?:sqlite|db)-(?:wal|shm|journal)|^\.preview-qa-tmp\.sqlite.*|\.(?:log|pid))$/i;
const configuredMb = Number(process.env.BUILDER_TASK_SANDBOX_MAX_MB || 256);
const configuredFiles = Number(process.env.BUILDER_TASK_SANDBOX_MAX_FILES || 30000);
const MAX_BYTES = (Number.isFinite(configuredMb) ? Math.max(32, Math.min(configuredMb, 2048)) : 256) * 1024 * 1024;
const MAX_FILES = Number.isFinite(configuredFiles) ? Math.max(1000, Math.min(configuredFiles, 200000)) : 30000;
const ALLOWED_ENV_TEMPLATE = /(^|\/)\.env\.(?:example|sample|template)$/i;
const FORBIDDEN = /(^|\/)(?:\.env(?:\..*)?|\.git|node_modules|\.ssh|\.builder-sandboxes)(?:\/|$)/i;

function safeRel(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || normalized.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  if (!ALLOWED_ENV_TEMPLATE.test(normalized) && FORBIDDEN.test(normalized)) return null;
  return normalized;
}

async function inventory(root) {
  const files = new Map();
  let totalBytes = 0;
  async function walk(dir, prefix = '') {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (EXCLUDED.has(entry.name) || (entry.name.startsWith('.env') && !ALLOWED_ENV_TEMPLATE.test(entry.name)) || (entry.isFile() && VOLATILE_RUNTIME_FILE_RE.test(entry.name))) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // never follow project symlinks into Builder/host files
      if (entry.isDirectory()) { await walk(abs, rel); continue; }
      if (!entry.isFile()) continue;
      const stat = await fs.stat(abs);
      totalBytes += stat.size;
      if (files.size >= MAX_FILES) throw new Error(`Task sandbox file limit exceeded (${MAX_FILES}).`);
      if (totalBytes > MAX_BYTES) throw new Error(`Task sandbox size limit exceeded (${Math.round(MAX_BYTES / 1048576)} MB).`);
      const digest = createHash('sha256').update(await fs.readFile(abs)).digest('hex');
      files.set(rel, { abs, size: stat.size, digest });
    }
  }
  await walk(root);
  return files;
}

async function copyInventory(source, destination, files) {
  await fs.mkdir(destination, { recursive: true });
  for (const [rel, item] of files) {
    const safe = safeRel(rel);
    if (!safe) continue;
    const target = path.join(destination, safe);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(item.abs, target);
  }
}

function shouldPromote(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.ok === false || result.failed === true || result.rolledBack === true) return false;
  if (String(result.workPlan?.status || '').toLowerCase() === 'failed') return false;
  const tested = result.tested && typeof result.tested === 'object' ? result.tested : {};
  if (result.staticResult?.status === 'failed' || result.nodeResult?.status === 'failed' || (Number(result.scan?.critical || 0) > 0)) return false;
  if (tested.staticResult?.status === 'failed' || tested.nodeResult?.status === 'failed' || (Number(tested.scan?.critical || 0) > 0)) return false;
  if (result.runtime?.status === 'failed') return false;
  if (result.partialCheckpoint === true) return true;
  const status = String(result.status || result.outcome || '').toLowerCase();
  return !['failed', 'error', 'rolled_back', 'rolled-back', 'cancelled', 'blocked', 'paused', 'partial', 'needs_action', 'waiting_input', 'not_verified', 'no_change'].includes(status);
}

async function assertNoSymlinkAncestors(root, rel) {
  let cursor = root;
  for (const part of rel.split('/')) {
    cursor = path.join(cursor, part);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) throw new Error(`Refusing sandbox promotion through symlink: ${rel}`);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

async function assertNoConcurrentChanges(sourceRoot, baseline) {
  const current = await inventory(sourceRoot);
  if (current.size !== baseline.size) throw new Error('TASK_SANDBOX_CONFLICT: product source changed while this task was running; staged changes were not promoted.');
  for (const [rel, item] of baseline) {
    if (current.get(rel)?.digest !== item.digest) throw new Error(`TASK_SANDBOX_CONFLICT: ${rel} changed outside this task; staged changes were not promoted.`);
  }
}

async function promoteChanges(originalRoot, stagedRoot, before, after) {
  const changed = [];
  const deleted = [];
  for (const [rel, item] of after) {
    const old = before.get(rel);
    if (!old || old.digest !== item.digest) changed.push(rel);
  }
  for (const rel of before.keys()) if (!after.has(rel)) deleted.push(rel);

  // Back up all touched paths before writing anything; restore on any promotion error.
  const backupRoot = `${originalRoot}.promote-backup-${process.pid}-${Date.now()}`;
  const touched = [...changed, ...deleted];
  try {
    for (const rel of touched) {
      const safe = safeRel(rel);
      if (!safe) throw new Error(`Unsafe sandbox promotion path: ${rel}`);
      const original = path.join(originalRoot, safe);
      await assertNoSymlinkAncestors(originalRoot, safe);
      try {
        const stat = await fs.lstat(original);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Refusing to replace non-regular project file: ${rel}`);
        const backup = path.join(backupRoot, safe);
        await fs.mkdir(path.dirname(backup), { recursive: true });
        await fs.copyFile(original, backup);
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    for (const rel of deleted) await fs.rm(path.join(originalRoot, rel), { force: true });
    for (const rel of changed) {
      const safe = safeRel(rel);
      const source = path.join(stagedRoot, safe);
      const target = path.join(originalRoot, safe);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.builder-promote-${process.pid}`;
      await fs.copyFile(source, temp);
      await fs.rename(temp, target);
    }
    return { changed, deleted };
  } catch (error) {
    for (const rel of touched) {
      const safe = safeRel(rel);
      if (!safe) continue;
      const backup = path.join(backupRoot, safe);
      const target = path.join(originalRoot, safe);
      try {
        await fs.access(backup);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.copyFile(backup, target);
      } catch { await fs.rm(target, { force: true }).catch(() => {}); }
    }
    throw error;
  } finally {
    await fs.rm(backupRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/** A transactional, per-job source workspace. This is filesystem isolation, not an OS/container security boundary. */
export async function runInTaskSandbox({ projectRoot, sourceRoot, jobId, run, log = null } = {}) {
  if (!projectRoot || !sourceRoot || typeof run !== 'function') throw new Error('Task sandbox requires projectRoot, sourceRoot and run().');
  const projectStat = await fs.lstat(projectRoot).catch(() => null);
  const rootStat = await fs.lstat(sourceRoot).catch(() => null);
  if (!projectStat?.isDirectory() || projectStat.isSymbolicLink()) throw new Error('Product project root is missing or is not a regular directory.');
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Product source root is missing or is not a regular directory.');
  const token = String(jobId || `task-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || `task-${Date.now()}`;
  const sandboxBase = path.join(projectRoot, '.builder-sandboxes');
  const existingSandboxBase = await fs.lstat(sandboxBase).catch(() => null);
  if (existingSandboxBase?.isSymbolicLink() || (existingSandboxBase && !existingSandboxBase.isDirectory())) throw new Error('Task sandbox root must be a regular directory, not a symlink.');
  // Parallel-safe: recursive mkdir is idempotent; ignore EEXIST from concurrent workers.
  try {
    await fs.mkdir(sandboxBase, { recursive: true });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
  const sandboxRoot = path.join(sandboxBase, token);
  const stagedRoot = path.join(sandboxRoot, 'source');
  await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  try {
    await fs.mkdir(sandboxRoot, { recursive: true });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
  let promoted = false;
  try {
    const before = await inventory(sourceRoot);
    await copyInventory(sourceRoot, stagedRoot, before);
    const result = await run({ sourcePath: stagedRoot, sandboxRoot });
    if (shouldPromote(result)) {
      await assertNoConcurrentChanges(sourceRoot, before);
      const after = await inventory(stagedRoot);
      const promotion = await promoteChanges(sourceRoot, stagedRoot, before, after);
      promoted = true;
      log?.info?.('[task-sandbox] changes promoted', { jobId: token, changed: promotion.changed.length, deleted: promotion.deleted.length });
      return { ...result, workspaceSandbox: { mode: 'transactional-copy', promoted: true, changedFiles: promotion.changed, deletedFiles: promotion.deleted } };
    }
    log?.warn?.('[task-sandbox] changes discarded', { jobId: token, status: result?.status || 'unknown' });
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    return { ...result, workspaceSandbox: { mode: 'transactional-copy', promoted: false, reason: 'task_not_successful' } };
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
    // Remove the parent when empty; leave no task workspaces behind after settlement.
    await fs.rmdir(path.dirname(sandboxRoot)).catch(() => {});
    if (!promoted) log?.info?.('[task-sandbox] isolated workspace discarded', { jobId: token });
  }
}
