#!/usr/bin/env node
// Release hygiene: check BEFORE cleaning (what will ship / what is excluded / must-keep files) and AFTER zipping (zip vs source).
//   node scripts/release-check.mjs before [--root .]
//   node scripts/release-check.mjs after <file.zip> [--root .]
// Only ROOT-level runtime folders are excluded (projects, data, workspace, artifacts, node_modules, .git).
// Nested source folders with the same name — e.g. src/projects — are NEVER excluded.
import fs from 'node:fs';
import path from 'node:path';

const ROOT_EXCLUDED_DIRS = new Set(['node_modules', '.git', 'projects', 'data', 'workspace', 'artifacts', '.sandbox-auth', '__MACOSX']);
const JUNK_FILE = /(^|\/)(\.DS_Store|Thumbs\.db)$|\.log$|\.zip$|(^|\/)\.env(\..+)?$|ai-provider-hub\.(key|credentials\.json)$/i;
const ALLOWED_ENV = /(^|\/)\.env\.example$/i;

export function isExcluded(rel) {
  const parts = rel.split('/');
  if (ROOT_EXCLUDED_DIRS.has(parts[0]) && parts.length >= 1) return true; // root-level only
  if (rel.startsWith('public/downloads/')) return true;
  if (parts.includes('__MACOSX')) return true;
  if (ALLOWED_ENV.test(rel)) return false;
  return JUNK_FILE.test(rel);
}

export function walk(root, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!(rel === '' && ROOT_EXCLUDED_DIRS.has(e.name))) walk(root, r, out); else out.push({ rel: `${r}/`, dir: true }); }
    else out.push({ rel: r, dir: false });
  }
  return out;
}

export function expectedFiles(root) {
  return walk(root).filter((f) => !f.dir).map((f) => f.rel).filter((r) => !isExcluded(r)).sort();
}

/** Files/folders that must exist in every release: derived from the tree so nothing under src/ or templates/ can silently vanish. */
export function checkTemplateRefs(root) {
  const warnings = [];
  const missing = [];
  const templatesDir = path.join(root, 'templates');
  if (!fs.existsSync(templatesDir)) return { ok: true, missing, warnings };
  const dirs = [];
  const top = fs.readdirSync(templatesDir, { withFileTypes: true });
  for (const e of top) {
    if (!e.isDirectory() || e.name === 'cache' || e.name.startsWith('_')) continue;
    const p = path.join(templatesDir, e.name);
    if (e.name === 'domains') {
      for (const d of fs.readdirSync(p, { withFileTypes: true })) {
        if (d.isDirectory()) dirs.push(`templates/domains/${d.name}`);
      }
    } else {
      dirs.push(`templates/${e.name}`);
    }
  }
  for (const rel of dirs.sort()) {
    const srv = path.join(root, rel, 'src', 'server.js');
    if (!fs.existsSync(srv)) continue;
    const code = fs.readFileSync(srv, 'utf8');
    if (/seed\.json/.test(code)) {
      const seedRel = `${rel}/data/seed.json`;
      if (!fs.existsSync(path.join(root, seedRel))) {
        missing.push(seedRel);
        warnings.push(`Template ${rel} references seed.json but ${seedRel} is missing`);
      }
    }
  }
  return { ok: missing.length === 0, missing, warnings };
}

export function mustKeep(root) {
  const keep = new Set([
    'package.json',
    'Dockerfile',
    'docker-entrypoint.sh',
    'docker-compose.yml',
    'src/server.js',
    'src/projects/manager.js',
    'src/ai/providers',
  ]);
  if (fs.existsSync(path.join(root, 'docker/Dockerfile.builder'))) keep.add('docker/Dockerfile.builder');
  for (const f of expectedFiles(root)) {
    if (/^templates\/(?:_core|domains\/[^/]+|[^/]+)\/Dockerfile$/.test(f)) keep.add(f);
    if (/^templates\/domains\/[^/]+\/data\/seed\.json$/.test(f)) keep.add(f);
  }
  if (fs.existsSync(path.join(root, 'templates/hello-ai-app/.env.example'))) keep.add('templates/hello-ai-app/.env.example');
  return [...keep];
}

export function readZipNames(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a ZIP file (end-of-central-directory not found)');
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let n = 0; n < total; n += 1) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('Corrupt ZIP central directory');
    const flags = buf.readUInt16LE(off + 8);
    const nameLen = buf.readUInt16LE(off + 28); const extraLen = buf.readUInt16LE(off + 30); const commentLen = buf.readUInt16LE(off + 32);
    names.push(buf.toString((flags & 0x800) ? 'utf8' : 'latin1', off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names.filter((x) => !x.endsWith('/'));
}

function stripTopFolder(names) {
  const tops = new Set(names.map((n) => n.split('/')[0]));
  if (tops.size === 1 && names.every((n) => n.includes('/'))) { const t = [...tops][0]; return { top: t, names: names.map((n) => n.slice(t.length + 1)) }; }
  return { top: '', names };
}

export function compare(root, zipPath) {
  const exp = expectedFiles(root);
  const { top, names } = stripTopFolder(readZipNames(zipPath));
  const inZip = new Set(names);
  const expSet = new Set(exp);
  const missing = exp.filter((f) => !inZip.has(f));
  const forbidden = names.filter((n) => isExcluded(n));
  const unexpected = names.filter((n) => !expSet.has(n) && !isExcluded(n));
  const keepMissing = mustKeep(root).filter((k) => !names.some((n) => n === k || n.startsWith(`${k}/`)));
  return { top, expected: exp.length, inZip: names.length, missing, forbidden, unexpected, keepMissing };
}

function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const rootIdx = rest.indexOf('--root');
  const root = path.resolve(rootIdx >= 0 ? rest[rootIdx + 1] : '.');
  if (mode === 'before') {
    const all = walk(root);
    const excludedDirs = all.filter((f) => f.dir).map((f) => f.rel);
    const files = expectedFiles(root);
    const junk = walk(root).filter((f) => !f.dir && isExcluded(f.rel)).map((f) => f.rel);
    const keep = mustKeep(root);
    const keepMissing = keep.filter((k) => !fs.existsSync(path.join(root, k)));
    const templateRefs = checkTemplateRefs(root);
    const srcDirs = fs.existsSync(path.join(root, 'src')) ? fs.readdirSync(path.join(root, 'src'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `src/${e.name}`) : [];
    console.log(JSON.stringify({ mode, root, willShip: files.length, excludedRootFolders: excludedDirs, excludedFiles: junk, srcFoldersKept: srcDirs, mustKeepMissing: keepMissing, templateRefs }, null, 2));
    process.exit((keepMissing.length || !templateRefs.ok) ? 1 : 0);
  } else if (mode === 'after') {
    const zip = rest.find((a) => a.endsWith('.zip'));
    if (!zip) { console.error('usage: release-check.mjs after <file.zip> [--root .]'); process.exit(2); }
    const r = compare(root, path.resolve(zip));
    const templateRefs = checkTemplateRefs(root);
    const ok = !r.missing.length && !r.forbidden.length && !r.keepMissing.length && templateRefs.ok;
    console.log(JSON.stringify({ mode, zip: path.basename(zip), ok, ...r, templateRefs, unexpected: r.unexpected.slice(0, 20) }, null, 2));
    process.exit(ok ? 0 : 1);
  } else {
    console.error('usage: release-check.mjs before|after ...'); process.exit(2);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main();
