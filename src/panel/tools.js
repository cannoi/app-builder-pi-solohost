/**
 * Strictly READ-ONLY inspection tools for AI Panel (P2 & P13).
 * Zero write methods, zero shell execution.
 * Workspace isolation + symlink/traversal/secret protection + token-aware caps + redaction.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { redactDeep, redactText, capText } from './redact.js';
import { GENERAL_PROJECT_KEY } from './memory.js';
import {
  getProjectIndex,
  whoServesFile,
  buildFileOutline,
  isSafeRelPathSegments,
  truncateList,
} from '../services/project-index.js';
import { rankFilesV2, renderWindowed, queryTerms } from '../services/project-context-resolver.js';
import { createProjectContext } from '../upe/project-context.js';
import { recordUnifiedToolOperation } from '../upe/runtime.js';
import {
  readPreviewEvidence,
  filterPreviewLogs,
  readBrowserChecks,
  saveBrowserCheckReport,
  buildUntrustedEvidenceBundle,
} from '../runtime/preview-evidence.js';
import { resolveUpstream } from '../runtime/preview-gateway.js';
import { inspectAppDatabase, detectSeedDrift } from '../runtime/app-data-inspector.js';
import { verifyRealBackendContract } from '../quality/backend-contract.js';
import { checkGeneratedCodeSafety } from '../testing/engine.js';
import { detectAppProfile } from '../runtime/runtime-orchestrator.js';
import { BROWSER_TOOL_NAMES, runBrowserTool } from '../qa/browser/session.js';
import { webSearchTool, webReadTool } from '../agent/tools/web-research.js';
import { runIntelTool } from '../agent/tools/project-intel-tools.js';
import { buildProjectModel, analyzeImpact, isProjectModelStale, refreshProjectModel } from '../agent/project-model.js';
import {
  extractRuntimeArchitectureSignals,
  findSymbolCallers,
  traceExecutionFlow,
  buildProjectIntelligenceMap,
  updateProjectIntelligenceMapIncremental,
  formatIntelligenceMapSummary,
  INTELLIGENCE_MAP_FILE,
} from './diagnosis.js';

const INTERACTIVE_BROWSER_TOOL_SET = new Set(BROWSER_TOOL_NAMES);

const DEFAULT_MAX_BYTES = 20 * 1024;
const FORBIDDEN_PATH_RE = /(^|\/)(\.env(\.(?!example$|sample$|template$).+)?|\.git|node_modules|id_rsa|id_ed25519|.*credentials.*\.json|.*secret.*\.json)$|\.(pem|key|p12|pfx|crt|jks|keystore)$/i;

export function isSensitiveRelPath(rel = '') {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  if (/(^|\/)\.env\.(example|sample|template)$/i.test(norm)) return false;
  return FORBIDDEN_PATH_RE.test(norm);
}

async function resolveSafeProjectFile(sourceDir, relPath) {
  const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!isSafeRelPathSegments(cleanRel)) {
    throw Object.assign(new Error('Path traversal is forbidden.'), { code: 'FORBIDDEN_PATH' });
  }
  if (isSensitiveRelPath(cleanRel)) {
    throw Object.assign(new Error(`Access to sensitive path blocked: ${cleanRel}`), { code: 'SENSITIVE_PATH' });
  }
  const realRoot = await fs.realpath(sourceDir).catch(() => path.resolve(sourceDir));
  const candidate = path.resolve(realRoot, cleanRel);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error('Path escapes project root.'), { code: 'FORBIDDEN_PATH' });
  }
  const lstat = await fs.lstat(candidate).catch(() => null);
  if (!lstat) {
    throw Object.assign(new Error(`File not found: ${cleanRel}`), { code: 'NOT_FOUND' });
  }
  if (lstat.isSymbolicLink()) {
    const target = await fs.realpath(candidate).catch(() => '');
    if (!target || (!target.startsWith(realRoot + path.sep) && target !== realRoot)) {
      throw Object.assign(new Error('Symlink outside project root blocked.'), { code: 'SYMLINK_ESCAPE' });
    }
  }
  const realTarget = await fs.realpath(candidate).catch(() => candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error('Resolved path escapes project root.'), { code: 'FORBIDDEN_PATH' });
  }
  return { full: realTarget, rel: cleanRel, root: realRoot };
}

function globToRegex(globPattern) {
  const p = String(globPattern || '').trim().replace(/\\/g, '/');
  if (!p) return null;
  let re = '^';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') {
        re += p[i + 2] === '/' ? '(?:.*/)?' : '.*';
        i += p[i + 2] === '/' ? 2 : 1;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  try {
    return new RegExp(re, 'i');
  } catch {
    return null;
  }
}

