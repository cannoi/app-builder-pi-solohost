/**
 * Project Diagnosis & Root Cause Intelligence (v1.51.12-diag).
 *
 * Zero-duplication diagnostic layer integrated into existing Coordinator, Recon,
 * PanelReadTools, ProjectModel v2, Planner, Dispatcher, and TaskContractV3.
 *
 * Never creates a separate Agent or Pipeline.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildProjectModel,
  analyzeImpact,
  classifyFileKind,
  classifyLayer,
} from '../agent/project-model.js';
import { isSafeRelPathSegments, isSensitivePath as isSensitiveRelPath } from '../services/project-index.js';
import { pyAnalyzeRootCause, pyAnalyzeGraphAndTrace, buildFocusedAiContext } from '../engineering/python-engine.js';

export const DIAGNOSIS_MAP_VERSION = 1;
export const INTELLIGENCE_MAP_FILE = 'intelligence-map.json';
export const DIAGNOSIS_CHECKPOINT_FILE = 'diagnosis-checkpoint.json';

export const DIAGNOSIS_LAYERS = Object.freeze([
  'ui',
  'api',
  'service',
  'database',
  'config',
  'runtime',
  'provider',
  'unknown',
]);

const CODE_FILE_RE = /\.(?:m?js|cjs|tsx?|jsx|py|go|rs|rb|php|html?)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.builder-sandboxes', '.cache', 'tmp', 'data', 'logs']);

function normRel(p = '') {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function escapeRegExp(str = '') {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineNumberAt(text = '', index = 0) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

async function listCandidateFiles(sourceDir, model = null, maxFiles = 200) {
  if (Array.isArray(model?.files) && model.files.length) {
    return model.files.filter((f) => CODE_FILE_RE.test(f) && !isSensitiveRelPath(f)).slice(0, maxFiles);
  }
  const out = [];
  async function walk(relPrefix = '', depth = 0) {
    if (depth > 8 || out.length >= maxFiles) return;
    const abs = relPrefix ? path.join(sourceDir, relPrefix) : sourceDir;
    const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      if (ent.isSymbolicLink?.() || ent.name.startsWith('.')) continue;
      const next = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        await walk(next, depth + 1);
      } else if (ent.isFile() && CODE_FILE_RE.test(ent.name) && !isSensitiveRelPath(next)) {
        out.push(normRel(next));
      }
    }
  }
  await walk('', 0);
  return out;
}

async function readSafeText(sourceDir, rel) {
  const clean = normRel(rel);
  if (!clean || !isSafeRelPathSegments(clean) || isSensitiveRelPath(clean)) return null;
  try {
    const abs = path.join(sourceDir, clean);
    const st = await fs.stat(abs);
    if (!st.isFile() || st.size > 300 * 1024) return null;
    return await fs.readFile(abs, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Extract verified runtime/architectural signals directly from source code
 * (never inferred from file names alone):
 *   - middleware & auth/authz guards
 *   - background jobs, timers, cron, event handlers
 *   - transaction boundaries (BEGIN/COMMIT/ROLLBACK/.transaction())
 *   - validation & error handling guards
 *   - async / side-effect operations
 *   - SPA catch-all ordering hazards (serving index.html before /api/* routes)
 */
