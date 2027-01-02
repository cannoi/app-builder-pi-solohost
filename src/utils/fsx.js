import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertActiveGeneration } from '../ai/usage-context.js';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const ENV_FS_ERROR_CODES = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EROFS']);
const ORPHAN_TEMP_FILE_RE = /^(?:\..+\.(?:tmp|builder-tmp)|.+\.builder-promote-\d+)$/i;
const CLEANUP_SKIP_DIRS = new Set(['node_modules', '.git']);

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function renameWithRetry(src, dst, opts = {}) {
  const renameImpl = typeof opts.renameImpl === 'function' ? opts.renameImpl : fs.rename;
  const maxRetries = Number.isFinite(Number(opts.maxRetries)) ? Math.max(0, Number(opts.maxRetries)) : 5;
  const baseDelayMs = Number.isFinite(Number(opts.retryDelayMs)) ? Math.max(1, Number(opts.retryDelayMs)) : 25;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(src, dst);
      return;
    } catch (err) {
      const code = String(err?.code || '').toUpperCase();
      if (attempt < maxRetries && RETRYABLE_RENAME_CODES.has(code)) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

export async function writeFileAtomic(filePath, data, optionsOrEncoding = 'utf8', extraOpts = {}) {
  const opts = typeof optionsOrEncoding === 'object' && optionsOrEncoding !== null
    ? { ...optionsOrEncoding, ...extraOpts }
    : { encoding: optionsOrEncoding || 'utf8', ...extraOpts };
  if (opts.skipGenerationCheck !== true) {
    assertActiveGeneration();
  }
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  const base = path.basename(target);
  await ensureDir(dir);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let fh = null;
  try {
    fh = await fs.open(tmpPath, 'w', opts.mode ?? 0o666);
    await fh.writeFile(data ?? '', opts.encoding || 'utf8');
    await fh.sync().catch(() => {});
    await fh.close();
    fh = null;
    await renameWithRetry(tmpPath, target, opts);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    if (err && typeof err === 'object' && !err.origin && ENV_FS_ERROR_CODES.has(String(err.code || '').toUpperCase())) {
      err.origin = 'env';
    }
    throw err;
  }
}

export async function cleanupOrphanTempFiles(roots = [], { maxAgeMs = 60_000, log = null } = {}) {
  const list = Array.isArray(roots) ? roots : [roots];
  const removed = [];
  const now = Date.now();
  async function walk(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (CLEANUP_SKIP_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile() || !ORPHAN_TEMP_FILE_RE.test(entry.name)) continue;
      try {
        if (maxAgeMs > 0) {
          const st = await fs.stat(full);
          if ((now - st.mtimeMs) < maxAgeMs) continue;
        }
        await fs.rm(full, { force: true });
        removed.push(full);
      } catch { /* ignore individual locked/vanished temp file */ }
    }
  }
  for (const r of list) {
    if (!r) continue;
    await walk(path.resolve(String(r)));
  }
  if (removed.length > 0) {
    log?.info?.('[fsx] cleaned orphan temp files', { count: removed.length });
  }
  return removed;
}

export async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export async function writeJson(file, value) {
  await writeFileAtomic(file, JSON.stringify(value, null, 2), 'utf8');
}

export function isSafeRelPath(rel) {
  if (!rel || typeof rel !== 'string') return false;
  if (path.isAbsolute(rel)) return false;
  const n = path.normalize(rel).replace(/\\/g, '/');
  if (n.startsWith('..') || n.includes('/../')) return false;
  if (n.includes('\0')) return false;
  return true;
}

export async function writeSafeFile(root, rel, content) {
  if (!isSafeRelPath(rel)) throw new Error(`Unsafe path rejected: ${rel}`);
  const target = path.join(root, rel);
  const resolved = path.resolve(target);
  const rootResolved = path.resolve(root);
  if (!resolved.startsWith(rootResolved + path.sep) && resolved !== rootResolved) {
    throw new Error('Path escaped project root');
  }
  await writeFileAtomic(resolved, content ?? '', 'utf8');
  return resolved;
}

export async function listFiles(root, acc = [], prefix = '') {
  let entries = [];
  try {
    entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'snapshots') continue;
      await listFiles(root, acc, rel);
    } else {
      acc.push(rel);
    }
  }
  return acc;
}

export async function copyDir(src, dest, options = {}) {
  const filter = typeof options.filter === 'function' ? options.filter : null;
  await ensureDir(dest);
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    if (filter && !filter(e.name, e)) continue;
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) await copyDir(from, to, options);
    else await fs.copyFile(from, to);
  }
}

/** Default filter for project snapshots / checkpoints (keeps API copyDir unchanged when omitted). */
export function snapshotCopyFilter(name) {
  if (!name) return false;
  if (name === 'node_modules' || name === '.git' || name === 'snapshots' || name === 'artifacts' || name === 'logs') return false;
  if (name.endsWith('.log')) return false;
  return true;
}

export async function dirSizeBytes(root) {
  let total = 0;
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        try { total += (await fs.stat(p)).size; } catch { /* ignore */ }
      }
    }
  }
  await walk(root);
  return total;
}

export async function zipLikeExport(root) {
  const files = await listFiles(root);
  const out = [];
  for (const rel of files) {
    const content = await fs.readFile(path.join(root, rel), 'utf8').catch(() => null);
    if (content != null) out.push({ path: rel, content });
  }
  return out;
}
