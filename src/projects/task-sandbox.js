import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { jsSyntaxError } from '../templates/render.js';
import { checkHtmlJsIdParity } from '../jobs/syntax-check.js';

const EXCLUDED = new Set(['node_modules', '.git', '.builder-sandboxes', 'logs', 'tmp', '.tmp', '.cache']);
const VOLATILE_RUNTIME_FILE_RE = /(?:\.(?:sqlite|db)-(?:wal|shm|journal)|^\.preview-qa-tmp\.sqlite.*|\.(?:log|pid))$/i;
const configuredMb = Number(process.env.BUILDER_TASK_SANDBOX_MAX_MB || 256);
const configuredFiles = Number(process.env.BUILDER_TASK_SANDBOX_MAX_FILES || 30000);
const MAX_BYTES = (Number.isFinite(configuredMb) ? Math.max(32, Math.min(configuredMb, 2048)) : 256) * 1024 * 1024;
const MAX_FILES = Number.isFinite(configuredFiles) ? Math.max(1000, Math.min(configuredFiles, 200000)) : 30000;
const ALLOWED_ENV_TEMPLATE = /(^|\/)\.env\.(?:example|sample|template)$/i;
const FORBIDDEN = /(^|\/)(?:\.env(?:\..*)?|\.git|node_modules|\.ssh|\.builder-sandboxes)(?:\/|$)/i;
const IGNORED_SYNTAX_PREFIX = /^public\/vendor\//i;
const INTERNAL_BUILDER_ARTIFACT_RE = /(?:^|\/)(?:\.builder-template\.json|\.snapshot-files\.json|\.builder-checkpoint[^/]*|\.preview-qa-tmp\.sqlite.*|tmp(?:\/|$)|\.tmp(?:\/|$))|(?:\.(?:db|sqlite)-(?:shm|wal|journal))$/i;

export function isInternalBuilderArtifact(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return true;
  return INTERNAL_BUILDER_ARTIFACT_RE.test(normalized);
}