export async function extractRuntimeArchitectureSignals(sourceDir, model = null, { maxFiles = 120, onlyFiles = null } = {}) {
  const empty = {
    authAndMiddleware: [],
    backgroundJobsAndEvents: [],
    transactions: [],
    validationAndErrors: [],
    businessRules: [],
    dbRelations: [],
    sideEffects: [],
    hazards: [],
    filesScanned: 0,
  };
  if (!sourceDir) return empty;
  let files = await listCandidateFiles(sourceDir, model, maxFiles);
  if (Array.isArray(onlyFiles) && onlyFiles.length) {
    const filterSet = new Set(onlyFiles.map(normRel).filter(Boolean));
    files = files.filter((f) => filterSet.has(normRel(f)));
  }
  const authAndMiddleware = [];
  const backgroundJobsAndEvents = [];
  const transactions = [];
  const validationAndErrors = [];
  const businessRules = [];
  const dbRelations = [];
  const sideEffects = [];
  const hazards = [];

  const pushCap = (arr, item, max = 40) => {
    if (arr.length < max) arr.push(item);
  };

  for (const rel of files) {
    const text = await readSafeText(sourceDir, rel);
    if (!text) continue;
    const lines = text.split(/\r?\n/);

    let firstSpaFallbackLine = null;
    let firstSpaFallbackCol = null;
    let lastApiRouteLine = null;
    let lastApiRouteCol = null;
    let currentCreateTable = null;

    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i];
      const trimmed = ln.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const lineNo = i + 1;
      const snippet = trimmed.slice(0, 140);

      // Auth / Middleware
      if (/\b(?:app|router)\.use\s*\(/i.test(trimmed)) {
        const isErrMw = /\(\s*err\s*,\s*req\s*,\s*res\s*,\s*next\s*\)/i.test(trimmed);
        pushCap(authAndMiddleware, {
          file: rel,
          line: lineNo,
          kind: isErrMw ? 'error_middleware' : 'middleware',
          snippet,
          confidence: 'confirmed',
        });
      } else if (/\b(?:jwt\.verify|req\.user|req\.session|requireAuth|isAuthenticated|ensureAuth|bcrypt\.(?:compare|hash)|timingSafeEqual|scryptSync|rbac|hasRole|authorize)\b/i.test(trimmed)) {
        pushCap(authAndMiddleware, {
          file: rel,
          line: lineNo,
          kind: 'auth_guard',
          snippet,
          confidence: 'confirmed',
        });
      }

      // Background jobs / timers / event handlers
      if (/\b(?:setInterval|cron\.schedule|scheduleJob|worker\.on|process\.on|EventEmitter)\b/i.test(trimmed)
        || /\.on\s*\(\s*['"](?:error|exit|SIGINT|SIGTERM|message|close)['"]/i.test(trimmed)) {
        pushCap(backgroundJobsAndEvents, {
          file: rel,
          line: lineNo,
          kind: /cron|schedule|setInterval/i.test(trimmed) ? 'scheduled_job' : 'event_handler',
          snippet,
          confidence: 'confirmed',
        });
      }

      // Transactions
      if (/\b(?:BEGIN(?:\s+IMMEDIATE|\s+TRANSACTION)?|COMMIT|ROLLBACK|SAVEPOINT)\b/.test(trimmed)
        || /\.transaction\s*\(/i.test(trimmed)) {
        pushCap(transactions, {
          file: rel,
          line: lineNo,
          kind: 'transaction_boundary',
          snippet,
          confidence: 'confirmed',
        });
      }

      // Validation & explicit error handling
      if (/\b(?:zod|joi|yup|ajv|validate[A-Z]\w*)\b/.test(trimmed)
        || /status\s*\(\s*(?:400|422)\s*\)/.test(trimmed)
        || /\bcatch\s*\(/.test(trimmed)) {
        pushCap(validationAndErrors, {
          file: rel,
          line: lineNo,
          kind: /\bcatch\s*\(/.test(trimmed) ? 'error_handler' : 'validation',
          snippet,
          confidence: 'confirmed',
        });
      }

      // Business rules: state transitions, totals/pricing, seed-count guards, thresholds, quota checks
      if (/\bif\s*\([^)]*(?:total|price|amount|qty|quantity|stock|balance|limit|quota|role|status|count\s*(?:===?|!==?|<=?|>=?)\s*0)[^)]*\)/i.test(trimmed)
        || /\b(?:status\s*===|total\s*=|discount|tax|subtotal)\b/i.test(trimmed)) {
        pushCap(businessRules, {
          file: rel,
          line: lineNo,
          kind: /count\s*(?:===?|!==?|<=?|>=?)\s*0/i.test(trimmed) ? 'seed_guard' : (/role|status/i.test(trimmed) ? 'state_or_access_rule' : 'domain_calculation'),
          snippet,
          confidence: 'confirmed',
        });
      }

      // Track surrounding CREATE TABLE name + DB foreign key / relational edges
      const createTblMatch = trimmed.match(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?/i);
      if (createTblMatch) currentCreateTable = createTblMatch[1].toLowerCase();
      const fkMatch = trimmed.match(/\bREFERENCES\s+[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?\s*\(\s*[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?\s*\)/i);
      if (fkMatch) {
        const toTable = fkMatch[1].toLowerCase();
        pushCap(dbRelations, {
          file: rel,
          line: lineNo,
          fromTable: currentCreateTable,
          toTable,
          targetTable: toTable,
          targetColumn: fkMatch[2].toLowerCase(),
          snippet,
          confidence: 'confirmed',
        }, 30);
      }

      // Side effects (DB writes, filesystem writes, outbound HTTP)
      if (/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|rmSync)\s*\(/.test(trimmed)
        || (/\.(?:run|exec)\s*\(/.test(trimmed) && /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER)\b/i.test(lines.slice(Math.max(0, i - 2), i + 2).join(' ')))
        || /\bfetch\s*\(/.test(trimmed)) {
        pushCap(sideEffects, {
          file: rel,
          line: lineNo,
          kind: /\bfetch\s*\(/.test(trimmed) ? 'http_call' : (/\.(?:run|exec)\s*\(/.test(trimmed) ? 'db_write' : 'fs_write'),
          snippet,
          confidence: 'confirmed',
        }, 50);
      }

      // SPA catch-all vs /api/* ordering hazard detection (line + column for single-line/minified files)
      const spaMatch = trimmed.match(/\b(?:app|router)\.(?:get|use)\s*\(\s*(?:['"]\*['"]|['"]\/\*['"]|\/\.\*\/)/i);
      if (firstSpaFallbackLine === null && spaMatch) {
        firstSpaFallbackLine = lineNo;
        firstSpaFallbackCol = spaMatch.index ?? 0;
      } else if (firstSpaFallbackLine === null && /sendFile\s*\([\s\S]*index\.html/i.test(lines.slice(i, i + 3).join(' ')) && !/\/api\//i.test(trimmed)) {
        firstSpaFallbackLine = lineNo;
        firstSpaFallbackCol = 0;
      }
      const apiMatches = [...trimmed.matchAll(/\b(?:app|router)\.(?:get|post|put|patch|delete|all)\s*\(\s*['"]\/api\//gi)];
      if (apiMatches.length) {
        lastApiRouteLine = lineNo;
        lastApiRouteCol = apiMatches[apiMatches.length - 1].index ?? 0;
      }
    }

    const spaBeforeApi = firstSpaFallbackLine !== null && lastApiRouteLine !== null
      && (firstSpaFallbackLine < lastApiRouteLine || (firstSpaFallbackLine === lastApiRouteLine && (firstSpaFallbackCol ?? 0) < (lastApiRouteCol ?? 0)));
    if (spaBeforeApi) {
      hazards.push({
        code: 'SPA_FALLBACK_BEFORE_API_ROUTE',
        severity: 'high',
        file: rel,
        line: firstSpaFallbackLine,
        apiLine: lastApiRouteLine,
        confidence: 'confirmed',
        summary: `SPA/catch-all fallback at ${rel}:${firstSpaFallbackLine} is registered before API route at ${rel}:${lastApiRouteLine}; API requests may receive HTML ("Unexpected token '<'").`,
      });
    }
  }

  return {
    authAndMiddleware,
    backgroundJobsAndEvents,
    transactions,
    validationAndErrors,
    businessRules,
    dbRelations,
    sideEffects,
    hazards,
    filesScanned: files.length,
  };
}

/**
 * Find declarations and call-sites/references of a symbol, API route, table, or DOM id.
 */
export async function findSymbolCallers(sourceDir, symbol = '', { model = null, limit = 40 } = {}) {
  const raw = String(symbol || '').trim();
  if (!sourceDir || !raw) {
    return { ok: false, symbol: raw, definitions: [], references: [], error: 'symbol and sourceDir required' };
  }
  const files = await listCandidateFiles(sourceDir, model, 240);
  const isRoute = raw.startsWith('/');
  const escaped = escapeRegExp(raw);
  const symRe = isRoute
    ? new RegExp(escaped, 'g')
    : new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'g');
  const defRe = isRoute
    ? new RegExp(`\\b(?:app|router)\\.(?:get|post|put|patch|delete|all|use)\\s*\\(\\s*['"\`]${escaped}`, 'i')
    : new RegExp(`(?:^|\\b)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\s+${escaped}\\b|class\\s+${escaped}\\b|(?:const|let|var)\\s+${escaped}\\s*=|${escaped}\\s*\\([^)]*\\)\\s*\\{)`);

  const definitions = [];
  const references = [];
  const maxRef = Math.max(5, Math.min(80, Number(limit) || 40));

  for (const rel of files) {
    const text = await readSafeText(sourceDir, rel);
    if (!text) continue;
    const kind = classifyFileKind(rel);
    const layer = model?.layers?.[rel] || classifyLayer(rel, kind);
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i];
      if (!ln.includes(raw)) continue;
      symRe.lastIndex = 0;
      if (!symRe.test(ln)) continue;
      const entry = {
        file: rel,
        line: i + 1,
        layer,
        kind,
        isTest: kind === 'test',
        snippet: ln.trim().slice(0, 180),
        confidence: 'confirmed',
      };
      if (defRe.test(ln.trim())) {
        if (definitions.length < 20) definitions.push(entry);
      } else if (references.length < maxRef) {
        references.push(entry);
      }
    }
  }

  return {
    ok: true,
    symbol: raw,
    definitions,
    references,
    callerFiles: [...new Set(references.map((r) => r.file))],
    totalMatches: definitions.length + references.length,
    truncated: references.length >= maxRef,
  };
}

/**
 * Deterministic multi-layer execution flow tracer:
 *   Input/UI -> Entry Point/Route -> Validation/Middleware -> Business Logic/Service -> Database/API -> Output
 *
 * Explicitly flags dynamic/unresolved branches as unverified instead of guessing.
 */
export async function traceExecutionFlow(sourceDir, {
  entry = '',
  query = '',
  model = null,
  maxDepth = 4,
} = {}) {
  if (!sourceDir) {
    return { ok: false, hops: [], unverifiedBranches: ['missing_sourceDir'], error: 'sourceDir required' };
  }
  const activeModel = model || await buildProjectModel(sourceDir).catch(() => null);
  const seed = String(entry || query || '').trim();
  const hops = [];
  const unverifiedBranches = [];
  const visitedFiles = new Set();
  const fileSet = new Set(activeModel?.files || []);

  // Resolve seed route/symbol/file
  const seedRouteMatch = seed.match(/\/api\/[A-Za-z0-9_/:.-]+/) || null;
  const targetRoute = seedRouteMatch ? seedRouteMatch[0] : (seed.startsWith('/') ? seed : '');
  const seedFile = seed && fileSet.has(normRel(seed)) ? normRel(seed) : null;

  // 1) UI / Client caller layer
  const clientRefs = (activeModel?.routes?.client || []).filter((c) => {
    const p = String(c?.path || c?.url || '');
    return targetRoute ? p.includes(targetRoute) : (seed && p.toLowerCase().includes(seed.toLowerCase()));
  });
  for (const ref of clientRefs.slice(0, 6)) {
    hops.push({
      stage: 'ui_input',
      file: normRel(ref.file || ''),
      line: ref.line || null,
      detail: `${ref.method || 'FETCH'} ${ref.path || ref.url}`,
      confidence: 'confirmed',
    });
    if (ref.file) visitedFiles.add(normRel(ref.file));
  }

  // 2) Server Route / Entry point layer
  const serverRoutes = (activeModel?.routes?.server || []).filter((r) => {
    const p = String(r?.path || '');
    return targetRoute ? (p === targetRoute || p.startsWith(targetRoute) || targetRoute.startsWith(p.replace(/:[^/]+/g, ''))) : (seed && p.toLowerCase().includes(seed.toLowerCase()));
  });
  const startFiles = new Set();
  if (seedFile) startFiles.add(seedFile);
  for (const sr of serverRoutes.slice(0, 8)) {
    const sf = normRel(sr.file || '');
    if (sf) startFiles.add(sf);
    hops.push({
      stage: 'api_entry',
      file: sf,
      line: sr.line || null,
      detail: `${sr.method || 'ALL'} ${sr.path || ''}`,
      confidence: 'confirmed',
    });
  }

  // Fallback: locate callers of symbol if no route matched
  if (!startFiles.size && seed) {
    const callerRes = await findSymbolCallers(sourceDir, seed, { model: activeModel, limit: 12 });
    for (const d of callerRes.definitions.slice(0, 4)) {
      startFiles.add(d.file);
      hops.push({
        stage: d.layer === 'ui' ? 'ui_input' : (d.layer === 'database' ? 'database' : 'business_logic'),
        file: d.file,
        line: d.line,
        detail: `def ${seed}: ${d.snippet}`,
        confidence: 'confirmed',
      });
    }
    for (const r of callerRes.references.slice(0, 6)) {
      if (!startFiles.has(r.file)) startFiles.add(r.file);
      hops.push({
        stage: r.layer === 'ui' ? 'ui_input' : (r.layer === 'api' ? 'api_entry' : 'service'),
        file: r.file,
        line: r.line,
        detail: `ref ${seed}: ${r.snippet}`,
        confidence: 'confirmed',
      });
    }
  }

  if (!startFiles.size && activeModel?.entrypoints?.length) {
    for (const ep of activeModel.entrypoints.slice(0, 2)) startFiles.add(ep);
    unverifiedBranches.push(`No exact route/symbol match for "${seed}"; traced from entrypoint(s) instead.`);
  }

  // 3) Traverse dependency graph forward from startFiles (bounded by maxDepth)
  const adjacency = new Map();
  for (const e of activeModel?.importEdges || []) {
    if (!e?.from) continue;
    const from = normRel(e.from);
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from).push(e);
  }

  const queue = [...startFiles].map((file) => ({ file, depth: 0 }));
  const seenDepth = new Set();
  const depthLimit = Math.max(1, Math.min(6, Number(maxDepth) || 4));
  const stageSignals = {
    hasValidation: false,
    hasErrorHandling: false,
    hasAsync: false,
    hasTransaction: false,
    asyncOps: [],
    errorHandlers: [],
    skippedBranches: [],
    outputPoints: [],
    dataMutations: [],
    sideEffects: [],
    conditions: [],
  };

  while (queue.length > 0 && hops.length < 80) {
    const { file, depth } = queue.shift();
    if (!file || seenDepth.has(file)) continue;
    seenDepth.add(file);
    visitedFiles.add(file);

    const text = await readSafeText(sourceDir, file);
    if (text) {
      const layer = activeModel?.layers?.[file] || classifyLayer(file, classifyFileKind(file));
      if (/\b(?:app|router)\.use\s*\(|requireAuth|jwt\.verify|isAuthenticated|authorize/i.test(text)) {
        hops.push({ stage: 'auth_middleware', file, line: null, detail: `Auth/middleware guard in ${file}`, confidence: 'confirmed' });
      }
      if (/\b(?:validate|zod|joi|yup)\b|status\s*\(\s*(?:400|422)\s*\)/i.test(text)) {
        stageSignals.hasValidation = true;
        hops.push({ stage: 'validation', file, line: null, detail: `Validation/400 guard in ${file}`, confidence: 'inferred' });
      }
      const errCatchMatches = text.match(/catch(?:\s*\([^)]*\))?\s*\{[\s\S]{0,120}/g) || [];
      if (/\btry\s*\{|\bcatch\b(?:\s*\(|\s*\{)|\.catch\s*\(/.test(text)) {
        stageSignals.hasErrorHandling = true;
        for (const cm of errCatchMatches.slice(0, 3)) {
          const compact = cm.replace(/\s+/g, ' ').slice(0, 100);
          const swallows = /catch(?:\s*\([^)]*\))?\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/.test(cm);
          stageSignals.errorHandlers.push({ file, detail: compact, swallowsError: swallows, silent: swallows });
          if (swallows) {
            stageSignals.skippedBranches.push({ file, kind: 'silent_catch', detail: compact });
          }
        }
      }
      const asyncMatches = text.match(/\b(?:await\s+[A-Za-z0-9_.]+|Promise\.(?:all|race|allSettled)|setTimeout|setInterval)\b/g) || [];
      if (/\basync\b|\bawait\b/.test(text) || asyncMatches.length) {
        stageSignals.hasAsync = true;
        for (const am of [...new Set(asyncMatches)].slice(0, 4)) {
          stageSignals.asyncOps.push({ file, op: am });
        }
      }
      if (/\b(?:BEGIN|COMMIT|ROLLBACK)\b|\.transaction\s*\(/i.test(text)) {
        stageSignals.hasTransaction = true;
        hops.push({ stage: 'transaction', file, line: null, detail: `Transaction boundary in ${file}`, confidence: 'confirmed' });
      }
      const condMatches = text.match(/if\s*\([^)]{3,90}\)\s*(?:return|throw|continue)/g) || [];
      for (const cm of condMatches.slice(0, 4)) {
        const cleanGuard = cm.replace(/\s+/g, ' ').slice(0, 110);
        stageSignals.conditions.push({ file, guard: cleanGuard });
        stageSignals.skippedBranches.push({ file, kind: /count\s*(?:===?|!==?|<=?|>=?)\s*0/i.test(cleanGuard) ? 'empty_seed_guard_skip' : 'early_exit_branch', detail: cleanGuard });
      }
      const mutMatches = text.match(/\b(?:[A-Za-z_$][\w$.]*\s*(?:\.push|\.splice|\.set|\.delete|\+=|=)\s*[^\n;]{1,60})/g) || [];
      for (const mm of mutMatches.slice(0, 3)) {
        stageSignals.dataMutations.push({ file, mutation: mm.replace(/\s+/g, ' ').slice(0, 90) });
      }
      const outputMatches = text.match(/\b(?:res\.(?:status\([^)]*\)\.)?(?:json|send|sendFile|end|render)|return\s+(?:res|response|\{[^;\n]{1,60}\}))/g) || [];
      for (const om of outputMatches.slice(0, 3)) {
        stageSignals.outputPoints.push({ file, output: om.replace(/\s+/g, ' ').slice(0, 90) });
      }
      if (/\b(?:CREATE TABLE|INSERT INTO|UPDATE\s+\w+\s+SET|DELETE FROM|SELECT\s+.+\s+FROM)\b/i.test(text)) {
        stageSignals.sideEffects.push({ file, kind: 'sql_query' });
        hops.push({ stage: 'database', file, line: null, detail: `SQL query/write in ${file}`, confidence: 'confirmed' });
      } else if (/\bwriteFile(?:Sync)?\b/.test(text)) {
        stageSignals.sideEffects.push({ file, kind: 'fs_write' });
        hops.push({ stage: 'database', file, line: null, detail: `File store write in ${file}`, confidence: 'confirmed' });
      } else if (depth > 0) {
        hops.push({ stage: layer === 'ui' ? 'output' : (layer === 'database' ? 'database' : 'service'), file, line: null, detail: `Imported module (${layer})`, confidence: 'confirmed' });
      }
      if (stageSignals.outputPoints.some((o) => o.file === file) && !hops.some((h) => h.stage === 'output' && h.file === file)) {
        hops.push({ stage: 'output', file, line: null, detail: `Response/output emitted from ${file}`, confidence: 'confirmed' });
      }
      // Flag dynamic dispatch expressions inside traced files as unverified branches
      if (/\bimport\s*\(\s*[^'"`)]|\bfetch\s*\(\s*`[^`]*\$\{[^}]+\}/.test(text)) {
        unverifiedBranches.push(`Dynamic import/URL expression in ${file} cannot be fully verified statically.`);
      }
    } else if (fileSet.has(file)) {
      unverifiedBranches.push(`Could not read ${file} (too large or unreadable).`);
    }

    if (depth < depthLimit) {
      for (const edge of adjacency.get(file) || []) {
        if (edge.kind === 'package') continue;
        if (!edge.resolved) {
          unverifiedBranches.push(`Unresolved import "${edge.to}" from ${edge.from}`);
          continue;
        }
        const target = normRel(edge.resolved);
        if (!seenDepth.has(target)) queue.push({ file: target, depth: depth + 1 });
      }
    }
  }

  // Flag dynamic dispatch patterns that static analysis cannot verify
  if (targetRoute && clientRefs.length > 0 && serverRoutes.length === 0) {
    unverifiedBranches.push(`Client calls "${targetRoute}" but no matching static server route was found (possible route mismatch or dynamic router).`);
  }

  const coveredTests = (activeModel?.knowledge?.tests || []).filter((t) => {
    const tLow = t.toLowerCase();
    return [...visitedFiles].some((vf) => {
      const stem = path.posix.basename(vf).replace(/\.[^.]+$/, '').toLowerCase();
      return stem.length >= 3 && tLow.includes(stem);
    });
  }).slice(0, 12);

  return {
    ok: true,
    query: seed,
    targetRoute: targetRoute || null,
    entryFiles: [...startFiles],
    visitedFiles: [...visitedFiles],
    hops,
    stageSignals,
    errorHandlers: stageSignals.errorHandlers,
    skippedBranches: stageSignals.skippedBranches,
    asyncOps: stageSignals.asyncOps,
    outputPoints: stageSignals.outputPoints,
    coveredTests,
    unverifiedBranches: [...new Set(unverifiedBranches)].slice(0, 20),
    complete: unverifiedBranches.length === 0 && hops.length > 0,
    sourceHash: activeModel?.sourceHash || null,
  };
}

/**
 * Build the unified 9-submap Project Intelligence Map atop ProjectModel v2.
 */
export function buildProjectIntelligenceMap(model = null, {
  runtimeSignals = null,
  evidenceLedger = [],
  impact = null,
  flowTraces = [],
} = {}) {
  const sourceHash = model?.sourceHash || null;
  const verifiedAt = new Date().toISOString();
  const baseMeta = { version: DIAGNOSIS_MAP_VERSION, sourceHash, verifiedAt };

  const files = Array.isArray(model?.files) ? model.files : [];
  const layers = model?.layers || {};
  const routesServer = Array.isArray(model?.routes?.server) ? model.routes.server : [];
  const routesClient = Array.isArray(model?.routes?.client) ? model.routes.client : [];
  const dbTables = Array.isArray(model?.knowledge?.dbTables) ? model.knowledge.dbTables : [];
  const importEdges = Array.isArray(model?.importEdges) ? model.importEdges : [];

  const moduleRoles = files.slice(0, 120).map((f) => ({
    path: f,
    layer: layers[f] || classifyLayer(f),
    kind: classifyFileKind(f),
    fanIn: Number(model?.metrics?.fanIn?.[f] || 0),
    fanOut: Number(model?.metrics?.fanOut?.[f] || 0),
    evidence: `${f} (static inventory)`,
  }));

  return {
    ...baseMeta,
    architecture: {
      ecosystem: model?.ecosystem?.primary || 'unknown',
      frameworks: model?.ecosystem?.frameworks || [],
      entrypoints: model?.entrypoints || [],
      fileCount: model?.fileCount || files.length,
      moduleRoles,
      confidence: files.length ? 'confirmed' : 'unverified',
    },
    dependency: {
      edgeCount: importEdges.length,
      highFanInFiles: model?.metrics?.highFanInFiles || [],
      brokenImports: importEdges.filter((e) => e && e.kind !== 'package' && !e.resolved).slice(0, 30),
      confidence: model?.truncation?.edgesTruncated ? 'inferred' : 'confirmed',
    },
    executionFlow: {
      traces: Array.isArray(flowTraces) ? flowTraces.slice(0, 10) : [],
      authAndMiddleware: runtimeSignals?.authAndMiddleware || [],
      backgroundJobsAndEvents: runtimeSignals?.backgroundJobsAndEvents || [],
      confidence: runtimeSignals ? 'confirmed' : 'unverified',
    },
    dataFlow: {
      connections: model?.connections || [],
      sideEffects: runtimeSignals?.sideEffects || [],
      unmatchedClientCalls: Array.isArray(model?.routes?.warnings) ? model.routes.warnings.slice(0, 20) : [],
      confidence: (model?.connections?.length || runtimeSignals?.sideEffects?.length) ? 'inferred' : 'unverified',
    },
    businessLogic: {
      rules: runtimeSignals?.businessRules || [],
      validationAndErrors: runtimeSignals?.validationAndErrors || [],
      transactions: runtimeSignals?.transactions || [],
      hazards: runtimeSignals?.hazards || [],
      confidence: runtimeSignals ? 'confirmed' : 'unverified',
    },
    api: {
      serverRoutes: routesServer.slice(0, 80),
      clientRefs: routesClient.slice(0, 80),
      hasApiRoutes: Boolean(model?.routes?.hasApiRoutes),
      confidence: routesServer.length || routesClient.length ? 'confirmed' : 'inferred',
    },
    database: {
      schemas: model?.knowledge?.dbSchemas || [],
      migrations: model?.knowledge?.migrations || [],
      tables: dbTables.slice(0, 60),
      relations: runtimeSignals?.dbRelations || [],
      confidence: dbTables.some((t) => t.confidence === 'confirmed') ? 'confirmed' : (dbTables.length ? 'inferred' : 'unverified'),
    },
    evidence: {
      sourceHash,
      verifiedAt,
      completeness: model?.completeness || { complete: false, warnings: ['model_missing'] },
      ledgerCount: Array.isArray(evidenceLedger) ? evidenceLedger.length : 0,
      hazardsCount: (runtimeSignals?.hazards || []).length,
      fileHashes: Object.fromEntries((model?.inventory || []).slice(0, 160).map((item) => [item.path, item.hash])),
    },
    impact: impact || {
      riskLevel: 'unknown',
      blastRadius: 0,
      impactedFiles: [],
      suggestedTests: [],
    },
  };
}

/**
 * Incrementally update Project Intelligence Map when changedFiles are known:
 * - If no prior map or >40% churn / uncertain scope, runs full rebuild and resets uncertain unverified traces.
 * - Otherwise computes affected set (changed + reverse/forward deps), merges new signals for changed files,
 *   marks affected traces for re-verification, and keeps verified unaffected knowledge intact.
 */
export function updateProjectIntelligenceMapIncremental(prevMap = null, model = null, {
  changedFiles = [],
  runtimeSignals = null,
  evidenceLedger = [],
  impact = null,
  flowTraces = null,
} = {}) {
  const cleanChanged = [...new Set((Array.isArray(changedFiles) ? changedFiles : []).map(normRel).filter(Boolean))];
  const totalFiles = Math.max(1, Number(model?.fileCount || prevMap?.architecture?.fileCount || 1));
  const touchesCoreManifest = cleanChanged.some((f) => /^(?:package\.json|tsconfig\.json|jsconfig\.json)$/i.test(f));

  if (!prevMap || typeof prevMap !== 'object' || !cleanChanged.length || touchesCoreManifest || cleanChanged.length / totalFiles > 0.4) {
    const rebuilt = buildProjectIntelligenceMap(model, {
      runtimeSignals,
      evidenceLedger,
      impact: impact || (model && cleanChanged.length ? analyzeImpact(model, cleanChanged) : prevMap?.impact || null),
      flowTraces: Array.isArray(flowTraces) ? flowTraces : (prevMap?.executionFlow?.traces || []),
    });
    return {
      ...rebuilt,
      incrementalUpdate: {
        incremental: false,
        reason: !prevMap ? 'initial_build' : (touchesCoreManifest ? 'core_manifest_changed' : (cleanChanged.length ? 'high_churn_rebuild' : 'unknown_delta_rebuild')),
        changedFiles: cleanChanged,
        updatedAt: rebuilt.verifiedAt,
      },
    };
  }

  const computedImpact = impact || analyzeImpact(model, cleanChanged);
  const changedSet = new Set(cleanChanged);
  const impactedSet = new Set([
    ...cleanChanged,
    ...(computedImpact?.impactedFiles || []).map((f) => normRel(typeof f === 'string' ? f : f?.path)),
  ]);

  const mergeSignalList = (prevList = [], nextList = [], max = 40) => {
    const retained = (Array.isArray(prevList) ? prevList : []).filter((item) => !changedSet.has(normRel(item?.file || '')));
    const fresh = Array.isArray(nextList) ? nextList : [];
    const seen = new Set();
    const out = [];
    for (const entry of [...fresh, ...retained]) {
      const k = `${entry?.file || ''}|${entry?.line || ''}|${entry?.code || entry?.kind || entry?.snippet || ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(entry);
      if (out.length >= max) break;
    }
    return out;
  };

  // Preserve verified traces whose traversed files were not modified; invalidate traces touching changed files
  const prevTraces = Array.isArray(prevMap?.executionFlow?.traces) ? prevMap.executionFlow.traces : [];
  const untouchedTraces = prevTraces.filter((tr) => {
    const visited = Array.isArray(tr?.visitedFiles) ? tr.visitedFiles : [];
    return visited.length > 0 && !visited.some((vf) => changedSet.has(normRel(vf)));
  });
  const nextTraces = Array.isArray(flowTraces)
    ? [...flowTraces, ...untouchedTraces].slice(0, 10)
    : untouchedTraces.slice(0, 10);

  const mergedSignals = runtimeSignals ? {
    authAndMiddleware: mergeSignalList(prevMap?.executionFlow?.authAndMiddleware, runtimeSignals.authAndMiddleware),
    backgroundJobsAndEvents: mergeSignalList(prevMap?.executionFlow?.backgroundJobsAndEvents, runtimeSignals.backgroundJobsAndEvents),
    transactions: mergeSignalList(prevMap?.businessLogic?.transactions, runtimeSignals.transactions),
    validationAndErrors: mergeSignalList(prevMap?.businessLogic?.validationAndErrors, runtimeSignals.validationAndErrors),
    businessRules: mergeSignalList(prevMap?.businessLogic?.rules, runtimeSignals.businessRules),
    dbRelations: mergeSignalList(prevMap?.database?.relations, runtimeSignals.dbRelations, 30),
    sideEffects: mergeSignalList(prevMap?.dataFlow?.sideEffects, runtimeSignals.sideEffects, 50),
    hazards: mergeSignalList(prevMap?.businessLogic?.hazards, runtimeSignals.hazards, 30),
  } : {
    authAndMiddleware: prevMap?.executionFlow?.authAndMiddleware || [],
    backgroundJobsAndEvents: prevMap?.executionFlow?.backgroundJobsAndEvents || [],
    transactions: prevMap?.businessLogic?.transactions || [],
    validationAndErrors: prevMap?.businessLogic?.validationAndErrors || [],
    businessRules: prevMap?.businessLogic?.rules || [],
    dbRelations: prevMap?.database?.relations || [],
    sideEffects: prevMap?.dataFlow?.sideEffects || [],
    hazards: prevMap?.businessLogic?.hazards || [],
  };

  const nextMap = buildProjectIntelligenceMap(model, {
    runtimeSignals: mergedSignals,
    evidenceLedger,
    impact: computedImpact,
    flowTraces: nextTraces,
  });

  return {
    ...nextMap,
    incrementalStrategy: 'incremental_delta',
    incrementalUpdate: {
      incremental: true,
      changedFiles: cleanChanged,
      affectedFiles: [...impactedSet].slice(0, 40),
      preservedTracesCount: untouchedTraces.length,
      updatedAt: nextMap.verifiedAt,
    },
  };
}

/**
 * Compact summary of Project Intelligence Map suitable for LLM prompts (bounded chars).
 */
export function formatIntelligenceMapSummary(map = null, { maxChars = 2200 } = {}) {
  if (!map || typeof map !== 'object') return '';
  const lines = [
    `### PROJECT INTELLIGENCE MAP (v${map.version || 1}, sourceHash=${map.sourceHash || '—'})`,
    `arch: ecosystem=${map.architecture?.ecosystem || 'unknown'} entrypoints=[${(map.architecture?.entrypoints || []).slice(0, 4).join(', ')}] files=${map.architecture?.fileCount || 0}`,
    `deps: edges=${map.dependency?.edgeCount || 0} broken=${(map.dependency?.brokenImports || []).length} hotspots=[${(map.dependency?.highFanInFiles || []).slice(0, 4).map((h) => `${h.path}(${h.fanIn})`).join(', ')}]`,
    `api: serverRoutes=${(map.api?.serverRoutes || []).length} clientRefs=${(map.api?.clientRefs || []).length}`,
    `db: tables=[${(map.database?.tables || []).slice(0, 10).map((t) => `${t.name}(${t.confidence})`).join(', ')}] migrations=${(map.database?.migrations || []).length} relations=${(map.database?.relations || []).length}`,
  ];
  const mw = map.executionFlow?.authAndMiddleware || [];
  const jobs = map.executionFlow?.backgroundJobsAndEvents || [];
  const traces = map.executionFlow?.traces || [];
  const tx = map.businessLogic?.transactions || [];
  const rules = map.businessLogic?.rules || [];
  const hazards = map.businessLogic?.hazards || [];
  if (mw.length) lines.push(`auth/middleware(${mw.length}): ${mw.slice(0, 4).map((m) => `${m.kind}@${m.file}:${m.line}`).join(', ')}`);
  if (jobs.length) lines.push(`jobs/events(${jobs.length}): ${jobs.slice(0, 4).map((j) => `${j.kind}@${j.file}:${j.line}`).join(', ')}`);
  if (traces.length) lines.push(`traces(${traces.length}): ${traces.slice(0, 2).map((tr) => `${tr.query || tr.targetRoute || tr.entryFiles?.[0] || 'flow'}(hops=${tr.hops?.length || 0}${tr.unverifiedBranches?.length ? `,unverified=${tr.unverifiedBranches.length}` : ''})`).join(', ')}`);
  if (tx.length) lines.push(`transactions(${tx.length}): ${tx.slice(0, 3).map((t) => `${t.file}:${t.line}`).join(', ')}`);
  if (rules.length) lines.push(`businessRules(${rules.length}): ${rules.slice(0, 3).map((r) => `${r.kind}@${r.file}:${r.line}`).join(', ')}`);
  if (hazards.length) {
    lines.push(`HAZARDS(${hazards.length}): ${hazards.slice(0, 3).map((h) => `[${h.severity}] ${h.code ? `${h.code}: ` : ''}${h.summary}`).join(' | ')}`);
  }
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/**
 * Adaptive Diagnosis strategy selector (one_shot | progressive | hybrid).
 * Never enforces a rigid file-count ceiling; stops when evidence is sufficient.
 */
export function selectDiagnosisStrategy({
  goal = '',
  capability = null,
  fileCount = 0,
  hasRuntimeError = false,
  hasVerifiedTrace = false,
  priorCheckpoint = null,
} = {}) {
  const capLevel = capability?.capabilityLevel || 'balanced';
  const text = String(goal || '');
  const isComplex = Number(fileCount) >= 25
    || text.length >= 220
    || /(?:architecture|auth|transaction|migration|intermittent|race|deadlock|regression|xuyên module|toàn hệ thống|nguyên nhân gốc)/iu.test(text);

  let mode = 'one_shot';
  let reason = 'focused_scope_with_sufficient_context';

  if (capLevel === 'weak') {
    mode = priorCheckpoint?.phase === 'in_progress' || !hasVerifiedTrace ? 'progressive' : 'hybrid';
    reason = 'weak_model_uses_checkpointed_progressive_diagnosis';
  } else if (isComplex && !hasVerifiedTrace) {
    mode = 'progressive';
    reason = 'complex_system_requires_stepwise_trace_and_hypothesis_elimination';
  } else if (hasRuntimeError && !hasVerifiedTrace) {
    mode = 'hybrid';
    reason = 'runtime_symptom_known_trace_still_needs_verification';
  } else {
    mode = 'one_shot';
    reason = 'clear_evidence_available_single_diagnosis_pass';
  }

  return {
    mode,
    reason,
    capabilityLevel: capLevel,
    requiresCheckpoint: mode !== 'one_shot',
    stopWhenSufficientEvidence: true,
    maxToolBatchSize: capLevel === 'weak' ? 2 : 5,
  };
}

/**
 * Early-stop predicate: stops diagnosis investigation when enough verified evidence
 * exists to decide (or when gaps clearly block further static inference).
 */
export function hasSufficientDiagnosisEvidence(report = null) {
  if (!report || typeof report !== 'object') return false;
  const hasTrace = Array.isArray(report.traceChain) && report.traceChain.some((h) => h?.confidence === 'confirmed');
  const hasConfirmedRoot = Boolean(report.rootCause)
    && Array.isArray(report.evidence) && report.evidence.length > 0
    && report.confidence !== 'unverified';
  const explicitlyBlocked = report.rootCause === null
    && Array.isArray(report.evidenceGaps) && report.evidenceGaps.length > 0
    && report.cannotProceedStatically === true;
  return Boolean((hasTrace && hasConfirmedRoot) || explicitlyBlocked);
}

/**
 * Build a strict, anti-fabrication Root Cause Diagnosis Report separating:
 *   Symptom | Direct Cause | Root Cause | Contributing Factors | Unverified Hypotheses
 */
export function createDiagnosisReport({
  symptom = '',
  reproCondition = '',
  traceChain = [],
  hypotheses = [],
  directCause = '',
  rootCause = null,
  contributingFactors = [],
  layer = 'unknown',
  evidence = [],
  evidenceGaps = [],
  impact = null,
  minimalFixProposal = '',
  regressionTests = [],
  strategyMode = 'one_shot',
  sourceHash = null,
  cannotProceedStatically = false,
} = {}) {
  const safeLayer = DIAGNOSIS_LAYERS.includes(layer) ? layer : 'unknown';
  const normHypotheses = (Array.isArray(hypotheses) ? hypotheses : []).map((h, idx) => ({
    id: String(h?.id || `h${idx + 1}`),
    statement: String(h?.statement || h || '').trim(),
    evidenceFor: Array.isArray(h?.evidenceFor) ? h.evidenceFor.map(String) : [],
    evidenceAgainst: Array.isArray(h?.evidenceAgainst) ? h.evidenceAgainst.map(String) : [],
    status: ['confirmed', 'eliminated', 'unverified'].includes(h?.status) ? h.status : 'unverified',
  })).filter((h) => h.statement);

  const safeEvidence = (Array.isArray(evidence) ? evidence : []).filter(Boolean);
  // Anti-fabrication guard: refuse to declare a rootCause with zero evidence.
  const verifiedRootCause = (rootCause && safeEvidence.length > 0) ? String(rootCause).trim() : null;
  const gaps = [...new Set([
    ...(Array.isArray(evidenceGaps) ? evidenceGaps.map(String) : []),
    ...(!verifiedRootCause && rootCause ? ['Rejected unsupported root cause claim because no concrete evidence was attached.'] : []),
  ])];
  const unverifiedHypotheses = normHypotheses.filter((h) => h.status === 'unverified');

  return {
    version: 1,
    symptom: String(symptom || '').trim(),
    reproCondition: String(reproCondition || '').trim(),
    traceChain: Array.isArray(traceChain) ? traceChain : [],
    hypotheses: normHypotheses,
    directCause: String(directCause || '').trim(),
    rootCause: verifiedRootCause,
    contributingFactors: [...new Set((Array.isArray(contributingFactors) ? contributingFactors : []).map(String).filter(Boolean))],
    unverifiedHypotheses,
    layer: safeLayer,
    evidence: safeEvidence,
    evidenceGaps: gaps,
    impact: impact || { directlyAffected: [], dependentModules: [], affectedApis: [], affectedTables: [], suggestedTests: [] },
    minimalFixProposal: String(minimalFixProposal || '').trim(),
    regressionTests: [...new Set((Array.isArray(regressionTests) ? regressionTests : []).map(String).filter(Boolean))],
    strategyMode,
    confidence: verifiedRootCause ? (safeEvidence.some((e) => e?.confidence === 'confirmed' || e?.verificationStatus?.startsWith?.('verified_')) ? 'confirmed' : 'inferred') : 'unverified',
    cannotProceedStatically: Boolean(cannotProceedStatically),
    sourceHash: sourceHash || null,
    createdAt: new Date().toISOString(),
  };
}

export function validateDiagnosisReport(report = null) {
  const errors = [];
  if (!report || typeof report !== 'object') return { ok: false, errors: ['Diagnosis report must be an object.'] };
  if (!String(report.symptom || '').trim()) errors.push('Missing symptom.');
  if (!DIAGNOSIS_LAYERS.includes(report.layer)) errors.push(`Invalid layer: ${report.layer}`);
  if (report.rootCause && (!Array.isArray(report.evidence) || report.evidence.length === 0)) {
    errors.push('Root cause cannot be asserted without supporting evidence.');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Durable diagnosis checkpoint for weak models / progressive multi-turn diagnosis.
 */
export function buildDiagnosisCheckpoint({
  projectKey = '_general',
  symptom = '',
  phase = 'in_progress',
  verifiedTrace = [],
  hypotheses = [],
  eliminatedCauses = [],
  evidence = [],
  openQuestions = [],
  sourceHash = null,
} = {}) {
  return {
    version: 1,
    projectKey: String(projectKey || '_general'),
    symptom: String(symptom || '').slice(0, 800),
    phase: ['collecting', 'in_progress', 'synthesizing', 'completed'].includes(phase) ? phase : 'in_progress',
    verifiedTrace: Array.isArray(verifiedTrace) ? verifiedTrace.slice(0, 40) : [],
    hypotheses: Array.isArray(hypotheses) ? hypotheses.slice(0, 20) : [],
    eliminatedCauses: [...new Set((Array.isArray(eliminatedCauses) ? eliminatedCauses : []).map(String).filter(Boolean))].slice(0, 20),
    evidence: Array.isArray(evidence) ? evidence.slice(0, 40) : [],
    openQuestions: [...new Set((Array.isArray(openQuestions) ? openQuestions : []).map(String).filter(Boolean))].slice(0, 15),
    sourceHash: sourceHash || null,
    updatedAt: new Date().toISOString(),
  };
}

export function mergeDiagnosisCheckpoint(prev = null, next = null) {
  if (!prev) return next ? buildDiagnosisCheckpoint(next) : null;
  if (!next) return prev;
  const hypMap = new Map();
  for (const h of [...(prev.hypotheses || []), ...(next.hypotheses || [])]) {
    if (!h?.statement) continue;
    hypMap.set(h.id || h.statement, h);
  }
  return buildDiagnosisCheckpoint({
    projectKey: next.projectKey || prev.projectKey,
    symptom: prev.symptom || next.symptom,
    phase: next.phase || prev.phase,
    verifiedTrace: [...(prev.verifiedTrace || []), ...(next.verifiedTrace || [])],
    hypotheses: [...hypMap.values()],
    eliminatedCauses: [...(prev.eliminatedCauses || []), ...(next.eliminatedCauses || [])],
    evidence: [...(prev.evidence || []), ...(next.evidence || [])],
    openQuestions: Array.isArray(next.openQuestions) ? next.openQuestions : (prev.openQuestions || []),
    sourceHash: next.sourceHash || prev.sourceHash,
  });
}

/**
 * Bridge a verified DiagnosisReport directly into Planner / TaskContractV3 fields
 * so Builder never receives a bare list of file names without root-cause context.
 */
export function diagnosisToPlanContext(report = null, { userRequirement = '', strictEvidence = true } = {}) {
  if (!report || typeof report !== 'object') return null;
  const validation = validateDiagnosisReport(report);
  const evidenceArr = Array.isArray(report.evidence) ? report.evidence.filter(Boolean) : [];
  const explicitlyBlocked = report.rootCause === null
    && Array.isArray(report.evidenceGaps) && report.evidenceGaps.length > 0
    && report.cannotProceedStatically === true;
  const hasVerifiedRoot = Boolean(report.rootCause)
    && evidenceArr.length > 0
    && report.confidence !== 'unverified';
  const sufficient = validation.ok && (hasSufficientDiagnosisEvidence(report) || hasVerifiedRoot || explicitlyBlocked);
  const evidenceInsufficient = strictEvidence && !sufficient;

  const affectedComponents = [...new Set([
    ...(report.impact?.directlyAffected || []),
    ...(report.impact?.dependentModules || []),
    ...(report.impact?.affectedApis || []),
    ...(report.impact?.affectedTables || []),
  ].map(String).filter(Boolean))].slice(0, 24);
  const diagnosisEvidence = evidenceArr.slice(0, 16).map((e) => (
    typeof e === 'string'
      ? e
      : `${e.file || e.path || e.tool || 'evidence'}${e.line || e.lines ? `:${e.line || e.lines}` : ''} — ${String(e.summary || e.detail || e.conclusion || '').slice(0, 120)}`
  ));
  const rawGaps = (Array.isArray(report.evidenceGaps) ? report.evidenceGaps : []).map(String).filter(Boolean);
  if (evidenceInsufficient && !rawGaps.length) {
    rawGaps.push(...(validation.errors.length ? validation.errors : ['Diagnosis lacks verified runtime/source evidence.']));
  }

  return {
    requirementRef: String(userRequirement || report.symptom || '').slice(0, 300),
    rootCauseRef: evidenceInsufficient ? null : (report.rootCause || report.directCause || null),
    layer: report.layer || 'unknown',
    affectedComponents,
    diagnosisEvidence,
    regressionTests: [...new Set((report.regressionTests || []).map(String).filter(Boolean))].slice(0, 16),
    evidenceGaps: [...new Set(rawGaps)].slice(0, 10),
    minimalFixProposal: evidenceInsufficient ? '' : String(report.minimalFixProposal || '').slice(0, 600),
    confidence: evidenceInsufficient ? 'unverified' : (report.confidence || 'unverified'),
    evidenceInsufficient,
    ...(validation.errors.length ? { validationErrors: validation.errors } : {}),
  };
}

/**
 * Parse structured <diagnosis_json>...</diagnosis_json> or fenced ```diagnosis_json ... ``` emitted by Coordinator AI.
 */
export function parseDiagnosisJsonFromReply(replyText = '') {
  const raw = String(replyText || '');
  const m = raw.match(/<diagnosis_json>\s*([\s\S]*?)\s*<\/diagnosis_json>/i)
    || raw.match(/```diagnosis_json\s*([\s\S]*?)\s*```/i);
  if (!m?.[1]) return null;
  try {
    const parsed = JSON.parse(m[1].trim());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Synthesize a verified DiagnosisReport from Coordinator AI JSON (if provided),
 * Recon intelligence map/hazards/traces, and observed evidenceLedger.
 * Anti-fabrication: refuses rootCause unless supported by verified evidence.
 */
export function synthesizeDiagnosisReport({
  goal = '',
  symptom = '',
  replyText = '',
  rawDiagnosis = null,
  recon = null,
  intelligenceMap = null,
  trace = null,
  impact = null,
  evidenceLedger = [],
  toolTrace = [],
  verifiedReads = [],
  strategyMode = 'one_shot',
} = {}) {
  const parsed = (rawDiagnosis && typeof rawDiagnosis === 'object') ? rawDiagnosis : parseDiagnosisJsonFromReply(replyText);
  const effMap = intelligenceMap || recon?.intelligenceMap || null;
  const hazards = recon?.runtimeSignals?.hazards || effMap?.businessLogic?.hazards || [];
  const traces = trace ? [trace] : (effMap?.executionFlow?.traces || []);
  const firstTrace = traces[0] || null;
  const rawErrHandlers = firstTrace?.errorHandlers || firstTrace?.stageSignals?.errorHandlers || [];
  const errHandlers = (Array.isArray(rawErrHandlers) ? rawErrHandlers : []).filter((e) => e?.swallowsError || e?.silent);
  const ledgerEvidence = (Array.isArray(evidenceLedger) ? evidenceLedger : []).slice(0, 12).map((e) => ({
    tool: e.tool || 'read',
    file: e.path || e.file || null,
    summary: String(e.summary || e.conclusion || e.query || e.tool || 'inspected').slice(0, 160),
    confidence: 'confirmed',
  }));
  const readEvidence = (Array.isArray(verifiedReads) ? verifiedReads : []).slice(0, 12).map((f) => ({
    tool: 'read_file',
    file: typeof f === 'string' ? f : f?.file || f?.path || null,
    summary: `Verified file read: ${typeof f === 'string' ? f : (f?.file || f?.path || 'source')}`,
    confidence: 'confirmed',
  })).filter((e) => e.file);
  const hazardEvidence = hazards.slice(0, 4).map((h) => ({
    file: h.file,
    line: h.line,
    summary: h.summary,
    confidence: h.confidence || 'confirmed',
  }));
  const handlerEvidence = errHandlers.slice(0, 4).map((eh) => ({
    file: eh.file,
    line: eh.line || null,
    summary: eh.summary || eh.detail || `Silent catch handler in ${eh.file}`,
    confidence: 'confirmed',
  }));
  const combinedEvidence = [
    ...(Array.isArray(parsed?.evidence) ? parsed.evidence : []),
    ...hazardEvidence,
    ...handlerEvidence,
    ...ledgerEvidence,
    ...readEvidence,
  ].filter(Boolean);

  const traceChain = Array.isArray(parsed?.traceChain) && parsed.traceChain.length
    ? parsed.traceChain
    : (Array.isArray(firstTrace?.hops) ? firstTrace.hops.slice(0, 12) : []);

  const rawImpact = impact || recon?.impact || null;
  const baseImpact = parsed?.impact && typeof parsed.impact === 'object'
    ? parsed.impact
    : (rawImpact ? {
        directlyAffected: rawImpact.directlyAffected || [],
        dependentModules: rawImpact.dependentModules || (rawImpact.impactedFiles || []).map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean).slice(0, 16),
        affectedApis: rawImpact.affectedApis || rawImpact.impactedRoutes || [],
        affectedTables: rawImpact.affectedTables || rawImpact.impactedTables || [],
        suggestedTests: rawImpact.regressionTests || rawImpact.suggestedTests || [],
      } : null);
  const impactObj = Array.isArray(parsed?.affectedComponents) && parsed.affectedComponents.length
    ? {
        directlyAffected: baseImpact?.directlyAffected || [],
        dependentModules: [...new Set([...(baseImpact?.dependentModules || []), ...parsed.affectedComponents.map(String)])].slice(0, 24),
        affectedApis: baseImpact?.affectedApis || [],
        affectedTables: baseImpact?.affectedTables || [],
        suggestedTests: baseImpact?.suggestedTests || [],
      }
    : baseImpact;

  const fallbackLayer = hazards.length
    ? 'api'
    : (errHandlers.length
      ? 'database'
      : (rawImpact?.layersImpacted?.[0] || (traceChain.some((h) => h?.stage === 'database') ? 'database' : 'unknown')));

  const inferredRoot = parsed?.rootCause
    || hazards[0]?.summary
    || (errHandlers[0] ? `Silent exception swallow in ${errHandlers[0].file}:${errHandlers[0].line}` : null);
  const toolFallbackNote = !combinedEvidence.length && Array.isArray(toolTrace) && toolTrace.some((t) => t?.ok && t?.tool === 'read_file')
    ? [{ tool: 'read_file', summary: 'Verified read via tool trace', confidence: 'confirmed' }]
    : [];

  return createDiagnosisReport({
    symptom: parsed?.symptom || String(symptom || goal || '').trim(),
    reproCondition: parsed?.reproCondition || '',
    traceChain,
    hypotheses: parsed?.hypotheses || (hazards.length
      ? [{ id: 'h_hazard', statement: hazards[0].summary, status: 'confirmed', evidenceFor: [`${hazards[0].file}:${hazards[0].line}`] }]
      : (errHandlers.length ? [{ id: 'h_silent_catch', statement: `Silent catch at ${errHandlers[0].file}:${errHandlers[0].line}`, status: 'confirmed', evidenceFor: [`${errHandlers[0].file}:${errHandlers[0].line}`] }] : [])),
    directCause: parsed?.directCause || (hazards[0]?.summary || errHandlers[0]?.snippet || ''),
    rootCause: inferredRoot,
    contributingFactors: parsed?.contributingFactors || [],
    layer: parsed?.layer || fallbackLayer,
    evidence: [...combinedEvidence, ...toolFallbackNote],
    evidenceGaps: parsed?.evidenceGaps || firstTrace?.unverifiedBranches || [],
    impact: impactObj,
    minimalFixProposal: parsed?.minimalFixProposal || '',
    regressionTests: parsed?.regressionTests || impactObj?.suggestedTests || [],
    strategyMode,
    sourceHash: recon?.sourceHash || effMap?.sourceHash || recon?.projectModel?.sourceHash || null,
    cannotProceedStatically: Boolean(parsed?.cannotProceedStatically),
  });
}

/**
 * Determine whether live Coordinator tool-calling diagnosis already has enough
 * verified evidence to stop reading/calling AI and synthesize a safe plan/reply.
 */
export function assessDiagnosisStopping({
  intelligenceMap = null,
  evidenceLedger = [],
  toolTrace = [],
  parsedDiagnosis = null,
  report = null,
  toolSteps = 0,
  repeatedFileReads = 0,
} = {}) {
  const diagReport = parsedDiagnosis || report || null;
  const ledger = (Array.isArray(evidenceLedger) && evidenceLedger.length)
    ? evidenceLedger
    : (Array.isArray(toolTrace) ? toolTrace : []);
  const verifiedReadCount = ledger.filter(
    (e) => e && ['read_file', 'search_code', 'trace_execution_flow', 'find_callers', 'analyze_impact', 'inspect_app_db', 'get_preview_logs', 'get_browser_checks', 'get_intelligence_map'].includes(e.tool),
  ).length;
  const hasTrace = Boolean(
    intelligenceMap?.executionFlow?.traces?.some((t) => Array.isArray(t?.hops) && t.hops.some((h) => h.confidence === 'confirmed'))
    || diagReport?.traceChain?.some((h) => h?.confidence === 'confirmed'),
  );
  const hasHazards = Boolean(intelligenceMap?.businessLogic?.hazards?.length);
  const hasConfirmedReport = diagReport ? hasSufficientDiagnosisEvidence(diagReport) : false;

  const shouldStopEarly = Boolean(hasConfirmedReport || (hasTrace && (hasHazards || verifiedReadCount >= 2)));
  return {
    sufficientEvidence: shouldStopEarly || verifiedReadCount >= 3,
    shouldStop: shouldStopEarly,
    shouldStopEarly,
    verifiedReadCount,
    hasTrace,
    hasHazards,
    repeatedFileReads: Number(repeatedFileReads || 0),
    toolSteps: Number(toolSteps || 0),
    reason: hasConfirmedReport
      ? 'confirmed_diagnosis_report'
      : (hasTrace && (hasHazards || verifiedReadCount >= 2)
        ? 'verified_execution_trace_and_source_evidence'
        : (verifiedReadCount >= 3 ? 'sufficient_source_and_runtime_reads' : 'needs_more_evidence')),
  };
}

/**
 * Compute all 9 Diagnosis Quality KPIs for before/after comparison.
 */
export function scoreDiagnosisMetrics(cases = []) {
  const list = Array.isArray(cases) ? cases : [];
  if (!list.length) {
    return {
      cases: 0,
      rootCauseAccuracy: 0,
      evidenceCoverage: 0,
      impactCoverage: 0,
      repeatedFileReads: 0,
      aiCallsPerDiagnosis: 0,
      tokensPerDiagnosis: 0,
      diagnosisLatencyMs: 0,
      regressionRate: 0,
      fixSuccessRate: 0,
    };
  }
  const avg = (fn) => list.reduce((acc, c) => acc + Number(fn(c) || 0), 0) / list.length;
  return {
    cases: list.length,
    rootCauseAccuracy: Number(avg((c) => c.rootCauseCorrect ? 1 : 0).toFixed(3)),
    evidenceCoverage: Number(avg((c) => c.evidenceCoverage ?? 0).toFixed(3)),
    impactCoverage: Number(avg((c) => c.impactCoverage ?? 0).toFixed(3)),
    repeatedFileReads: Number(avg((c) => c.repeatedFileReads ?? 0).toFixed(2)),
    aiCallsPerDiagnosis: Number(avg((c) => c.aiCalls ?? 0).toFixed(2)),
    tokensPerDiagnosis: Math.round(avg((c) => c.tokens ?? 0)),
    diagnosisLatencyMs: Math.round(avg((c) => c.latencyMs ?? 0)),
    regressionRate: Number(avg((c) => c.regression ? 1 : 0).toFixed(3)),
    fixSuccessRate: Number(avg((c) => c.fixSucceeded ? 1 : 0).toFixed(3)),
  };
}

export async function enrichDiagnosisWithPython(sourceDir, {
  userRequirement = '',
  logs = '',
  httpFailures = [],
  symbol = null,
  entry = null,
  cacheDir = undefined,
} = {}) {
  const [rcRes, traceRes] = await Promise.all([
    pyAnalyzeRootCause(sourceDir, { userRequirement, logs, httpFailures, cacheDir, timeoutMs: 6_000 }),
    (symbol || entry)
      ? pyAnalyzeGraphAndTrace(sourceDir, { symbol, entry, cacheDir, timeoutMs: 5_000 })
      : Promise.resolve(null),
  ]);
  if (!rcRes?.ok || !rcRes.data) {
    return {
      ok: false,
      engine: 'node-fallback',
      evidenceLevel: 'UNKNOWN',
      rootCauseRef: null,
      evidenceInsufficient: true,
      contextText: '',
      error: rcRes?.error || null,
    };
  }
  const d = rcRes.data;
  return {
    ok: true,
    engine: 'python',
    schemaVersion: rcRes.schemaVersion,
    durationMs: rcRes.durationMs,
    pythonPeakRssKb: rcRes.pythonPeakRssKb,
    rootCauseRef: d.evidenceInsufficient ? null : (d.rootCauseRef || null),
    layer: d.layer || 'UNKNOWN',
    evidenceLevel: d.evidenceLevel || 'UNVERIFIED',
    evidenceInsufficient: Boolean(d.evidenceInsufficient),
    evidence: d.evidence || [],
    hypotheses: d.hypotheses || [],
    recommendedScope: d.recommendedScope || [],
    incremental: d.incremental || null,
    trace: traceRes?.ok ? (traceRes.data?.executionTrace || null) : null,
    symbolCallers: traceRes?.ok ? (traceRes.data?.symbolCallers || null) : null,
    contextText: buildFocusedAiContext(rcRes, 1400),
  };
}

export default {
  DIAGNOSIS_MAP_VERSION,
  INTELLIGENCE_MAP_FILE,
  DIAGNOSIS_CHECKPOINT_FILE,
  DIAGNOSIS_LAYERS,
  extractRuntimeArchitectureSignals,
  findSymbolCallers,
  traceExecutionFlow,
  buildProjectIntelligenceMap,
  updateProjectIntelligenceMapIncremental,
  formatIntelligenceMapSummary,
  selectDiagnosisStrategy,
  hasSufficientDiagnosisEvidence,
  createDiagnosisReport,
  validateDiagnosisReport,
  parseDiagnosisJsonFromReply,
  synthesizeDiagnosisReport,
  assessDiagnosisStopping,
  buildDiagnosisCheckpoint,
  mergeDiagnosisCheckpoint,
  diagnosisToPlanContext,
  scoreDiagnosisMetrics,
  enrichDiagnosisWithPython,
};
