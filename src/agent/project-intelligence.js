/**
 * Unified Persistent Project Intelligence, Functional Map, Feature Safety & Checkpoint State.
 *
 * Reuses existing SSOT modules (`ProjectModel`, `PanelMemory`, `completed-work-lock`)
 * without creating parallel caches or stores. Provides:
 *  - Section A: Project Identity & Stack Summary
 *  - Section B: Live Functional Map (`metadata/functional-map.json`)
 *  - Section C: Structured Work Log (`metadata/work-log.md`)
 *  - Section D: Architecture Decisions & Failed Approaches (`project-memory.json` + `.md`)
 *  - Section E: Current Task & Checkpoint State (`metadata/task-state.json`)
 *  - Feature Safety: Pre-edit impact scope & Post-edit regression guard
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildProjectModel,
  refreshProjectModel,
  analyzeImpact,
  rankRelevantFiles,
  buildProjectIntelligenceBrief,
} from './project-model.js';
import {
  emptyProjectMemory,
  formatProjectMemoryMarkdown,
  reconcileMemoryWithModel,
  selectRelevantMemoryFromData,
} from '../panel/memory.js';
import {
  readWorkLock,
  auditPatchAgainstLock,
  lockCompletedDeliverables,
  formatWorkLockForPrompt,
} from '../jobs/completed-work-lock.js';
import { redactText, redactDeep } from '../panel/redact.js';

export const INTELLIGENCE_SCHEMA = 1;

const REMOVED_INTENT_RE = /\b(delete|remove|drop|deprecate|replace all|rewrite from scratch|xóa|bỏ|gỡ|thay thế toàn bộ)\b/i;

function normRel(p = '') {
  return String(p || '').replace(/\\/g, '/').replace(/^\.?\/+/, '');
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function writeTextAtomic(filePath, text) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, String(text || ''), 'utf8');
}

export async function hashFileSha256(absPath) {
  try {
    const buf = await fs.readFile(absPath);
    return createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export async function hashFilesMap(sourceDir, relPaths = []) {
  const out = {};
  if (!sourceDir) return out;
  for (const raw of (relPaths || []).slice(0, 60)) {
    const rel = normRel(raw);
    if (!rel) continue;
    const h = await hashFileSha256(path.join(sourceDir, rel));
    if (h) out[rel] = h;
  }
  return out;
}

function normalizeRouteSignature(routeObj) {
  const method = String(routeObj?.method || 'USE').toUpperCase();
  const routePath = String(routeObj?.path || '').trim();
  if (!routePath) return null;
  return `${method} ${routePath}`;
}

/**
 * Derive Functional Map (Section B) deterministically from ProjectModel + metadata.
 */
