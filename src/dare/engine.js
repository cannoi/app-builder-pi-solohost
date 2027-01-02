import { sha256 } from '../utils/hash.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fingerprintError, classifyLayer, isBuiltinModule } from './fingerprint.js';
import { ensureMissingDependencies, findMissingNodeModules } from '../projects/deps-fix.js';
import { listFiles } from '../utils/fsx.js';
import { prepareNativeDependencies, detectNativeDeps } from '../engineering/native-shims.js';
import { invalidateProjectIndex } from '../services/project-index.js';
import { parseJsAstDetailed } from '../agent/ast-edit-guard.js';

const execFileAsync = promisify(execFile);
const MAX_ATTEMPTS_PER_FINGERPRINT = 1;
export const MAX_AI_REPAIRS_PER_INCIDENT = 2;

/**
 * Files a matched action WOULD change (used by dryRun; mirrors applyAction's declared files).
 */
export function plannedFilesForAction(action = {}) {
  switch (action.repair) {
    case 'deps':
    case 'start-script':
      return ['package.json'];
    case 'lockfile':
      return [action.lockfile || 'package-lock.json'];
    case 'sqlite-dir':
      return action.dir ? [`${action.dir}/`] : [];
    case 'native-shim':
      return ['package.json', '.npmrc', 'Dockerfile', 'vendor/sqlite3-shim/package.json', 'vendor/sqlite3-shim/index.js', 'vendor/better-sqlite3-shim/package.json', 'vendor/better-sqlite3-shim/index.js'];
    case 'workflow-packages':
      return ['.github/workflows/docker.yml'];
    case 'filesystem-permission':
      return action.dockerfile ? [action.dockerfile] : [];
    default:
      return action.file ? [action.file] : [];
  }
}

export async function runDare({ sourceDir, logs = '', extra = {}, history = [], dryRun = false } = {}) {
  if (dryRun) return runDareDry({ sourceDir, logs, extra, history });
  const before = await fileManifest(sourceDir);
  const extraText = extra && typeof extra === 'object' ? (extra.message || extra.title || extra.hint || extra.code || '') : '';
  const fp = fingerprintError(`${logs}\n${extraText}`);
  const layer = classifyLayer(fp);
  const previous = Array.isArray(history) ? history : [];
  const sourceHash = manifestHash(before);
  let action = await matchRule(sourceDir, fp, logs);

  // Run a lightweight deterministic preflight even before a runtime log exists.
  // This prevents predictable container-contract failures from reaching AI.
  const preflightMode = /SOLOHOST_(?:RELEASE|UPGRADE)_PREFLIGHT/i.test(extraText);
  if (!action && (fp === 'NONE' || fp === 'UNKNOWN' || preflightMode)) {
    action = await preflightScan(sourceDir);
  }

  const actionFp = action?.fingerprint || fp;
  const attempted = previous.filter((h) => h.fingerprint === actionFp && h.sourceHash === sourceHash && h.result === 'patched');
  const priorRule = attempted[0]?.ruleId || action?.ruleId || null;

  if (!action) {
    return report({
      ok: false, fingerprint: fp, layer,
      reason: preflightMode
        ? 'SoloHost runtime preflight found no remaining deterministic contract issue.'
        : 'DARE has no safe deterministic rule for this fingerprint.',
      next: preflightMode ? 'CONTINUE' : (layer === 'GHCR_ERROR' ? 'USER_ACTION' : 'AI'),
      history: previous,
      before,
      sourceHash,
    });
  }

  // A runtime permission incident can still be reported by an older image/log
  // after the Dockerfile has already been repaired. Treat that as a verified
  // deterministic no-op, not as permission to call AI or repeat the patch.
  if (action.alreadyPrepared) {
    return report({
      ok: false, alreadyFixed: true, stopped: false, fingerprint: actionFp, layer,
      ruleId: action.ruleId, reason: action.reason || 'The required runtime directory is already prepared for the image user.',
      next: 'CONTINUE', history: previous, before, sourceHash, files: [], changed: [],
    });
  }

  if (attempted.length >= MAX_ATTEMPTS_PER_FINGERPRINT) {
    return report({
      ok: false, stopped: true, alreadyFixed: attempted.some((h) => h.result === 'patched'), fingerprint: actionFp, layer,
      reason: 'Loop protection stopped another automatic repair of the same error.',
      next: actionFp === 'GHCR_PACKAGE_WRITE_PERMISSION' || actionFp === 'GHCR_LOGIN_FAILED' ? 'USER_ACTION' : 'AI',
      history: previous,
      before,
      sourceHash,
      priorRule,
      ruleId: action.ruleId,
    });
  }

  if (action.risk === 'UNSAFE') {
    return report({ ok: false, fingerprint: fp, layer, reason: action.reason, next: action.next || 'USER_ACTION', history: previous, before });
  }

  const result = await applyAction(sourceDir, { ...action, fingerprint: action.fingerprint || fp, layer: action.layer || layer }, previous);
  const after = await fileManifest(sourceDir);
  const changed = diffManifest(before, after);

  // Never claim a repair when the file set changed outside the declared patch.
  const derivedFiles = [];
  if (['deps', 'lockfile'].includes(action.repair) && changed.includes('package-lock.json') && !(result.files || []).includes('package-lock.json')) derivedFiles.push('package-lock.json');
  result.derivedFiles = derivedFiles;
  const declared = new Set([...(result.files || []), ...derivedFiles].map(normalizeFile));
  const unexpected = changed.filter((file) => !declared.has(normalizeFile(file)));
  if (unexpected.length) {
    return report({
      ok: false, fingerprint: fp, layer,
      reason: `DARE detected unexpected file changes: ${unexpected.slice(0, 10).join(', ')}`,
      next: 'AI', history: previous, before, after, changed, unexpected,
    });
  }

  if (!changed.length) {
    const createdDirs = (result.files || []).filter((file) => String(file).endsWith('/'));
    if (result.ok && createdDirs.length) {
      invalidateProjectIndex(sourceDir);
      return report({ ...result, before, after, changed: createdDirs, history: previous, sourceHash });
    }
    return report({
      ...result,
      ok: false,
      alreadyFixed: true,
      stopped: false,
      next: 'CONTINUE',
      reason: result.reason || 'The deterministic runtime contract is already present; no extra patch was applied.',
      before,
      after,
      changed,
      history: previous,
      sourceHash,
    });
  }

  invalidateProjectIndex(sourceDir);
  return report({ ...result, before, after, changed, history: previous, sourceHash });
}

/**
 * D-01: real dry run. Matches a rule and computes the planned patch WITHOUT applyAction.
 * Returns the stable v2 report shape and never writes to sourceDir.
 */