export function filterReportedFilesChanged(files = []) {
  if (!Array.isArray(files)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of files) {
    const rel = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!rel || seen.has(rel) || isInternalBuilderArtifact(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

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

async function partitionStagedSyntax(filesMap) {
  const validFiles = new Map();
  const invalidFiles = [];
  const parityInputs = [];
  for (const [rel, item] of filesMap) {
    const isJs = /\.(?:m?js|cjs)$/i.test(rel) && !IGNORED_SYNTAX_PREFIX.test(rel);
    const isHtml = /\.html?$/i.test(rel) && !IGNORED_SYNTAX_PREFIX.test(rel);
    if (!isJs && !isHtml) {
      validFiles.set(rel, item);
      continue;
    }
    const text = await fs.readFile(item.abs, 'utf8').catch(() => null);
    if (text != null && ((isHtml && (/^index\.html?$/i.test(rel) || /^public\//i.test(rel))) || (isJs && /^public\//i.test(rel)))) {
      parityInputs.push({ path: rel, content: text });
    }
    if (isJs) {
      const err = text == null ? null : jsSyntaxError(text, rel);
      if (err) invalidFiles.push({ file: rel, ...err });
      else validFiles.set(rel, item);
    } else {
      validFiles.set(rel, item);
    }
  }
  const parity = checkHtmlJsIdParity(parityInputs);
  if (!parity.ok && parity.missingByFile?.length) {
    const offendingFiles = new Set(parity.missingByFile.map((m) => m.file));
    for (const f of offendingFiles) {
      if (validFiles.has(f)) {
        validFiles.delete(f);
        invalidFiles.push({ file: f, message: parity.message, kind: 'dom-id-mismatch' });
      }
    }
  }
  return { validFiles, invalidFiles, allJsValid: invalidFiles.length === 0, domIdParity: parity };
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

function isFreshPausedResult(result, before) {
  if (before.size !== 0 || !result || typeof result !== 'object') return false;
  const status = String(result.status || result.outcome || '').toLowerCase();
  const planStatus = String(result.workPlan?.status || '').toLowerCase();
  return status === 'paused' || planStatus === 'paused';
}

function isFreshPartialPreservable(result, before) {
  if (before.size !== 0 || !result || typeof result !== 'object') return false;
  const code = String(result.code || '').toUpperCase();
  const status = String(result.status || result.outcome || '').toLowerCase();
  if (code === 'PRODUCT_QUALITY_GATE_FAILED' || code === 'TEMPLATE_CREATE_FAILED' || code === 'NO_PROGRESS' || code === 'INCOMPLETE_BUILD') return true;
  if (result.partialPreserved === true || result.partialCheckpoint === true) return true;
  return status === 'incomplete' || status === 'partial';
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

/**
 * Soft concurrent-change check (v1.51.10).
 * Instead of hard-failing the whole promotion when ANY product file changed outside
 * this task (common with parallel preview/repair), return which staged files are
 * still safe to promote (unchanged on main relative to baseline).
 */
async function analyzeConcurrentChanges(sourceRoot, baseline, stagedAfter) {
  const current = await inventory(sourceRoot);
  const conflicts = [];
  const safeAfter = new Map();
  for (const [rel, item] of stagedAfter) {
    const base = baseline.get(rel);
    const cur = current.get(rel);
    // New file in staged: safe if main does not already have a different file
    if (!base) {
      if (!cur) {
        safeAfter.set(rel, item);
      } else if (cur.digest === item.digest) {
        // already identical on main — no-op
      } else {
        conflicts.push(rel);
      }
      continue;
    }
    // File existed at baseline
    if (!cur) {
      // deleted on main while we edited — conflict
      conflicts.push(rel);
      continue;
    }
    if (cur.digest !== base.digest) {
      // main diverged; only promote if staged matches main already (no-op) or we skip
      if (cur.digest === item.digest) {
        /* already applied externally */
      } else {
        conflicts.push(rel);
      }
      continue;
    }
    // main still at baseline — safe to write staged version
    if (item.digest !== base.digest) safeAfter.set(rel, item);
  }
  // Deletions: only if main still at baseline
  const safeDeletes = [];
  for (const rel of baseline.keys()) {
    if (stagedAfter.has(rel)) continue;
    const cur = current.get(rel);
    const base = baseline.get(rel);
    if (cur && base && cur.digest === base.digest) safeDeletes.push(rel);
    else if (cur && base && cur.digest !== base.digest) conflicts.push(rel);
  }
  return { conflicts, safeAfter, safeDeletes, current };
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

const projectSandboxLocks = new Map();

async function withProjectSandboxLock(lockKey, fn) {
  const prev = projectSandboxLocks.get(lockKey) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  projectSandboxLocks.set(lockKey, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (projectSandboxLocks.get(lockKey) === tail) {
      projectSandboxLocks.delete(lockKey);
    }
  }
}

/** A transactional, per-job source workspace. This is filesystem isolation, not an OS/container security boundary. */
export async function runInTaskSandbox({ projectRoot, sourceRoot, jobId, run, log = null } = {}) {
  if (!projectRoot || !sourceRoot || typeof run !== 'function') throw new Error('Task sandbox requires projectRoot, sourceRoot and run().');
  return withProjectSandboxLock(path.resolve(String(projectRoot)), async () => runInTaskSandboxUnlocked({ projectRoot, sourceRoot, jobId, run, log }));
}

async function runInTaskSandboxUnlocked({ projectRoot, sourceRoot, jobId, run, log = null } = {}) {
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
    let result;
    let caught = null;
    try {
      result = await run({ sourcePath: stagedRoot, sandboxRoot });
    } catch (err) {
      caught = err;
    }

    const computeStagedDiffs = (afterMap) => {
      const diffs = [];
      for (const [rel, item] of afterMap) {
        const old = before.get(rel);
        if (!old || old.digest !== item.digest) diffs.push(rel);
      }
      return diffs;
    };

    if (caught) {
      const after = await inventory(stagedRoot).catch(() => new Map());
      if (before.size === 0 && after.size > 0) {
        const { validFiles, allJsValid } = await partitionStagedSyntax(after);
        if (allJsValid && validFiles.size > 0) {
          await promoteChanges(sourceRoot, stagedRoot, before, validFiles).catch(() => {});
          promoted = true;
          if (caught && typeof caught === 'object') {
            caught.partialCheckpoint = true;
            caught.preservedFiles = [...validFiles.keys()].slice(0, 40);
          }
          log?.info?.('[task-sandbox] preserved valid partial files after throw', { jobId: token, files: validFiles.size });
        } else {
          const draftDir = path.join(projectRoot, 'metadata', 'drafts', token);
          await copyInventory(stagedRoot, draftDir, after).catch(() => {});
          if (caught && typeof caught === 'object') {
            caught.draftDir = draftDir;
            caught.preservedFiles = [...after.keys()].slice(0, 40);
          }
          log?.warn?.('[task-sandbox] saved invalid-syntax draft after throw', { jobId: token, draftDir });
        }
      } else if (before.size > 0 && after.size > 0) {
        const diffs = computeStagedDiffs(after);
        if (diffs.length > 0) {
          const draftDir = path.join(projectRoot, 'metadata', 'drafts', token);
          await copyInventory(stagedRoot, draftDir, after).catch(() => {});
          if (caught && typeof caught === 'object') {
            caught.draftDir = draftDir;
            caught.preservedFiles = diffs.slice(0, 40);
          }
          log?.warn?.('[task-sandbox] saved non-empty workspace draft after throw (source untouched)', { jobId: token, draftDir, changed: diffs.length });
        }
      }
      throw caught;
    }

    if (shouldPromote(result)) {
      const after = await inventory(stagedRoot);
      const { invalidFiles } = await partitionStagedSyntax(after);
      if (invalidFiles.length > 0 && before.size === 0) {
        const draftDir = path.join(projectRoot, 'metadata', 'drafts', token);
        await copyInventory(stagedRoot, draftDir, after).catch(() => {});
        log?.warn?.('[task-sandbox] syntax errors in fresh staged files; saved draft', { jobId: token, invalidFiles });
        return { ...result, workspaceSandbox: { mode: 'transactional-copy', promoted: false, reason: 'syntax_invalid_draft_saved', draftDir, invalidFiles } };
      }
      // Prefer soft concurrent merge: promote files that did not diverge on main.
      let promotion;
      try {
        await assertNoConcurrentChanges(sourceRoot, before);
        promotion = await promoteChanges(sourceRoot, stagedRoot, before, after);
      } catch (conflictErr) {
        if (!/TASK_SANDBOX_CONFLICT/i.test(String(conflictErr?.message || ''))) throw conflictErr;
        const analysis = await analyzeConcurrentChanges(sourceRoot, before, after);
        if (analysis.safeAfter.size === 0 && analysis.safeDeletes.length === 0) {
          log?.warn?.('[task-sandbox] concurrent conflict; nothing safe to promote', {
            jobId: token,
            conflicts: analysis.conflicts.slice(0, 12),
          });
          throw conflictErr;
        }
        // Build a reduced "after" map = baseline + only safe staged files
        const reducedAfter = new Map(before);
        for (const [rel, item] of analysis.safeAfter) reducedAfter.set(rel, item);
        for (const rel of analysis.safeDeletes) reducedAfter.delete(rel);
        promotion = await promoteChanges(sourceRoot, stagedRoot, before, reducedAfter);
        log?.info?.('[task-sandbox] partial promote after concurrent edits', {
          jobId: token,
          promoted: promotion.changed.length,
          skippedConflicts: analysis.conflicts.slice(0, 12),
        });
        promoted = true;
        const reportedChanged = filterReportedFilesChanged(promotion.changed);
        const reportedDeleted = filterReportedFilesChanged(promotion.deleted);
        return {
          ...result,
          workspaceSandbox: {
            mode: 'transactional-copy',
            promoted: true,
            partialPromote: true,
            changedFiles: reportedChanged,
            deletedFiles: reportedDeleted,
            skippedConflicts: analysis.conflicts.slice(0, 20),
          },
        };
      }
      promoted = true;
      const reportedChanged = filterReportedFilesChanged(promotion.changed);
      const reportedDeleted = filterReportedFilesChanged(promotion.deleted);
      log?.info?.('[task-sandbox] changes promoted', { jobId: token, changed: reportedChanged.length, deleted: reportedDeleted.length });
      return { ...result, workspaceSandbox: { mode: 'transactional-copy', promoted: true, changedFiles: reportedChanged, deletedFiles: reportedDeleted } };
    }

    if (isFreshPausedResult(result, before) || isFreshPartialPreservable(result, before)) {
      const after = await inventory(stagedRoot).catch(() => new Map());
      if (after.size > 0) {
        const { allJsValid, invalidFiles } = await partitionStagedSyntax(after);
        if (allJsValid) {
          await assertNoConcurrentChanges(sourceRoot, before);
          const promotion = await promoteChanges(sourceRoot, stagedRoot, before, after);
          promoted = true;
          const reportedChanged = filterReportedFilesChanged(promotion.changed);
          const reportedDeleted = filterReportedFilesChanged(promotion.deleted);
          const partialPreserved = isFreshPartialPreservable(result, before);
          log?.info?.('[task-sandbox] fresh baseline/partial files promoted', { jobId: token, changed: reportedChanged.length, partialPreserved });
          return {
            ...result,
            workspaceSandbox: {
              mode: 'transactional-copy',
              promoted: true,
              partialCheckpoint: true,
              ...(partialPreserved ? { partialPreserved: true, reason: result?.code || 'fresh_baseline_preserved' } : {}),
              changedFiles: reportedChanged,
              deletedFiles: reportedDeleted,
            },
          };
        }
        const draftDir = path.join(projectRoot, 'metadata', 'drafts', token);
        await copyInventory(stagedRoot, draftDir, after).catch(() => {});
        log?.warn?.('[task-sandbox] fresh paused/partial build has syntax errors; saved draft', { jobId: token, draftDir, invalidFiles });
        return { ...result, workspaceSandbox: { mode: 'transactional-copy', promoted: false, reason: 'syntax_invalid_draft_saved', draftDir, invalidFiles } };
      }
    }

    // v1.51.12 SALVAGE: even when verification failed, keep syntax-valid staged edits
    // so ordinary users do not lose AI work (theme toggles, partial repairs, etc.).
    const afterDiscard = await inventory(stagedRoot).catch(() => new Map());
    const stagedDiffs = afterDiscard.size > 0 ? computeStagedDiffs(afterDiscard) : [];
    const rolledBack = result?.rolledBack === true || String(result?.status || '').toLowerCase() === 'rolled_back';
    if (!rolledBack && stagedDiffs.length > 0) {
      const { validFiles, allJsValid, invalidFiles } = await partitionStagedSyntax(afterDiscard);
      if (validFiles.size > 0) {
        try {
          let promotion;
          try {
            await assertNoConcurrentChanges(sourceRoot, before);
            promotion = await promoteChanges(sourceRoot, stagedRoot, before, validFiles);
          } catch (conflictErr) {
            if (!/TASK_SANDBOX_CONFLICT/i.test(String(conflictErr?.message || ''))) throw conflictErr;
            const analysis = await analyzeConcurrentChanges(sourceRoot, before, validFiles);
            if (analysis.safeAfter.size === 0 && analysis.safeDeletes.length === 0) throw conflictErr;
            const reducedAfter = new Map(before);
            for (const [rel, item] of analysis.safeAfter) reducedAfter.set(rel, item);
            for (const rel of analysis.safeDeletes) reducedAfter.delete(rel);
            promotion = await promoteChanges(sourceRoot, stagedRoot, before, reducedAfter);
            log?.info?.('[task-sandbox] salvage partial promote after conflict', {
              jobId: token,
              promoted: promotion.changed.length,
              skipped: analysis.conflicts.slice(0, 8),
            });
          }
          promoted = true;
          const reportedChanged = filterReportedFilesChanged(promotion.changed);
          const reportedDeleted = filterReportedFilesChanged(promotion.deleted);
          log?.info?.('[task-sandbox] salvage-promoted valid files despite task failure', {
            jobId: token,
            changed: reportedChanged.length,
            invalidLeft: (invalidFiles || []).length,
            status: result?.status,
          });
          return {
            ...result,
            workspaceSandbox: {
              mode: 'transactional-copy',
              promoted: true,
              salvagePromote: true,
              partialCheckpoint: true,
              changedFiles: reportedChanged,
              deletedFiles: reportedDeleted,
              reason: 'salvage_on_failed_verification',
              ...(invalidFiles?.length ? { invalidFiles } : {}),
            },
          };
        } catch (salvageErr) {
          log?.warn?.('[task-sandbox] salvage promote failed', { jobId: token, error: salvageErr?.message });
        }
      }
    }
    let preservedDraftDir = null;
    if (stagedDiffs.length > 0) {
      preservedDraftDir = path.join(projectRoot, 'metadata', 'drafts', token);
      await copyInventory(stagedRoot, preservedDraftDir, afterDiscard).catch(() => { preservedDraftDir = null; });
    }
    log?.warn?.('[task-sandbox] changes discarded from source (draft preserved if modified)', { jobId: token, status: result?.status || 'unknown', draftDir: preservedDraftDir });
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    return {
      ...result,
      workspaceSandbox: {
        mode: 'transactional-copy',
        promoted: false,
        reason: 'task_not_successful',
        ...(preservedDraftDir ? { draftDir: preservedDraftDir, preservedFiles: stagedDiffs.slice(0, 40) } : {}),
      },
    };
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
    // Remove the parent when empty; leave no task workspaces behind after settlement.
    await fs.rmdir(path.dirname(sandboxRoot)).catch(() => {});
    if (!promoted) log?.info?.('[task-sandbox] isolated workspace settled without source promotion', { jobId: token });
  }
}

/**
 * Remove leftover .builder-sandboxes/<jobId> folders left behind by crashes/restarts.
 * Never touches project source/ or metadata/.
 */
export async function pruneOrphanSandboxes(projectsDir, { maxAgeMs = 0, log = null } = {}) {
  if (!projectsDir) return { removed: 0 };
  let removed = 0;
  const now = Date.now();
  let slugs = [];
  try { slugs = await fs.readdir(projectsDir); } catch { return { removed: 0 }; }
  for (const slug of slugs) {
    const sbParent = path.join(projectsDir, slug, '.builder-sandboxes');
    let entries = [];
    try { entries = await fs.readdir(sbParent, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const target = path.join(sbParent, entry.name);
      try {
        if (maxAgeMs > 0) {
          const st = await fs.stat(target);
          if (now - st.mtimeMs < maxAgeMs) continue;
        }
        await fs.rm(target, { recursive: true, force: true });
        removed += 1;
      } catch { /* ignore individual entry */ }
    }
    await fs.rmdir(sbParent).catch(() => {});
  }
  if (removed > 0) log?.info?.('[task-sandbox] pruned orphan sandbox directories on startup', { removed });
  return { removed };
}
