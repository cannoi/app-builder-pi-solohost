/**
 * Agent Tools v2 — Dyad-inspired, safety-first tool surface for App Builder.
 *
 * Goals:
 * - Let the model actively explore the project (list / search / read with ranges)
 * - Allow precise surgical edits (search_replace) instead of whole-file rewrites
 * - Keep every path sandboxed inside the project root
 * - Never expose secrets, .env values, or host escapes
 *
 * Allowed tools (Upgrade / Agent Mode):
 *   list_files, search_text, grep, read_file, read_range,
 *   search_replace, write_file (new files only by default),
 *   inspect_package, inspect_compose, inspect_config_options,
 *   list_directory
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { listFiles } from '../utils/fsx.js';
import { buildChildEnv } from '../engineering/executor/policy.js';
import { detectPackageManager } from '../projects/deps-fix.js';
import { snapshotTree, diffTrees } from '../projects/import-diff.js';
import { invalidateProjectIndex } from '../services/project-index.js';
import { checkAntiTruncateGuard } from '../jobs/syntax-check.js';
import { validateProposedJsEdit } from '../agent/ast-edit-guard.js';
import { resolveSpawnCommand } from '../runtime/native-preview.js';
import { agentLifecycleHooks } from '../agent/lifecycle-hooks.js';

const execFileAsync = promisify(execFile);
const SKIP = /(^|\/)(node_modules|\.git|dist|build|coverage|\.next|vendor|\.cache|tmp)(\/|$)/i;
const SENSITIVE = /(^|\/)(\.env(?!\.(example|sample|template)$)[^/]*|\.ssh|secrets?(?:\.[^/]*)?|credentials?(?:\.[^/]*)?|service[-_]?account[^/]*\.json|docker\.sock)(\/|$)|(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519|.*\.(pem|key|p12|pfx|jks|keystore))$/i;
const HARD_FORBIDDEN_WRITE = /(^|\/)(\.git|\.svn|\.hg|node_modules|\.ssh)(\/|$)/i;
const isReadableProjectPath = (rel) => !SKIP.test(rel) && !SENSITIVE.test(rel);
const PKG_SPEC_RE = /^(@[a-z0-9][a-z0-9._-]{0,60}\/)?[a-z0-9][a-z0-9._-]{0,80}(@[a-z0-9^~.<>=_-]{1,40})?$/i;
const LOCAL_CHECKPOINT_ROOT = path.join(os.tmpdir(), 'paf-agent-checkpoints');
const DEFAULT_MAX_ACTIONS = 12;
const DEFAULT_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_WRITE_BYTES = 1.5 * 1024 * 1024;

function safeRel(value) {
  const rel = String(value || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!rel || rel.includes('\0') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) {
    throw new Error(`Unsafe path: ${rel}`);
  }
  return rel;
}

async function resolveSafePath(sourceDir, rel, { mustExist = true, allowWrite = false } = {}) {
  const root = await fs.realpath(sourceDir);
  const normalized = safeRel(rel);
  if (HARD_FORBIDDEN_WRITE.test(normalized)) {
    throw new Error('Sensitive or protected system paths cannot be read or written by Agent tools.');
  }

  const parts = normalized.split('/');
  let cursor = root;
  let missingFrom = -1;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    cursor = path.join(cursor, part);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) throw new Error('Symbolic links are not readable by Agent tools.');
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (SENSITIVE.test(normalized) || (!isReadableProjectPath(normalized) && !allowWrite)) {
          throw new Error('Sensitive or protected system paths cannot be read or written by Agent tools.');
        }
        if (mustExist) throw new Error(`Path not found: ${normalized}`);
        // v1.41 fix: a NEW file may live in directories that do not exist yet (public/index.html on an empty project).
        // Everything below the first missing component is by definition not a symlink; the existing parent was
        // lstat-checked above and is re-verified against the root below.
        missingFrom = i;
        break;
      }
      throw err;
    }
  }
  if (SENSITIVE.test(normalized)) {
    throw new Error('Sensitive or protected system paths cannot be read or written by Agent tools.');
  }
  if (!isReadableProjectPath(normalized) && !allowWrite) {
    throw new Error('Sensitive or generated paths are not available to Agent tools.');
  }
  if (missingFrom >= 0) {
    const existing = path.join(root, ...parts.slice(0, missingFrom));
    const parentReal = await fs.realpath(existing);
    if (parentReal !== root && !parentReal.startsWith(root + path.sep)) throw new Error('Path escaped project root.');
    return { root, normalized, resolved: path.join(parentReal, ...parts.slice(missingFrom)) };
  }

  let resolved;
  try {
    resolved = await fs.realpath(cursor);
  } catch {
    const parent = path.dirname(cursor);
    const parentReal = await fs.realpath(parent);
    if (parentReal !== root && !parentReal.startsWith(root + path.sep)) {
      throw new Error('Path escaped project root.');
    }
    resolved = cursor;
  }
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Path escaped project root.');
  }
  return { root, normalized, resolved };
}

async function safeReadFile(sourceDir, rel, maxBytes = DEFAULT_READ_BYTES) {
  const { resolved } = await resolveSafePath(sourceDir, rel, { mustExist: true });
  const stat = await fs.stat(resolved);
  if (!stat.isFile()) throw new Error('Requested path is not a regular file.');
  if (stat.size > maxBytes) throw new Error(`File exceeds the ${maxBytes}-byte Agent read limit.`);
  return fs.readFile(resolved, 'utf8');
}

async function safeWriteFile(sourceDir, rel, content, { allowOverwrite = false } = {}) {
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > DEFAULT_WRITE_BYTES) {
    throw new Error(`Write exceeds the ${DEFAULT_WRITE_BYTES}-byte Agent write limit.`);
  }
  const { normalized, resolved } = await resolveSafePath(sourceDir, rel, {
    mustExist: false,
    allowWrite: true,
  });
  let exists = false;
  let previous = null;
  try {
    const st = await fs.stat(resolved);
    exists = st.isFile();
    if (exists) {
      previous = await fs.readFile(resolved, 'utf8').catch(() => null);
    }
  } catch {
    exists = false;
  }
  if (exists && !allowOverwrite) {
    // A1: clear recovery path for the model
    throw new Error(
      `File already exists: ${normalized}. Call write_file again with overwrite:true to replace it, or use search_replace for a surgical edit.`,
    );
  }
  if (exists && previous != null && previous === text) {
    return { path: normalized, bytes: Buffer.byteLength(text, 'utf8'), created: false, unchanged: true };
  }
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, text, 'utf8');
  return { path: normalized, bytes: Buffer.byteLength(text, 'utf8'), created: !exists, unchanged: false };
}

function applySearchReplace(original, search, replace) {
  const s = String(search ?? '');
  const r = String(replace ?? '');
  if (!s) throw new Error('search_replace requires non-empty search text');
  const count = original.split(s).length - 1;
  if (count === 0) throw new Error('search text not found in file (call read_file first, use set_theme_tokens for CSS variables, or use write_file with overwrite:true)');
  if (count > 1) throw new Error(`search text found ${count} times; include surrounding lines so it matches once, or use write_file with overwrite:true`);
  return original.replace(s, r);
}

/**
 * Safely update or inject CSS custom properties inside :root { ... } without fragile search_replace.
 */