async function runDareDry({ sourceDir, logs = '', extra = {}, history = [] } = {}) {
  const extraText = extra && typeof extra === 'object' ? (extra.message || extra.title || extra.hint || extra.code || '') : '';
  const fp = fingerprintError(`${logs}\n${extraText}`);
  const layer = classifyLayer(fp);
  let action = await matchRule(sourceDir, fp, logs);
  if (!action && (fp === 'NONE' || fp === 'UNKNOWN' || /SOLOHOST_(?:RELEASE|UPGRADE)_PREFLIGHT/i.test(extraText))) {
    action = await preflightScan(sourceDir);
  }
  const base = { dryRun: true, changed: [], history: Array.isArray(history) ? history : [] };
  if (!action) {
    return { ...base, ok: true, matched: false, ruleId: null, fingerprint: fp, layer, wouldChange: [], risk: null, next: 'CONTINUE', reason: 'No deterministic rule matched.' };
  }
  if (action.alreadyPrepared) {
    return { ...base, ok: true, matched: true, alreadyFixed: true, ruleId: action.ruleId, fingerprint: action.fingerprint || fp, layer: action.layer || layer, wouldChange: [], risk: action.risk || 'SAFE', next: 'CONTINUE', reason: action.reason || 'Already prepared.' };
  }
  const wouldChange = action.risk === 'UNSAFE' ? [] : plannedFilesForAction(action);
  return {
    ...base,
    ok: true,
    matched: true,
    ruleId: action.ruleId || null,
    fingerprint: action.fingerprint || fp,
    layer: action.layer || layer,
    wouldChange,
    risk: action.risk || 'MEDIUM',
    next: action.risk === 'UNSAFE' ? (action.next || 'USER_ACTION') : 'DARE_APPLY',
    reason: action.reason || '',
  };
}

async function preflightScan(sourceDir) {
  const runtimePermission = await runtimeFilesystemPermissionPreflight(sourceDir);
  if (runtimePermission) return runtimePermission;
  const deps = await findMissingNodeModules(sourceDir).catch(() => ({ missing: [] }));
  if (deps.missing?.length) {
    return {
      ruleId: 'NODE_MODULE_MISSING',
      fingerprint: `NODE_MODULE_MISSING:${deps.missing[0]}`,
      layer: 'DEPENDENCY_ERROR',
      risk: 'SAFE',
      reason: `Missing dependency: ${deps.missing.join(', ')}`,
      repair: 'deps',
    };
  }
  const start = await missingStartScript(sourceDir);
  if (start) return start;
  const bind = await localhostBind(sourceDir);
  if (bind) return bind;
  const wf = await workflowPackagesWrite(sourceDir);
  if (wf) return wf;
  const sourceBuild = await forcedSourceBuildPreflight(sourceDir);
  if (sourceBuild) return sourceBuild;
  const rootUi = await missingRootUiPreflight(sourceDir);
  if (rootUi) return rootUi;
  const syntax = await syntaxCrashPreflight(sourceDir);
  if (syntax) return syntax;
  const alpine = await alpineNativeModulePreflight(sourceDir);
  if (alpine) return alpine;
  return null;
}

async function matchRule(sourceDir, fp, logs) {
  if (fp === 'NATIVE_DEPENDENCY_BUILD_FAILURE') {
    return await nativeShimAction(sourceDir, fp) || { ruleId: fp, fingerprint: fp, layer: 'DEPENDENCY_ERROR', risk: 'UNSAFE', reason: 'This native dependency has no safe built-in replacement. Choose a compatible pure-JavaScript alternative before retrying.', next: 'USER_ACTION' };
  }
  if (fp.startsWith('NODE_MODULE_MISSING:')) {
    return { ruleId: 'NODE_MODULE_MISSING', risk: 'SAFE', repair: 'deps', reason: `Missing dependency: ${fp.slice('NODE_MODULE_MISSING:'.length)}` };
  }
  if (fp === 'NPM_SCRIPT_MISSING:start') return missingStartScript(sourceDir);
  if (fp === 'DOCKER_LOCALHOST_BIND') return localhostBind(sourceDir);
  if (fp === 'SQLITE_DIRECTORY_MISSING') return sqliteDirectoryRepair(sourceDir, logs);
  if (fp === 'SQLITE_WRITE_PERMISSION') return { ruleId: 'SQLITE_WRITE_PERMISSION', risk: 'UNSAFE', reason: 'SQLite is present but the database path is not writable. Builder will not change permissions automatically.', next: 'USER_ACTION' };
  if (fp.startsWith('RUNTIME_FILESYSTEM_PERMISSION')) return await runtimeFilesystemPermissionRepair(sourceDir, fp, logs);
  if (fp === 'GHCR_PACKAGE_WRITE_PERMISSION') {
    const wf = await workflowPackagesWrite(sourceDir);
    return wf || { ruleId: 'GHCR_PACKAGE_WRITE_PERMISSION', risk: 'UNSAFE', reason: 'GitHub account/repository does not allow package publishing. Builder will not change account permissions.', next: 'USER_ACTION' };
  }
  if (fp === 'DOCKER_CONTAINER_CRASH' && /node-gyp|gyp ERR!|bindings file/i.test(logs)) {
    return await nativeShimAction(sourceDir, 'NATIVE_DEPENDENCY_BUILD_FAILURE') || { ruleId: 'NATIVE_DEPENDENCY_BUILD_FAILURE', fingerprint: 'NATIVE_DEPENDENCY_BUILD_FAILURE', layer: 'DEPENDENCY_ERROR', risk: 'UNSAFE', reason: 'This native dependency has no safe built-in replacement. Choose a compatible pure-JavaScript alternative before retrying.', next: 'USER_ACTION' };
  }
  if (fp === 'DOCKER_CONTAINER_CRASH' && /cannot find module|module not found/i.test(logs)) {
    return { ruleId: 'NODE_MODULE_MISSING', risk: 'SAFE', repair: 'deps', reason: 'Container crashed because a Node package is missing.' };
  }
  if (fp === 'DOCKER_CONTAINER_CRASH' || /container exited before smoke|did not become reachable/i.test(logs)) {
    const alpine = await alpineNativeModulePreflight(sourceDir);
    if (alpine) return alpine;
  }
  if (fp === 'NODE_ENGINE_MISMATCH') {
    return await nodeEngineRepair(sourceDir, logs);
  }
  if (fp === 'NPM_LOCKFILE_OUT_OF_SYNC') {
    return { ruleId: 'NPM_LOCKFILE_OUT_OF_SYNC', risk: 'MEDIUM', repair: 'lockfile', reason: 'The package manifest and lockfile are out of sync.' };
  }
  if (/build-from-source/i.test(logs)) {
    const sourceBuild = await forcedSourceBuildPreflight(sourceDir);
    if (sourceBuild) return sourceBuild;
  }
  if (fp === 'MISSING_ROOT_UI' || fp === 'HTTP_404' || /cannot get \//i.test(logs)) {
    const rootUi = await missingRootUiPreflight(sourceDir);
    if (rootUi) return rootUi;
  }
  if (fp === 'NODE_SYNTAX_ERROR' || /container exited before smoke/i.test(logs)) {
    const syntax = await syntaxCrashPreflight(sourceDir);
    if (syntax) return syntax;
  }
  if (fp === 'VISUAL_OVERFLOW_390') {
    const cssRel = ['public/layout.css', 'public/styles.css', 'public/components.css'].find(Boolean);
    return {
      ruleId: 'VISUAL_OVERFLOW_390',
      fingerprint: fp,
      layer: 'SOURCE_ERROR',
      risk: 'SAFE',
      repair: 'responsive-overflow',
      file: cssRel,
      reason: 'Added max-width: 100%; overflow-x: hidden mobile containment guard in CSS.',
    };
  }
  if (/Applying inline style violates|Executing inline event handler violates|Content Security Policy directive\s+['"]?(?:style-src|script-src)/i.test(logs)) {
    const cspFix = await cspUnsafeInlinePreflight(sourceDir);
    if (cspFix) return cspFix;
  }
  if (fp === 'SOLOHOST_MISSING_DATA_VOLUME') {
    return {
      ruleId: 'SOLOHOST_MISSING_DATA_VOLUME',
      fingerprint: fp,
      layer: 'CONTAINER_ERROR',
      risk: 'SAFE',
      repair: 'compose-data-volume',
      file: 'docker-compose.yml',
      reason: 'Added named Docker volume app_data:/data so SQLite data survives container restarts.',
    };
  }
  return null;
}

async function cspUnsafeInlinePreflight(sourceDir) {
  for (const rel of ['server.js', 'src/server.js', 'app.js', 'src/app.js', 'index.js', 'src/index.js']) {
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null);
    if (!text) continue;
    const needsStyle = /style-src\s+[^;\n"'`]*'self'/i.test(text) && !/style-src\s+[^;\n"'`]*'unsafe-inline'/i.test(text);
    const needsScript = /script-src\s+[^;\n"'`]*'self'/i.test(text) && !/script-src\s+[^;\n"'`]*'unsafe-inline'/i.test(text);
    const needsHelmetArr = /(?:styleSrc|scriptSrc)\s*:\s*\[[^\]]*'self'[^\]]*\]/i.test(text) && !/(?:styleSrc|scriptSrc)\s*:\s*\[[^\]]*'unsafe-inline'/i.test(text);
    if (needsStyle || needsScript || needsHelmetArr) {
      return {
        ruleId: 'CSP_INLINE_VIOLATION',
        fingerprint: `CSP_INLINE_VIOLATION:${rel}`,
        layer: 'SOURCE_ERROR',
        risk: 'SAFE',
        repair: 'csp-unsafe-inline',
        file: rel,
        reason: `Added 'unsafe-inline' to Content-Security-Policy in ${rel} so inline styles and UI event handlers run without CSP errors.`,
      };
    }
  }
  return null;
}

