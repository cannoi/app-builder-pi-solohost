/**
 * Lightweight local source digest builder for a project workspace.
 * Computes a deterministic source hash so Panel knows when projectDigest is stale.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactText } from './redact.js';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '__pycache__']);

async function walkFiles(dir, prefix = '', out = [], limit = 250) {
  if (out.length >= limit) return out;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (out.length >= limit) break;
    if (SKIP_DIRS.has(e.name)) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walkFiles(full, rel, out, limit);
    } else if (e.isFile()) {
      const st = await fs.stat(full).catch(() => null);
      out.push({ rel, size: st?.size || 0, mtimeMs: Math.round(st?.mtimeMs || 0) });
    }
  }
  return out;
}

export async function buildWorkspaceDigestFromDisk({ project, sourceDir, currentDigest = null, force = false } = {}) {
  if (!project || !sourceDir) return null;
  const files = await walkFiles(sourceDir);
  const hash = createHash('sha256')
    .update(files.map((f) => `${f.rel}:${f.size}:${f.mtimeMs}`).sort().join('|'))
    .digest('hex')
    .slice(0, 16);

  if (!force && currentDigest && currentDigest.sourceHash === hash) {
    return { ...currentDigest, stale: false };
  }

  let pkg = null;
  try {
    const rawPkg = await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8');
    pkg = JSON.parse(rawPkg);
  } catch {}

  const summaryParts = [
    `Project: ${project.name || project.slug} (${project.status || 'UNKNOWN'})`,
    `Files: ${files.length} source entries`,
    pkg?.name ? `Package: ${pkg.name}@${pkg.version || '0.0.0'}` : null,
    pkg?.scripts ? `Scripts: ${Object.keys(pkg.scripts).join(', ')}` : null,
    files.length ? `Top files: ${files.slice(0, 20).map((f) => f.rel).join(', ')}` : null,
  ].filter(Boolean);

  return {
    summary: redactText(summaryParts.join(' · ')),
    sourceHash: hash,
    fileCount: files.length,
    topFiles: files.slice(0, 30).map((f) => f.rel),
    scripts: pkg?.scripts ? Object.keys(pkg.scripts) : [],
    updatedAt: new Date().toISOString(),
    stale: false,
  };
}

export default { buildWorkspaceDigestFromDisk };