function applyThemeTokensToText(text, tokens = {}) {
  const entries = Object.entries(tokens || {})
    .map(([k, v]) => [String(k || '').trim().replace(/^([^-\s])/, '--$1'), String(v ?? '').trim()])
    .filter(([k, v]) => /^--[a-z0-9_-]{1,60}$/i.test(k) && v && v.length <= 160 && !/[{};<>]/.test(v));
  if (!entries.length) throw new Error('set_theme_tokens requires valid CSS variable entries (e.g. {"--primary":"#16a34a"})');
  let out = String(text || '');
  const applyInsideRoot = (rootBody) => {
    let body = rootBody;
    for (const [k, v] of entries) {
      const re = new RegExp(`(^|[;\\s])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:[^;\\n}]+`, 'i');
      if (re.test(body)) {
        body = body.replace(re, `$1${k}: ${v}`);
      } else {
        body = `${body.trimEnd()}${body.trim() ? '\n  ' : '  '}${k}: ${v};`;
      }
    }
    return body;
  };
  if (/:root\s*\{[\s\S]*?\}/i.test(out)) {
    out = out.replace(/(:root\s*\{)([\s\S]*?)(\})/i, (_, open, body, close) => `${open}\n  ${applyInsideRoot(body).trim()}\n${close}`);
    return { text: out, updated: entries.map(([k]) => k) };
  }
  const block = `:root {\n${entries.map(([k, v]) => `  ${k}: ${v};`).join('\n')}\n}`;
  if (/<style[^>]*>/i.test(out)) {
    out = out.replace(/(<style[^>]*>)/i, `$1\n${block}\n`);
  } else if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `<style>\n${block}\n</style>\n</head>`);
  } else {
    out = `${block}\n\n${out}`;
  }
  return { text: out, updated: entries.map(([k]) => k) };
}

/** Named, network-free commands the agent may run (host policy in engineering/executor still applies). */
export const AGENT_EXEC_ALLOWED = Object.freeze(['node.check', 'node.test', 'npm.test', 'npm.run', 'npm.build']);

function emitChange(onChange, change) {
  if (typeof onChange !== 'function') return;
  try { onChange(change); } catch { /* diff streaming must never break a tool call */ }
}

function tailText(value, max = 4000) {
  const t = String(value ?? '');
  return t.length > max ? `…${t.slice(-max)}` : t;
}

/**
 * Shell sandbox tool. Models never get a shell: they can only request a NAMED command from a short
 * allowlist; src/engineering/executor/policy.js validates arguments (no -e/--eval, no absolute or ".." paths,
 * no package installs, script bodies screened) and exec.js runs it in a restricted child (Node permission model
 * when available, scrubbed env, process-group kill, timeout, audit log).
 */
async function runSandboxCommand({ sourceDir, action, allowExec, signal = null }) {
  const tool = 'run_command';
  const name = String(action?.name || action?.command || '').trim();
  if (!allowExec) return { tool, ok: false, command: name, error: 'Command execution is disabled in this agent scope.' };
  if (!AGENT_EXEC_ALLOWED.includes(name)) {
    return { tool, ok: false, command: name, error: `Command not allowed. Allowed: ${AGENT_EXEC_ALLOWED.join(', ')}` };
  }
  const args = (Array.isArray(action?.args) ? action.args : []).slice(0, 8).map((a) => String(a).slice(0, 200));
  const timeoutMs = Math.min(Math.max(Number(action?.timeoutMs) || 60_000, 5_000), 120_000);
  const { execNamed } = await import('../engineering/executor/exec.js');
  const r = await execNamed(name, args, { projectRoot: sourceDir, timeoutMs, signal });
  return {
    tool,
    ok: Boolean(r.ok),
    command: name,
    args,
    exitCode: r.exitCode ?? null,
    timedOut: Boolean(r.timedOut),
    policyRejected: Boolean(r.policyRejected),
    durationMs: r.durationMs ?? null,
    stdout: tailText(r.stdoutTail || r.stdout),
    stderr: tailText(r.stderrTail || r.stderr),
    error: r.ok ? undefined : String(r.error || r.classification?.class || 'command failed').slice(0, 300),
  };
}