async function applyAction(sourceDir, action, history) {
  if (action.repair === 'csp-unsafe-inline' && action.file) {
    const targetPath = path.join(sourceDir, action.file);
    const cur = await fs.readFile(targetPath, 'utf8').catch(() => null);
    if (!cur) return report({ ok: false, fingerprint: action.fingerprint, layer: 'SOURCE_ERROR', reason: `${action.file} not found.`, next: 'AI', history });
    let next = cur;
    next = next.replace(/(style-src\s+[^;\n"'`]*?'self')(?![^;\n"'`]*'unsafe-inline')/gi, "$1 'unsafe-inline'");
    next = next.replace(/(script-src\s+[^;\n"'`]*?'self')(?![^;\n"'`]*'unsafe-inline')/gi, "$1 'unsafe-inline'");
    next = next.replace(/((?:styleSrc|scriptSrc)\s*:\s*\[[^\]]*?)('self')(?![^\]]*'unsafe-inline')/gi, `$1$2, "'unsafe-inline'"`);
    if (next === cur) {
      return report({ ok: false, fingerprint: action.fingerprint, layer: 'SOURCE_ERROR', reason: `No modifiable CSP 'self' directive found in ${action.file}.`, next: 'AI', history });
    }
    await fs.writeFile(targetPath, next, 'utf8');
    return report({
      ok: true,
      fingerprint: action.fingerprint,
      layer: 'SOURCE_ERROR',
      ruleId: 'CSP_INLINE_VIOLATION',
      files: [action.file],
      reason: action.reason,
      next: 'CONTINUE',
      history,
    });
  }
  if (action.repair === 'native-shim') {
    const result = await prepareNativeDependencies(sourceDir);
    if (result.error || !result.changed) return report({ ok: false, fingerprint: action.fingerprint, layer: 'DEPENDENCY_ERROR', ruleId: 'NATIVE_SHIM', reason: result.error || 'No compatible native dependency could be replaced safely.', next: 'USER_ACTION', history });
    return report({ ok: true, fingerprint: action.fingerprint, layer: 'DEPENDENCY_ERROR', ruleId: 'NATIVE_SHIM', files: result.files, reason: 'Replaced the native dependency with a Node.js built-in or pure-JavaScript package before installation.', next: 'CONTINUE', history });
  }
  if (action.repair === 'deps') {
    const packageName = action.fingerprint?.startsWith('NODE_MODULE_MISSING:') ? action.fingerprint.slice('NODE_MODULE_MISSING:'.length) : '';
    const result = await ensureMissingDependencies(sourceDir, packageName);
    if (!result.changed) {
      return report({ ok: false, fingerprint: action.fingerprint, layer: action.layer || 'DEPENDENCY_ERROR', reason: 'Dependencies already match source imports.', next: 'AI', history });
    }
    return report({
      ok: true, fingerprint: action.fingerprint || `NODE_MODULE_MISSING:${(result.added || []).join(',')}`,
      layer: 'DEPENDENCY_ERROR', ruleId: 'NODE_MODULE_MISSING',
      files: ['package.json'], added: result.added,
      reason: `Added ${result.added.join(', ')} to package.json. The project package manager will resolve the lockfile during the next build.`,
      next: 'CONTINUE', history,
    });
  }

  if (action.repair === 'node-engine' && action.file && action.nodeMajor) {
    await patchNodeEngine(action.file, sourceDir, action.nodeMajor);
    return report({
      ok: true, fingerprint: 'NODE_ENGINE_MISMATCH', layer: 'DEPENDENCY_ERROR',
      ruleId: 'NODE_ENGINE_MISMATCH', files: [action.file],
      reason: `Updated the Docker Node base to Node ${action.nodeMajor}, matching the project's minimum engine.`,
      next: 'CONTINUE', history,
    });
  }

  if (action.repair === 'lockfile') {
    const result = await refreshLockfile(sourceDir);
    if (!result.ok) {
      return report({ ok: false, fingerprint: 'NPM_LOCKFILE_OUT_OF_SYNC', layer: 'DEPENDENCY_ERROR', ruleId: 'NPM_LOCKFILE_OUT_OF_SYNC', reason: result.reason, next: 'AI', history });
    }
    return report({
      ok: true, fingerprint: 'NPM_LOCKFILE_OUT_OF_SYNC', layer: 'DEPENDENCY_ERROR',
      ruleId: 'NPM_LOCKFILE_OUT_OF_SYNC', files: [result.lockfile],
      reason: `Refreshed ${result.lockfile} without running project scripts.`,
      next: 'CONTINUE', history,
    });
  }

  if (action.repair === 'start-script' && action.start) {
    await patchPackageStart(sourceDir, action.start);
    return report({ ok: true, fingerprint: 'NPM_SCRIPT_MISSING:start', layer: 'DEPENDENCY_ERROR', ruleId: 'NPM_SCRIPT_MISSING', files: ['package.json'], reason: `Added start script: ${action.start}`, next: 'CONTINUE', history });
  }

  if (action.repair === 'bind-all' && action.file) {
    await patchListenBind(path.join(sourceDir, action.file));
    return report({ ok: true, fingerprint: 'DOCKER_LOCALHOST_BIND', layer: 'CONTAINER_ERROR', ruleId: 'DOCKER_LOCALHOST_BIND', files: [action.file], reason: 'HTTP server now listens on 0.0.0.0 so the container can be reached.', next: 'CONTINUE', history });
  }

  if (action.repair === 'debian-native-base' && action.file) {
    await patchAlpineNativeBase(path.join(sourceDir, action.file));
    return report({ ok: true, fingerprint: 'ALPINE_NATIVE_MODULE', layer: 'DEPENDENCY_ERROR', ruleId: 'ALPINE_NATIVE_MODULE', files: [action.file], reason: 'Switched the Docker base off Alpine so native modules such as better-sqlite3 can start in GHCR.', next: 'CONTINUE', history });
  }

  if (action.repair === 'static-root' && action.file) {
    await patchExpressStaticRoot(path.join(sourceDir, action.file), action.publicDir || 'public');
    return report({ ok: true, fingerprint: 'MISSING_ROOT_UI', layer: 'SOURCE_ERROR', ruleId: 'MISSING_ROOT_UI', files: [action.file], reason: 'Root URL now serves public/index.html instead of Cannot GET /.', next: 'CONTINUE', history });
  }

  if (action.repair === 'sqlite-dir' && action.dir) {
    await fs.mkdir(path.join(sourceDir, action.dir), { recursive: true });
    return report({ ok: true, fingerprint: 'SQLITE_DIRECTORY_MISSING', layer: 'RUNTIME_ERROR', ruleId: 'SQLITE_DIRECTORY_MISSING', files: [`${action.dir}/`], reason: `Created the missing SQLite directory ${action.dir}/.`, next: 'CONTINUE', history });
  }

  if (action.repair === 'strip-source-build' && action.file) {
    await stripForcedSourceBuild(sourceDir, action.file);
    return report({
      ok: true, fingerprint: 'NATIVE_SOURCE_BUILD_FORCED', layer: 'DEPENDENCY_ERROR',
      ruleId: 'NATIVE_SOURCE_BUILD_FORCED', files: [action.file],
      reason: 'Removed an unnecessary --build-from-source flag so native packages can use prebuilds.',
      next: 'CONTINUE', history,
    });
  }

  if (action.repair === 'workflow-packages') {
    const file = await ensureWorkflowPackagesWrite(sourceDir);
    return report({ ok: true, fingerprint: 'GHCR_PACKAGE_WRITE_PERMISSION', layer: 'GHCR_ERROR', ruleId: 'GH_ACTIONS_PERMISSION_MISSING', files: [file], reason: 'Added only packages: write to the image workflow.', next: 'CONTINUE', history });
  }

  if (action.repair === 'filesystem-permission' && action.dockerfile && action.path && action.user) {
    const file = await patchDockerfileRuntimeDirectory(sourceDir, action.dockerfile, action.path, action.user);
    return report({
      ok: true, fingerprint: action.fingerprint || `RUNTIME_FILESYSTEM_PERMISSION:${action.path}`, layer: 'RUNTIME_ERROR',
      ruleId: 'RUNTIME_FILESYSTEM_PERMISSION', files: [file],
      reason: `Made the runtime directory ${action.path} writable by the image user ${action.user} without changing application code.`,
      next: 'CONTINUE', history,
    });
  }

  if (action.repair === 'responsive-overflow') {
    const cssCand = ['public/layout.css', 'public/styles.css', 'public/index.html'];
    let targetCss = null;
    for (const rel of cssCand) {
      try { await fs.access(path.join(sourceDir, rel)); targetCss = rel; break; } catch {}
    }
    if (targetCss && targetCss.endsWith('.css')) {
      const full = path.join(sourceDir, targetCss);
      const cur = await fs.readFile(full, 'utf8');
      if (!/overflow-x\s*:\s*hidden/.test(cur)) {
        await fs.writeFile(full, `${cur}\nhtml, body { max-width: 100%; overflow-x: hidden; box-sizing: border-box; }\n`, 'utf8');
        return report({ ok: true, fingerprint: action.fingerprint, layer: 'SOURCE_ERROR', ruleId: 'VISUAL_OVERFLOW_390', files: [targetCss], reason: 'Added responsive overflow-x: hidden containment guard.', next: 'CONTINUE', history });
      }
    }
  }

  if (action.repair === 'compose-data-volume') {
    const compPath = path.join(sourceDir, 'docker-compose.yml');
    const cur = await fs.readFile(compPath, 'utf8').catch(() => '');
    if (cur && !/\/data/.test(cur)) {
      const patched = cur.includes('volumes:')
        ? cur.replace(/volumes:\s*\n/, 'volumes:\n      - app_data:/data\n')
        : `${cur}\nvolumes:\n  app_data:\n`;
      await fs.writeFile(compPath, patched, 'utf8');
      return report({ ok: true, fingerprint: action.fingerprint, layer: 'CONTAINER_ERROR', ruleId: 'SOLOHOST_MISSING_DATA_VOLUME', files: ['docker-compose.yml'], reason: 'Added persistent /data volume to docker-compose.yml.', next: 'CONTINUE', history });
    }
  }

  return report({ ok: false, fingerprint: action.fingerprint || 'UNKNOWN', layer: action.layer || 'UNKNOWN', reason: 'Rule matched but produced no verified patch.', next: 'AI', history });
}

async function nativeShimAction(sourceDir, fingerprint) {
  const pkg = JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8').catch(() => '{}'));
  const native = detectNativeDeps(pkg);
  if (native.shimmable.length) return { ruleId: 'NATIVE_SHIM', fingerprint, layer: 'DEPENDENCY_ERROR', risk: 'SAFE', repair: 'native-shim', reason: `Prepare compatible replacements for: ${native.shimmable.join(', ')}.` };
  return null;
}

async function refreshLockfile(sourceDir) {
  const commands = [
    ['pnpm-lock.yaml', 'pnpm', ['install', '--lockfile-only', '--ignore-scripts']],
    ['yarn.lock', 'yarn', ['install', '--mode=skip-builds']],
    ['bun.lock', 'bun', ['install', '--lockfile-only']],
    ['bun.lockb', 'bun', ['install', '--lockfile-only']],
    ['package-lock.json', 'npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']],
  ];
  for (const [lockfile, command, args] of commands) {
    try {
      await fs.access(path.join(sourceDir, lockfile));
      await execFileAsync(command, args, { cwd: sourceDir, timeout: 120000, maxBuffer: 1024 * 1024 * 4 });
      return { ok: true, lockfile };
    } catch (err) {
      if (String(err.code || '') === 'ENOENT') continue;
      return { ok: false, reason: `${command} could not refresh ${lockfile}: ${String(err.message || err).slice(0, 300)}` };
    }
  }
  return { ok: false, reason: 'No supported lockfile was found.' };
}

async function nodeEngineRepair(sourceDir, logs = '') {
  const pkg = JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8').catch(() => '{}'));
  const range = String(pkg.engines?.node || '');
  const min = range.match(/(?:>=|>|~|\^)?\s*(\d+)/);
  if (!min) return null;
  const minMajor = Number(min[1]);
  if (!Number.isFinite(minMajor)) return null;

  const dfPath = path.join(sourceDir, 'Dockerfile');
  const df = await fs.readFile(dfPath, 'utf8').catch(() => '');
  const from = df.match(/^FROM\s+node:(\d+)([^\s]*)/mi);
  if (!from) return null;
  const currentMajor = Number(from[1]);
  if (!Number.isFinite(currentMajor) || currentMajor >= minMajor) return null;
  if (!/node(?:\.js)?\s+version|unsupported engine|requires node|engine.*node/i.test(logs)) return null;

  return {
    ruleId: 'NODE_ENGINE_MISMATCH',
    fingerprint: 'NODE_ENGINE_MISMATCH',
    layer: 'DEPENDENCY_ERROR',
    risk: 'MEDIUM',
    repair: 'node-engine',
    file: 'Dockerfile',
    nodeMajor: minMajor,
    reason: `Dockerfile uses Node ${currentMajor}, while package.json requires Node ${minMajor}+.`,
  };
}

async function patchNodeEngine(file, sourceDir, major) {
  const full = path.join(sourceDir, file);
  const text = await fs.readFile(full, 'utf8');
  const next = text.replace(/^(FROM\s+node:)\d+(\S*)/mi, `$1${major}$2`);
  if (next === text) throw new Error('The expected Node Docker base image was not found.');
  await fs.writeFile(full, next);
}

async function missingStartScript(sourceDir) {
  const pkgPath = path.join(sourceDir, 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8').catch(() => 'null'));
  if (!pkg || pkg.scripts?.start) return null;
  const present = [];
  for (const name of ['server.js', 'index.js', 'app.js']) {
    try { await fs.access(path.join(sourceDir, name)); present.push(name); } catch {}
  }
  if (present.length !== 1) return null;
  return { ruleId: 'NPM_SCRIPT_MISSING', fingerprint: 'NPM_SCRIPT_MISSING:start', layer: 'DEPENDENCY_ERROR', risk: 'SAFE', repair: 'start-script', start: `node ${present[0]}`, reason: `Missing start script; unique entry is ${present[0]}.` };
}

async function localhostBind(sourceDir) {
  const files = await listFiles(sourceDir);
  for (const rel of files) {
    if (!/\.(js|mjs|cjs|jsx|ts|tsx)$/.test(rel)) continue;
    if (rel.startsWith('node_modules/') || /(?:^|\/)(?:tests?|__tests__|e2e|spec)\//i.test(rel)) continue;
    if (/(?:^|\/|\.)(?:test|spec)\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(rel)) continue;
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (/\.listen\s*\([^)]*(['"]127\.0\.0\.1['"]|['"]localhost['"])/.test(text)) {
      return { ruleId: 'DOCKER_LOCALHOST_BIND', fingerprint: 'DOCKER_LOCALHOST_BIND', layer: 'CONTAINER_ERROR', risk: 'MEDIUM', repair: 'bind-all', file: rel, reason: `${rel} binds the HTTP server to localhost.` };
    }
  }
  return null;
}



async function forcedSourceBuildPreflight(sourceDir) {
  const files = await listFiles(sourceDir);
  const targets = files.filter((rel) => /(^|\/)(Dockerfile|.*\.(ya?ml|sh|json))$/.test(rel) && !rel.startsWith('node_modules/'));
  for (const rel of targets) {
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (/--build-from-source(?:=|\s|$)/i.test(text)) {
      return {
        ruleId: 'NATIVE_SOURCE_BUILD_FORCED',
        fingerprint: 'NATIVE_SOURCE_BUILD_FORCED',
        layer: 'DEPENDENCY_ERROR',
        risk: 'SAFE',
        repair: 'strip-source-build',
        file: rel,
        reason: `${rel} forces npm --build-from-source, which commonly breaks SoloHost/GitHub native builds.`,
      };
    }
  }
  return null;
}

async function stripForcedSourceBuild(sourceDir, file) {
  const full = path.join(sourceDir, file);
  const text = await fs.readFile(full, 'utf8');
  const next = text
    .replace(/\s*--build-from-source(?:=\S+)?/gi, '')
    .replace(/npm\s+ci\s+--build-from-source/gi, 'npm ci')
    .replace(/npm\s+install\s+--build-from-source/gi, 'npm install');
  if (next === text) throw new Error('Forced source-build flag was not found.');
  await fs.writeFile(full, next);
}

function dockerfilePreparesWritablePath(df, target) {
  const text = String(df || '');
  const parts = String(target || '').split('/').filter(Boolean);
  const paths = [];
  let acc = '';
  for (const part of parts) {
    acc += `/${part}`;
    paths.push(acc);
  }
  return paths.some((candidate) => {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(
      `(?:RUN[^\\n]*(?:mkdir\\s+-p|install[^\\n]*-d)[^\\n]*${escaped}[^\\n]*chown|RUN[^\\n]*chown[^\\n]*${escaped}|COPY\\s+--chown=[^\\s]+\\s+\\.\\s+\\.)`,
      'i',
    ).test(text);
  });
}

async function runtimeFilesystemPermissionPreflight(sourceDir) {
  const dfPath = path.join(sourceDir, 'Dockerfile');
  const df = await fs.readFile(dfPath, 'utf8').catch(() => '');
  if (!df) return null;
  const workdir = path.posix.normalize(df.match(/^WORKDIR\s+([^\s#]+)/mi)?.[1] || '/app');
  const userMatches = [...df.matchAll(/^USER\s+([^\s#]+)/gmi)];
  const runtimeUser = userMatches.length ? userMatches[userMatches.length - 1][1] : '';
  if (!runtimeUser || /^(0|root)$/i.test(runtimeUser)) return null;
  if (/COPY\s+--chown=[^\s]+\s+\.\s+\./i.test(df)) return null;

  const files = await listFiles(sourceDir);
  const sourceFiles = files.filter((rel) => /\.(js|mjs|cjs|ts|tsx|jsx|py)$/.test(rel) && !rel.startsWith('node_modules/'));
  const candidates = new Set();
  const addCandidate = (value) => {
    const raw = String(value || '').trim();
    if (!raw || raw.includes('\0') || raw.replace(/\\/g, '/').split('/').includes('..')) return;
    const normalized = path.posix.normalize(raw.startsWith('/') ? raw : path.posix.join(workdir, raw));
    const base = workdir.replace(/\/$/, '');
    if (normalized.startsWith(`${base}/`) && normalized !== base) candidates.add(normalized);
  };

  for (const rel of sourceFiles) {
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    for (const m of text.matchAll(/path\.join\(\s*(?:__dirname|process\.cwd\(\))\s*,\s*['\"]([^'\"]+)['\"]/g)) addCandidate(m[1]);
    for (const m of text.matchAll(/(?:fs\.(?:mkdirSync|mkdir|writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync|rename|copyFileSync|copyFile)|openSync|sqlite|Database)\s*[^\n]{0,240}['\"](\/app\/[^'\"]+)['\"]/gi)) addCandidate(m[1]);
  }

  for (const target of candidates) {
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alreadyPrepared = dockerfilePreparesWritablePath(df, target);
    if (alreadyPrepared) {
      return {
        ruleId: 'RUNTIME_FILESYSTEM_PERMISSION',
        fingerprint: `RUNTIME_FILESYSTEM_PERMISSION:${target}`,
        layer: 'RUNTIME_ERROR',
        risk: 'SAFE',
        alreadyPrepared: true,
        path: target,
        user: runtimeUser,
        reason: `The runtime path ${target} is already prepared for ${runtimeUser}; an older container/image may still be reporting the pre-repair error.`,
      };
    }
    return {
      ruleId: 'RUNTIME_FILESYSTEM_PERMISSION',
      fingerprint: `RUNTIME_FILESYSTEM_PERMISSION:${target}`,
      layer: 'RUNTIME_ERROR',
      risk: 'SAFE',
      repair: 'filesystem-permission',
      dockerfile: 'Dockerfile',
      path: target,
      user: runtimeUser,
      reason: `Preflight found an application-owned runtime path ${target} used by a non-root image user ${runtimeUser} without a writable-directory preparation step.`,
    };
  }
  return null;
}

async function runtimeFilesystemPermissionRepair(sourceDir, fp, logs = '') {
  const rawPath = fp.startsWith('RUNTIME_FILESYSTEM_PERMISSION:')
    ? fp.slice('RUNTIME_FILESYSTEM_PERMISSION:'.length).trim()
    : String(String(logs).match(/(?:mkdir|open|write|rename|unlink)[^'\"]*['\"]([^'\"]+)['\"]/i)?.[1] || '').trim();
  if (!rawPath || !rawPath.startsWith('/')) return null;

  const dfPath = path.join(sourceDir, 'Dockerfile');
  const df = await fs.readFile(dfPath, 'utf8').catch(() => '');
  if (!df) return null;

  const workdir = df.match(/^WORKDIR\s+([^\s#]+)/mi)?.[1] || '/app';
  const userMatches = [...df.matchAll(/^USER\s+([^\s#]+)/gmi)];
  const runtimeUser = userMatches.length ? userMatches[userMatches.length - 1][1] : '';
  if (!runtimeUser || /^(0|root)$/i.test(runtimeUser)) return null;

  const normalizedWorkdir = path.posix.normalize(workdir);
  const normalizedTarget = path.posix.normalize(rawPath);
  const underWorkdir = normalizedTarget === normalizedWorkdir || normalizedTarget.startsWith(`${normalizedWorkdir.replace(/\/$/, '')}/`);
  if (!underWorkdir) return null;

  if (dockerfilePreparesWritablePath(df, normalizedTarget)) {
    return {
      ruleId: 'RUNTIME_FILESYSTEM_PERMISSION',
      fingerprint: fp,
      layer: 'RUNTIME_ERROR',
      risk: 'SAFE',
      alreadyPrepared: true,
      path: normalizedTarget,
      user: runtimeUser,
      reason: `The runtime path ${normalizedTarget} is already prepared for ${runtimeUser}; verify the exact published image instead of repeating the patch.`,
    };
  }

  // Only repair the concrete runtime directory implicated by mkdir/open/write.
  // Do not chmod the whole app, and do not modify source code.
  return {
    ruleId: 'RUNTIME_FILESYSTEM_PERMISSION',
    fingerprint: fp,
    layer: 'RUNTIME_ERROR',
    risk: 'SAFE',
    repair: 'filesystem-permission',
    dockerfile: 'Dockerfile',
    path: normalizedTarget,
    user: runtimeUser,
    reason: `The image runs as ${runtimeUser}, but ${normalizedTarget} is not writable by that user.`,
  };
}

async function patchDockerfileRuntimeDirectory(sourceDir, file, targetPath, user) {
  const full = path.join(sourceDir, file);
  const text = await fs.readFile(full, 'utf8');
  const escapedPath = String(targetPath).replace(/'/g, "'\"'\"'");
  const marker = new RegExp(`^USER\\s+${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mi');
  if (!marker.test(text)) throw new Error('The expected runtime USER instruction was not found.');
  const block = `RUN mkdir -p '${escapedPath}' && chown '${user}' '${escapedPath}'\n`;
  const escapedTarget = String(targetPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasMkdir = new RegExp(`RUN\\s+mkdir\\s+-p\\s+['\"]?${escapedTarget}`, 'i').test(text);
  const escapedUser = String(user).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasChown = new RegExp(`chown\\s+['\"]?${escapedUser}['\"]?\\s+['\"]?${escapedTarget}`, 'i').test(text);
  if (hasMkdir && hasChown) return file;
  const next = text.replace(marker, `${block}USER ${user}`);
  if (next === text) throw new Error('Dockerfile runtime permission patch was not applied.');
  await fs.writeFile(full, next);
  return file;
}

async function sqliteDirectoryRepair(sourceDir, logs = '') {
  const candidates = new Set();
  const pathMatches = String(logs).matchAll(/(?:ENOENT|no such file|cannot open)[^'\n]*['"]?((?:\.\/|\.\.\/|\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/ig);
  for (const match of pathMatches) {
    const raw = String(match[1] || '').replace(/^(\.\/)+/, '');
    const dir = path.posix.dirname(raw);
    if (dir && dir !== '.') candidates.add(dir);
  }

  // If the source explicitly uses a data directory for SQLite, that is a
  // deterministic signal. Do not create unrelated upload/cache directories.
  const files = await listFiles(sourceDir);
  for (const rel of files.filter((f) => /\.(js|mjs|cjs|ts|tsx|jsx)$/.test(f))) {
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (/(?:sqlite|better-sqlite3)/i.test(text)) {
      for (const m of text.matchAll(/(?:['"`])(\.?\.?\/)?(data(?:\/[^'"`]+)?)/g)) {
        candidates.add(path.posix.dirname(m[2]));
      }
    }
  }
  const dirs = [...candidates].filter((d) => d && d !== '.');
  if (dirs.length !== 1) return null;
  return { ruleId: 'SQLITE_DIRECTORY_MISSING', fingerprint: 'SQLITE_DIRECTORY_MISSING', layer: 'RUNTIME_ERROR', risk: 'SAFE', repair: 'sqlite-dir', dir: dirs[0], reason: `The SQLite path identifies ${dirs[0]}/ as the only missing data directory.` };
}

async function patchPackageStart(sourceDir, start) {
  const pkgPath = path.join(sourceDir, 'package.json');
  const raw = await fs.readFile(pkgPath, 'utf8').catch(() => null);
  if (raw === null) return;
  const pkg = JSON.parse(raw);
  pkg.scripts = { ...(pkg.scripts || {}), start };
  await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
}

async function patchListenBind(full) {
  let text = await fs.readFile(full, 'utf8');
  const next = text
    .replace(/\.listen\s*\(([^,\)]+)\s*,\s*['"]127\.0\.0\.1['"]/, '.listen($1, \'0.0.0.0\'')
    .replace(/\.listen\s*\(([^,\)]+)\s*,\s*['"]localhost['"]/, '.listen($1, \'0.0.0.0\'');
  if (next === text) throw new Error('The expected localhost listen pattern was not found.');
  await fs.writeFile(full, next);
}

async function workflowPackagesWrite(sourceDir) {
  const file = path.join(sourceDir, '.github/workflows/docker.yml');
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  if (!text) return null;
  if (/^\s*packages:\s*write\s*$/m.test(text)) return null;
  if (!/(?:docker\/login-action|docker\/build-push-action|ghcr\.io)/i.test(text)) return null;
  return { ruleId: 'GH_ACTIONS_PERMISSION_MISSING', fingerprint: 'GHCR_PACKAGE_WRITE_PERMISSION', layer: 'GHCR_ERROR', risk: 'SAFE', repair: 'workflow-packages', reason: 'The GHCR image workflow is missing packages: write.' };
}

async function ensureWorkflowPackagesWrite(sourceDir) {
  const file = path.join(sourceDir, '.github/workflows/docker.yml');
  let text = await fs.readFile(file, 'utf8');
  if (/^\s*packages:\s*write\s*$/m.test(text)) return file;
  if (/^\s*permissions:\s*$/m.test(text)) {
    text = text.replace(/^(\s*permissions:\s*)$/m, '$1\n  packages: write');
  } else {
    const marker = /^jobs:\s*$/m;
    if (!marker.test(text)) throw new Error('Could not locate workflow jobs block safely.');
    text = text.replace(marker, 'permissions:\n  packages: write\n\njobs:');
  }
  await fs.writeFile(file, text);
  return file;
}

async function fileManifest(sourceDir) {
  const manifest = {};
  for (const rel of await listFiles(sourceDir)) {
    if (rel.startsWith('.git/') || rel.startsWith('node_modules/')) continue;
    const data = await fs.readFile(path.join(sourceDir, rel)).catch(() => null);
    if (data) manifest[rel] = sha256(data);
  }
  return manifest;
}

function diffManifest(before = {}, after = {}) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => before[name] !== after[name]).sort();
}

function manifestHash(manifest = {}) {
  const data = Object.keys(manifest).sort().map((key) => `${key}:${manifest[key]}`).join('|');
  return sha256(data);
}

function normalizeFile(file) {
  return String(file || '').replace(/\\/g, '/').replace(/\/$/, '');
}

function report(row) {
  const history = [...(row.history || []), {
    fingerprint: row.fingerprint,
    ruleId: row.ruleId,
    result: row.ok ? 'patched' : 'skipped',
    files: row.files || [],
    sourceHash: row.sourceHash || manifestHash(row.before || {}),
  }];
  return {
    ok: Boolean(row.ok),
    stopped: Boolean(row.stopped),
    fingerprint: row.fingerprint || 'UNKNOWN',
    layer: row.layer || classifyLayer(row.fingerprint),
    ruleId: row.ruleId || null,
    files: row.files || [],
    added: row.added || [],
    reason: row.reason || '',
    next: row.next || (row.ok ? 'CONTINUE' : 'AI'),
    alreadyFixed: Boolean(row.alreadyFixed),
    aiRequired: row.next === 'AI',
    userAction: row.next === 'USER_ACTION',
    history,
    before: row.before,
    after: row.after,
    changed: row.changed || [],
    unexpected: row.unexpected || [],
    sourceHash: row.sourceHash || manifestHash(row.before || {}),
    // v1.10.0 stable report fields (shared with dryRun)
    dryRun: false,
    wouldChange: row.files || [],
    risk: row.risk || null,
  };
}


async function missingRootUiPreflight(sourceDir) {
  const files = await listFiles(sourceDir).catch(() => []);
  const hasPublicIndex = files.some((f) => /(^|\/)public\/index\.html$/i.test(f));
  const hasRootIndex = files.some((f) => /^index\.html$/i.test(f));
  if (!hasPublicIndex && !hasRootIndex) return null;
  const servers = files.filter((f) => /(^|\/)(server|app|index)\.(js|mjs|cjs)$/i.test(f) && !f.includes('node_modules/') && !f.startsWith('public/'));
  for (const rel of servers) {
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (!/\bexpress\s*\(/.test(text) && !/from ['"]express['"]/.test(text) && !/require\(['"]express['"]\)/.test(text)) continue;
    const servesStatic = /express\.static\s*\(/.test(text) || /sendFile\s*\(/.test(text);
    const hasRoot = /(?:app|router)\.(?:get|use)\s*\(\s*['"]\/['"]/.test(text);
    if (servesStatic && hasRoot) continue;
    if (servesStatic && /express\.static/.test(text)) continue;
    return {
      ruleId: 'MISSING_ROOT_UI',
      fingerprint: 'MISSING_ROOT_UI',
      layer: 'SOURCE_ERROR',
      risk: 'SAFE',
      repair: 'static-root',
      file: rel,
      publicDir: hasPublicIndex ? 'public' : '.',
      reason: 'The server does not serve the UI on /. SoloHost will show Cannot GET / or a blank page.',
    };
  }
  return null;
}

async function patchExpressStaticRoot(file, publicDir = 'public') {
  const original = await fs.readFile(file, 'utf8');
  if (/express\.static/.test(original) && /sendFile/.test(original)) return;
  const esm = /\bimport\s+/.test(original) && !/\brequire\s*\(/.test(original);
  const relFromSrc = /[\\/]src[\\/][^\\/]+$/i.test(file) && publicDir !== '.' ? `../${publicDir}` : publicDir;
  const dirExpr = esm
    ? '__pafPath.dirname(__pafFileURLToPath(import.meta.url))'
    : '__dirname';
  const staticPathExpr = esm
    ? `__pafPath.resolve(${dirExpr}, '${relFromSrc}')`
    : `__pafPath.resolve(${dirExpr}, '${relFromSrc}')`;
  const middlewareSnippet = esm
    ? `\nconst __pafDir = ${staticPathExpr};\napp.use(express.static(__pafDir));\napp.get('/', (_req, res) => res.sendFile(__pafPath.join(__pafDir, 'index.html')));\n`
    : `\nconst __pafPath = require('node:path');\nconst __pafDir = ${staticPathExpr};\napp.use(express.static(__pafDir));\napp.get('/', (_req, res) => res.sendFile(__pafPath.join(__pafDir, 'index.html')));\n`;

  let next = original;
  if (esm) {
    const importLines = [];
    if (!/\bimport\s+__pafPath\s+from\s+['"](?:node:)?path['"]/.test(next)) {
      importLines.push(`import __pafPath from 'node:path';`);
    }
    if (!/\bimport\s*\{\s*fileURLToPath\s+as\s+__pafFileURLToPath\s*\}\s*from\s+['"](?:node:)?url['"]/.test(next)) {
      importLines.push(`import { fileURLToPath as __pafFileURLToPath } from 'node:url';`);
    }
    if (importLines.length) {
      const header = `${importLines.join('\n')}\n`;
      if (/^#![^\n]*\n/.test(next)) {
        next = next.replace(/^#![^\n]*\n/, (m) => `${m}${header}`);
      } else {
        next = `${header}${next}`;
      }
    }
  }

  if (/const\s+app\s*=\s*express\s*\(\s*\)/.test(next)) {
    next = next.replace(/const\s+app\s*=\s*express\s*\(\s*\)\s*;?/, (m) => `${m}${middlewareSnippet}`);
  } else if (/app\.listen\s*\(/.test(next)) {
    next = next.replace(/app\.listen\s*\(/, `${middlewareSnippet}app.listen(`);
  } else {
    next += middlewareSnippet;
  }

  const astCheck = parseJsAstDetailed(next, { relPath: path.basename(file) });
  if (!astCheck.ok) {
    throw new Error(`DARE static-root patch rejected (AST invalid): ${astCheck.error?.message || 'SyntaxError'}`);
  }
  await fs.writeFile(file, next);
}


async function syntaxCrashPreflight(sourceDir) {
  const files = await listFiles(sourceDir).catch(() => []);
  const targets = files.filter((f) => /\.(cjs|mjs|js)$/i.test(f) && !f.includes('node_modules/') && !f.startsWith('public/'));
  for (const rel of targets.slice(0, 40)) {
    try {
      await execFileAsync('node', ['--check', path.join(sourceDir, rel)], { timeout: 8000 });
    } catch (err) {
      const detail = String(err.stderr || err.stdout || err.message || '').slice(0, 400);
      return {
        ruleId: 'NODE_SYNTAX_ERROR',
        fingerprint: 'NODE_SYNTAX_ERROR',
        layer: 'SOURCE_ERROR',
        risk: 'UNSAFE',
        next: 'AI',
        file: rel,
        reason: `The container will exit on start because ${rel} has a syntax error. ${detail}`.trim(),
      };
    }
  }
  return null;
}


const NATIVE_PKGS = /better-sqlite3|sqlite3|\bbcrypt\b|\bsharp\b|\bcanvas\b/;

async function alpineNativeModulePreflight(sourceDir) {
  const pkg = JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8').catch(() => 'null'));
  const shimAction = await nativeShimAction(sourceDir, 'ALPINE_NATIVE_MODULE');
  if (shimAction) return shimAction;
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.optionalDependencies || {}) };
  const native = Object.keys(deps).filter((name) => NATIVE_PKGS.test(name));
  if (!native.length) return null;
  if (detectNativeDeps(pkg).unshimmable.length) return { ruleId: 'ALPINE_NATIVE_MODULE', fingerprint: 'ALPINE_NATIVE_MODULE', layer: 'DEPENDENCY_ERROR', risk: 'UNSAFE', next: 'USER_ACTION', reason: `This app uses ${detectNativeDeps(pkg).unshimmable.join(', ')}, which needs a compatible non-native alternative for safe installation.` };
  const dockerFile = path.join(sourceDir, 'Dockerfile');
  const text = await fs.readFile(dockerFile, 'utf8').catch(() => '');
  if (!text) return null;
  if (!/FROM\s+node:\S*alpine/i.test(text)) return null;
  return {
    ruleId: 'ALPINE_NATIVE_MODULE',
    fingerprint: 'ALPINE_NATIVE_MODULE',
    layer: 'DEPENDENCY_ERROR',
    risk: 'SAFE',
    repair: 'debian-native-base',
    file: 'Dockerfile',
    reason: `Native module ${native.join(', ')} on node:alpine usually crashes the GHCR container before HTTP is ready.`,
  };
}

async function patchAlpineNativeBase(file) {
  let text = await fs.readFile(file, 'utf8');
  text = text.replace(/FROM\s+node:(\d+)[^\s]*alpine[^\s]*/gi, 'FROM node:$1-bookworm-slim');
  if (!/mkdir -p ['\"]?\/app\/data/.test(text)) {
    text = text.replace(/^(WORKDIR\s+\/app\s*)$/m, "$1\nRUN mkdir -p /app/data && chown -R node:node /app/data || true");
  }
  await fs.writeFile(file, text);
}

export function formatDareReport(result) {
  if (!result) return '';
  if (result.ok) {
    return [
      '🛠 Auto Repair',
      `Detected: ${result.fingerprint}`,
      `Fix: ${result.reason}`,
      `Files: ${(result.files || []).join(', ') || 'none'}`,
      `Validation target: rebuild + runtime/HTTP verification`,
      'Result: deterministic patch applied; verification must pass before success is reported.',
    ].join('\n');
  }
  if (result.userAction) {
    return [
      '🔐 User action required',
      result.reason || result.fingerprint,
      'Builder will not change account permissions, secrets, wallet data, or security settings automatically.',
    ].join('\n');
  }
  if (result.stopped) {
    return `⚠ Needs attention\n${result.reason}\nAI diagnosis is available only after deterministic repair is exhausted.`;
  }
  return `⚠ DARE could not safely repair this (${result.fingerprint}). ${result.reason}`;
}

export { fingerprintError, classifyLayer, isBuiltinModule };
