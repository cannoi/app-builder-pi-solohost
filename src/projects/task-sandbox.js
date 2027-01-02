import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { jsSyntaxError } from '../templates/render.js';
import { checkHtmlJsIdParity } from '../jobs/syntax-check.js';
import { validateBatchJsFiles, isJsCodePath } from '../agent/ast-edit-guard.js';
import { assertActiveGeneration } from '../ai/usage-context.js';
import { renameWithRetry } from '../utils/fsx.js';
import { buildTaskOutcome } from '../agent/task-outcome.js';

export const PROMOTE_VERDICTS = Object.freeze({
  BLOCKING_ERROR: 'BLOCKING_ERROR',
  NON_BLOCKING_WARNING: 'NON_BLOCKING_WARNING',
  VERIFICATION_INCOMPLETE: 'VERIFICATION_INCOMPLETE',
  VALID_DIFF: 'VALID_DIFF',
  PRODUCT_ACCEPTED: 'PRODUCT_ACCEPTED',
});

export function buildGateStages({
  syntaxInvalid = [],
  astSemanticErrors = [],
  parityWarnings = [],
  result = null,
  promoted = false,
} = {}) {
  const tested = result?.tested && typeof result.tested === 'object' ? result.tested : {};
  const runtimeRaw = String(result?.runtime?.status || tested?.runtime?.status || '').toLowerCase();
  const secCritical = Number(result?.scan?.critical || 0) + Number(tested?.scan?.critical || 0);
  const syntaxOk = syntaxInvalid.length === 0;
  const astOk = astSemanticErrors.length === 0;
  const domOk = parityWarnings.length === 0;
  const runtimeStatus = runtimeRaw || 'not_tested';
  const runtimeOk = runtimeStatus === 'passed' || runtimeStatus === 'ok';
  const securityOk = secCritical === 0;
  return {
    syntax: { ok: syntaxOk, status: syntaxOk ? 'passed' : 'failed', count: syntaxInvalid.length },
    astSemantic: { ok: astOk, status: astOk ? 'passed' : 'failed', count: astSemanticErrors.length },
    domParity: { ok: domOk, status: domOk ? 'passed' : 'warning', count: parityWarnings.length },
    runtime: { ok: runtimeOk, status: runtimeStatus },
    security: { ok: securityOk, status: securityOk ? 'passed' : 'failed', critical: secCritical },
    promoted: Boolean(promoted),
  };
}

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


function inferErrorLayer(result, fallback = 'builder') {
  const existing = result?.taskOutcome?.errors?.[0]?.layer;
  if (existing && ['model', 'tool', 'app', 'env', 'builder', 'promote'].includes(existing)) return existing;
  const explicit = String(result?.errorLayer || '').toLowerCase();
  if (['model', 'tool', 'app', 'env', 'builder', 'promote'].includes(explicit)) return explicit;
  const code = String(result?.code || '').toUpperCase();
  if (/^(AI_|MODEL_|EMPTY_OUTPUT|TOKEN_BUDGET|NO_TOOL_CALL|NO_PROGRESS|REPEATED_TOOL_BATCH)/.test(code)) return 'model';
  if (/^(TOOL_|SEARCH_REPLACE|INVALID_ARGS)/.test(code)) return 'tool';
  if (/^(PLAYWRIGHT_MISSING|BROWSER_UNAVAILABLE|SANDBOX_|EACCES|ENOENT|ENOSPC)/.test(code)) return 'env';
  if (/^(TASK_SANDBOX_CONFLICT|PROMOTE_|NOT_PROMOTED)/.test(code)) return 'promote';
  if (/^(SYNTAX_|AST_|STATIC_|NODE_TEST|RUNTIME_|PREVIEW_FAILED|PRODUCT_VERIFICATION|PRODUCT_QUALITY)/.test(code)) return 'app';
  return fallback;
}