async function safeDeleteFile(sourceDir, rel, { force = false } = {}) {
  const { normalized, resolved } = await resolveSafePath(sourceDir, rel, { mustExist: true, allowWrite: false });
  if (normalized === 'package.json' && !force) {
    throw new Error('Deleting package.json requires force=true.');
  }
  const stat = await fs.stat(resolved);
  if (!stat.isFile()) throw new Error('delete_file only supports regular files.');
  const before = stat.size <= 256 * 1024 ? await fs.readFile(resolved, 'utf8').catch(() => '') : '';
  await fs.unlink(resolved);
  invalidateProjectIndex(sourceDir);
  return { path: normalized, bytes: stat.size, deleted: true, before };
}

async function safeMoveFile(sourceDir, fromRel, toRel, { overwrite = false } = {}) {
  const fromResolved = await resolveSafePath(sourceDir, fromRel, { mustExist: true, allowWrite: false });
  const toResolved = await resolveSafePath(sourceDir, toRel, { mustExist: false, allowWrite: true });
  if (fromResolved.normalized === toResolved.normalized) {
    throw new Error('move_file source and destination paths are identical.');
  }
  const st = await fs.stat(fromResolved.resolved);
  if (!st.isFile()) throw new Error('move_file source must be a regular file.');
  const destExists = await fs.stat(toResolved.resolved).then((s) => s.isFile() || s.isDirectory()).catch(() => false);
  if (destExists && !overwrite) {
    throw new Error(`Destination already exists: ${toResolved.normalized}. Set overwrite=true to replace.`);
  }
  const before = st.size <= 512 * 1024 ? await fs.readFile(fromResolved.resolved, 'utf8').catch(() => '') : '';
  await fs.mkdir(path.dirname(toResolved.resolved), { recursive: true });
  await fs.rename(fromResolved.resolved, toResolved.resolved);
  invalidateProjectIndex(sourceDir);
  return { from: fromResolved.normalized, to: toResolved.normalized, bytes: st.size, moved: true, before };
}

