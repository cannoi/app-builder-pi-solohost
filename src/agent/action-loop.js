/**
 * Unified Action Loop (P3 / v1.37.0) — observe → decide → tool → observe within budget.
 * Tools: read_file, apply_edit, create_file, delete_file, run_command (via Exec Policy),
 * syntax_check, inspect_app_db, fetch_preview_api, request_scope_expansion, and browser_* QA tools.
 * Never grants Docker socket, sudo, secret access, or out-of-root writes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyEdits, preferSearchReplace } from './apply-edit.js';
import { decide as governorDecide, errorSignature, blocksWrites } from './governor.js';
import { runCheapGate, buildVerificationPlan } from './verification-orchestrator.js';
import {
  analyzeImpact,
  understandingGate,
  refreshProjectModel,
  buildProjectIntelligenceBrief,
  rankRelevantFiles,
} from './project-model.js';
import { proposeAndApplyScopeExpansion } from './scope-guard.js';
import { updateTaskProgress, getActiveTaskContext } from './task-context.js';
import { validateCommand, resolveNamedCommand } from '../engineering/executor/policy.js';
import { execNamed, execControlled } from '../engineering/executor/exec.js';
import { validateWorkspaceWriteAccess, isForbiddenWorkspacePath } from '../panel/scope.js';
import { redactText } from '../panel/redact.js';
import { inspectAppDatabase, detectSeedDrift } from '../runtime/app-data-inspector.js';
import { BROWSER_TOOL_NAMES, runBrowserTool, browserClose, validateBrowserUrl } from '../qa/browser/session.js';
import { selectRelevantMemoryFromData } from '../panel/memory.js';

const BROWSER_TOOL_SET = new Set(BROWSER_TOOL_NAMES);

const DEFAULT_BUDGET = { steps: 12, toolCalls: 20, ms: 120_000 };
const READ_TOOL_TYPES = new Set([
  'read_file', 'read', 'list_files', 'search_code',
  'project_overview', 'analyze_impact', 'query_memory',
  'inspect_app_db', 'fetch_preview_api',
]);
const WRITE_TOOL_TYPES = new Set(['apply_edit', 'edit', 'create_file', 'delete_file', 'remove_file']);

function compactTranscriptForModel(entries = [], keepRecent = 6) {
  const slice = (Array.isArray(entries) ? entries : []).slice(-keepRecent);
  return slice.map((entry) => ({
    step: entry.step,
    decision: entry.decision,
    results: (entry.results || []).map((r) => {
      const res = r?.result || {};
      const compactRes = {
        ok: res.ok,
        code: res.code,
        path: res.path,
        truncated: res.truncated,
        ...(res.cached ? { cached: true } : {}),
        ...(res.summary ? { summary: String(res.summary).slice(0, 300) } : {}),
        ...(res.message ? { message: String(res.message).slice(0, 240) } : {}),
        ...(typeof res.content === 'string'
          ? { content: res.content.length > 2400 ? `${res.content.slice(0, 2400)}\n...[compacted for model]` : res.content }
          : {}),
        ...(Array.isArray(res.matches) ? { matches: res.matches.slice(0, 20) } : {}),
        ...(Array.isArray(res.files) ? { files: res.files.slice(0, 40) } : {}),
        ...(res.failures ? { failures: res.failures.slice(0, 8) } : {}),
        ...(res.brief ? { brief: String(res.brief).slice(0, 1200) } : {}),
        ...(res.impact ? { impact: res.impact } : {}),
      };
      return { action: r.action, result: compactRes };
    }),
  }));
}

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function safeJoin(root, rel) {
  const r = path.resolve(root);
  const abs = path.resolve(root, rel);
  if (abs !== r && !abs.startsWith(r + path.sep)) return null;
  return abs;
}

/**
 * @param {object} opts
 * @param {string} opts.sourceDir
 * @param {string} opts.goal
 * @param {object} [opts.taskContext]
 * @param {object} [opts.projectModel]
 * @param {object} [opts.budget]
 * @param {function} [opts.callModel] async ({prompt, tools}) => { tool_actions?, files?, summary? }
 * @param {function} [opts.onProgress]
 * @param {string[]} [opts.allowedPaths]
 * @param {AbortSignal} [opts.signal]
 */