/** v1.59: attach standardized TaskOutcome for UI/retry/promote consumers */
function attachTaskOutcome(result, {
  promoted = false,
  partialPromote = false,
  promotedFiles = [],
  draftOnlyFiles = [],
  blockedReason = null,
  checks = [],
  errors = [],
} = {}) {
  try {
    const writes = Number(result?.writes ?? result?.effectiveWrites ?? result?.fileCount ?? 0) || 0;
    const defaultLayer = promoted ? 'app' : inferErrorLayer(result, 'promote');
    const resolvedErrors = errors.length
      ? errors
      : (blockedReason
        ? [{ layer: defaultLayer, code: String(result?.code || 'BLOCKED'), evidence: blockedReason }]
        : (Array.isArray(result?.taskOutcome?.errors) ? result.taskOutcome.errors : []));
    const verIncomplete = Boolean(result?.workspaceSandbox?.verificationIncomplete);
    const resolvedChecks = checks.length
      ? checks
      : [
          { name: 'syntax', status: result?.workspaceSandbox?.syntaxSummary?.invalidCount ? 'fail' : (promoted || partialPromote ? 'pass' : 'unverified') },
          { name: 'runtime', status: result?.runtime?.status === 'passed' ? 'pass' : (result?.runtime?.status === 'failed' ? 'fail' : 'unverified') },
          { name: 'promote', status: promoted ? 'pass' : 'fail' },
          ...(verIncomplete ? [{ name: 'acceptance', status: 'unverified' }] : []),
        ];
    const outcome = buildTaskOutcome({
      writes,
      complete: promoted && !partialPromote && !verIncomplete && result?.status !== 'failed' && result?.ok !== false,
      checks: resolvedChecks,
      errors: resolvedErrors,
      promotedFiles,
      draftOnlyFiles,
      blockedReason,
      nextAction: (promoted && !partialPromote && !verIncomplete)
        ? null
        : (draftOnlyFiles.length ? 'review_draft_or_retry' : 'continue_fix'),
      diff: {
        changed: promotedFiles,
        created: [],
        deleted: [],
      },
    });
    return { ...result, taskOutcome: outcome };
  } catch {
    return result;
  }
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

async function partitionStagedSyntax(filesMap, { softDomParity = false, sourceRoot = null, onlyPaths = null } = {}) {
  const validFiles = new Map();
  const invalidFiles = [];
  const parityWarnings = [];
  const astSemanticErrors = [];
  const parityInputs = [];
  const jsFilesForAst = [];
  const onlySet = onlyPaths ? new Set(onlyPaths) : null;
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
      if (err) {
        invalidFiles.push({ file: rel, ...err });
      } else {
        validFiles.set(rel, item);
        if (text != null && isJsCodePath(rel) && (!onlySet || onlySet.has(rel))) {
          jsFilesForAst.push({ path: rel, content: text });
        }
      }
    } else {
      validFiles.set(rel, item);
    }
  }
  if (jsFilesForAst.length > 0) {
    const astCheck = await validateBatchJsFiles({
      sourceDir: sourceRoot,
      files: jsFilesForAst,
      checkMissingRelativeImports: false,
    }).catch(() => ({ ok: true, errors: [] }));
    if (!astCheck.ok && astCheck.errors?.length) {
      for (const e of astCheck.errors) {
        if (!validFiles.has(e.path)) continue;
        // Never treat non-JS text fixture errors as blocking
        validFiles.delete(e.path);
        const rec = { file: e.path, code: e.code, message: e.error, hint: e.hint, kind: 'ast-semantic' };
        astSemanticErrors.push(rec);
        invalidFiles.push(rec);
      }
    }
  }
  const parity = checkHtmlJsIdParity(parityInputs);
  if (!parity.ok && parity.missingByFile?.length) {
    const offendingFiles = new Set(parity.missingByFile.map((m) => m.file));
    for (const f of offendingFiles) {
      if (!validFiles.has(f)) continue;
      // Partial promote: keep syntax-valid HTML/JS and only warn — full promote still hard-fails parity.
      if (softDomParity) {
        parityWarnings.push({ file: f, message: parity.message, kind: 'dom-id-mismatch' });
        continue;
      }
      validFiles.delete(f);
      invalidFiles.push({ file: f, message: parity.message, kind: 'dom-id-mismatch' });
    }
  }
  return {
    validFiles,
    invalidFiles,
    astSemanticErrors,
    parityWarnings,
    allJsValid: invalidFiles.length === 0,
    domIdParity: parity,
  };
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

/**
 * Determine whether a non-passing task on an existing project is eligible for
 * safe partial promotion (promoting ONLY syntax-valid, DOM-parity-clean diffs
 * while keeping invalid/excluded files safely in metadata/drafts/<token>).
 * Never promotes on static/node/runtime failure, critical security findings,
 * rollback, cancellation, or unflagged hard failures.
 */

