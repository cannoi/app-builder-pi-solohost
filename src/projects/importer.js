import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { extractZip } from '../utils/unzip.js';
import { promisify } from 'node:util';
import { ensureDir } from '../utils/fsx.js';
import { readZip } from '../utils/zip.js';

const exec = promisify(execFile);

export async function importZipBuffer(buf, destDir, { replace = false } = {}) {
  await ensureDir(destDir);
  if (replace) await clearImportedSource(destDir);
  const zipPath = path.join(destDir, '_upload.zip');
  await fs.writeFile(zipPath, buf);
  let unpacked = false;
  try {
    await extractZip(zipPath, destDir, { timeoutMs: 60000 });
    unpacked = true;
  } catch {
    unpacked = false;
  }
  await fs.rm(zipPath, { force: true }).catch(() => {});
  if (!unpacked) {
    try {
      await readZip(buf, destDir);
    } catch {
      throw new Error('Could not unpack the ZIP. Use a standard .zip file without encryption.');
    }
  }
  await flattenImportedTree(destDir);
  await normalizeRootDockerfile(destDir);
  return detectStack(destDir);
}

const JUNK_NAMES = new Set(['__macosx', '.ds_store', '.git', 'node_modules', 'thumbs.db', 'desktop.ini', '.gitkeep', '_upload.zip']);
function isJunkEntry(name) {
  const low = String(name || '').toLowerCase();
  return JUNK_NAMES.has(low) || low.startsWith('._');
}

export async function flattenImportedTree(destDir) {
  const rootResolved = path.resolve(destDir);
  let guard = 0;
  while (guard < 4) {
    guard += 1;
    const rawEntries = await fs.readdir(destDir, { withFileTypes: true }).catch(() => []);
    for (const e of rawEntries) {
      if (isJunkEntry(e.name) && e.name !== '.git' && e.name !== 'node_modules') {
        await fs.rm(path.join(destDir, e.name), { recursive: true, force: true }).catch(() => {});
      }
    }
    const entries = rawEntries.filter((e) => !isJunkEntry(e.name));
    if (entries.length !== 1 || !entries[0].isDirectory()) break;
    const inner = path.resolve(destDir, entries[0].name);
    if (!inner.startsWith(rootResolved + path.sep)) break;
    const kids = await fs.readdir(inner).catch(() => []);
    for (const name of kids) {
      if (isJunkEntry(name) && name !== '.git' && name !== 'node_modules') continue;
      const from = path.resolve(inner, name);
      const to = path.resolve(destDir, name);
      if (!from.startsWith(inner + path.sep) || !to.startsWith(rootResolved + path.sep)) continue;
      if (await fs.access(to).then(() => true).catch(() => false)) continue;
      await fs.rename(from, to);
    }
    await fs.rm(inner, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Ensure a Dockerfile present under case variants (dockerfile, Dockerfile.prod) or
 * compose build target / shallow subdirectory is promoted cleanly to root Dockerfile.
 */
export async function normalizeRootDockerfile(destDir) {
  const rootResolved = path.resolve(destDir);
  const rootDockerfile = path.join(rootResolved, 'Dockerfile');
  try {
    const exact = (await fs.readdir(rootResolved)).find((n) => n === 'Dockerfile');
    if (exact) return { ok: true, found: 'Dockerfile', promoted: false };
  } catch {
    return { ok: false, found: null, promoted: false };
  }

  const all = await walkNames(rootResolved);
  const candidates = [];

  // 1) Root case-insensitive dockerfile or Dockerfile.*
  for (const rel of all) {
    if (!rel.includes('/') && /^dockerfile(\..+)?$/i.test(rel)) candidates.push({ rel, score: rel.toLowerCase() === 'dockerfile' ? 0 : 1 });
  }
  // 2) docker-compose.yml / compose.yml build.dockerfile or build.context hint
  for (const composeName of ['docker-compose.yml', 'compose.yml', 'docker-compose.yaml', 'compose.yaml']) {
    if (!all.includes(composeName)) continue;
    const yml = await fs.readFile(path.join(rootResolved, composeName), 'utf8').catch(() => '');
    const dfMatch = yml.match(/^\s*dockerfile\s*:\s*["']?([^"'\r\n#]+)["']?/im);
    const ctxMatch = yml.match(/^\s*context\s*:\s*["']?([^"'\r\n#]+)["']?/im);
    if (dfMatch) {
      const ctx = ctxMatch ? ctxMatch[1].trim().replace(/^\.\//, '') : '';
      const rel = path.posix.normalize(ctx && ctx !== '.' ? `${ctx}/${dfMatch[1].trim()}` : dfMatch[1].trim()).replace(/^\.\//, '');
      if (all.includes(rel)) candidates.push({ rel, score: 2 });
    }
  }
  // 3) Nested Dockerfile within depth <= 2
  for (const rel of all) {
    const depth = rel.split('/').length - 1;
    const base = path.posix.basename(rel);
    if (depth > 0 && depth <= 2 && /^dockerfile(\..+)?$/i.test(base)) {
      candidates.push({ rel, score: base.toLowerCase() === 'dockerfile' ? 3 + depth : 6 + depth });
    }
  }

  candidates.sort((a, b) => a.score - b.score || a.rel.length - b.rel.length);
  const chosen = candidates[0];
  if (!chosen) return { ok: false, found: null, promoted: false };

  const src = path.resolve(rootResolved, chosen.rel);
  if (!src.startsWith(rootResolved + path.sep)) return { ok: false, found: null, promoted: false };
  const content = await fs.readFile(src, 'utf8').catch(() => null);
  if (content == null || !/FROM\s+\S+/i.test(content)) return { ok: false, found: null, promoted: false };
  await fs.writeFile(rootDockerfile, content, 'utf8');
  return { ok: true, found: chosen.rel, promoted: true };
}

export async function detectStack(dir) {
  const names = new Set(await walkNames(dir));
  const lower = new Set([...names].map((n) => n.toLowerCase()));
  return {
    language: names.has('package.json')
      ? 'javascript'
      : (names.has('requirements.txt') || names.has('pyproject.toml') || names.has('app.py') || names.has('main.py'))
        ? 'python'
        : (names.has('go.mod') || names.has('main.go'))
          ? 'go'
          : (names.has('composer.json') || names.has('index.php'))
            ? 'php'
            : (names.has('index.html') || names.has('public/index.html'))
              ? 'html'
              : 'unknown',
    docker: lower.has('dockerfile') || lower.has('docker-compose.yml') || lower.has('compose.yml'),
    tests: [...names].some((n) => n.includes('test')),
    hasEnvExample: names.has('.env.example'),
    files: [...names].slice(0, 80),
  };
}

async function walkNames(dir, acc = [], prefix = '') {
  const entries = await fs.readdir(path.join(dir, prefix), { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (isJunkEntry(e.name) && e.name !== '.git' && e.name !== 'node_modules') continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'snapshots') continue;
      await walkNames(dir, acc, rel);
    } else acc.push(rel);
  }
  return acc;
}


async function clearImportedSource(destDir) {
  const entries = await fs.readdir(destDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    // The source directory is the app workspace. Snapshots/artifacts live outside it.
    // Remove the old source completely so stale files cannot survive an import.
    await fs.rm(path.join(destDir, entry.name), { recursive: true, force: true });
  }
}