export function buildFunctionalMap({
  project = null,
  model = null,
  runtime = null,
  productCheck = null,
  workLock = null,
  prevMap = null,
} = {}) {
  const serverRoutes = Array.isArray(model?.routes?.server) ? model.routes.server : [];
  const clientCalls = Array.isArray(model?.routes?.client) ? model.routes.client : [];
  const tables = Array.isArray(model?.knowledge?.dbTables) ? model.knowledge.dbTables : [];
  const files = Array.isArray(model?.files) ? model.files : [];
  const runtimeOk = runtime?.status === 'passed';
  const runtimeFailed = runtime?.status === 'failed';

  const normalizedRoutes = [];
  const seenRoutes = new Set();
  for (const r of serverRoutes) {
    const sig = normalizeRouteSignature(r);
    if (!sig || seenRoutes.has(sig)) continue;
    seenRoutes.add(sig);
    normalizedRoutes.push({
      signature: sig,
      method: String(r.method || 'GET').toUpperCase(),
      path: String(r.path || '/'),
      file: normRel(r.file || ''),
    });
  }

  const normalizedTables = tables.map((t) => ({
    name: String(t.name || '').trim(),
    file: normRel(t.file || ''),
    columns: Array.isArray(t.columns) ? t.columns.slice(0, 20) : [],
  })).filter((t) => t.name);

  const uiEntrypoints = files.filter((f) =>
    /^(?:public\/|views\/|src\/pages\/|app\/)?(?:index\.html|app\.js|main\.js|styles\.css)$/i.test(f)
    || /\.html$/i.test(f),
  ).slice(0, 12);

  // Classify coarse features from observed artifacts
  const defaultStatus = runtimeFailed ? 'failing' : (runtimeOk || productCheck?.ok === true ? 'working' : 'incomplete');
  const features = [];
  const hasHealth = normalizedRoutes.some((r) => /\/health\b/i.test(r.path));
  const apiRoutes = normalizedRoutes.filter((r) => /\/api\//i.test(r.path));
  if (uiEntrypoints.length) {
    features.push({
      id: 'ui-shell',
      name: 'Web Interface & Client Logic',
      status: defaultStatus,
      files: uiEntrypoints.slice(0, 6),
      routes: [],
    });
  }
  if (hasHealth) {
    features.push({
      id: 'health-endpoint',
      name: 'Health Check (/health)',
      status: runtimeFailed ? 'failing' : 'working',
      files: normalizedRoutes.filter((r) => /\/health\b/i.test(r.path)).map((r) => r.file).filter(Boolean),
      routes: ['GET /health'],
    });
  }
  if (apiRoutes.length) {
    // Group API routes by root resource prefix (/api/<resource>)
    const byGroup = new Map();
    for (const r of apiRoutes) {
      const m = r.path.match(/^\/api\/([a-zA-Z0-9_-]+)/);
      const grp = m ? m[1] : 'core';
      if (!byGroup.has(grp)) byGroup.set(grp, []);
      byGroup.get(grp).push(r);
    }
    for (const [grp, groupRoutes] of byGroup.entries()) {
      features.push({
        id: `api-${grp}`,
        name: `API Module: /api/${grp}`,
        status: defaultStatus,
        files: [...new Set(groupRoutes.map((r) => r.file).filter(Boolean))],
        routes: groupRoutes.map((r) => r.signature),
      });
    }
  }
  if (normalizedTables.length) {
    features.push({
      id: 'database-persistence',
      name: `Database Schema (${normalizedTables.map((t) => t.name).slice(0, 5).join(', ')})`,
      status: defaultStatus,
      files: [...new Set(normalizedTables.map((t) => t.file).filter(Boolean))],
      tables: normalizedTables.map((t) => t.name),
    });
  }

  // Merge prior verification evidence when sourceHash has not changed
  const prevById = new Map((prevMap?.features || []).map((f) => [f.id, f]));
  for (const feat of features) {
    const prev = prevById.get(feat.id);
    if (prev && prevMap?.sourceHash && prevMap.sourceHash === model?.sourceHash) {
      if (prev.status === 'working' && feat.status === 'incomplete') {
        feat.status = 'working';
      }
      if (prev.lastVerifiedAt) feat.lastVerifiedAt = prev.lastVerifiedAt;
    } else if (runtimeOk) {
      feat.lastVerifiedAt = new Date().toISOString();
    }
  }

  return {
    schemaVersion: INTELLIGENCE_SCHEMA,
    projectId: project?.id || prevMap?.projectId || null,
    projectName: project?.name || prevMap?.projectName || 'Project',
    sourceHash: model?.sourceHash || null,
    fileCount: model?.fileCount || files.length,
    ecosystem: model?.ecosystem?.primary || 'unknown',
    frameworks: model?.ecosystem?.frameworks || [],
    entrypoints: (model?.entrypoints || []).slice(0, 8),
    uiEntrypoints,
    routes: normalizedRoutes.slice(0, 60),
    clientCalls: clientCalls.slice(0, 40).map((c) => ({ method: c.method || 'GET', path: c.path || '', file: normRel(c.file || '') })),
    dbSchema: normalizedTables.slice(0, 30),
    features,
    invariants: {
      protectedRoutes: [...new Set([
        ...apiRoutes.map((r) => r.signature),
        ...(workLock?.protectedApiRoutes || []),
      ])].slice(0, 40),
      protectedTables: normalizedTables.map((t) => t.name).slice(0, 30),
      protectedPaths: (workLock?.protectedPaths || []).slice(0, 60),
    },
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Default unified Task State (Section E).
 */
export function emptyTaskState(input = {}) {
  return {
    schemaVersion: INTELLIGENCE_SCHEMA,
    taskId: input.taskId || null,
    jobId: input.jobId || null,
    type: input.type || 'improve',
    status: input.status || 'idle', // idle | running | WAITING_RETRY | paused | done | failed | cancelled
    goal: redactText(String(input.goal || '').slice(0, 500)),
    completedSteps: Array.isArray(input.completedSteps) ? input.completedSteps.slice(-40) : [],
    stepCheckpoints: Array.isArray(input.stepCheckpoints) ? input.stepCheckpoints.slice(-40) : [],
    pendingSteps: Array.isArray(input.pendingSteps) ? input.pendingSteps.slice(-40) : [],
    filesChanged: Array.isArray(input.filesChanged) ? input.filesChanged.slice(-80) : [],
    fileHashes: input.fileHashes && typeof input.fileHashes === 'object' ? input.fileHashes : {},
    testEvidence: Array.isArray(input.testEvidence) ? input.testEvidence.slice(-30) : [],
    nextStep: input.nextStep || null,
    error: input.error ? redactText(String(input.error).slice(0, 500)) : null,
    attempts: Number(input.attempts || 0),
    retryCount: Number(input.retryCount || 0),
    maxRetries: Number(input.maxRetries || 3),
    retryAt: input.retryAt || null,
    sourceHash: input.sourceHash || null,
    updatedAt: input.updatedAt || new Date().toISOString(),
  };
}

/**
 * Compare checkpointed file SHA-256 hashes against disk files before resuming,
 * preventing blind overwrites if files were edited manually after checkpointing.
 */
export async function detectCheckpointConflict(sourceDir, taskState = null) {
  const savedHashes = taskState?.fileHashes && typeof taskState.fileHashes === 'object'
    ? taskState.fileHashes
    : {};
  const entries = Object.entries(savedHashes);
  if (!sourceDir || !entries.length) {
    return { hasConflict: false, conflictingFiles: [], intactFiles: [], checked: 0 };
  }
  const conflictingFiles = [];
  const intactFiles = [];
  for (const [rel, expectedSha] of entries) {
    const cleanRel = normRel(rel);
    const currentSha = await hashFileSha256(path.join(sourceDir, cleanRel));
    if (!currentSha || currentSha !== expectedSha) {
      conflictingFiles.push({
        path: cleanRel,
        expectedSha,
        currentSha: currentSha || 'MISSING',
      });
    } else {
      intactFiles.push(cleanRel);
    }
  }
  return {
    hasConflict: conflictingFiles.length > 0,
    conflictingFiles,
    intactFiles,
    checked: entries.length,
  };
}

/**
 * Determine which multi-step items can be safely skipped when resuming from checkpoint.
 */
export async function filterResumableSteps(steps = [], taskState = null, sourceDir = null) {
  const list = Array.isArray(steps) ? steps : [];
  const completedIds = new Set(taskState?.completedSteps || []);
  const cpById = new Map((taskState?.stepCheckpoints || []).map((c) => [c.stepId, c]));
  const conflict = sourceDir && taskState
    ? await detectCheckpointConflict(sourceDir, taskState)
    : { hasConflict: false, conflictingFiles: [] };
  const conflictedSet = new Set(conflict.conflictingFiles.map((c) => c.path));

  const skippedSteps = [];
  const remainingSteps = [];
  for (let i = 0; i < list.length; i++) {
    const st = list[i];
    const id = String(st?.id || st?.stepId || `step-${i + 1}`);
    const cp = cpById.get(id);
    const cpFiles = Array.isArray(cp?.filesChanged) ? cp.filesChanged.map(normRel) : [];
    const touchesConflict = cpFiles.some((f) => conflictedSet.has(f));
    const verifiedComplete = (completedIds.has(id) || cp?.status === 'done') && !touchesConflict;
    if (verifiedComplete) {
      skippedSteps.push({ ...st, stepId: id, checkpoint: cp || null });
    } else {
      remainingSteps.push({ ...st, stepId: id });
    }
  }

  return {
    skippedSteps,
    remainingSteps,
    conflict,
  };
}

/**
 * Pre-edit Feature Safety Plan built from FunctionalMap + dependency impact graph + Completed Work Lock.
 */
export function buildFeatureSafetyPlan({
  projectModel = null,
  functionalMap = null,
  workLock = null,
  query = '',
  targetFiles = [],
} = {}) {
  const protectedPaths = [
    ...(workLock?.protectedPaths || []),
    ...(functionalMap?.invariants?.protectedPaths || []),
  ];
  let targets = Array.isArray(targetFiles) ? targetFiles.map(normRel).filter(Boolean) : [];
  if (!targets.length && projectModel && query) {
    targets = rankRelevantFiles(projectModel, query, { limit: 4 }).map((r) => r.path);
  }
  const impact = projectModel && targets.length
    ? analyzeImpact(projectModel, targets, { maxDepth: 2, protectedFiles: protectedPaths })
    : null;

  const workingFeatures = (functionalMap?.features || [])
    .filter((f) => f.status === 'working' || (f.routes || []).length > 0)
    .map((f) => f.name);

  return {
    targetFiles: targets,
    impactedFiles: impact?.impactedFiles || [],
    riskLevel: impact?.riskLevel || 'low',
    blastRadius: impact?.blastRadius || 0,
    mustInspect: (impact?.mustInspect || []).slice(0, 8),
    preservedFeatures: workingFeatures.slice(0, 10),
    preservedRoutes: (functionalMap?.invariants?.protectedRoutes || []).slice(0, 20),
    preservedTables: (functionalMap?.invariants?.protectedTables || []).slice(0, 16),
    preservedPaths: [...new Set(protectedPaths)].slice(0, 30),
    rules: [
      'Make minimal surgical edits (prefer search_replace / additive blocks) rather than rewriting working files.',
      'Preserve existing working routes, SQLite tables/columns, and UI navigation/controls unless explicitly asked to remove them.',
      'For database changes, use additive migrations (CREATE TABLE IF NOT EXISTS / safe ADD COLUMN); never DROP TABLE/column automatically.',
      'Run affected feature checks and smoke tests after modifying files.',
    ],
  };
}

/**
 * Post-edit Additive Feature Safety guard: detects unintended route/table/asset removal.
 */
export function validateAdditiveFeatureSafety({
  beforeMap = null,
  afterModel = null,
  requestText = '',
  changedFiles = [],
  workLock = null,
} = {}) {
  const regressions = [];
  const warnings = [];
  const allowDestructive = REMOVED_INTENT_RE.test(String(requestText || ''));

  if (!beforeMap || !afterModel) {
    return { ok: true, regressions, warnings, skipped: true };
  }

  // 1) Check existing API routes still exist
  const afterRouteSigs = new Set(
    (afterModel.routes?.server || []).map(normalizeRouteSignature).filter(Boolean),
  );
  const protectedRoutes = beforeMap.invariants?.protectedRoutes || [];
  if (afterRouteSigs.size > 0 && protectedRoutes.length > 0 && !allowDestructive) {
    for (const sig of protectedRoutes) {
      if (!afterRouteSigs.has(sig)) {
        regressions.push({
          kind: 'route_removed',
          target: sig,
          detail: `Existing API route "${sig}" was removed unexpectedly during additive change.`,
        });
      }
    }
  }

  // 2) Check existing DB tables still exist
  const afterTables = new Set((afterModel.knowledge?.dbTables || []).map((t) => String(t.name || '').toLowerCase()).filter(Boolean));
  const protectedTables = beforeMap.invariants?.protectedTables || [];
  if (afterTables.size > 0 && protectedTables.length > 0 && !allowDestructive) {
    for (const tbl of protectedTables) {
      if (!afterTables.has(String(tbl).toLowerCase())) {
        regressions.push({
          kind: 'db_table_removed',
          target: tbl,
          detail: `Existing database table "${tbl}" disappeared unexpectedly.`,
        });
      }
    }
  }

  // 3) Check completed-work-lock asset/path preservation
  if (workLock && Array.isArray(changedFiles) && changedFiles.length) {
    const patchObjects = changedFiles.map((f) => (typeof f === 'string' ? { path: f, action: 'edit' } : f));
    const lockAudit = auditPatchAgainstLock(workLock, patchObjects);
    for (const b of lockAudit.blocked || []) {
      regressions.push({ kind: 'protected_asset_blocked', target: b.path, detail: b.reason });
    }
    for (const w of lockAudit.warnings || []) {
      warnings.push({ kind: 'locked_path_warning', target: w.path, detail: w.reason });
    }
  }

  return {
    ok: regressions.length === 0,
    regressions,
    warnings,
    preservedRoutesCount: protectedRoutes.length,
    afterRoutesCount: afterRouteSigs.size,
  };
}

/**
 * Append one structured, secret-redacted work log entry to metadata/work-log.md.
 */
export async function appendProjectWorkLog(projectRoot, entry = {}) {
  if (!projectRoot) return null;
  const mdPath = path.join(projectRoot, 'metadata', 'work-log.md');
  const at = entry.at || new Date().toISOString();
  const action = String(entry.action || 'task').trim();
  const status = String(entry.status || 'done').trim().toUpperCase();
  const summary = redactText(String(entry.summary || '').trim()).replace(/\s+/g, ' ').slice(0, 260);
  const files = (Array.isArray(entry.filesChanged) ? entry.filesChanged : []).slice(0, 8).map(normRel);
  const line = `- **${at}** · \`${action}\` [${status}]: ${summary}${files.length ? ` (files: ${files.join(', ')})` : ''}${entry.error ? ` — error: ${redactText(String(entry.error)).slice(0, 140)}` : ''}\n`;
  let prev = '';
  try {
    prev = await fs.readFile(mdPath, 'utf8');
  } catch {
    prev = '# Project Work Log\n\nChronological record of actions, changed files, and verification outcomes.\n\n';
  }
  const existingLines = prev.split('\n');
  const header = existingLines.slice(0, 4).join('\n');
  const bodyLines = existingLines.slice(4).filter(Boolean).slice(-120);
  const nextText = `${header}\n${[...bodyLines, line.trim()].join('\n')}\n`;
  await writeTextAtomic(mdPath, nextText);
  return line;
}

/**
 * Persist or update Section E (`metadata/task-state.json`).
 */
export async function saveTaskState(projectRoot, patch = {}) {
  if (!projectRoot) return null;
  const file = path.join(projectRoot, 'metadata', 'task-state.json');
  const prev = await readJsonSafe(file, emptyTaskState());
  const next = emptyTaskState({
    ...prev,
    ...patch,
    completedSteps: patch.completedSteps !== undefined ? patch.completedSteps : prev.completedSteps,
    stepCheckpoints: patch.stepCheckpoints !== undefined ? patch.stepCheckpoints : prev.stepCheckpoints,
    filesChanged: patch.filesChanged !== undefined ? patch.filesChanged : prev.filesChanged,
    fileHashes: patch.fileHashes ? { ...(prev.fileHashes || {}), ...patch.fileHashes } : prev.fileHashes,
    testEvidence: patch.testEvidence !== undefined ? patch.testEvidence : prev.testEvidence,
    updatedAt: new Date().toISOString(),
  });
  await writeJsonAtomic(file, redactDeep(next));
  return next;
}

export async function readTaskState(projectRoot) {
  if (!projectRoot) return emptyTaskState();
  const file = path.join(projectRoot, 'metadata', 'task-state.json');
  return emptyTaskState(await readJsonSafe(file, {}));
}

/**
 * Unified, incremental project intelligence preparation:
 * - Refreshes ProjectModel incrementally (cache-hit when unchanged, delta-only when edited)
 * - Syncs Functional Map (`functional-map.json`), Project Memory (`project-memory.json`/`.md`)
 * - Builds Feature Safety Plan & retrieves relevant lessons/decisions/task checkpoint
 */
export async function prepareProjectIntelligence({
  project,
  projects,
  panelMemory = null,
  query = '',
  targetFiles = [],
  forceRefresh = false,
} = {}) {
  const startedAt = Date.now();
  if (!project?.slug || !projects) return null;
  const sourceDir = projects.sourceDir(project.slug);
  const projectRoot = projects.projectDir(project);
  const metaDir = path.join(projectRoot, 'metadata');

  const cachedModel = await readJsonSafe(path.join(metaDir, 'project-model.json'), null);
  const model = (!cachedModel || forceRefresh)
    ? await buildProjectModel(sourceDir, { cacheDir: metaDir, force: Boolean(forceRefresh) }).catch(() => null)
    : await refreshProjectModel(sourceDir, cachedModel, { cacheDir: metaDir }).catch(() => cachedModel);

  const delta = model?.delta || { added: [], modified: [], removed: [] };
  const isFullScan = !cachedModel || forceRefresh || model?.incremental === false;
  const filesReanalyzed = isFullScan
    ? Number(model?.fileCount || 0)
    : (delta.added.length + delta.modified.length + delta.removed.length);
  const cacheHit = Boolean(!forceRefresh && model && model.fromCache === true);

  const [runtime, productCheck, workLock, prevMap, taskState, memDisk] = await Promise.all([
    readJsonSafe(path.join(metaDir, 'runtime.json'), null),
    readJsonSafe(path.join(metaDir, 'product-checklist.json'), null),
    readWorkLock(projectRoot),
    readJsonSafe(path.join(metaDir, 'functional-map.json'), null),
    readTaskState(projectRoot),
    readJsonSafe(path.join(metaDir, 'project-memory.json'), null),
  ]);

  let functionalMap = prevMap;
  if (!prevMap || prevMap.sourceHash !== model?.sourceHash || forceRefresh) {
    functionalMap = buildFunctionalMap({
      project,
      model,
      runtime,
      productCheck,
      workLock,
      prevMap,
    });
    await writeJsonAtomic(path.join(metaDir, 'functional-map.json'), functionalMap).catch(() => {});
  }

  // Reconcile Project Memory with live ProjectModel and write markdown view cleanly
  let memoryRaw = {
    ...emptyProjectMemory(),
    ...(memDisk && typeof memDisk === 'object' ? memDisk : {}),
  };
  if (!memoryRaw.purpose && project?.idea) {
    memoryRaw.purpose = redactText(String(project.idea).slice(0, 300));
  }
  if (functionalMap) {
    memoryRaw.architectureMap = {
      ...(memoryRaw.architectureMap || {}),
      ecosystem: functionalMap.ecosystem,
      entrypoints: (functionalMap.entrypoints || []).slice(0, 5),
      routesCount: functionalMap.routes?.length || 0,
      tables: (functionalMap.dbSchema || []).map((t) => t.name).slice(0, 12),
    };
  }
  const reconciled = reconcileMemoryWithModel(memoryRaw, model);
  memoryRaw = reconciled.memory;
  if (reconciled.changed || !memDisk || prevMap?.sourceHash !== model?.sourceHash) {
    memoryRaw.updatedAt = new Date().toISOString();
    await writeJsonAtomic(path.join(metaDir, 'project-memory.json'), redactDeep(memoryRaw)).catch(() => {});
    await writeTextAtomic(path.join(metaDir, 'project-memory.md'), formatProjectMemoryMarkdown(memoryRaw, project.name || 'Project')).catch(() => {});
    if (panelMemory && typeof panelMemory.reconcileProjectMemoryWithModel === 'function' && model) {
      try { panelMemory.reconcileProjectMemoryWithModel(project.id, model); } catch { /* non-fatal */ }
    }
  }

  const relevantMemory = selectRelevantMemoryFromData(memoryRaw, {
    query: String(query || project?.idea || ''),
    targetFiles,
    limit: 6,
  });

  const safetyPlan = buildFeatureSafetyPlan({
    projectModel: model,
    functionalMap,
    workLock,
    query,
    targetFiles,
  });

  const contextParts = [];
  if (model) {
    contextParts.push(buildProjectIntelligenceBrief(model, {
      query,
      relevantMemory,
      maxChars: 1100,
    }));
  }
  if (safetyPlan.preservedFeatures.length || safetyPlan.preservedRoutes.length) {
    contextParts.push([
      '### FEATURE SAFETY & PRESERVATION GUARD',
      safetyPlan.preservedFeatures.length ? `Working features to preserve: ${safetyPlan.preservedFeatures.join(', ')}` : '',
      safetyPlan.preservedRoutes.length ? `Existing API routes to preserve: ${safetyPlan.preservedRoutes.slice(0, 12).join(', ')}` : '',
      safetyPlan.preservedTables.length ? `Existing DB tables: ${safetyPlan.preservedTables.slice(0, 10).join(', ')}` : '',
      `Safety rules: ${safetyPlan.rules.slice(0, 3).join(' ')}`,
    ].filter(Boolean).join('\n'));
  }
  if (taskState.completedSteps?.length && taskState.status !== 'idle') {
    contextParts.push(`CHECKPOINT PROGRESS: completedSteps=[${taskState.completedSteps.join(', ')}] nextStep=${taskState.nextStep || 'continue'}`);
  }
  if (relevantMemory.rejected?.length) {
    contextParts.push(`DO NOT REPEAT FAILED APPROACHES: ${relevantMemory.rejected.map((r) => typeof r === 'string' ? r : `${r.approach || ''}: ${r.reason || ''}`).join(' | ')}`);
  }
  const lockBlock = formatWorkLockForPrompt(workLock, { maxChars: 900 });
  if (lockBlock) contextParts.push(lockBlock);

  const briefText = contextParts.filter(Boolean).join('\n\n').slice(0, 3200);
  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const totalFiles = Number(model?.fileCount || 0);

  return {
    projectModel: model,
    functionalMap,
    safetyPlan,
    taskState,
    memory: memoryRaw,
    relevantMemory,
    workLock,
    briefText,
    metrics: {
      elapsedMs,
      cacheHit,
      incremental: model?.incremental !== false,
      totalFiles,
      filesReanalyzed,
      filesSkippedByCache: Math.max(0, totalFiles - filesReanalyzed),
      staleLessonsMarked: reconciled.staleCount || 0,
      briefBytes: Buffer.byteLength(briefText, 'utf8'),
    },
  };
}

/**
 * Record verified deliverables & step checkpoint cleanly after edits/tests succeed.
 */
export async function recordVerifiedCheckpoint({
  project,
  projects,
  stepId = 'step-1',
  stepTitle = '',
  filesChanged = [],
  testEvidence = [],
  nextStep = null,
  status = 'done',
  action = 'improve',
  summary = '',
  error = null,
  lockWork = true,
} = {}) {
  if (!project?.slug || !projects) return null;
  const projectRoot = projects.projectDir(project);
  const sourceDir = projects.sourceDir(project.slug);
  const fileHashes = await hashFilesMap(sourceDir, filesChanged);
  const prevState = await readTaskState(projectRoot);
  const prevCompleted = new Set(prevState.completedSteps || []);
  const cleanId = String(stepId || stepTitle || 'step-1');
  if (status === 'done') prevCompleted.add(cleanId);

  const cpEntry = {
    stepId: cleanId,
    title: String(stepTitle || cleanId).slice(0, 160),
    status,
    filesChanged: (filesChanged || []).map(normRel).slice(0, 40),
    fileHashes,
    testEvidence: (testEvidence || []).slice(0, 10),
    verifiedAt: new Date().toISOString(),
  };
  const nextCheckpoints = [
    ...(prevState.stepCheckpoints || []).filter((c) => c.stepId !== cleanId),
    cpEntry,
  ].slice(-30);

  const nextTaskState = await saveTaskState(projectRoot, {
    type: action,
    status: error ? 'WAITING_RETRY' : (status === 'done' ? 'done' : status),
    completedSteps: [...prevCompleted],
    stepCheckpoints: nextCheckpoints,
    filesChanged: [...new Set([...(prevState.filesChanged || []), ...cpEntry.filesChanged])].slice(-80),
    fileHashes,
    testEvidence: [...(prevState.testEvidence || []), ...cpEntry.testEvidence].slice(-30),
    nextStep,
    error,
    sourceHash: prevState.sourceHash,
  });

  if (lockWork && status === 'done' && cpEntry.filesChanged.length) {
    const map = await readJsonSafe(path.join(projectRoot, 'metadata', 'functional-map.json'), null);
    await lockCompletedDeliverables(projectRoot, {
      stepId: cleanId,
      stepTitle: stepTitle || action,
      paths: cpEntry.filesChanged,
      features: (map?.features || []).map((f) => f.name).slice(0, 8),
      apiRoutes: (map?.invariants?.protectedRoutes || []).slice(0, 16),
      note: summary || `Verified ${action} checkpoint`,
    }).catch(() => {});
  }

  if (summary || error) {
    await appendProjectWorkLog(projectRoot, {
      action,
      status: error ? 'failed' : status,
      summary: summary || error || `${action} checkpoint updated`,
      filesChanged: cpEntry.filesChanged,
      error,
    }).catch(() => {});
  }

  return nextTaskState;
}

export default {
  INTELLIGENCE_SCHEMA,
  buildFunctionalMap,
  emptyTaskState,
  detectCheckpointConflict,
  filterResumableSteps,
  buildFeatureSafetyPlan,
  validateAdditiveFeatureSafety,
  appendProjectWorkLog,
  saveTaskState,
  readTaskState,
  prepareProjectIntelligence,
  recordVerifiedCheckpoint,
};