function validatePackageSpecs(rawPackages) {
  const list = Array.isArray(rawPackages) ? rawPackages : (rawPackages ? [rawPackages] : []);
  const cleaned = list.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 10);
  if (!cleaned.length) throw new Error('install_dependency requires at least one package name.');
  for (const spec of cleaned) {
    if (spec.startsWith('-') || /[\s;|&$`<>(){}\\*!?]/.test(spec) || /^(file:|git\+|http:|https:|github:)/i.test(spec)) {
      throw new Error(`Unsafe package specification rejected: ${spec}`);
    }
    const atIdx = spec.lastIndexOf('@');
    const versionPart = atIdx > 0 ? spec.slice(atIdx + 1) : '';
    if (versionPart && /^(latest|next|\*)$/i.test(versionPart)) {
      throw new Error(`Unpinned tag "${spec}" is not allowed; specify a concrete version or omit tag.`);
    }
    if (!PKG_SPEC_RE.test(spec)) {
      throw new Error(`Invalid npm package specification: ${spec}`);
    }
  }
  return cleaned;
}

async function runInstallDependency({ sourceDir, action, allowWrite, allowExec, onChange }) {
  const tool = 'install_dependency';
  if (!allowWrite || !allowExec) {
    return { tool, ok: false, error: 'Dependency installation is disabled in this agent scope (requires write+exec).' };
  }
  const specs = validatePackageSpecs(action?.packages ?? action?.package ?? action?.name);
  const dev = Boolean(action?.dev);
  const pkgPath = path.join(sourceDir, 'package.json');
  const beforePkg = await fs.readFile(pkgPath, 'utf8').catch(() => null);
  if (beforePkg == null) {
    return { tool, ok: false, error: 'package.json not found in project root.' };
  }
  const pm = await detectPackageManager(sourceDir).catch(() => 'npm');
  let argv;
  if (pm === 'pnpm') {
    argv = ['add', ...(dev ? ['-D'] : []), '--ignore-scripts', ...specs];
  } else if (pm === 'yarn') {
    argv = ['add', ...(dev ? ['-D'] : []), '--ignore-scripts', ...specs];
  } else if (pm === 'bun') {
    argv = ['add', ...(dev ? ['-d'] : []), ...specs];
  } else {
    argv = ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...(dev ? ['--save-dev'] : []), ...specs];
  }
  const timeoutMs = Math.min(Math.max(Number(action?.timeoutMs) || 60_000, 5_000), 120_000);
  const started = Date.now();
  const homeDir = path.join(os.tmpdir(), 'paf-npm-home');
  const cacheDir = path.join(os.tmpdir(), 'paf-npm-cache');
  await fs.mkdir(homeDir, { recursive: true }).catch(() => {});
  await fs.mkdir(cacheDir, { recursive: true }).catch(() => {});
  const env = buildChildEnv({ homeDir, cacheDir });
  try {
    const resolvedCmd = resolveSpawnCommand(pm, argv);
    const { stdout, stderr } = await execFileAsync(resolvedCmd.bin, resolvedCmd.args, {
      cwd: sourceDir,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env,
      windowsHide: true,
    });
    const afterPkg = await fs.readFile(pkgPath, 'utf8').catch(() => beforePkg);
    if (afterPkg !== beforePkg) {
      emitChange(onChange, { path: 'package.json', tool, before: beforePkg, after: afterPkg });
    }
    invalidateProjectIndex(sourceDir);
    return {
      tool,
      ok: true,
      packageManager: pm,
      installed: specs,
      dev,
      exitCode: 0,
      durationMs: Date.now() - started,
      stdout: tailText(stdout, 2000),
      stderr: tailText(stderr, 1500),
    };
  } catch (err) {
    const afterPkg = await fs.readFile(pkgPath, 'utf8').catch(() => beforePkg);
    if (afterPkg !== beforePkg) {
      emitChange(onChange, { path: 'package.json', tool, before: beforePkg, after: afterPkg });
    }
    return {
      tool,
      ok: false,
      packageManager: pm,
      installed: specs,
      dev,
      exitCode: typeof err?.code === 'number' ? err.code : 1,
      durationMs: Date.now() - started,
      stdout: tailText(err?.stdout || '', 1500),
      stderr: tailText(err?.stderr || '', 2000),
      error: String(err?.message || err || 'Package installation failed').slice(0, 400),
    };
  }
}

async function computeInspectDiff({ sourceDir, action, snapshots = null, project = null }) {
  const tool = 'inspect_diff';
  const current = await snapshotTree(sourceDir, { withText: false });
  const diffFromDir = async (snapPath, snapId, reason = '', createdAt = null, mode = 'snapshot') => {
    const snap = await snapshotTree(snapPath, { withText: false }).catch(() => null);
    if (!snap) return null;
    if (snap.entries && '.checkpoint-manifest.json' in snap.entries) {
      delete snap.entries['.checkpoint-manifest.json'];
    }
    const diff = diffTrees(snap, current);
    const modifiedSnippets = [];
    for (const rel of (diff.modified || []).slice(0, 8)) {
      const oldTxt = await fs.readFile(path.join(snapPath, rel), 'utf8').catch(() => '');
      const newTxt = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
      const oldLines = oldTxt.split(/\r?\n/);
      const newLines = newTxt.split(/\r?\n/);
      let firstDiffLine = 1;
      const maxLen = Math.max(oldLines.length, newLines.length);
      while (firstDiffLine <= maxLen && oldLines[firstDiffLine - 1] === newLines[firstDiffLine - 1]) {
        firstDiffLine += 1;
      }
      modifiedSnippets.push({
        path: rel,
        firstChangedLine: firstDiffLine,
        beforeSample: oldLines.slice(Math.max(0, firstDiffLine - 2), firstDiffLine + 4).join('\n').slice(0, 500),
        afterSample: newLines.slice(Math.max(0, firstDiffLine - 2), firstDiffLine + 4).join('\n').slice(0, 500),
      });
    }
    return {
      tool,
      ok: true,
      mode,
      snapshotId: snapId,
      reason,
      createdAt,
      added: diff.added.slice(0, 40),
      modified: diff.modified.slice(0, 40),
      removed: diff.removed.slice(0, 40),
      unchangedCount: diff.unchangedCount,
      changedCount: diff.added.length + diff.modified.length + diff.removed.length,
      snippets: modifiedSnippets,
    };
  };
  if (snapshots && project?.id) {
    const rows = typeof snapshots.list === 'function' ? snapshots.list(project.id) : [];
    const target = action?.snapshotId
      ? rows.find((r) => r.id === String(action.snapshotId))
      : rows[0];
    if (target?.path) {
      const out = await diffFromDir(target.path, target.id, target.reason, target.created_at, 'snapshot');
      if (out) return out;
    }
  }
  const chkRoot = checkpointDirForSource(sourceDir);
  const reqId = action?.snapshotId ? String(action.snapshotId).trim() : '';
  if (reqId && /^[a-zA-Z0-9_-]{4,80}$/.test(reqId)) {
    const snapDir = path.join(chkRoot, reqId);
    const metaRaw = await fs.readFile(path.join(snapDir, '.checkpoint-manifest.json'), 'utf8').catch(() => null);
    if (metaRaw) {
      const meta = JSON.parse(metaRaw);
      const out = await diffFromDir(snapDir, reqId, meta.reason || 'local-checkpoint', meta.createdAt || null, 'local_checkpoint');
      if (out) return out;
    }
  } else {
    const entries = await fs.readdir(chkRoot, { withFileTypes: true }).catch(() => []);
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
    for (const id of dirs.slice(0, 3)) {
      const snapDir = path.join(chkRoot, id);
      const metaRaw = await fs.readFile(path.join(snapDir, '.checkpoint-manifest.json'), 'utf8').catch(() => null);
      if (metaRaw) {
        const meta = JSON.parse(metaRaw);
        const out = await diffFromDir(snapDir, id, meta.reason || 'local-checkpoint', meta.createdAt || null, 'local_checkpoint');
        if (out) return out;
      }
    }
  }
  const files = Object.keys(current.entries || {}).slice(0, 80).map((p) => ({
    path: p,
    size: current.entries[p].size,
    sha256: String(current.entries[p].sha256 || '').slice(0, 12),
  }));
  return {
    tool,
    ok: true,
    mode: 'manifest',
    snapshotId: null,
    changedCount: 0,
    added: [],
    modified: [],
    removed: [],
    fileCount: current.fileCount,
    files,
    note: 'No prior snapshot found for diff; returned current workspace file hashes.',
  };
}

function checkpointDirForSource(sourceDir) {
  const key = createHash('sha256').update(path.resolve(sourceDir)).digest('hex').slice(0, 16);
  return path.join(LOCAL_CHECKPOINT_ROOT, key);
}

async function createSnapshotAction({ sourceDir, action, allowWrite, snapshots = null, project = null }) {
  const tool = 'create_snapshot';
  if (!allowWrite) return { tool, ok: false, error: 'Snapshot creation is disabled in read-only scope.' };
  const reason = String(action?.reason || 'agent-manual').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'agent-manual';
  if (snapshots && project?.id && typeof snapshots.create === 'function') {
    const snap = await snapshots.create(project, reason);
    return { tool, ok: true, mode: 'store', snapshotId: snap.id, reason: snap.reason };
  }
  const snapId = `chk_${Date.now().toString(36)}_${createHash('sha256').update(`${sourceDir}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 6)}`;
  const dest = path.join(checkpointDirForSource(sourceDir), snapId);
  await fs.mkdir(dest, { recursive: true });
  const files = (await listFiles(sourceDir)).filter(isReadableProjectPath).slice(0, 400);
  const savedFiles = [];
  for (const rel of files) {
    const srcAbs = path.join(sourceDir, rel);
    const st = await fs.stat(srcAbs).catch(() => null);
    if (!st?.isFile() || st.size > DEFAULT_READ_BYTES) continue;
    const dstAbs = path.join(dest, rel);
    await fs.mkdir(path.dirname(dstAbs), { recursive: true });
    await fs.copyFile(srcAbs, dstAbs);
    savedFiles.push(rel);
  }
  await fs.writeFile(path.join(dest, '.checkpoint-manifest.json'), JSON.stringify({ id: snapId, reason, files: savedFiles, createdAt: new Date().toISOString() }), 'utf8');
  return { tool, ok: true, mode: 'local_checkpoint', snapshotId: snapId, reason, fileCount: savedFiles.length };
}

async function restoreSnapshotAction({ sourceDir, action, allowWrite, snapshots = null, project = null, onChange = null }) {
  const tool = 'restore_snapshot';
  if (!allowWrite) return { tool, ok: false, error: 'Snapshot restore is disabled in read-only scope.' };
  const snapshotId = String(action?.snapshotId || '').trim();
  if (!snapshotId) return { tool, ok: false, error: 'snapshotId is required.' };
  if (snapshots && project?.id && typeof snapshots.restore === 'function') {
    const restored = await snapshots.restore(project, snapshotId);
    invalidateProjectIndex(sourceDir);
    emitChange(onChange, { path: '*', tool, restoredSnapshotId: snapshotId });
    return { tool, ok: true, mode: 'store', snapshotId: restored?.id || snapshotId, reason: restored?.reason || '' };
  }
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(snapshotId)) {
    return { tool, ok: false, error: 'Invalid snapshotId format.' };
  }
  const snapDir = path.join(checkpointDirForSource(sourceDir), snapshotId);
  const rawManifest = await fs.readFile(path.join(snapDir, '.checkpoint-manifest.json'), 'utf8').catch(() => null);
  if (!rawManifest) return { tool, ok: false, error: `Snapshot not found: ${snapshotId}` };
  const manifest = JSON.parse(rawManifest);
  const allowed = new Set(Array.isArray(manifest.files) ? manifest.files : []);
  const current = (await listFiles(sourceDir)).filter(isReadableProjectPath);
  for (const rel of current) {
    if (!allowed.has(rel)) {
      await fs.unlink(path.join(sourceDir, rel)).catch(() => {});
    }
  }
  for (const rel of allowed) {
    const srcAbs = path.join(snapDir, rel);
    const dstAbs = path.join(sourceDir, rel);
    await fs.mkdir(path.dirname(dstAbs), { recursive: true });
    await fs.copyFile(srcAbs, dstAbs);
  }
  invalidateProjectIndex(sourceDir);
  emitChange(onChange, { path: '*', tool, restoredSnapshotId: snapshotId });
  return { tool, ok: true, mode: 'local_checkpoint', snapshotId, fileCount: allowed.size };
}

/**
 * Run a batch of agent tool actions against a project source directory.
 */
export async function runAgentTools({
  sourceDir,
  actions = [],
  allowWrite = false,
  allowExec = false,
  onChange = null,
  maxActions = DEFAULT_MAX_ACTIONS,
  snapshots = null,
  project = null,
  /** When true, write_file may overwrite existing files (create/continue flows). */
  preferOverwrite = false,
  /** When true, block wholesale write_file overwrites on critical existing files and steer to search_replace. */
  isWeakModel = false,
  /** When true (uncustomized starter template first-run redesign), allow rewriting starter public UI files cleanly. */
  allowTemplateRedesign = false,
  lifecycleHooks = null,
  signal = null,
} = {}) {
  const out = [];
  const batch = Array.isArray(actions) ? actions.slice(0, maxActions) : [];
  const hookBus = lifecycleHooks && typeof lifecycleHooks.emit === 'function' ? lifecycleHooks : agentLifecycleHooks;
  const emitHook = async (event, payload = {}) => {
    try { await hookBus.emit(event, payload); } catch { /* hooks never break tool execution */ }
  };
  const throwIfCancelled = () => {
    if (signal?.aborted) {
      throw Object.assign(new Error('Agent tool execution cancelled.'), { name: 'AbortError', code: 'JOB_CANCELLED' });
    }
  };

  for (const action of batch) {
    const tool = String(action?.tool || '').trim();
    const prevOutLen = out.length;
    throwIfCancelled();
    await emitHook('tool:before', {
      tool,
      sourceDir,
      projectId: project?.id || null,
      path: action?.path || action?.to || null,
      command: action?.name || action?.command || null,
    });
    try {
      throwIfCancelled();
      if (tool === 'list_files') {
        const files = (await listFiles(sourceDir)).filter(isReadableProjectPath);
        const prefix = String(action.prefix || action.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
        const filtered = prefix
          ? files.filter((f) => f === prefix || f.startsWith(prefix.replace(/\/?$/, '/')))
          : files;
        out.push({
          tool,
          ok: true,
          count: filtered.length,
          files: filtered.slice(0, 400),
          truncated: filtered.length > 400,
        });
      } else if (tool === 'list_directory') {
        const rel = safeRel(action.path || '.');
        const root = await fs.realpath(sourceDir);
        const target = rel === '.' ? root : (await resolveSafePath(sourceDir, rel, { mustExist: true })).resolved;
        const entries = await fs.readdir(target, { withFileTypes: true });
        const items = [];
        for (const d of entries) {
          if (d.name === 'node_modules' || d.name === '.git') continue;
          const childRel = rel === '.' ? d.name : `${rel}/${d.name}`;
          if (!isReadableProjectPath(childRel) && d.isFile()) continue;
          items.push({
            name: d.name,
            path: childRel.replace(/\\/g, '/'),
            type: d.isDirectory() ? 'dir' : 'file',
          });
        }
        out.push({ tool, ok: true, path: rel, items: items.slice(0, 200) });
      } else if (tool === 'search_text' || tool === 'grep') {
        const query = String(action.query || action.pattern || '').trim().slice(0, 500);
        if (!query) throw new Error(`${tool} requires query`);
        const caseSensitive = Boolean(action.caseSensitive);
        const maxMatches = Math.min(120, Number(action.maxMatches) || 80);
        const files = (await listFiles(sourceDir)).filter(isReadableProjectPath).slice(0, 800);
        const matches = [];
        const q = caseSensitive ? query : query.toLowerCase();
        for (const rel of files) {
          if (action.pathPrefix && !rel.startsWith(String(action.pathPrefix).replace(/\\/g, '/'))) continue;
          const text = await safeReadFile(sourceDir, rel).catch(() => '');
          if (!text) continue;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
            const line = lines[i];
            const hay = caseSensitive ? line : line.toLowerCase();
            if (hay.includes(q)) {
              matches.push({ path: rel, line: i + 1, text: line.slice(0, 500) });
            }
          }
          if (matches.length >= maxMatches) break;
        }
        out.push({ tool, ok: true, query, matches, truncated: matches.length >= maxMatches });
      } else if (tool === 'read_file' || tool === 'read_range') {
        const rel = safeRel(action.path);
        const text = await safeReadFile(sourceDir, rel);
        const lines = text.split(/\r?\n/);
        const requestedStart = Number(action.startLine || action.start_line_one_indexed || 1);
        const start = Number.isFinite(requestedStart) ? Math.max(1, Math.floor(requestedStart)) : 1;
        const defaultWindow = tool === 'read_file' ? lines.length : start + 200;
        const requestedEnd = Number(
          action.endLine || action.end_line_one_indexed_inclusive || defaultWindow,
        );
        const end = Number.isFinite(requestedEnd)
          ? Math.min(lines.length, Math.max(start, Math.floor(requestedEnd)))
          : Math.min(lines.length, start + 200);
        const content = lines.slice(start - 1, end).join('\n');
        out.push({
          tool,
          ok: true,
          path: rel,
          content: content.slice(0, 16000),
          startLine: start,
          endLine: end,
          totalLines: lines.length,
          truncated: content.length > 16000 || end < lines.length,
        });
      } else if (tool === 'search_replace') {
        if (!allowWrite) {
          out.push({ tool, ok: false, error: 'Writes are disabled in this agent scope.' });
          continue;
        }
        const rel = safeRel(action.path);
        const original = await safeReadFile(sourceDir, rel);
        const next = applySearchReplace(original, action.search, action.replace);
        if (next === original) {
          out.push({ tool, ok: false, error: 'No change produced by search_replace' });
          continue;
        }
        const astCheck = await validateProposedJsEdit({
          sourceDir,
          relPath: rel,
          beforeContent: original,
          afterContent: next,
          checkMissingRelativeImports: false,
        });
        if (!astCheck.ok) {
          out.push({
            tool,
            ok: false,
            code: astCheck.code,
            path: rel,
            error: astCheck.error,
            hint: astCheck.hint,
            issues: astCheck.issues,
            ...(astCheck.existingSymbols ? { existingSymbols: astCheck.existingSymbols } : {}),
          });
          continue;
        }
        await emitHook('file:before_write', { path: rel, tool, sourceDir, projectId: project?.id || null, bytes: Buffer.byteLength(next, 'utf8') });
        await safeWriteFile(sourceDir, rel, next, { allowOverwrite: true });
        invalidateProjectIndex(sourceDir);
        emitChange(onChange, { path: rel, tool, before: original, after: next });
        await emitHook('file:after_write', { path: rel, tool, sourceDir, projectId: project?.id || null, bytes: Buffer.byteLength(next, 'utf8'), changed: true });
        out.push({
          tool,
          ok: true,
          path: rel,
          bytes: Buffer.byteLength(next, 'utf8'),
          changed: true,
        });
      } else if (tool === 'write_file') {
        if (!allowWrite) {
          out.push({ tool, ok: false, error: 'Writes are disabled in this agent scope.' });
          continue;
        }
        const rel = safeRel(action.path);
        // A1: preferOverwrite from host (create/continue) or explicit action.overwrite
        const allowOverwrite = Boolean(action.overwrite) || Boolean(preferOverwrite);
        const before = await safeReadFile(sourceDir, rel).catch(() => null);
        const CRITICAL_EDIT_ONLY_RE = /(?:^|\/)(?:package\.json|(?:src\/)?server\.js|public\/(?:app\.js|index\.html|styles\.css)|Dockerfile|docker-compose\.ya?ml|config_options\.ya?ml|solohost\/.*)$/i;
        const STARTER_INFRA_PROTECTED_RE = /(?:^|\/)(?:package\.json|(?:src\/)?server\.js|Dockerfile|docker-compose\.ya?ml|config_options\.ya?ml|solohost\/.*)$/i;
        const guardRe = allowTemplateRedesign ? STARTER_INFRA_PROTECTED_RE : CRITICAL_EDIT_ONLY_RE;
        if (before !== null && isWeakModel && Buffer.byteLength(before, 'utf8') >= 400 && guardRe.test(rel)) {
          out.push({
            tool,
            ok: false,
            code: 'WEAK_MODEL_CRITICAL_OVERWRITE_BLOCKED',
            error: `Full overwrite of existing critical file "${rel}" is blocked for lightweight models to avoid breaking the app.`,
            path: rel,
            hint: rel.endsWith('.css')
              ? 'Read the relevant lines and use search_replace (or set_theme_tokens for CSS variables) instead of write_file.'
              : 'Read the relevant lines and use search_replace for targeted edits instead of write_file.',
          });
          continue;
        }
        if (before !== null && allowOverwrite) {
          const truncGuard = checkAntiTruncateGuard({ path: rel, before, after: action.content, allowTemplateRedesign });
          if (!truncGuard.ok) {
            out.push({
              tool,
              ok: false,
              code: truncGuard.code || 'ANTI_TRUNCATE_GUARD',
              error: truncGuard.message,
              path: rel,
              hint: 'Use search_replace for targeted edits instead of overwriting large files.',
            });
            continue;
          }
        }
        const astWriteCheck = await validateProposedJsEdit({
          sourceDir,
          relPath: rel,
          beforeContent: before,
          afterContent: String(action.content ?? ''),
          checkMissingRelativeImports: false,
        });
        if (!astWriteCheck.ok) {
          out.push({
            tool,
            ok: false,
            code: astWriteCheck.code,
            path: rel,
            error: astWriteCheck.error,
            hint: astWriteCheck.hint,
            issues: astWriteCheck.issues,
            ...(astWriteCheck.existingSymbols ? { existingSymbols: astWriteCheck.existingSymbols } : {}),
          });
          continue;
        }
        // P0-B: create a checkpoint snapshot before overwriting an existing file (best-effort once per batch)
        if (before !== null && allowOverwrite && snapshots?.create && project && !out.__overwriteSnapTaken) {
          await snapshots.create(project, `before-overwrite:${rel}`).catch(() => {});
          out.__overwriteSnapTaken = true;
        }
        try {
          await emitHook('file:before_write', { path: rel, tool, sourceDir, projectId: project?.id || null, overwrite: allowOverwrite, bytes: Buffer.byteLength(String(action.content ?? ''), 'utf8') });
          const result = await safeWriteFile(sourceDir, rel, action.content, { allowOverwrite });
          invalidateProjectIndex(sourceDir);
          const changed = !result?.unchanged;
          emitChange(onChange, {
            path: rel,
            tool,
            before: before ?? '',
            after: String(action.content ?? ''),
            created: Boolean(result?.created),
            unchanged: Boolean(result?.unchanged),
          });
          await emitHook('file:after_write', { path: rel, tool, sourceDir, projectId: project?.id || null, bytes: result?.bytes || 0, changed, created: Boolean(result?.created) });
          out.push({ tool, ok: true, changed, ...result });
        } catch (err) {
          out.push({
            tool,
            ok: false,
            error: String(err?.message || err),
            path: rel,
            hint: 'Retry with overwrite:true or use search_replace / set_theme_tokens',
          });
        }
      } else if (tool === 'set_theme_tokens') {
        if (!allowWrite) {
          out.push({ tool, ok: false, error: 'Writes are disabled in this agent scope.' });
          continue;
        }
        const targetCandidates = action.path
          ? [safeRel(action.path)]
          : ['public/styles.css', 'public/index.html', 'styles.css', 'index.html'];
        let chosen = null;
        let original = '';
        for (const cand of targetCandidates) {
          const content = await safeReadFile(sourceDir, cand).catch(() => null);
          if (content !== null) { chosen = cand; original = content; break; }
        }
        if (!chosen) {
          out.push({ tool, ok: false, error: 'No stylesheet or index.html found to apply theme tokens.' });
          continue;
        }
        const { text: next, updated } = applyThemeTokensToText(original, action.tokens || {});
        if (next === original) {
          out.push({ tool, ok: true, path: chosen, unchanged: true, changed: false, updated });
          continue;
        }
        await emitHook('file:before_write', { path: chosen, tool, sourceDir, projectId: project?.id || null, bytes: Buffer.byteLength(next, 'utf8') });
        await safeWriteFile(sourceDir, chosen, next, { allowOverwrite: true });
        invalidateProjectIndex(sourceDir);
        emitChange(onChange, { path: chosen, tool, before: original, after: next });
        await emitHook('file:after_write', { path: chosen, tool, sourceDir, projectId: project?.id || null, bytes: Buffer.byteLength(next, 'utf8'), changed: true });
        out.push({ tool, ok: true, path: chosen, changed: true, unchanged: false, updated, bytes: Buffer.byteLength(next, 'utf8') });
      } else if (tool === 'delete_file') {
        if (!allowWrite) {
          out.push({ tool, ok: false, error: 'Deletes are disabled in this agent scope.' });
          continue;
        }
        await emitHook('file:before_write', { path: safeRel(action.path), tool, sourceDir, projectId: project?.id || null, deleted: true });
        const result = await safeDeleteFile(sourceDir, action.path, { force: Boolean(action.force) });
        emitChange(onChange, { path: result.path, tool, before: result.before, after: '', deleted: true });
        await emitHook('file:after_write', { path: result.path, tool, sourceDir, projectId: project?.id || null, bytes: result.bytes, deleted: true, changed: true });
        out.push({ tool, ok: true, path: result.path, bytes: result.bytes, deleted: true });
      } else if (tool === 'move_file') {
        if (!allowWrite) {
          out.push({ tool, ok: false, error: 'Moves are disabled in this agent scope.' });
          continue;
        }
        await emitHook('file:before_write', { path: safeRel(action.to || action.destination || action.target), from: safeRel(action.from || action.source || action.path), tool, sourceDir, projectId: project?.id || null, moved: true });
        const result = await safeMoveFile(
          sourceDir,
          action.from || action.source || action.path,
          action.to || action.destination || action.target,
          { overwrite: Boolean(action.overwrite) },
        );
        emitChange(onChange, { path: result.to, from: result.from, tool, before: result.before, after: result.before });
        await emitHook('file:after_write', { path: result.to, from: result.from, tool, sourceDir, projectId: project?.id || null, bytes: result.bytes, moved: true, changed: true });
        out.push({ tool, ok: true, from: result.from, to: result.to, bytes: result.bytes, moved: true });
      } else if (tool === 'inspect_diff') {
        out.push(await computeInspectDiff({ sourceDir, action, snapshots, project }));
      } else if (tool === 'create_snapshot') {
        out.push(await createSnapshotAction({ sourceDir, action, allowWrite, snapshots, project }));
      } else if (tool === 'restore_snapshot') {
        out.push(await restoreSnapshotAction({ sourceDir, action, allowWrite, snapshots, project, onChange }));
      } else if (tool === 'install_dependency') {
        const depRes = await runInstallDependency({ sourceDir, action, allowWrite, allowExec, onChange });
        if (depRes.ok) await emitHook('file:after_write', { path: 'package.json', tool, sourceDir, projectId: project?.id || null, changed: true });
        out.push(depRes);
      } else if (tool === 'run_command') {
        out.push(await runSandboxCommand({ sourceDir, action, allowExec, signal }));
      } else if (tool === 'inspect_package') {
        const raw = await safeReadFile(sourceDir, 'package.json', 512 * 1024);
        const pkg = JSON.parse(raw);
        out.push({
          tool,
          ok: true,
          package: {
            name: pkg.name || '',
            version: pkg.version || '',
            type: pkg.type || '',
            engines: pkg.engines || {},
            scripts: pkg.scripts || {},
            dependencies: Object.keys(pkg.dependencies || {}).slice(0, 150),
            devDependencies: Object.keys(pkg.devDependencies || {}).slice(0, 150),
          },
        });
      } else if (tool === 'inspect_compose') {
        const candidates = [
          'solohost/docker-compose.yml',
          'docker-compose.yml',
          'compose.yml',
          'compose.yaml',
        ];
        let found = null;
        for (const c of candidates) {
          const text = await safeReadFile(sourceDir, c).catch(() => '');
          if (text.trim()) {
            found = { path: c, content: text.slice(0, 18000) };
            break;
          }
        }
        out.push({ tool, ok: Boolean(found), compose: found });
      } else if (tool === 'inspect_config_options') {
        const candidates = ['solohost/config_options.yml', 'config_options.yml'];
        let found = null;
        for (const c of candidates) {
          const text = await safeReadFile(sourceDir, c).catch(() => '');
          if (text.trim()) {
            found = { path: c, content: text.slice(0, 18000) };
            break;
          }
        }
        out.push({ tool, ok: Boolean(found), config: found });
      } else {
        out.push({
          tool,
          ok: false,
          error: `Unknown or unavailable tool: ${tool}. Allowed: list_files, list_directory, search_text, grep, read_file, read_range, search_replace, write_file, delete_file, move_file, inspect_diff, create_snapshot, restore_snapshot, install_dependency, run_command, inspect_package, inspect_compose, inspect_config_options`,
        });
      }
      throwIfCancelled();
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'JOB_CANCELLED') throw err;
      out.push({ tool, ok: false, error: String(err.message || err).slice(0, 600) });
    } finally {
      const entry = out.length > prevOutLen ? out[out.length - 1] : null;
      if (!entry || entry.ok === false) {
        await emitHook('tool:error', {
          tool,
          sourceDir,
          projectId: project?.id || null,
          path: entry?.path || action?.path || null,
          code: entry?.code || 'TOOL_ERROR',
          error: entry?.error || 'Tool call did not produce a valid result',
        });
      } else {
        await emitHook('tool:after', {
          tool,
          sourceDir,
          projectId: project?.id || null,
          path: entry.path || action?.path || null,
          ok: true,
          changed: Boolean(entry.changed),
        });
      }
    }
  }
  return out;
}

export const AGENT_TOOL_CATALOG = [
  { name: 'list_files', desc: 'List project source files (optional prefix filter)' },
  { name: 'list_directory', desc: 'List one directory entries' },
  { name: 'search_text', desc: 'Case-insensitive text search across source' },
  { name: 'grep', desc: 'Alias of search_text; optional caseSensitive' },
  { name: 'read_file', desc: 'Read a file (optional startLine/endLine)' },
  { name: 'read_range', desc: 'Read a line range of a file' },
  { name: 'search_replace', desc: 'Exact single-occurrence replace in an existing file (write mode)' },
  { name: 'set_theme_tokens', desc: 'Safely update :root CSS variables (e.g. --primary, --accent) in CSS or index.html (write mode)' },
  { name: 'write_file', desc: 'Create a new file or overwrite when overwrite:true (write mode)' },
  { name: 'delete_file', desc: 'Delete a non-sensitive workspace file (write mode)' },
  { name: 'move_file', desc: 'Rename or move a file inside the project (write mode)' },
  { name: 'inspect_diff', desc: 'Inspect changed/added/removed files relative to latest snapshot or manifest' },
  { name: 'create_snapshot', desc: 'Create a checkpoint snapshot before risky edits (write mode)' },
  { name: 'restore_snapshot', desc: 'Restore a previous checkpoint snapshot (write mode)' },
  { name: 'install_dependency', desc: 'Install pinned npm packages safely inside project root (write+exec mode)' },
  { name: 'run_command', desc: 'Run a NAMED sandboxed command: node.check <file>, node.test, npm.test, npm.run <script>, npm.build (exec mode only; no installs, no network)' },
  { name: 'inspect_package', desc: 'Summarize package.json' },
  { name: 'inspect_compose', desc: 'Read docker-compose for SoloHost package' },
  { name: 'inspect_config_options', desc: 'Read config_options.yml' },
];