async function runPool(items, concurrency, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const cur = i++;
      results[cur] = await fn(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

function computeSimpleDiff(oldText, newText, relPath) {
  const oldLines = String(oldText || '').split('\n');
  const newLines = String(newText || '').split('\n');
  const maxCheck = Math.min(oldLines.length, newLines.length);
  let start = 0;
  while (start < maxCheck && oldLines[start] === newLines[start]) start++;
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }
  const removedSlice = oldLines.slice(start, Math.min(endOld + 1, start + 18)).map((l) => `- ${l}`);
  const addedSlice = newLines.slice(start, Math.min(endNew + 1, start + 18)).map((l) => `+ ${l}`);
  return {
    path: relPath,
    lineStart: start + 1,
    removedCount: Math.max(0, endOld - start + 1),
    addedCount: Math.max(0, endNew - start + 1),
    hunk: [...removedSlice, ...addedSlice].join('\n').slice(0, 1200),
  };
}

export class PanelReadTools {
  constructor({ projects = null, jobs = null, db = null, snapshots = null, runner = null, memory = null, playwrightFn = null, previewCheckFn = null, ai = null, cfg = null, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    this.projects = projects;
    this.jobs = jobs;
    this.db = db;
    this.snapshots = snapshots;
    this.runner = runner;
    this.memory = memory;
    this.playwrightFn = playwrightFn;
    this.previewCheckFn = previewCheckFn;
    this.ai = ai;
    this.cfg = cfg;
    this.maxBytes = maxBytes;
  }

  #resolveTargetProject(args = {}, { boundProjectKey = GENERAL_PROJECT_KEY, allowCrossProject = false, userRequested = false } = {}) {
    const requestedId = String(args.projectId || args.id || '').trim();
    const bound = String(boundProjectKey || GENERAL_PROJECT_KEY).trim();

    const targetId = requestedId || (bound !== GENERAL_PROJECT_KEY ? bound : '');
    if (!targetId) {
      throw Object.assign(new Error('No project selected for inspection.'), { code: 'NO_PROJECT' });
    }
    if (!this.projects?.get) {
      throw Object.assign(new Error('Project store unavailable.'), { code: 'UNAVAILABLE' });
    }
    const boundProject = bound !== GENERAL_PROJECT_KEY ? this.projects.get(bound) : null;
    const isSameAsBound = (p) => {
      if (!p || bound === GENERAL_PROJECT_KEY) return false;
      if (boundProject) return p.id === boundProject.id;
      return p.id === bound || p.slug === bound;
    };

    const project = this.projects.get(targetId);
    if (!project) {
      if (bound !== GENERAL_PROJECT_KEY && requestedId && requestedId !== bound && !(allowCrossProject && userRequested)) {
        throw Object.assign(new Error(`Cross-project access blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
      }
      throw Object.assign(new Error(`Project not found: ${targetId}`), { code: 'NOT_FOUND' });
    }
    const crossProject = bound !== GENERAL_PROJECT_KEY && !isSameAsBound(project);
    if (crossProject && !(allowCrossProject && userRequested)) {
      throw Object.assign(new Error(`Cross-project access blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
    }
    return {
      project,
      crossProjectSource: crossProject ? project.name || project.id : null,
    };
  }

  getProjectContext(args = {}, opts = {}) {
    const { project } = this.#resolveTargetProject(args, opts);
    return createProjectContext(this.projects.sourceDir(project.slug));
  }

  async resolveLivePreviewUrl(project, runtime = null, { verifyTcp = false } = {}) {
    if (!project) return { url: null, source: null, isLive: false };
    const normalize = (raw) => {
      const s = String(raw || '').trim();
      if (!s || !/^https?:\/\//i.test(s)) return null;
      return s.endsWith('/') ? s : `${s}/`;
    };
    const isPortOpen = (urlStr) => new Promise((resolve) => {
      try {
        const u = new URL(urlStr);
        const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        if (!port || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname.toLowerCase())) {
          resolve(true);
          return;
        }
        const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname.replace(/^\[|\]$/g, '');
        const sock = net.connect({ host, port });
        const done = (ok) => {
          sock.removeAllListeners();
          try { sock.destroy(); } catch { /* ignore */ }
          resolve(ok);
        };
        sock.setTimeout(600, () => done(false));
        sock.once('connect', () => done(true));
        sock.once('error', () => done(false));
      } catch {
        resolve(false);
      }
    });

    const slug = String(project.slug || '').trim();
    if (slug) {
      const gwUrl = normalize(resolveUpstream(slug));
      if (gwUrl) {
        if (!verifyTcp || await isPortOpen(gwUrl)) {
          return { url: gwUrl, source: 'preview-gateway', isLive: true };
        }
      }
    }
    if (slug && typeof this.runner?.appStatus === 'function') {
      const st = await this.runner.appStatus({ projectSlug: slug }).catch(() => null);
      if (st && st.status && st.status !== 'stopped' && st.status !== 'failed') {
        const stUrl = normalize(st.url || st.previewUrl || (st.hostPort ? `http://127.0.0.1:${st.hostPort}/` : null) || (st.port ? `http://127.0.0.1:${st.port}/` : null));
        if (stUrl && (!verifyTcp || await isPortOpen(stUrl))) {
          return { url: stUrl, source: 'runner.appStatus', isLive: true };
        }
      }
    }
    const meta = runtime !== undefined && runtime !== null
      ? runtime
      : await this.projects?.readMetadata?.(project, 'runtime.json', null).catch(() => null);
    const metaPort = meta?.hostPort || meta?.port || null;
    const metaUrl = normalize(meta?.previewUrl || meta?.url || (metaPort ? `http://127.0.0.1:${metaPort}/` : null));
    if (metaUrl) {
      const open = verifyTcp ? await isPortOpen(metaUrl) : null;
      return {
        url: open === false ? null : metaUrl,
        staleUrl: open === false ? metaUrl : null,
        source: 'runtime.json',
        isLive: open === true,
      };
    }
    return { url: null, source: null, isLive: false };
  }

  async run(toolName, args = {}, opts = {}) {
    const name = String(toolName || '').trim();
    const raw = await this.#execute(name, args || {}, opts);
    recordUnifiedToolOperation({
      tool: 'panel-read-tools',
      operation: name === 'read_file' ? 'read' : name,
      target: String(args?.path || args?.file || args?.query || args?.projectId || '').slice(0, 120) || null,
      status: 'COMPLETED',
      summary: `Executed read tool ${name}`,
    });
    const redacted = redactDeep(raw);
    const serialized = JSON.stringify(redacted);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxBytes) {
      const capped = capText(serialized, this.maxBytes - 200);
      return {
        tool: name,
        truncated: true,
        omittedReason: `Response exceeded ${this.maxBytes} byte cap`,
        totalBytes: Buffer.byteLength(serialized, 'utf8'),
        preview: capped.text,
      };
    }
    return redacted;
  }

  async #readSingleFile(sourceDir, relInput, { startLine = null, endLine = null, query = '', windowed = false, perFileMaxChars = 12000 } = {}) {
    const { full, rel } = await resolveSafeProjectFile(sourceDir, relInput);
    const text = await fs.readFile(full, 'utf8');
    const lines = text.split('\n');
    const totalLines = lines.length;

    if (startLine != null || endLine != null) {
      const start = Math.max(1, Number(startLine || 1));
      const end = Math.min(totalLines, Number(endLine || Math.min(totalLines, start + 249)));
      const sliceLines = lines.slice(start - 1, end);
      const slice = sliceLines.join('\n');
      const capped = capText(slice, perFileMaxChars);
      const omittedRanges = [];
      if (start > 1) omittedRanges.push(`1-${start - 1}`);
      if (end < totalLines) omittedRanges.push(`${end + 1}-${totalLines}`);
      return {
        path: rel,
        startLine: start,
        endLine: end,
        totalLines,
        truncated: capped.truncated || omittedRanges.length > 0,
        omittedRanges,
        content: capped.text,
      };
    }

    if (!windowed && text.length <= perFileMaxChars && totalLines <= 260) {
      return {
        path: rel,
        startLine: 1,
        endLine: totalLines,
        totalLines,
        truncated: false,
        omittedRanges: [],
        content: text,
      };
    }

    // Windowed mode or large file: outline + relevant windows with omitted line ranges named explicitly
    const terms = queryTerms(query || '');
    const win = renderWindowed(rel, text, perFileMaxChars, terms);
    return {
      path: rel,
      startLine: 1,
      endLine: totalLines,
      totalLines,
      truncated: true,
      mode: 'windowed',
      outline: buildFileOutline(rel, text).slice(0, 50),
      content: win.body,
    };
  }

  async #execute(name, args, opts) {
    if (INTERACTIVE_BROWSER_TOOL_SET.has(name)) {
      let project = null;
      let crossProjectSource = null;
      try {
        const resolvedTarget = this.#resolveTargetProject(args, opts);
        project = resolvedTarget?.project || null;
        crossProjectSource = resolvedTarget?.crossProjectSource || null;
      } catch { /* sessionId-only follow-up calls without active project remain allowed */ }
      let defaultUrl = null;
      if (name === 'browser_start' && !args?.url && project) {
        const resolved = await this.resolveLivePreviewUrl(project, undefined, { verifyTcp: false }).catch(() => ({ url: null }));
        defaultUrl = resolved?.url || null;
      }
      const evidenceDir = path.join(
        this.cfg?.workspaceDir || path.join(process.cwd(), 'data'),
        'browser-qa-evidence',
        String(project?.slug || project?.id || 'general'),
      );
      const report = await runBrowserTool(
        name,
        { ...(args || {}), ...(defaultUrl && !args?.url ? { url: defaultUrl } : {}) },
        { projectId: project?.id || null, defaultUrl, evidenceDir, allowExternal: false },
      );
      const bundle = buildUntrustedEvidenceBundle(name, report);
      return {
        ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
        ...(project?.id ? { projectId: project.id } : {}),
        ...report,
        approxTokens: bundle.approxTokens,
        truncatedByTokenCap: bundle.truncated,
        fenced: bundle.fenced,
      };
    }

    switch (name) {
      case 'list_projects': {
        const list = typeof this.projects?.list === 'function' ? this.projects.list() : [];
        const trunc = truncateList(list, 60);
        return {
          projects: trunc.items.map((p) => ({
            id: p.id,
            slug: p.slug,
            name: p.name,
            status: p.status,
            version: p.version,
            updated_at: p.updated_at,
          })),
          total: trunc.total,
          truncated: trunc.truncated,
          omitted: trunc.omitted,
        };
      }

      case 'get_project': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          id: project.id,
          slug: project.slug,
          name: project.name,
          idea: redactText(String(project.idea || '').slice(0, 1500)),
          status: project.status,
          version: project.version,
          stack: project.stack || {},
          updated_at: project.updated_at,
        };
      }

      case 'project_stats': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const index = await getProjectIndex(sourceDir, { force: Boolean(args.force) });
        const dirsTrunc = truncateList(index.topDirectories, 20);
        const largeTrunc = truncateList(index.largestFiles, 12);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          sourceHash: index.sourceHash,
          fileCount: index.fileCount,
          totalBytes: index.totalBytes,
          totalLines: index.totalLines,
          byClass: index.byClass,
          byExtension: index.byExtension,
          topDirectories: dirsTrunc.items,
          topDirectoriesTruncated: dirsTrunc.truncated,
          topDirectoriesTotal: dirsTrunc.total,
          largestFiles: largeTrunc.items,
          largestFilesTruncated: largeTrunc.truncated,
          largestFilesTotal: largeTrunc.total,
          stack: index.stack,
          theme: index.theme,
          served: index.served,
        };
      }

      case 'tree': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const index = await getProjectIndex(sourceDir, { force: Boolean(args.force ?? args.fresh) });
        const prefix = String(args.prefix || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const globRe = args.glob ? globToRegex(args.glob) : null;
        const allPaths = index.files
          .filter((f) => !isSensitiveRelPath(f.path))
          .filter((f) => (!prefix || f.path.startsWith(prefix)))
          .filter((f) => (!globRe || globRe.test(f.path)))
          .map((f) => ({ path: f.path, size: f.size, lineCount: f.lineCount, class: f.class }));

        const limit = Math.max(1, Math.min(400, Number(args.limit) || 180));
        const trunc = truncateList(allPaths, limit);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          sourceHash: index.sourceHash,
          files: trunc.items.map((f) => f.path),
          entries: trunc.items,
          total: trunc.total,
          truncated: trunc.truncated,
          omitted: trunc.omitted,
        };
      }

      case 'read_file': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const paths = Array.isArray(args.paths) ? args.paths.filter(Boolean).slice(0, 16) : null;
        if (paths && paths.length > 0) {
          const perFileBudget = Math.max(2000, Math.floor((this.maxBytes - 1200) / paths.length));
          const files = await Promise.all(paths.map(async (item) => {
            const relInput = typeof item === 'string' ? item : (item.path || item.file);
            const s = typeof item === 'object' ? item.startLine : args.startLine;
            const e = typeof item === 'object' ? item.endLine : args.endLine;
            const q = typeof item === 'object' ? (item.query || args.query) : args.query;
            try {
              return await this.#readSingleFile(sourceDir, relInput, {
                startLine: s ?? null,
                endLine: e ?? null,
                query: q || '',
                windowed: Boolean(args.windowed),
                perFileMaxChars: perFileBudget,
              });
            } catch (err) {
              return { path: String(relInput || ''), error: err.message, code: err.code || 'READ_ERROR' };
            }
          }));
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            files,
            truncated: files.some((f) => Boolean(f.truncated)),
          };
        }

        const single = await this.#readSingleFile(sourceDir, args.path || args.file || '', {
          startLine: args.startLine ?? null,
          endLine: args.endLine ?? null,
          query: args.query || '',
          windowed: Boolean(args.windowed),
          perFileMaxChars: Math.min(this.maxBytes - 1024, 14000),
        });
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...single,
        };
      }

      case 'search_code': {
        const query = String(args.query || '').trim();
        if (!query) throw Object.assign(new Error('query is required'), { code: 'BAD_INPUT' });
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const index = await getProjectIndex(sourceDir, { force: Boolean(args.force ?? args.fresh) });

        let matcher = null;
        if (args.regex) {
          try {
            matcher = new RegExp(query, args.caseSensitive ? 'g' : 'gi');
          } catch (err) {
            throw Object.assign(new Error(`Invalid regex: ${err.message}`), { code: 'BAD_INPUT' });
          }
        }
        const qLower = query.toLowerCase();
        const globRe = args.glob ? globToRegex(args.glob) : null;
        const contextLines = Math.max(0, Math.min(4, Number(args.contextLines) || 0));
        const maxMatches = Math.max(1, Math.min(80, Number(args.limit) || 35));
        const maxFileBytes = Math.min(1024 * 1024, Math.max(50_000, Number(args.maxFileBytes) || 512_000));

        const skippedFiles = [];
        const searchable = [];
        for (const entry of index.files) {
          if (globRe && !globRe.test(entry.path)) continue;
          if (isSensitiveRelPath(entry.path)) {
            skippedFiles.push({ path: entry.path, reason: 'sensitive' });
            continue;
          }
          if (entry.class === 'generated') {
            skippedFiles.push({ path: entry.path, reason: 'generated' });
            continue;
          }
          if (entry.isBinary) {
            skippedFiles.push({ path: entry.path, reason: 'binary' });
            continue;
          }
          if (entry.size > maxFileBytes) {
            skippedFiles.push({ path: entry.path, reason: `size>${maxFileBytes}` });
            continue;
          }
          searchable.push(entry);
        }

        const allMatches = [];
        await runPool(searchable, 16, async (entry) => {
          let body = '';
          try {
            const safe = await resolveSafeProjectFile(sourceDir, entry.path);
            body = await fs.readFile(safe.full, 'utf8');
          } catch (err) {
            skippedFiles.push({ path: entry.path, reason: err.code || 'unreadable' });
            return;
          }
          const lines = body.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            let hit = false;
            if (matcher) {
              matcher.lastIndex = 0;
              hit = matcher.test(line);
            } else {
              hit = args.caseSensitive ? line.includes(query) : line.toLowerCase().includes(qLower);
            }
            if (hit) {
              const rec = {
                path: entry.path,
                line: i + 1,
                text: redactText(line).slice(0, 220),
              };
              if (contextLines > 0) {
                rec.context = {
                  before: lines.slice(Math.max(0, i - contextLines), i).map((l) => redactText(l).slice(0, 160)),
                  after: lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map((l) => redactText(l).slice(0, 160)),
                };
              }
              allMatches.push(rec);
            }
          }
        });

        allMatches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
        const matchTrunc = truncateList(allMatches, maxMatches);
        const skippedTrunc = truncateList(skippedFiles, 35);

        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          sourceHash: index.sourceHash,
          query,
          regex: Boolean(args.regex),
          glob: args.glob || null,
          scannedFiles: searchable.length,
          totalMatches: matchTrunc.total,
          truncated: matchTrunc.truncated,
          omittedMatches: matchTrunc.omitted,
          matches: matchTrunc.items,
          skippedFiles: skippedTrunc.items,
          skippedTotal: skippedTrunc.total,
          skippedTruncated: skippedTrunc.truncated,
        };
      }

      case 'find_relevant_files': {
        const query = String(args.query || '').trim();
        if (!query) throw Object.assign(new Error('query is required'), { code: 'BAD_INPUT' });
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const index = await getProjectIndex(sourceDir, { force: Boolean(args.force ?? args.fresh) });
        const allPaths = index.files.filter((f) => !isSensitiveRelPath(f.path)).map((f) => f.path);
        const mode = String(args.mode || 'improve').toLowerCase();
        const ranked = await rankFilesV2(sourceDir, allPaths, query, mode);
        const limit = Math.max(1, Math.min(40, Number(args.limit) || 15));
        const trunc = truncateList(ranked, limit);
        const servedSet = new Set(index.served?.servedAssets || []);
        const files = trunc.items.map((rel) => {
          const meta = index.fileMap.get(rel);
          return {
            path: rel,
            size: meta?.size || 0,
            lineCount: meta?.lineCount || 0,
            class: meta?.class || 'source',
            isServed: servedSet.has(rel) || index.served?.entryPoint === rel,
          };
        });
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          sourceHash: index.sourceHash,
          query,
          files,
          total: trunc.total,
          truncated: trunc.truncated,
          omitted: trunc.omitted,
        };
      }

      case 'outline': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const targets = Array.isArray(args.paths) ? args.paths.slice(0, 12) : [args.path || args.file || ''];
        const outlines = [];
        for (const target of targets) {
          if (!target) continue;
          try {
            const safe = await resolveSafeProjectFile(sourceDir, target);
            const text = await fs.readFile(safe.full, 'utf8');
            const symbols = buildFileOutline(safe.rel, text);
            outlines.push({
              path: safe.rel,
              totalLines: text.split('\n').length,
              symbols,
              truncated: symbols.length >= 100,
            });
          } catch (err) {
            outlines.push({ path: String(target), error: err.message, code: err.code || 'OUTLINE_ERROR' });
          }
        }
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          outlines,
          ...(outlines.length === 1 ? outlines[0] : {}),
        };
      }

      case 'who_serves': {
        const targetPath = String(args.path || args.file || '').trim();
        if (!targetPath) throw Object.assign(new Error('path is required'), { code: 'BAD_INPUT' });
        if (!isSafeRelPathSegments(targetPath)) {
          throw Object.assign(new Error('Path traversal is forbidden.'), { code: 'FORBIDDEN_PATH' });
        }
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const index = await getProjectIndex(sourceDir, { force: Boolean(args.force ?? args.fresh) });
        const info = whoServesFile(index, targetPath);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          sourceHash: index.sourceHash,
          ...info,
        };
      }

      case 'get_last_changes': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        let snapRows = [];
        if (this.snapshots?.list) {
          snapRows = this.snapshots.list(project.id);
        } else if (this.db?.all) {
          snapRows = this.db.all('SELECT * FROM snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 10', project.id);
        } else {
          // Fallback: inspect snapshots directory next to sourceDir
          const snapsDir = path.join(path.dirname(sourceDir), 'snapshots');
          const dirs = await fs.readdir(snapsDir, { withFileTypes: true }).catch(() => []);
          snapRows = dirs
            .filter((d) => d.isDirectory())
            .map((d) => ({ id: d.name, reason: d.name, path: path.join(snapsDir, d.name), created_at: d.name }))
            .sort((a, b) => b.id.localeCompare(a.id));
        }

        const latestSnap = snapRows[0] || null;
        if (!latestSnap) {
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            snapshots: [],
            diff: { added: [], removed: [], modified: [], unifiedDiffs: [] },
            note: 'No snapshots recorded yet.',
          };
        }

        const index = await getProjectIndex(sourceDir, { force: Boolean(args.force ?? args.fresh) });
        const currentFiles = index.files.filter((f) => !isSensitiveRelPath(f.path)).map((f) => f.path);
        const snapIndex = await getProjectIndex(latestSnap.path);
        const snapFiles = snapIndex.files.filter((f) => f.path !== '.snapshot-files.json' && !isSensitiveRelPath(f.path)).map((f) => f.path);

        const curSet = new Set(currentFiles);
        const snapSet = new Set(snapFiles);
        const added = currentFiles.filter((f) => !snapSet.has(f));
        const removed = snapFiles.filter((f) => !curSet.has(f));
        const modified = [];
        const unifiedDiffs = [];

        const common = currentFiles.filter((f) => snapSet.has(f));
        await runPool(common, 12, async (rel) => {
          const curEntry = index.fileMap.get(rel);
          const snapEntry = snapIndex.fileMap.get(rel);
          if (!curEntry || !snapEntry || curEntry.isBinary || snapEntry.isBinary) return;
          if (curEntry.size > 200_000 || snapEntry.size > 200_000) return;
          const [curTxt, snapTxt] = await Promise.all([
            fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null),
            fs.readFile(path.join(latestSnap.path, rel), 'utf8').catch(() => null),
          ]);
          if (curTxt !== null && snapTxt !== null && curTxt !== snapTxt) {
            modified.push(rel);
            if (unifiedDiffs.length < 8) {
              unifiedDiffs.push(computeSimpleDiff(snapTxt, curTxt, rel));
            }
          }
        });

        modified.sort();
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          comparedSnapshot: { id: latestSnap.id, reason: latestSnap.reason, created_at: latestSnap.created_at },
          snapshotsCount: snapRows.length,
          diff: {
            added: added.slice(0, 40),
            removed: removed.slice(0, 40),
            modified: modified.slice(0, 40),
            truncated: added.length > 40 || removed.length > 40 || modified.length > 40,
            totals: { added: added.length, removed: removed.length, modified: modified.length },
            unifiedDiffs,
          },
        };
      }

      case 'get_preview_state': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const runtime = await this.projects.readMetadata(project, 'runtime.json', null);
        const resolved = args.url
          ? { url: String(args.url).trim(), source: 'arg', isLive: true }
          : await this.resolveLivePreviewUrl(project, runtime, { verifyTcp: typeof this.playwrightFn !== 'function' });
        const url = resolved.url;
        if (!url) {
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            running: false,
            url: null,
            staleUrl: resolved.staleUrl || null,
            note: resolved.staleUrl
              ? `Saved runtime.json points to unreachable URL (${resolved.staleUrl}); preview is not currently running.`
              : 'Preview is not currently running for this project.',
            runtime,
          };
        }

        const runner = this.playwrightFn || (await import('../testing/playwright.js')).probeLivePreviewState;
        if (typeof runner === 'function') {
          const probe = await runner({ uiUrl: url, checkThemeToggle: args.checkThemeToggle !== false }).catch((err) => ({
            ok: false,
            error: err?.message || String(err),
          }));
          let noChangeDiagnosis = null;
          if (probe && probe.themeToggleFound && !probe.themeColorChanged) {
            try {
              const sourceDir = this.projects.sourceDir(project.slug);
              const index = await getProjectIndex(sourceDir);
              const { diagnoseNoVisualChange } = await import('../jobs/acceptance.js');
              noChangeDiagnosis = diagnoseNoVisualChange({
                targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles : [],
                index,
                stylesheets: probe.stylesheets || [],
                failedRequests: probe.failedRequests || [],
                themeAction: {
                  performed: probe.themeToggleFound,
                  changed: probe.themeChanged,
                  colorChanged: probe.themeColorChanged,
                  afterStyle: probe.afterComputedStyle,
                },
              });
            } catch { /* ignore */ }
          }
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            running: true,
            url,
            ...probe,
            ...(noChangeDiagnosis?.length ? { noChangeDiagnosis } : {}),
          };
        }
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          running: true,
          url,
          note: 'Preview runtime detected.',
        };
      }

      case 'get_test_results': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 5));
        let dbTests = [];
        if (this.db?.all) {
          dbTests = this.db.all(
            'SELECT id, job_id, status, report, created_at FROM test_results WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
            project.id,
            limit,
          ).map((r) => {
            let parsed = null;
            try { parsed = r.report ? JSON.parse(r.report) : null; } catch { parsed = r.report; }
            return { id: r.id, jobId: r.job_id, status: r.status, created_at: r.created_at, report: parsed };
          });
        }
        const [lastTest, e2eReport] = await Promise.all([
          this.projects.readMetadata(project, 'last-test.json', null).catch(() => null),
          this.projects.readMetadata(project, 'e2e-report.json', null).catch(() => null),
        ]);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          results: dbTests,
          lastTest,
          e2eReport,
        };
      }

      case 'get_builder_memory': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const [taskContext, workingMemory, workPlan, handoff, ledger] = await Promise.all([
          this.projects.readMetadata(project, 'task-context.json', null),
          this.projects.readMetadata(project, 'agent-working-memory.json', null),
          this.projects.readMetadata(project, 'work-plan.json', null),
          this.projects.readMetadata(project, 'handoff.json', null),
          this.projects.readMetadata(project, 'agent-attempt-ledger.json', null),
        ]);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          taskContext,
          workingMemory,
          workPlan,
          handoff,
          attemptLedger: ledger ? { attempts: (ledger.attempts || []).slice(-10) } : null,
        };
      }

      case 'get_chat_history': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const n = Math.max(1, Math.min(40, Number(args.n || args.limit || 15)));
        const rows = await this.projects.chatHistory(project).catch(() => []);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          messages: (rows || []).slice(-n),
        };
      }

      case 'get_jobs': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const list = typeof this.jobs?.list === 'function' ? this.jobs.list({ projectId: project.id, limit: 20 }) : [];
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          jobs: list,
        };
      }

      case 'get_job': {
        const jobId = String(args.jobId || args.id || '').trim();
        if (!jobId) throw Object.assign(new Error('jobId required'), { code: 'BAD_INPUT' });
        const job = typeof this.jobs?.get === 'function' ? this.jobs.get(jobId) : null;
        if (!job) throw Object.assign(new Error(`Job not found: ${jobId}`), { code: 'NOT_FOUND' });
        const bound = String(opts.boundProjectKey || GENERAL_PROJECT_KEY);
        if (bound !== GENERAL_PROJECT_KEY && job.project_id && job.project_id !== bound && !(opts.allowCrossProject && opts.userRequested)) {
          throw Object.assign(new Error(`Cross-project job access blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
        }
        return job;
      }

      case 'get_runtime': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const [runtime, acceptanceGate, backendQa, detected] = await Promise.all([
          this.projects.readMetadata(project, 'runtime.json', null),
          this.projects.readMetadata(project, 'acceptance-gate.json', null).catch(() => null),
          this.projects.readMetadata(project, 'backend-qa.json', null).catch(() => null),
          detectAppProfile(this.projects.sourceDir(project.slug)).catch(() => null),
        ]);
        const live = await this.resolveLivePreviewUrl(project, runtime, { verifyTcp: true }).catch(() => ({ url: null, source: null, isLive: false }));
        const runtimeProfile = runtime?.runtimeProfile || detected?.runtimeProfile || null;
        const hybrid_gate = runtime?.hybrid_gate || acceptanceGate || null;
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          runtime,
          liveUpstream: live.url || null,
          liveSource: live.source || null,
          isLive: Boolean(live.isLive),
          ...(live.staleUrl ? { staleRuntimeUrl: live.staleUrl } : {}),
          runtimeProfile,
          hybrid_gate,
          support_status: runtimeProfile?.support_status || runtime?.support_status || null,
          backendQa: backendQa ? { ok: backendQa.ok, status: backendQa.status, score: backendQa.score, checks: backendQa.checks } : null,
        };
      }

      case 'get_diagnosis': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const diagnosis = await this.projects.readMetadata(project, 'project-diagnosis.json', null);
        return { ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}), projectId: project.id, diagnosis };
      }

      case 'get_advisor': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const advisor = await this.projects.readMetadata(project, 'builder-advisor.json', null);
        return { ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}), projectId: project.id, advisor };
      }

      case 'get_release_state': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const pending = await this.projects.readMetadata(project, 'release-pending.json', null);
        const gh = await this.projects.readMetadata(project, 'release-state.json', null);
        return { ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}), projectId: project.id, pending, release: gh };
      }

      case 'get_preview_logs': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const metaDir = path.join(this.projects.projectDir(project), 'metadata');
        const evidence = await readPreviewEvidence(metaDir);
        const filtered = filterPreviewLogs(evidence, {
          tail: Number(args.tail) || 80,
          level: args.level ? String(args.level) : null,
          since: args.since ? String(args.since) : null,
          includePrevious: Boolean(args.includePrevious),
        });
        const bundle = buildUntrustedEvidenceBundle('preview_logs', filtered);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...filtered,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'get_browser_checks': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const metaDir = path.join(this.projects.projectDir(project), 'metadata');
        const last = Math.max(1, Math.min(5, Number(args.last) || 1));
        const [checks, acceptanceGate] = await Promise.all([
          readBrowserChecks({ metadataDir: metaDir, last }),
          this.projects.readMetadata(project, 'acceptance-gate.json', null).catch(() => null),
        ]);
        const payload = acceptanceGate ? { ...checks, hybrid_gate: acceptanceGate } : checks;
        const bundle = buildUntrustedEvidenceBundle('browser_checks', payload);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...payload,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'get_console_errors': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const metaDir = path.join(this.projects.projectDir(project), 'metadata');
        const [checksData, evData] = await Promise.all([
          readBrowserChecks({ metadataDir: metaDir, last: 1 }),
          readPreviewEvidence(metaDir),
        ]);
        const latest = checksData.latest || null;
        const logSummary = filterPreviewLogs(evData, { tail: 40, level: 'error' });
        const payload = {
          verdict: latest?.verdict || 'NOT_VERIFIED',
          consoleErrors: latest?.consoleErrors || [],
          pageErrors: latest?.pageErrors || [],
          failedRequests: latest?.failedRequests || [],
          topRuntimeErrors: logSummary.topErrors || [],
          recentErrorLines: (logSummary.lines || []).slice(-15),
        };
        const bundle = buildUntrustedEvidenceBundle('console_errors', payload);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...payload,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'start_preview': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        if (!this.runner?.runApp) {
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            ok: false,
            error: 'Preview runner is not available in this context.',
          };
        }
        const metaDir = path.join(this.projects.projectDir(project), 'metadata');
        const artifactsDir = path.join(this.projects.projectDir(project), 'artifacts');
        const sourceDir = this.projects.sourceDir(project.slug);
        const runtime = await this.runner.runApp({
          sourcePath: sourceDir,
          projectSlug: project.slug,
          keepRunning: true,
          captureImages: false,
          metadataDir: metaDir,
          artifactsDir,
        });
        await this.projects.saveMetadata(project, 'runtime.json', {
          status: runtime?.status || 'failed',
          gateStatus: runtime?.gateStatus || null,
          verificationStatus: runtime?.verificationStatus || null,
          support_status: runtime?.support_status || runtime?.runtimeProfile?.support_status || null,
          runtimeProfile: runtime?.runtimeProfile || null,
          hybrid_gate: runtime?.hybrid_gate || null,
          databaseResult: runtime?.databaseResult || null,
          soloHostValidation: runtime?.soloHostValidation || null,
          evidencePaths: runtime?.evidencePaths || null,
          runtime: runtime?.runtime || 'native-preview',
          hostPort: runtime?.hostPort || null,
          url: runtime?.url || null,
          previewPath: runtime?.previewPath || `/preview/${project.slug}/`,
          error: runtime?.error || null,
          updatedAt: new Date().toISOString(),
        }).catch(() => {});
        const ev = await readPreviewEvidence(metaDir);
        const bundle = buildUntrustedEvidenceBundle('preview_logs', filterPreviewLogs(ev, { tail: 40 }));
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ok: runtime?.status === 'passed',
          status: runtime?.status || 'failed',
          verificationStatus: runtime?.verificationStatus || 'NOT_VERIFIED',
          support_status: runtime?.support_status || null,
          hybrid_gate: runtime?.hybrid_gate || null,
          url: runtime?.url || (runtime?.hostPort ? `http://127.0.0.1:${runtime.hostPort}/` : null),
          error: runtime?.error || null,
          fenced: bundle.fenced,
        };
      }

      case 'run_preview_check': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const metaDir = path.join(this.projects.projectDir(project), 'metadata');
        const artifactsDir = path.join(this.projects.projectDir(project), 'artifacts');
        const steps = Array.isArray(args.steps) ? args.steps : [];
        const runtime = await this.projects.readMetadata(project, 'runtime.json', null);
        const dryRun = Boolean(args.dryRun);
        const resolved = args.url
          ? { url: String(args.url).trim(), source: 'arg', isLive: true }
          : await this.resolveLivePreviewUrl(project, runtime, { verifyTcp: !dryRun && typeof this.previewCheckFn !== 'function' });
        let url = resolved.url;

        if (!url && dryRun) {
          url = 'http://127.0.0.1:4173/';
        } else if (!url && !dryRun && this.runner?.runApp) {
          const started = await this.runner.runApp({
            sourcePath: this.projects.sourceDir(project.slug),
            projectSlug: project.slug,
            keepRunning: true,
            captureImages: false,
            metadataDir: metaDir,
            artifactsDir,
          }).catch(() => null);
          if (started?.url || started?.hostPort) {
            url = started.url || `http://127.0.0.1:${started.hostPort}/`;
            await this.projects.saveMetadata(project, 'runtime.json', {
              status: started.status,
              verificationStatus: started.verificationStatus || null,
              hostPort: started.hostPort || null,
              url,
              previewPath: started.previewPath || `/preview/${project.slug}/`,
              updatedAt: new Date().toISOString(),
            }).catch(() => {});
          }
        }

        if (!url) {
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            ok: false,
            verdict: 'NOT_VERIFIED',
            reason: 'Preview is not running; call start_preview or start Preview first.',
          };
        }

        const checkRunner = this.previewCheckFn || (await import('../testing/playwright.js')).runInteractivePreviewCheck;
        const report = await checkRunner({
          uiUrl: url,
          steps,
          artifactsDir,
          timeoutMs: 30000,
          dryRun,
          locale: String(args.locale || 'en'),
        });
        if (!dryRun) {
          await saveBrowserCheckReport({ metadataDir: metaDir, report }).catch(() => {});
        }
        const bundle = buildUntrustedEvidenceBundle('preview_check', report);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...report,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'memory_search': {
        if (!this.memory) throw Object.assign(new Error('Panel memory unavailable.'), { code: 'UNAVAILABLE' });
        const query = String(args.query || '').trim();
        if (!query) throw Object.assign(new Error('query is required'), { code: 'BAD_INPUT' });
        const bound = String(opts.boundProjectKey || GENERAL_PROJECT_KEY).trim();
        const requestedId = String(args.projectId || '').trim();
        if (bound !== GENERAL_PROJECT_KEY && requestedId && requestedId !== bound && !(opts.allowCrossProject && opts.userRequested)) {
          throw Object.assign(new Error(`Cross-project memory search blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
        }
        const key = requestedId || bound;
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 8));
        const matches = this.memory.searchMessages(key, query, { limit });
        return {
          projectId: key,
          query,
          matches,
          total: matches.length,
        };
      }

      case 'memory_open_topics': {
        if (!this.memory) throw Object.assign(new Error('Panel memory unavailable.'), { code: 'UNAVAILABLE' });
        const bound = String(opts.boundProjectKey || GENERAL_PROJECT_KEY).trim();
        const requestedId = String(args.projectId || '').trim();
        if (bound !== GENERAL_PROJECT_KEY && requestedId && requestedId !== bound && !(opts.allowCrossProject && opts.userRequested)) {
          throw Object.assign(new Error(`Cross-project memory access blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
        }
        const key = requestedId || bound;
        const includeResolved = Boolean(args.includeResolved);
        const topics = includeResolved ? this.memory.getDiscussionLedger(key) : this.memory.getOpenTopics(key);
        return {
          projectId: key,
          topics,
          openCount: topics.filter((t) => ['open', 'deferred'].includes(t.status)).length,
        };
      }

      case 'memory_upsert_decision': {
        if (!this.memory) throw Object.assign(new Error('Panel memory unavailable.'), { code: 'UNAVAILABLE' });
        const bound = String(opts.boundProjectKey || GENERAL_PROJECT_KEY).trim();
        const requestedId = String(args.projectId || '').trim();
        if (bound !== GENERAL_PROJECT_KEY && requestedId && requestedId !== bound) {
          throw Object.assign(new Error(`Cross-project memory write blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
        }
        const key = requestedId || bound;
        const topic = String(args.topic || '').trim();
        const decision = String(args.decision || '').trim();
        if (!topic || !decision) throw Object.assign(new Error('topic and decision are required'), { code: 'BAD_INPUT' });
        const status = ['open', 'resolved', 'approved', 'rejected', 'deferred'].includes(args.status)
          ? args.status
          : 'resolved';
        const ledger = this.memory.upsertDiscussionTopic(key, {
          id: `topic_${topic.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 48) || 'item'}`,
          topic,
          decision,
          summary: `${topic}: ${decision}`,
          status,
          missionId: args.missionId ? String(args.missionId) : null,
        });
        let projectDecision = null;
        if (['approved', 'resolved', 'rejected'].includes(status) && key !== GENERAL_PROJECT_KEY) {
          projectDecision = this.memory.addProjectDecision(key, {
            title: topic,
            decision,
            reason: String(args.reason || '').trim(),
            missionId: args.missionId ? String(args.missionId) : null,
            status,
          });
        }
        return {
          ok: true,
          projectId: key,
          topicCount: ledger.length,
          ...(projectDecision ? { projectDecision } : {}),
        };
      }

      case 'preferences_get': {
        if (!this.memory) throw Object.assign(new Error('Panel memory unavailable.'), { code: 'UNAVAILABLE' });
        return {
          ok: true,
          preferences: this.memory.getUserPreferences(),
        };
      }

      case 'preferences_set': {
        if (!this.memory) throw Object.assign(new Error('Panel memory unavailable.'), { code: 'UNAVAILABLE' });
        const patch = args.patch && typeof args.patch === 'object' ? args.patch : {};
        const preferences = this.memory.setUserPreferences(patch, { source: 'explicit', confirmed: true });
        return {
          ok: true,
          preferences,
        };
      }

      case 'check_backend_contract': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const [contract, codeSafetyIssues] = await Promise.all([
          verifyRealBackendContract(sourceDir, {
            idea: project.idea || '',
            strict: Boolean(args.strict),
          }),
          checkGeneratedCodeSafety(sourceDir).catch(() => []),
        ]);
        const mergedIssues = [
          ...(Array.isArray(contract?.issues) ? contract.issues : []),
          ...(Array.isArray(codeSafetyIssues) ? codeSafetyIssues : []),
        ];
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...contract,
          ok: Boolean(contract?.ok) && codeSafetyIssues.length === 0,
          codeSafetyIssues,
          issues: mergedIssues,
        };
      }


      case 'inspect_app_db': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const sampleLimit = Math.max(0, Math.min(20, Number(args.sampleLimit) || 5));
        const includeSeedDrift = args.includeSeedDrift !== false;
        const inspection = await inspectAppDatabase(sourceDir, { sampleLimit });
        const seedDrift = includeSeedDrift
          ? await detectSeedDrift(sourceDir, { dbInspection: inspection }).catch(() => null)
          : null;
        const payload = {
          projectId: project.id,
          ok: inspection.ok,
          summary: inspection.summary,
          tableCounts: inspection.tableCounts,
          databases: inspection.databases,
          jsonStores: inspection.jsonStores,
          ...(seedDrift ? { seedDrift } : {}),
        };
        const bundle = buildUntrustedEvidenceBundle('app_db', payload);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          ...payload,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'fetch_preview_api': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const reqPath = String(args.path || '').trim();
        if (!reqPath.startsWith('/') || reqPath.startsWith('//') || /[\r\n]/.test(reqPath) || /^https?:\/\//i.test(reqPath)) {
          throw Object.assign(new Error('path must be a same-origin relative path starting with / (external URLs are forbidden).'), { code: 'BAD_INPUT' });
        }
        const resolved = await this.resolveLivePreviewUrl(project, undefined, { verifyTcp: false });
        if (!resolved.url) {
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            ok: false,
            running: false,
            path: reqPath,
            reason: 'Preview is not currently running; call start_preview first.',
          };
        }
        const base = new URL(resolved.url);
        const host = base.hostname.toLowerCase();
        if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
          throw Object.assign(new Error('fetch_preview_api only allows local loopback preview origins.'), { code: 'FORBIDDEN_URL' });
        }
        const target = new URL(reqPath, base);
        if (target.origin !== base.origin) {
          throw Object.assign(new Error('Resolved URL escapes preview origin.'), { code: 'FORBIDDEN_URL' });
        }
        const timeoutMs = Math.max(1000, Math.min(10000, Number(args.timeoutMs) || 5000));
        try {
          const resp = await fetch(target.toString(), {
            method: 'GET',
            redirect: 'manual',
            headers: {
              accept: 'application/json, text/plain;q=0.5',
              'cache-control': 'no-store',
            },
            signal: AbortSignal.timeout(timeoutMs),
          });
          const contentType = String(resp.headers.get('content-type') || '');
          const rawBuf = Buffer.from(await resp.arrayBuffer());
          const cappedBuf = rawBuf.length > 256 * 1024 ? rawBuf.subarray(0, 256 * 1024) : rawBuf;
          const rawText = cappedBuf.toString('utf8');
          const trimmed = rawText.trim();
          let parsed = null;
          let isJson = false;
          if (contentType.includes('json') || trimmed.startsWith('[') || trimmed.startsWith('{')) {
            try {
              parsed = JSON.parse(trimmed);
              isJson = true;
            } catch { /* keep text preview */ }
          }
          const isArray = Array.isArray(parsed);
          let itemCount = null;
          let nestedArrayCounts = null;
          let sample = null;
          if (isArray) {
            itemCount = parsed.length;
            sample = redactDeep(parsed.slice(0, 5));
          } else if (parsed && typeof parsed === 'object') {
            nestedArrayCounts = {};
            for (const [k, v] of Object.entries(parsed).slice(0, 20)) {
              if (Array.isArray(v)) nestedArrayCounts[k] = v.length;
            }
            const firstArrKey = Object.keys(nestedArrayCounts)[0];
            if (firstArrKey) {
              itemCount = nestedArrayCounts[firstArrKey];
              sample = redactDeep(parsed[firstArrKey].slice(0, 5));
            } else {
              sample = redactDeep(parsed);
            }
          }
          const payload = {
            projectId: project.id,
            ok: resp.ok,
            running: true,
            status: resp.status,
            path: reqPath,
            urlSource: resolved.source,
            contentType,
            bytes: rawBuf.length,
            isJson,
            isArray,
            itemCount,
            ...(nestedArrayCounts && Object.keys(nestedArrayCounts).length ? { nestedArrayCounts } : {}),
            ...(sample !== null ? { sample } : {}),
            ...(!isJson ? { textPreview: redactText(rawText).slice(0, 600) } : {}),
          };
          const bundle = buildUntrustedEvidenceBundle('preview_api', payload);
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            ...payload,
            approxTokens: bundle.approxTokens,
            truncatedByTokenCap: bundle.truncated,
            fenced: bundle.fenced,
          };
        } catch (err) {
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project.id,
            ok: false,
            running: false,
            path: reqPath,
            urlSource: resolved.source,
            error: String(err?.cause?.code || err?.code || err?.message || err).slice(0, 200),
          };
        }
      }

      case 'browser_agent': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        let url = String(args.url || '').trim();
        if (!url && project) {
          const resolved = await this.resolveLivePreviewUrl(project, undefined, { verifyTcp: false }).catch(() => ({ url: null }));
          url = resolved?.url || '';
        }
        if (!url && project && this.runner?.previewUrl) {
          try { url = await this.runner.previewUrl(project); } catch { /* ignore */ }
        }
        if (!url && project) {
          // Fall back to common local preview patterns from runner state
          try {
            const st = await this.runner?.status?.(project);
            url = st?.url || st?.previewUrl || '';
          } catch { /* ignore */ }
        }
        if (!url || !/^https?:\/\//i.test(url)) {
          return {
            ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
            projectId: project?.id,
            ok: false,
            status: 'failed',
            reason: 'A valid http(s) preview/local URL is required. Start Preview first or pass url.',
            errors: [{ code: 'NO_PREVIEW_URL', message: 'Missing preview URL for browser_agent' }],
          };
        }
        const mode = ['verify-error', 'test-app', 'action'].includes(args.mode) ? args.mode : 'verify-error';
        const goal = String(args.goal || 'Verify app render and runtime errors').slice(0, 2000);
        const evidenceDir = path.join(
          this.cfg?.workspaceDir || path.join(process.cwd(), 'data'),
          'browser-agent-evidence',
          String(project?.slug || project?.id || 'general'),
        );
        const { createBuilderBrowserAgent } = await import('../engineering/browser/browser-agent-integration.js');
        const agent = createBuilderBrowserAgent({ ai: this.ai, cfg: this.cfg, evidenceDir });
        const report = await agent.execute({
          url,
          mode,
          goal,
          steps: Array.isArray(args.steps) ? args.steps : [],
          assertions: Array.isArray(args.assertions) ? args.assertions : [],
          maxSteps: Math.max(1, Math.min(30, Number(args.maxSteps) || 12)),
          timeoutMs: Math.max(2000, Math.min(120000, Number(args.timeoutMs) || 20000)),
          captureScreenshot: args.captureScreenshot !== false,
          allowDestructive: Boolean(args.allowDestructive),
        });
        try {
          await fs.mkdir(evidenceDir, { recursive: true });
          await fs.writeFile(
            path.join(evidenceDir, `last-${mode}.json`),
            JSON.stringify({ at: new Date().toISOString(), report }, null, 2),
            'utf8',
          );
        } catch { /* non-fatal */ }
        const bundle = buildUntrustedEvidenceBundle('browser_agent', report);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project?.id,
          ...report,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'web_search': {
        const query = String(args?.query || '').trim();
        const limit = Math.min(10, Math.max(1, Number(args?.limit) || 5));
        const res = await webSearchTool({ query, limit }, { signal: opts?.signal });
        const bundle = buildUntrustedEvidenceBundle('web_search', res);
        return {
          ...res,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'web_read': {
        const url = String(args?.url || '').trim();
        const maxChars = Math.min(15000, Math.max(200, Number(args?.maxChars) || 8000));
        const res = await webReadTool({ url, maxChars }, { signal: opts?.signal });
        const bundle = buildUntrustedEvidenceBundle('web_read', res);
        return {
          ...res,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'inspect_import_graph': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const res = await runIntelTool(
          { tool: 'inspect_import_graph', file: args.file ? String(args.file) : undefined },
          { sourceDir, project, projects: this.projects },
        );
        const bundle = buildUntrustedEvidenceBundle('inspect_import_graph', res);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...res,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'inspect_routes': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const res = await runIntelTool(
          { tool: 'inspect_routes' },
          { sourceDir, project, projects: this.projects },
        );
        const bundle = buildUntrustedEvidenceBundle('inspect_routes', res);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...res,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'analyze_impact': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const cacheDir = typeof this.projects.projectDir === 'function'
          ? path.join(this.projects.projectDir(project), 'metadata')
          : undefined;
        let model = await buildProjectModel(sourceDir, { cacheDir });
        if ((await isProjectModelStale(sourceDir, model).catch(() => ({ stale: false })))?.stale) {
          model = await refreshProjectModel(sourceDir, model, { cacheDir }).catch(() => model);
        }
        const targetFiles = (Array.isArray(args.files) ? args.files : (args.file ? [args.file] : (args.target ? [args.target] : [])))
          .map((f) => String(f || '').trim())
          .filter(Boolean);
        if (!targetFiles.length) {
          throw Object.assign(new Error('analyze_impact requires non-empty "files" array.'), { code: 'INVALID_ARGS' });
        }
        const impact = analyzeImpact(model, targetFiles, {
          maxDepth: Math.max(1, Math.min(8, Number(args.maxDepth) || 4)),
        });
        const bundle = buildUntrustedEvidenceBundle('analyze_impact', impact);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          sourceHash: model?.sourceHash || null,
          ...impact,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'find_callers': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const cacheDir = typeof this.projects.projectDir === 'function'
          ? path.join(this.projects.projectDir(project), 'metadata')
          : undefined;
        const model = await buildProjectModel(sourceDir, { cacheDir }).catch(() => null);
        const symbol = String(args.symbol || '').trim();
        const res = await findSymbolCallers(sourceDir, symbol, {
          model,
          limit: Math.max(5, Math.min(80, Number(args.limit) || 40)),
        });
        const bundle = buildUntrustedEvidenceBundle('find_callers', res);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...res,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'trace_execution_flow': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const cacheDir = typeof this.projects.projectDir === 'function'
          ? path.join(this.projects.projectDir(project), 'metadata')
          : undefined;
        let model = await buildProjectModel(sourceDir, { cacheDir }).catch(() => null);
        if (model && (await isProjectModelStale(sourceDir, model).catch(() => ({ stale: false })))?.stale) {
          model = await refreshProjectModel(sourceDir, model, { cacheDir }).catch(() => model);
        }
        const trace = await traceExecutionFlow(sourceDir, {
          entry: String(args.entry || '').trim(),
          query: String(args.query || '').trim(),
          model,
          maxDepth: Math.max(1, Math.min(6, Number(args.maxDepth) || 4)),
        });
        const bundle = buildUntrustedEvidenceBundle('trace_execution_flow', trace);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          ...trace,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      case 'get_intelligence_map': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const cacheDir = typeof this.projects.projectDir === 'function'
          ? path.join(this.projects.projectDir(project), 'metadata')
          : undefined;
        const force = Boolean(args.force);
        let model = await buildProjectModel(sourceDir, { cacheDir, force });
        const staleInfo = !force
          ? await isProjectModelStale(sourceDir, model).catch(() => ({ stale: false, added: [], modified: [], removed: [] }))
          : { stale: false, added: [], modified: [], removed: [] };
        const stale = Boolean(staleInfo?.stale);
        const changedFiles = stale
          ? [...new Set([...(staleInfo.added || []), ...(staleInfo.modified || []), ...(staleInfo.removed || [])])]
          : [];
        if (stale) {
          model = await refreshProjectModel(sourceDir, model, { cacheDir }).catch(() => model);
        }
        const prevMap = (!force && typeof this.projects.readMetadata === 'function')
          ? await this.projects.readMetadata(project, INTELLIGENCE_MAP_FILE, null).catch(() => null)
          : null;
        let cachedMap = (!force && !stale && prevMap && prevMap.sourceHash === model?.sourceHash) ? prevMap : null;
        if (!cachedMap) {
          const canIncremental = Boolean(!force && prevMap && changedFiles.length > 0);
          const runtimeSignals = await extractRuntimeArchitectureSignals(sourceDir, model, canIncremental ? { onlyFiles: changedFiles } : {}).catch(() => null);
          cachedMap = canIncremental
            ? updateProjectIntelligenceMapIncremental(prevMap, model, { changedFiles, runtimeSignals })
            : buildProjectIntelligenceMap(model, { runtimeSignals });
          if (typeof this.projects.saveMetadata === 'function') {
            await Promise.resolve(this.projects.saveMetadata(project, INTELLIGENCE_MAP_FILE, cachedMap)).catch(() => {});
          }
        }
        const payload = args.summaryOnly
          ? { summary: formatIntelligenceMapSummary(cachedMap), sourceHash: cachedMap.sourceHash, version: cachedMap.version, verifiedAt: cachedMap.verifiedAt }
          : { map: cachedMap, summary: formatIntelligenceMapSummary(cachedMap) };
        const bundle = buildUntrustedEvidenceBundle('get_intelligence_map', payload);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          sourceHash: cachedMap.sourceHash,
          staleRefreshed: stale,
          incremental: Boolean(cachedMap?.incrementalUpdate?.incremental),
          ...payload,
          approxTokens: bundle.approxTokens,
          truncatedByTokenCap: bundle.truncated,
          fenced: bundle.fenced,
        };
      }

      default:
        throw Object.assign(new Error(`Unknown read tool: ${name}`), { code: 'UNKNOWN_TOOL' });
    }
  }
}

export default PanelReadTools;