export async function runActionLoop({
  sourceDir,
  goal = '',
  taskContext = null,
  projectModel = null,
  budget = DEFAULT_BUDGET,
  callModel = null,
  onProgress = () => {},
  allowedPaths = null,
  forbiddenPaths = [],
  contract = null,
  previewUrl = null,
  evidenceDir = null,
  cfg = null,
  allowExternalBrowser = false,
  signal = null,
  lease = null,
  targetFiles = [],
  readFiles = [],
  enforceUnderstandingGate = undefined,
  projectMemory = null,
  projectMemoryData = null,
  projectKey = null,
  autoRefreshModel = false,
  cacheDir = null,
  minCoverage = 0.95,
  maxResearchStreak = 6,
} = {}) {
  const started = Date.now();
  const maxSteps = Number(budget.steps || DEFAULT_BUDGET.steps);
  const maxTools = Number(budget.toolCalls || DEFAULT_BUDGET.toolCalls);
  const maxMs = Number(budget.maxElapsedMs || budget.ms || DEFAULT_BUDGET.ms);
  const shouldEnforceGate = enforceUnderstandingGate !== undefined
    ? Boolean(enforceUnderstandingGate)
    : (Array.isArray(targetFiles) && targetFiles.length > 0);
  const transcript = [];
  const written = [];
  const deleted = [];
  const commandsExecuted = [];
  const errorSigs = [];
  const openedBrowserSessions = new Set();
  const effectiveAllowedPaths = Array.isArray(allowedPaths) ? [...allowedPaths] : null;
  const readSet = new Set([
    ...(Array.isArray(readFiles) ? readFiles : []),
    ...(Array.isArray(taskContext?.readFiles) ? taskContext.readFiles : []),
  ].map(norm).filter(Boolean));
  const readCache = new Map();
  let activeModel = projectModel;
  let activeContract = contract;
  let toolCalls = 0;
  let cacheHits = 0;
  let consecutiveReads = 0;
  let lastResult = null;
  let currentImpact = activeModel && targetFiles?.length ? analyzeImpact(activeModel, targetFiles) : null;
  let currentVerificationPlan = null;

  const invalidateReadCache = (rel) => {
    const n = norm(rel);
    for (const k of [...readCache.keys()]) {
      if (k === n || k.startsWith(`${n}|`)) readCache.delete(k);
    }
  };

  const recordCommand = (entry) => {
    commandsExecuted.push(entry);
    try {
      const targetCtx = taskContext || getActiveTaskContext();
      if (targetCtx) {
        updateTaskProgress({ commandsExecuted: [entry] }, targetCtx);
      }
    } catch { /* non-fatal */ }
  };

  const canWrite = (rel) => {
    const raw = String(rel || '').trim();
    const n = norm(raw);
    if (!n) return false;
    const access = validateWorkspaceWriteAccess([raw], { workspaceRoot: sourceDir, forbiddenPaths });
    if (!access.ok) return false;
    if (lease?.writes && Array.isArray(lease.writes) && lease.writes.length) {
      return lease.writes.some((w) => n === norm(w) || n.startsWith(norm(w).replace(/\*\*$/, '')));
    }
    if (effectiveAllowedPaths && effectiveAllowedPaths.length) {
      return effectiveAllowedPaths.some((a) => a === '**/*' || n === norm(a) || n.startsWith(String(a).replace(/\*\*$/, '')));
    }
    return true;
  };

  async function execTool(action) {
    const type = String(action?.type || action?.tool || '').toLowerCase();
    const args = action?.args || action || {};
    if (signal?.aborted) return { ok: false, code: 'CANCELLED' };

    if (type === 'read_file' || type === 'read') {
      const raw = String(args.path || args.file || '').trim();
      const rel = norm(raw);
      if (!rel || isForbiddenWorkspacePath(raw, forbiddenPaths) || isForbiddenWorkspacePath(rel, forbiddenPaths)) {
        return { ok: false, code: 'FORBIDDEN_PATH', path: rel, message: 'Reading protected or secret path is forbidden' };
      }
      const abs = safeJoin(sourceDir, rel);
      if (!abs) return { ok: false, code: 'PATH_DENIED', path: rel };
      try {
        const realRoot = await fs.realpath(sourceDir).catch(() => path.resolve(sourceDir));
        const realTarget = await fs.realpath(abs);
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
          return { ok: false, code: 'PATH_DENIED', path: rel, message: 'Symlink escapes workspace root' };
        }
        const st = await fs.stat(realTarget);
        if (st.isDirectory()) {
          return { ok: false, code: 'DIR_DENIED', path: rel, message: 'Path is a directory; use list_files instead' };
        }
        const startLine = Number.isInteger(Number(args.startLine)) && Number(args.startLine) > 0 ? Number(args.startLine) : null;
        const endLine = Number.isInteger(Number(args.endLine)) && Number(args.endLine) > 0 ? Number(args.endLine) : null;
        const maxBytes = Math.max(1024, Math.min(256_000, Number(args.maxBytes || 80_000)));
        const cacheKey = `${rel}|${startLine || ''}|${endLine || ''}|${maxBytes}`;
        const cached = readCache.get(cacheKey);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          cacheHits += 1;
          return { ...cached.payload, cached: true };
        }
        const rawText = await fs.readFile(realTarget, 'utf8');
        const safeFull = redactText(rawText);
        let content = safeFull;
        let truncated = false;
        let totalLines = 0;
        if (startLine !== null || endLine !== null) {
          const lines = safeFull.split(/\r?\n/);
          totalLines = lines.length;
          const s = Math.max(0, (startLine || 1) - 1);
          const e = endLine ? Math.min(lines.length, endLine) : lines.length;
          content = lines.slice(s, e).join('\n');
          truncated = s > 0 || e < lines.length;
        }
        if (content.length > maxBytes) {
          content = content.slice(0, maxBytes);
          truncated = true;
        }
        readSet.add(rel);
        const activeCtx = taskContext || getActiveTaskContext();
        if (activeCtx) {
          updateTaskProgress({
            readFiles: [rel],
            readFileMeta: { [rel]: { size: st.size, mtimeMs: st.mtimeMs, truncated } },
          }, activeCtx);
        }
        const payload = {
          ok: true,
          path: rel,
          content,
          truncated,
          ...(totalLines ? { totalLines } : {}),
        };
        readCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, payload });
        return payload;
      } catch (e) {
        return { ok: false, code: 'READ_FAIL', path: rel, message: String(e.message || e).slice(0, 160) };
      }
    }

    if (type === 'list_files') {
      const subDir = norm(args.dir || args.path || '');
      const limit = Math.max(1, Math.min(200, Number(args.limit || 80)));
      const pattern = args.pattern ? String(args.pattern).toLowerCase() : null;
      let files = Array.isArray(activeModel?.files) ? activeModel.files : [];
      if (!files.length) {
        // Minimal shallow walk fallback if no projectModel was supplied
        try {
          const targetDir = subDir ? safeJoin(sourceDir, subDir) : path.resolve(sourceDir);
          if (!targetDir) return { ok: false, code: 'PATH_DENIED', path: subDir };
          const entries = await fs.readdir(targetDir, { withFileTypes: true });
          files = entries
            .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
            .map((e) => norm(subDir ? `${subDir}/${e.name}${e.isDirectory() ? '/' : ''}` : `${e.name}${e.isDirectory() ? '/' : ''}`));
        } catch (e) {
          return { ok: false, code: 'LIST_FAIL', message: String(e.message || e).slice(0, 160) };
        }
      }
      const filtered = files.filter((f) => {
        if (subDir && !norm(f).startsWith(subDir.replace(/\/+$/, '') + '/') && norm(f) !== subDir) return false;
        if (pattern && !String(f).toLowerCase().includes(pattern)) return false;
        if (isForbiddenWorkspacePath(f, forbiddenPaths)) return false;
        return true;
      });
      return {
        ok: true,
        dir: subDir || '.',
        total: filtered.length,
        truncated: filtered.length > limit,
        files: filtered.slice(0, limit),
      };
    }

    if (type === 'search_code') {
      const rawQuery = String(args.query || args.pattern || '').trim();
      if (!rawQuery) return { ok: false, code: 'QUERY_REQUIRED', message: 'search_code requires a query string' };
      const limit = Math.max(1, Math.min(60, Number(args.limit || 25)));
      const isRegex = Boolean(args.regex);
      let matcher = null;
      if (isRegex) {
        try {
          matcher = new RegExp(rawQuery, args.caseSensitive ? '' : 'i');
        } catch (e) {
          return { ok: false, code: 'INVALID_REGEX', message: String(e.message || e).slice(0, 160) };
        }
      }
      const needle = args.caseSensitive ? rawQuery : rawQuery.toLowerCase();
      const candidates = Array.isArray(activeModel?.files) ? activeModel.files : [];
      const matches = [];
      for (const rel of candidates.slice(0, 300)) {
        if (matches.length >= limit) break;
        if (isForbiddenWorkspacePath(rel, forbiddenPaths)) continue;
        if (args.pathPrefix && !norm(rel).startsWith(norm(args.pathPrefix))) continue;
        const abs = safeJoin(sourceDir, rel);
        if (!abs) continue;
        try {
          const st = await fs.stat(abs);
          if (!st.isFile() || st.size > 256_000) continue;
          const text = await fs.readFile(abs, 'utf8');
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const hit = matcher ? matcher.test(line) : (args.caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle));
            if (hit) {
              matches.push({ path: rel, line: i + 1, text: redactText(line.trim()).slice(0, 220) });
              if (matches.length >= limit) break;
            }
          }
        } catch { /* skip unreadable */ }
      }
      return { ok: true, query: rawQuery, count: matches.length, truncated: matches.length >= limit, matches };
    }

    if (type === 'project_overview') {
      const brief = buildProjectIntelligenceBrief(activeModel, {
        query: args.query || goal,
        impact: currentImpact,
        maxChars: Math.max(400, Math.min(2400, Number(args.maxChars || 1600))),
      });
      const ranked = activeModel ? rankRelevantFiles(activeModel, args.query || goal, { limit: 10 }) : [];
      return {
        ok: Boolean(activeModel),
        brief,
        ecosystem: activeModel?.ecosystem || null,
        entrypoints: (activeModel?.entrypoints || []).slice(0, 10),
        rankedFiles: ranked,
      };
    }

    if (type === 'analyze_impact') {
      const files = Array.isArray(args.files) ? args.files : (args.path ? [args.path] : targetFiles);
      const impactRes = analyzeImpact(activeModel, files, {
        maxDepth: Math.max(1, Math.min(5, Number(args.maxDepth || 4))),
        protectedFiles: args.protectedFiles || activeContract?.scope?.forbiddenPaths || [],
      });
      currentImpact = impactRes;
      const activeCtx = taskContext || getActiveTaskContext();
      if (activeCtx) {
        updateTaskProgress({
          impactSummary: {
            riskLevel: impactRes.riskLevel,
            blastRadius: impactRes.blastRadius,
            layersImpacted: impactRes.layersImpacted,
            touchedProtected: impactRes.touchedProtected,
          },
        }, activeCtx);
      }
      return { ok: true, impact: impactRes };
    }

    if (type === 'query_memory') {
      const q = String(args.query || goal || '').trim();
      let memRes = null;
      if (projectMemory && typeof projectMemory.selectRelevantMemory === 'function' && projectKey) {
        memRes = projectMemory.selectRelevantMemory(projectKey, { query: q, targetFiles });
      } else if (projectMemoryData && typeof projectMemoryData === 'object') {
        memRes = selectRelevantMemoryFromData(projectMemoryData, { query: q, targetFiles });
      } else {
        memRes = { lessons: [], decisions: [], issues: [], rejected: [], appliedIds: [] };
      }
      if (memRes?.appliedIds?.length) {
        const activeCtx = taskContext || getActiveTaskContext();
        if (activeCtx) updateTaskProgress({ memoryApplied: memRes.appliedIds }, activeCtx);
      }
      return { ok: true, memory: memRes };
    }

    if (type === 'apply_edit' || type === 'edit') {
      const edits = Array.isArray(args.edits) ? args.edits : [args];
      const filtered = edits.filter((e) => canWrite(e.path));
      if (!filtered.length) return { ok: false, code: 'LEASE_DENIED', message: 'No edits within lease/scope' };
      // If full content provided and file exists, try preferSearchReplace
      const normalized = [];
      for (const e of filtered) {
        if (e.content && !e.search) {
          const abs = safeJoin(sourceDir, norm(e.path));
          let old = null;
          try { old = await fs.readFile(abs, 'utf8'); } catch { /* create */ }
          if (old != null) {
            const pref = preferSearchReplace(old, e.content, e.path);
            if (pref) normalized.push(pref);
            else normalized.push(e);
          } else {
            normalized.push({ ...e, create: true });
          }
        } else {
          normalized.push(e);
        }
      }
      const out = await applyEdits(sourceDir, normalized);
      for (const w of out.written) invalidateReadCache(w);
      written.push(...out.written);
      return { ok: out.errors.length === 0 && out.written.length > 0, ...out };
    }

    if (type === 'create_file') {
      if (!canWrite(args.path)) return { ok: false, code: 'LEASE_DENIED' };
      const out = await applyEdits(sourceDir, [{ path: args.path, content: args.content || '', create: true }]);
      for (const w of out.written) invalidateReadCache(w);
      written.push(...out.written);
      return { ok: out.written.length > 0, ...out };
    }

    if (type === 'delete_file' || type === 'remove_file') {
      const raw = String(args.path || args.file || '').trim();
      const rel = norm(raw);
      if (!canWrite(raw)) return { ok: false, code: 'LEASE_DENIED', path: rel, message: 'Delete blocked by workspace/scope policy' };
      const abs = safeJoin(sourceDir, rel);
      if (!abs) return { ok: false, code: 'PATH_DENIED', path: rel };
      try {
        const realRoot = await fs.realpath(sourceDir).catch(() => path.resolve(sourceDir));
        const st = await fs.lstat(abs);
        if (st.isSymbolicLink()) return { ok: false, code: 'SYMLINK_DENIED', path: rel, message: 'Refusing to delete symbolic link' };
        if (st.isDirectory()) return { ok: false, code: 'DIR_DENIED', path: rel, message: 'Refusing to delete directory' };
        const realParent = await fs.realpath(path.dirname(abs));
        if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
          return { ok: false, code: 'PATH_DENIED', path: rel };
        }
        await fs.unlink(abs);
        invalidateReadCache(rel);
        deleted.push(rel);
        return { ok: true, path: rel, deleted: true };
      } catch (e) {
        return { ok: false, code: e?.code === 'ENOENT' ? 'NOT_FOUND' : 'DELETE_FAIL', path: rel, message: String(e?.message || e).slice(0, 160) };
      }
    }

    if (type === 'run_command' || type === 'exec') {
      const named = args.named || args.command;
      const cmdArgs = Array.isArray(args.args) ? args.args : [];
      if (named && typeof named === 'string' && !named.includes(' ')) {
        // Named command path (preferred)
        const resolved = resolveNamedCommand(named, cmdArgs, { projectRoot: sourceDir });
        if (!resolved?.ok) {
          recordCommand({ command: named, args: cmdArgs, ok: false, code: 'POLICY_DENY', at: new Date().toISOString() });
          return { ok: false, code: 'POLICY_DENY', message: resolved?.reason || 'Command not allowed' };
        }
        try {
          const result = await execNamed(named, cmdArgs, {
            projectRoot: sourceDir,
            cwd: sourceDir,
            timeoutMs: Math.min(Number(args.timeoutMs || 60_000), 120_000),
            signal,
          });
          const ok = result?.code === 0 || result?.ok === true;
          recordCommand({ command: named, args: cmdArgs, ok, code: result?.code, at: new Date().toISOString() });
          return {
            ok,
            code: result?.code,
            stdout: String(result?.stdout || '').slice(-4000),
            stderr: String(result?.stderr || '').slice(-4000),
            named,
          };
        } catch (e) {
          recordCommand({ command: named, args: cmdArgs, ok: false, code: 'EXEC_FAIL', at: new Date().toISOString() });
          return { ok: false, code: 'EXEC_FAIL', message: String(e.message || e).slice(0, 240) };
        }
      }
      // Raw argv — still must pass validateCommand
      const argv = Array.isArray(args.argv) ? args.argv : String(args.cmd || '').split(/\s+/).filter(Boolean);
      const v = validateCommand(argv, { cwd: sourceDir, projectRoot: sourceDir });
      if (!v?.ok) {
        recordCommand({ argv, ok: false, code: 'POLICY_DENY', at: new Date().toISOString() });
        return { ok: false, code: 'POLICY_DENY', message: v?.reason || 'Command rejected by Exec Policy' };
      }
      try {
        const result = await execControlled(argv, {
          cwd: sourceDir,
          projectRoot: sourceDir,
          timeoutMs: Math.min(Number(args.timeoutMs || 60_000), 120_000),
          signal,
        });
        const ok = result?.code === 0;
        recordCommand({ argv, ok, code: result?.code, at: new Date().toISOString() });
        return {
          ok,
          code: result?.code,
          stdout: String(result?.stdout || '').slice(-4000),
          stderr: String(result?.stderr || '').slice(-4000),
        };
      } catch (e) {
        recordCommand({ argv, ok: false, code: 'EXEC_FAIL', at: new Date().toISOString() });
        return { ok: false, code: 'EXEC_FAIL', message: String(e.message || e).slice(0, 240) };
      }
    }

    if (type === 'syntax_check' || type === 'cheap_gate') {
      const files = args.files || written.slice(-20);
      return runCheapGate(sourceDir, files);
    }

    if (type === 'inspect_app_db') {
      try {
        const inspection = await inspectAppDatabase(sourceDir, {
          sampleLimit: Math.max(0, Math.min(20, Number(args.sampleLimit ?? 10))),
        });
        const seedDrift = args.includeSeedDrift === false
          ? null
          : await detectSeedDrift(sourceDir, { dbInspection: inspection }).catch(() => null);
        return { ...inspection, ...(seedDrift ? { seedDrift } : {}) };
      } catch (e) {
        return { ok: false, code: 'DB_INSPECT_FAIL', message: String(e?.message || e).slice(0, 200) };
      }
    }

    if (type === 'fetch_preview_api') {
      if (!previewUrl) return { ok: false, code: 'NO_PREVIEW_URL', message: 'No previewUrl provided to action loop' };
      const reqPath = String(args.path || '').trim();
      if (!reqPath.startsWith('/') || reqPath.startsWith('//')) {
        return { ok: false, code: 'INVALID_PATH', message: 'path must start with a single "/"' };
      }
      const method = String(args.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        return { ok: false, code: 'METHOD_DENIED', message: 'fetch_preview_api only supports read-only GET or HEAD' };
      }
      const baseCheck = validateBrowserUrl(previewUrl, { allowExternal: false });
      if (!baseCheck.ok) return { ok: false, code: baseCheck.code, message: baseCheck.reason };
      const target = new URL(reqPath, baseCheck.origin);
      if (target.origin !== baseCheck.origin) {
        return { ok: false, code: 'ORIGIN_MISMATCH', message: 'Resolved request escapes preview origin' };
      }
      try {
        const timeoutMs = Math.max(1000, Math.min(10_000, Number(args.timeoutMs || 5000)));
        const resp = await fetch(target.toString(), {
          method,
          headers: { accept: 'application/json, text/plain' },
          redirect: 'manual',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
        const raw = method === 'HEAD' ? '' : (await resp.text()).slice(0, 128 * 1024);
        const safeText = redactText(raw);
        let json = null;
        try { json = raw ? JSON.parse(safeText) : null; } catch { /* non-json */ }
        return {
          ok: resp.ok,
          status: resp.status,
          path: reqPath,
          contentType: resp.headers.get('content-type') || '',
          json,
          text: json ? undefined : safeText.slice(0, 4000),
          truncated: raw.length >= 128 * 1024,
        };
      } catch (e) {
        return { ok: false, code: 'FETCH_FAIL', path: reqPath, message: String(e?.message || e).slice(0, 200) };
      }
    }

    if (type === 'request_scope_expansion') {
      const res = proposeAndApplyScopeExpansion({
        contract: activeContract,
        requestedPaths: args.paths || args.requestedPaths || (args.path ? [args.path] : []),
        reason: args.reason || '',
        projectModel,
        workspaceRoot: sourceDir,
        forbiddenPaths,
        evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [],
        actor: 'action-loop',
        taskContext: taskContext || getActiveTaskContext(),
        cfg,
      });
      if (res.contract) activeContract = res.contract;
      if (res.ok && effectiveAllowedPaths && Array.isArray(res.addedPaths)) {
        for (const p of res.addedPaths) {
          if (!effectiveAllowedPaths.includes(p)) effectiveAllowedPaths.push(p);
        }
      }
      return res;
    }

    if (BROWSER_TOOL_SET.has(type)) {
      const res = await runBrowserTool(type, args, {
        defaultUrl: previewUrl,
        evidenceDir,
        allowExternal: allowExternalBrowser,
      });
      if (type === 'browser_start' && res?.ok && res?.sessionId) {
        openedBrowserSessions.add(res.sessionId);
      } else if (type === 'browser_close' && args?.sessionId) {
        openedBrowserSessions.delete(args.sessionId);
      }
      return res;
    }

    return { ok: false, code: 'UNKNOWN_TOOL', type };
  }

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (signal?.aborted) break;
      if (Date.now() - started > maxMs) {
        lastResult = { ok: false, code: 'TIMEOUT', message: 'Action loop time budget exhausted' };
        break;
      }
      if (toolCalls >= maxTools) break;

      const understanding = (shouldEnforceGate && activeModel && Array.isArray(targetFiles) && targetFiles.length > 0)
        ? understandingGate(activeModel, {
            affectedFiles: targetFiles,
            alreadyRead: [...readSet],
            minCoverage,
            impact: currentImpact,
          })
        : null;

      const decision = governorDecide({
        taskContext,
        projectModel: activeModel,
        understanding,
        impact: currentImpact,
        lastResult,
        errorSignatures: errorSigs,
        attempt: step,
        budgetRemaining: maxSteps - step,
        toolBudgetRemaining: maxTools - toolCalls,
        consecutiveReads,
        maxResearchStreak,
        readCount: readSet.size,
        planComplete: false,
      });
      onProgress({ type: 'governor', step, decision, understanding });

      if (['wait_provider', 'stop_budget', 'stop_no_progress'].includes(decision.action)) {
        return {
          ok: false,
          stopped: true,
          reason: decision.reason,
          action: decision.action,
          written: [...new Set(written)],
          deleted: [...new Set(deleted)],
          readFiles: [...readSet],
          commandsExecuted,
          contract: activeContract,
          impact: currentImpact,
          verificationPlan: currentVerificationPlan,
          projectModel: activeModel,
          transcript,
          toolCalls,
          metrics: { cacheHits, toolCalls, steps: transcript.length, readCount: readSet.size },
        };
      }

      if (!callModel) {
        break;
      }

      const modelOut = await callModel({
        step,
        goal,
        transcript: compactTranscriptForModel(transcript, 6),
        written: [...new Set(written)],
        deleted: [...new Set(deleted)],
        readFiles: [...readSet],
        decision,
        understanding,
        impact: currentImpact,
      });

      const actions = Array.isArray(modelOut?.tool_actions)
        ? modelOut.tool_actions
        : Array.isArray(modelOut?.actions)
          ? modelOut.actions
          : [];

      // Legacy files[] support → convert to apply_edit
      if (!actions.length && Array.isArray(modelOut?.files) && modelOut.files.length) {
        actions.push({ type: 'apply_edit', edits: modelOut.files.map((f) => ({ path: f.path, content: f.content })) });
      }

      if (!actions.length) {
        lastResult = { ok: true, code: 'DONE', summary: modelOut?.summary || 'No more tools requested' };
        break;
      }

      const batchResults = [];
      const writtenThisStep = [];
      let stepHadWrite = false;
      let stepOnlyReads = true;

      for (const act of actions.slice(0, Math.max(0, maxTools - toolCalls))) {
        const actType = String(act.type || act.tool || '').toLowerCase();
        if (blocksWrites(decision) && WRITE_TOOL_TYPES.has(actType)) {
          stepOnlyReads = false;
          batchResults.push({ action: act, result: { ok: false, code: 'GOVERNOR_BLOCK', reason: decision.reason } });
          continue;
        }
        const beforeWrittenLen = written.length;
        const result = await execTool(act);
        toolCalls += 1;
        if (!READ_TOOL_TYPES.has(actType)) stepOnlyReads = false;
        if (written.length > beforeWrittenLen) {
          stepHadWrite = true;
          writtenThisStep.push(...written.slice(beforeWrittenLen));
        }
        batchResults.push({ action: { type: act.type || act.tool, path: act.path || act.args?.path }, result });
        if (!result.ok) {
          errorSigs.push(errorSignature(result));
        }
        lastResult = result;
      }
      if (stepOnlyReads && batchResults.length > 0) consecutiveReads += 1;
      else consecutiveReads = 0;

      transcript.push({ step, decision: decision.action, results: batchResults });
      onProgress({ type: 'tools', step, count: batchResults.length, toolCalls });

      // Targeted mid-loop cheap gate strictly on files written in THIS step
      const freshWritten = [...new Set(writtenThisStep)].filter((f) => !deleted.includes(f));
      if (freshWritten.length) {
        const gate = await runCheapGate(sourceDir, freshWritten);
        if (!gate.ok) {
          errorSigs.push(errorSignature({ code: 'CHEAP_GATE', message: gate.failures?.[0]?.code }));
          lastResult = { ok: false, code: 'CHEAP_GATE', failures: gate.failures };
        }
        if (autoRefreshModel && activeModel && stepHadWrite) {
          try {
            activeModel = await refreshProjectModel(sourceDir, activeModel, { cacheDir });
            currentImpact = analyzeImpact(activeModel, [...new Set(written)].filter((f) => !deleted.includes(f)));
          } catch { /* non-fatal */ }
        }
      }
    }

    const activeWritten = [...new Set(written)].filter((f) => !deleted.includes(f));
    const finalGate = activeWritten.length ? await runCheapGate(sourceDir, activeWritten) : { ok: true, evidenceIds: [] };
    if (activeWritten.length && activeModel) {
      currentImpact = analyzeImpact(activeModel, activeWritten);
      currentVerificationPlan = buildVerificationPlan({
        impact: currentImpact,
        projectModel: activeModel,
        touchedFiles: activeWritten,
        request: goal,
      });
    }
    return {
      ok: finalGate.ok && !['TIMEOUT', 'STOP_NO_PROGRESS'].includes(String(lastResult?.code || '')),
      written: [...new Set(written)],
      deleted: [...new Set(deleted)],
      readFiles: [...readSet],
      commandsExecuted,
      contract: activeContract,
      impact: currentImpact,
      verificationPlan: currentVerificationPlan,
      projectModel: activeModel,
      transcript,
      toolCalls,
      steps: transcript.length,
      cheapGate: finalGate,
      lastResult,
      metrics: { cacheHits, toolCalls, steps: transcript.length, readCount: readSet.size },
    };
  } finally {
    for (const sid of openedBrowserSessions) {
      await browserClose({ sessionId: sid }).catch(() => {});
    }
    openedBrowserSessions.clear();
  }
}

export default { runActionLoop };