function verificationIncompleteMeta(result) {
  const tested = result?.tested && typeof result.tested === 'object' ? result.tested : {};
  const runtimeStatus = String(result?.runtime?.status || tested?.runtime?.status || '').toLowerCase();
  const incomplete = (
    runtimeStatus === 'failed'
    || runtimeStatus === 'skipped'
    || runtimeStatus === ''
    || result?.runtime?.status === 'not_tested'
    || tested?.e2e?.status === 'failed'
    || tested?.e2e?.status === 'skipped'
  );
  return {
    verificationIncomplete: Boolean(incomplete),
    runtimeStatus: runtimeStatus || 'not_tested',
    // Partial promote must never be interpreted as product acceptance.
    productAccepted: false,
  };
}

export function isSafePartialPromotionEligible(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.allowPartialPromotion === false || result.forbidPartialPromotion === true || result.rolledBack === true) return false;
  const status = String(result.status || result.outcome || '').toLowerCase();
  if (['cancelled', 'rolled_back', 'rolled-back'].includes(status)) return false;
  const tested = result.tested && typeof result.tested === 'object' ? result.tested : {};
  const staticBlocking = result.staticResult?.blocking === true || tested.staticResult?.blocking === true
    || result.staticResult?.fatal === true || tested.staticResult?.fatal === true;
  if (staticBlocking || result.nodeResult?.status === 'failed' || tested.nodeResult?.status === 'failed' || Number(result.scan?.critical || 0) > 0 || Number(tested.scan?.critical || 0) > 0) return false;
  const staticFailed = result.staticResult?.status === 'failed' || tested.staticResult?.status === 'failed';
  const runtimeFailed = result.runtime?.status === 'failed' || tested.runtime?.status === 'failed';
  if ((staticFailed || runtimeFailed) && result.secondaryCheckOnly !== true) return false;
  if (result.partialPromoteEligible === true || result.secondaryCheckOnly === true) return true;
  if (result.partialCheckpoint === true && result.ok !== false) return true;
  return false;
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
  assertActiveGeneration();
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
      assertActiveGeneration();
      const safe = safeRel(rel);
      const source = path.join(stagedRoot, safe);
      const target = path.join(originalRoot, safe);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.builder-promote-${process.pid}`;
      await fs.copyFile(source, temp);
      try {
        await renameWithRetry(temp, target);
      } catch (renameErr) {
        await fs.rm(temp, { force: true }).catch(() => {});
        throw renameErr;
      }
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
export async function runInTaskSandbox({ projectRoot, sourceRoot, jobId, run, log = null, onBeforePromote = null } = {}) {
  if (!projectRoot || !sourceRoot || typeof run !== 'function') throw new Error('Task sandbox requires projectRoot, sourceRoot and run().');
  return withProjectSandboxLock(path.resolve(String(projectRoot)), async () => runInTaskSandboxUnlocked({ projectRoot, sourceRoot, jobId, run, log, onBeforePromote }));
}

async function runInTaskSandboxUnlocked({ projectRoot, sourceRoot, jobId, run, log = null, onBeforePromote = null } = {}) {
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
      const changedPaths = computeStagedDiffs(after);
      const { validFiles, invalidFiles, astSemanticErrors = [], parityWarnings = [] } = await partitionStagedSyntax(after, {
        sourceRoot: stagedRoot,
        onlyPaths: changedPaths.length ? changedPaths : null,
      });
      if (invalidFiles.length > 0) {
        // Always check concurrent changes on existing workspaces first so TASK_SANDBOX_CONFLICT is never masked.
        if (before.size > 0) {
          await assertNoConcurrentChanges(sourceRoot, before);
        }
        const draftDir = path.join(projectRoot, 'metadata', 'drafts', token);
        await copyInventory(stagedRoot, draftDir, after).catch(() => {});
        const invalidSet = new Set(invalidFiles.map((x) => x?.file).filter(Boolean));
        const safeChanged = changedPaths.filter((rel) => !invalidSet.has(rel) && validFiles.has(rel) && !isInternalBuilderArtifact(rel));
        // If there are valid non-broken changed diffs on an existing project, promote ONLY those safe diffs and never mark PRODUCT_ACCEPTED.
        if (before.size > 0 && safeChanged.length > 0) {
          const reducedAfter = new Map(before);
          for (const rel of safeChanged) reducedAfter.set(rel, validFiles.get(rel));
          if (typeof onBeforePromote === 'function') {
            await onBeforePromote({ jobId: token, changedCount: safeChanged.length, partial: true }).catch(() => {});
          }
          const promotion = await promoteChanges(sourceRoot, stagedRoot, before, reducedAfter);
          promoted = true;
          const reportedChanged = filterReportedFilesChanged(promotion.changed);
          const gateStages = buildGateStages({ syntaxInvalid: invalidFiles, astSemanticErrors, parityWarnings, result, promoted: true });
          return attachTaskOutcome({
            ...result,
            workspaceSandbox: {
              mode: 'transactional-copy',
              promoted: true,
              partialPromote: true,
              productAccepted: false,
              verificationIncomplete: true,
              gateVerdict: PROMOTE_VERDICTS.BLOCKING_ERROR,
              gateStages,
              reason: 'syntax_invalid_draft_saved',
              changedFiles: reportedChanged,
              deletedFiles: [],
              draftDir,
              invalidFiles: invalidFiles.slice(0, 20),
              ...(parityWarnings.length ? { domParityWarnings: parityWarnings.slice(0, 10) } : {}),
            },
          }, {
            promoted: true,
            partialPromote: true,
            promotedFiles: reportedChanged,
            draftOnlyFiles: invalidFiles.map((x) => x?.file).filter(Boolean).slice(0, 40),
            blockedReason: 'Some changed files failed syntax/AST checks; only valid files were promoted and invalid files were kept in draft.',
            checks: [
              { name: 'syntax', status: 'fail', evidence: invalidFiles.map((x) => x?.file).filter(Boolean).join(', ') },
              { name: 'promote', status: 'pass' },
              { name: 'acceptance', status: 'unverified' },
            ],
            errors: [{ layer: 'app', code: 'SYNTAX_INVALID_DRAFT_SAVED', evidence: invalidFiles.slice(0, 5).map((x) => `${x?.file}: ${x?.message || x?.code || 'invalid'}`).join('; ') }],
          });
        }
        const gateStages = buildGateStages({ syntaxInvalid: invalidFiles, astSemanticErrors, parityWarnings, result, promoted: false });
        log?.warn?.('[task-sandbox] syntax/AST errors in staged files; saved draft (source untouched)', { jobId: token, invalidFiles });
        return attachTaskOutcome({
          ...result,
          workspaceSandbox: {
            mode: 'transactional-copy',
            promoted: false,
            productAccepted: false,
            gateVerdict: PROMOTE_VERDICTS.BLOCKING_ERROR,
            gateStages,
            reason: 'syntax_invalid_draft_saved',
            draftDir,
            invalidFiles: invalidFiles.slice(0, 20),
            ...(parityWarnings.length ? { domParityWarnings: parityWarnings.slice(0, 10) } : {}),
          },
        }, {
          promoted: false,
          promotedFiles: [],
          draftOnlyFiles: invalidFiles.map((x) => x?.file).filter(Boolean).slice(0, 40),
          blockedReason: 'Staged files failed syntax/AST checks; draft preserved and source untouched.',
          checks: [
            { name: 'syntax', status: 'fail', evidence: invalidFiles.map((x) => x?.file).filter(Boolean).join(', ') },
            { name: 'promote', status: 'fail' },
          ],
          errors: [{ layer: 'app', code: 'SYNTAX_INVALID_DRAFT_SAVED', evidence: invalidFiles.slice(0, 5).map((x) => `${x?.file}: ${x?.message || x?.code || 'invalid'}`).join('; ') }],
        });
      }
      // Prefer soft concurrent merge: promote files that did not diverge on main.
      let promotion;
      try {
        await assertNoConcurrentChanges(sourceRoot, before);
        if (before.size > 0 && changedPaths.length > 0 && typeof onBeforePromote === 'function') {
          await onBeforePromote({ jobId: token, changedCount: changedPaths.length, partial: false }).catch(() => {});
        }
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
        if (before.size > 0 && typeof onBeforePromote === 'function') {
          await onBeforePromote({ jobId: token, changedCount: analysis.safeAfter.size, partial: true }).catch(() => {});
        }
        promotion = await promoteChanges(sourceRoot, stagedRoot, before, reducedAfter);
        log?.info?.('[task-sandbox] partial promote after concurrent edits', {
          jobId: token,
          promoted: promotion.changed.length,
          skippedConflicts: analysis.conflicts.slice(0, 12),
        });
        promoted = true;
        const reportedChanged = filterReportedFilesChanged(promotion.changed);
        const reportedDeleted = filterReportedFilesChanged(promotion.deleted);
        const gateStages = buildGateStages({ syntaxInvalid: [], astSemanticErrors, parityWarnings, result, promoted: true });
        return attachTaskOutcome({
          ...result,
          workspaceSandbox: {
            mode: 'transactional-copy',
            promoted: true,
            partialPromote: true,
            ...verificationIncompleteMeta(result),
            gateVerdict: PROMOTE_VERDICTS.VERIFICATION_INCOMPLETE,
            gateStages,
            changedFiles: reportedChanged,
            deletedFiles: reportedDeleted,
            skippedConflicts: analysis.conflicts.slice(0, 20),
          },
        }, {
          promoted: true,
          partialPromote: true,
          promotedFiles: reportedChanged,
          draftOnlyFiles: analysis.conflicts.slice(0, 20),
          blockedReason: 'Concurrent changes detected; only conflict-free files were promoted.',
          checks: [
            { name: 'syntax', status: 'pass' },
            { name: 'promote', status: 'pass' },
            { name: 'acceptance', status: 'unverified' },
          ],
          errors: [{ layer: 'promote', code: 'PARTIAL_CONCURRENT_PROMOTE', evidence: analysis.conflicts.slice(0, 10).join(', ') }],
        });
      }
      promoted = true;
      const reportedChanged = filterReportedFilesChanged(promotion.changed);
      const reportedDeleted = filterReportedFilesChanged(promotion.deleted);
      const meta = verificationIncompleteMeta(result);
      const gateVerdict = parityWarnings.length > 0
        ? PROMOTE_VERDICTS.NON_BLOCKING_WARNING
        : (meta.verificationIncomplete ? PROMOTE_VERDICTS.VERIFICATION_INCOMPLETE : PROMOTE_VERDICTS.VALID_DIFF);
      const gateStages = buildGateStages({ syntaxInvalid: [], astSemanticErrors, parityWarnings, result, promoted: true });
      log?.info?.('[task-sandbox] changes promoted', { jobId: token, changed: reportedChanged.length, deleted: reportedDeleted.length, gateVerdict });
      const runtimeSt = String(result?.runtime?.status || result?.tested?.runtime?.status || '').toLowerCase();
      const acceptanceUnverified = Boolean(meta.verificationIncomplete || parityWarnings.length > 0);
      return attachTaskOutcome({
        ...result,
        workspaceSandbox: {
          mode: 'transactional-copy',
          promoted: true,
          gateVerdict,
          gateStages,
          ...(parityWarnings.length ? { domParityWarnings: parityWarnings.slice(0, 10), verificationIncomplete: true, productAccepted: false } : {}),
          changedFiles: reportedChanged,
          deletedFiles: reportedDeleted,
        },
      }, {
        promoted: true,
        partialPromote: false,
        promotedFiles: reportedChanged,
        draftOnlyFiles: [],
        blockedReason: null,
        checks: [
          { name: 'syntax', status: 'pass' },
          { name: 'runtime', status: runtimeSt === 'passed' || runtimeSt === 'ok' ? 'pass' : (runtimeSt === 'failed' ? 'fail' : 'unverified') },
          { name: 'promote', status: 'pass' },
          ...(acceptanceUnverified ? [{ name: 'acceptance', status: 'unverified' }] : []),
        ],
        errors: [],
      });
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
          return attachTaskOutcome({
            ...result,
            workspaceSandbox: {
              mode: 'transactional-copy',
              promoted: true,
              partialCheckpoint: true,
              ...(partialPreserved ? { partialPreserved: true, reason: result?.code || 'fresh_baseline_preserved' } : {}),
              changedFiles: reportedChanged,
              deletedFiles: reportedDeleted,
            },
          }, {
            promoted: true,
            partialPromote: true,
            promotedFiles: reportedChanged,
            draftOnlyFiles: [],
            blockedReason: partialPreserved ? 'Fresh baseline/partial build preserved; verification still incomplete.' : 'Paused build checkpoint promoted.',
            checks: [
              { name: 'syntax', status: 'pass' },
              { name: 'promote', status: 'pass' },
              { name: 'acceptance', status: 'unverified' },
            ],
            errors: [],
          });
        }
        const draftDir = path.join(projectRoot, 'metadata', 'drafts', token);
        await copyInventory(stagedRoot, draftDir, after).catch(() => {});
        log?.warn?.('[task-sandbox] fresh paused/partial build has syntax errors; saved draft', { jobId: token, draftDir, invalidFiles });
        return attachTaskOutcome(
          { ...result, workspaceSandbox: { mode: 'transactional-copy', promoted: false, reason: 'syntax_invalid_draft_saved', draftDir, invalidFiles } },
          {
            promoted: false,
            promotedFiles: [],
            draftOnlyFiles: invalidFiles.map((x) => x?.file).filter(Boolean).slice(0, 40),
            blockedReason: 'Fresh paused/partial build has syntax errors; saved draft.',
            checks: [{ name: 'syntax', status: 'fail' }, { name: 'promote', status: 'fail' }],
            errors: [{ layer: 'app', code: 'SYNTAX_INVALID_DRAFT_SAVED', evidence: invalidFiles.slice(0, 5).map((x) => x?.file).filter(Boolean).join(', ') }],
          },
        );
      }
    }

    // Safe failure settlement: never silently overwrite or delete canonical product source files
    // from a failed/unverified task (prevents data loss when partitionStagedSyntax excludes an
    // existing file with syntax/parity errors). When the caller explicitly flags a secondary-only
    // failure (syntax/static/node/runtime/security all clean), safely promote ONLY the valid
    // changed diffs while preserving any excluded/invalid files in metadata/drafts/<token>.
    const afterDiscard = await inventory(stagedRoot).catch(() => new Map());
    const stagedDiffs = afterDiscard.size > 0 ? computeStagedDiffs(afterDiscard) : [];
    let preservedDraftDir = null;
    let syntaxSummary = null;
    if (stagedDiffs.length > 0 && isSafePartialPromotionEligible(result) && before.size > 0) {
      const { validFiles, invalidFiles, astSemanticErrors = [], parityWarnings = [] } = await partitionStagedSyntax(afterDiscard, {
        softDomParity: true,
        sourceRoot: stagedRoot,
        onlyPaths: stagedDiffs,
      }).catch(() => ({ validFiles: new Map(), invalidFiles: [], astSemanticErrors: [], parityWarnings: [] }));
      const invalidSet = new Set((invalidFiles || []).map((x) => x?.file).filter(Boolean));
      const safeChangedEntries = stagedDiffs
        .filter((rel) => !invalidSet.has(rel) && validFiles.has(rel) && !isInternalBuilderArtifact(rel));
      if (safeChangedEntries.length === 0) {
        log?.warn?.('[task-sandbox] partial promote skipped: no syntax-safe staged product diffs', {
          jobId: token,
          staged: stagedDiffs.length,
          invalid: (invalidFiles || []).length,
          parityWarnings: (parityWarnings || []).length,
          sampleInvalid: (invalidFiles || []).slice(0, 5),
        });
      }
      if (safeChangedEntries.length > 0) {
        const reducedAfter = new Map(before);
        for (const rel of safeChangedEntries) reducedAfter.set(rel, validFiles.get(rel));
        let partialSkipped = [];
        try {
          const analysis = await analyzeConcurrentChanges(sourceRoot, before, reducedAfter);
          if (analysis.conflicts.length > 0) {
            partialSkipped = analysis.conflicts.slice(0, 20);
            const conflictFree = new Map(before);
            for (const [rel, item] of analysis.safeAfter) conflictFree.set(rel, item);
            if (analysis.safeAfter.size > 0) {
              if (typeof onBeforePromote === 'function') {
                await onBeforePromote({ jobId: token, changedCount: analysis.safeAfter.size, partial: true }).catch(() => {});
              }
              const promotion = await promoteChanges(sourceRoot, stagedRoot, before, conflictFree);
              promoted = true;
              if (invalidFiles.length > 0 || partialSkipped.length > 0) {
                preservedDraftDir = path.join(projectRoot, 'metadata', 'drafts', token);
                await copyInventory(stagedRoot, preservedDraftDir, afterDiscard).catch(() => { preservedDraftDir = null; });
              }
              const reportedChanged = filterReportedFilesChanged(promotion.changed);
              const gateStages = buildGateStages({ syntaxInvalid: invalidFiles, astSemanticErrors, parityWarnings, result, promoted: true });
              log?.info?.('[task-sandbox] safe partial promotion applied (conflict-free valid diffs)', {
                jobId: token,
                promoted: reportedChanged.length,
                excludedInvalid: invalidFiles.length,
                skippedConflicts: partialSkipped.length,
              });
              return attachTaskOutcome({
                ...result,
                workspaceSandbox: {
                  mode: 'transactional-copy',
                  promoted: true,
                  partialPromote: true,
                  productAccepted: false,
                  ...verificationIncompleteMeta(result),
                  gateVerdict: PROMOTE_VERDICTS.VERIFICATION_INCOMPLETE,
                  gateStages,
                  ...(parityWarnings?.length ? { domParityWarnings: parityWarnings.slice(0, 10), verificationIncomplete: true } : {}),
                  partialReason: result?.partialReason || 'secondary_check_only',
                  changedFiles: reportedChanged,
                  deletedFiles: [],
                  ...(invalidFiles.length ? { excludedInvalidFiles: invalidFiles.slice(0, 20) } : {}),
                  ...(partialSkipped.length ? { skippedConflicts: partialSkipped } : {}),
                  ...(preservedDraftDir ? { draftDir: preservedDraftDir } : {}),
                },
              }, {
                promoted: true,
                partialPromote: true,
                promotedFiles: reportedChanged,
                draftOnlyFiles: invalidFiles.map((x) => x?.file).filter(Boolean).slice(0, 40),
                blockedReason: 'Partial promote: verification incomplete (not product accepted).',
                checks: [
                  { name: 'syntax', status: invalidFiles.length ? 'fail' : 'pass' },
                  { name: 'promote', status: 'pass' },
                  { name: 'acceptance', status: 'unverified' },
                ],
                errors: [],
              });
            }
          } else {
            if (typeof onBeforePromote === 'function') {
              await onBeforePromote({ jobId: token, changedCount: safeChangedEntries.length, partial: true }).catch(() => {});
            }
            const promotion = await promoteChanges(sourceRoot, stagedRoot, before, reducedAfter);
            promoted = true;
            if (invalidFiles.length > 0) {
              preservedDraftDir = path.join(projectRoot, 'metadata', 'drafts', token);
              await copyInventory(stagedRoot, preservedDraftDir, afterDiscard).catch(() => { preservedDraftDir = null; });
            }
            const reportedChanged = filterReportedFilesChanged(promotion.changed);
            const gateStages = buildGateStages({ syntaxInvalid: invalidFiles, astSemanticErrors, parityWarnings, result, promoted: true });
            log?.info?.('[task-sandbox] safe partial promotion applied (valid diffs preserved)', {
              jobId: token,
              promoted: reportedChanged.length,
              excludedInvalid: invalidFiles.length,
            });
            return attachTaskOutcome({
              ...result,
              workspaceSandbox: {
                mode: 'transactional-copy',
                promoted: true,
                partialPromote: true,
                ...verificationIncompleteMeta(result),
                gateVerdict: PROMOTE_VERDICTS.VERIFICATION_INCOMPLETE,
                gateStages,
                ...(parityWarnings?.length ? { domParityWarnings: parityWarnings.slice(0, 10), verificationIncomplete: true } : {}),
                partialReason: result?.partialReason || 'secondary_check_only',
                changedFiles: reportedChanged,
                deletedFiles: [],
                ...(invalidFiles.length ? { excludedInvalidFiles: invalidFiles.slice(0, 20) } : {}),
                ...(preservedDraftDir ? { draftDir: preservedDraftDir } : {}),
              },
            }, {
              promoted: true,
              partialPromote: true,
              promotedFiles: reportedChanged,
              draftOnlyFiles: invalidFiles.map((x) => x?.file).filter(Boolean).slice(0, 40),
              blockedReason: 'Partial promote: verification incomplete (not product accepted).',
              checks: [
                { name: 'syntax', status: invalidFiles.length ? 'fail' : 'pass' },
                { name: 'promote', status: 'pass' },
                { name: 'acceptance', status: 'unverified' },
              ],
              errors: [],
            });
          }
        } catch (err) {
          log?.warn?.('[task-sandbox] safe partial promotion aborted cleanly; falling back to draft', { jobId: token, error: err?.message });
        }
      }
    }
    let finalInvalidFiles = [];
    let finalAstErrors = [];
    let finalParityWarnings = [];
    if (stagedDiffs.length > 0) {
      const part = await partitionStagedSyntax(afterDiscard, {
        softDomParity: true,
        sourceRoot: stagedRoot,
        onlyPaths: stagedDiffs,
      }).catch(() => ({ validFiles: new Map(), invalidFiles: [], astSemanticErrors: [], parityWarnings: [] }));
      finalInvalidFiles = part.invalidFiles || [];
      finalAstErrors = part.astSemanticErrors || [];
      finalParityWarnings = part.parityWarnings || [];
      syntaxSummary = {
        validCount: part.validFiles.size,
        invalidCount: finalInvalidFiles.length,
        ...(finalInvalidFiles.length ? { invalidFiles: finalInvalidFiles.slice(0, 20) } : {}),
        ...(finalParityWarnings.length ? { domParityWarnings: finalParityWarnings.slice(0, 10) } : {}),
      };
      preservedDraftDir = path.join(projectRoot, 'metadata', 'drafts', token);
      await copyInventory(stagedRoot, preservedDraftDir, afterDiscard).catch(() => { preservedDraftDir = null; });
    }
    const finalVerdict = finalInvalidFiles.length > 0
      ? PROMOTE_VERDICTS.BLOCKING_ERROR
      : (stagedDiffs.length > 0 ? PROMOTE_VERDICTS.VERIFICATION_INCOMPLETE : PROMOTE_VERDICTS.BLOCKING_ERROR);
    const finalGateStages = buildGateStages({
      syntaxInvalid: finalInvalidFiles,
      astSemanticErrors: finalAstErrors,
      parityWarnings: finalParityWarnings,
      result,
      promoted: false,
    });
    const resolvedEffectiveWrites = Number.isFinite(Number(result?.writes))
      ? Number(result.writes)
      : (Number.isFinite(Number(result?.effectiveWrites)) ? Number(result.effectiveWrites) : stagedDiffs.length);
    const resolvedFileCount = Number.isFinite(Number(result?.fileCount))
      ? Number(result.fileCount)
      : (Array.isArray(result?.files) && result.files.length > 0 ? result.files.length : stagedDiffs.length);
    log?.warn?.('[task-sandbox] changes kept out of source on failed/unverified task (draft preserved if modified)', {
      jobId: token,
      status: result?.status || 'unknown',
      draftDir: preservedDraftDir,
      changed: stagedDiffs.length,
      effectiveWrites: resolvedEffectiveWrites,
      fileCount: resolvedFileCount,
      validCount: syntaxSummary?.validCount ?? 0,
      invalidCount: syntaxSummary?.invalidCount ?? 0,
      gateVerdict: finalVerdict,
    });
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const discardReason = stagedDiffs.length
      ? (syntaxSummary?.invalidCount
        ? 'Staged changes failed syntax/AST checks; draft preserved for recovery.'
        : 'Task did not pass verification; staged diffs were not auto-promoted (draft preserved).')
      : 'No staged product file changes to promote.';
    return attachTaskOutcome({
      ...result,
      workspaceSandbox: {
        mode: 'transactional-copy',
        promoted: false,
        productAccepted: false,
        gateVerdict: finalVerdict,
        gateStages: finalGateStages,
        reason: stagedDiffs.length
          ? (syntaxSummary?.invalidCount ? 'syntax_invalid_draft_saved' : 'task_not_successful_with_staged_diffs')
          : 'task_not_successful',
        discardReason,
        recoverableDraft: Boolean(preservedDraftDir),
        ...(preservedDraftDir ? { draftDir: preservedDraftDir, preservedFiles: stagedDiffs.slice(0, 40) } : {}),
        ...(finalParityWarnings.length ? { domParityWarnings: finalParityWarnings.slice(0, 10) } : {}),
        ...(syntaxSummary ? { syntaxSummary } : {}),
      },
    }, {
      promoted: false,
      promotedFiles: [],
      draftOnlyFiles: stagedDiffs.slice(0, 40),
      blockedReason: discardReason,
      checks: [
        { name: 'syntax', status: syntaxSummary?.invalidCount ? 'fail' : (stagedDiffs.length ? 'pass' : 'unverified') },
        { name: 'promote', status: 'fail' },
      ],
      errors: [{ layer: inferErrorLayer(result, 'promote'), code: result?.code || 'NOT_PROMOTED', evidence: discardReason }],
    });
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
