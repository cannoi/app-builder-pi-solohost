/**
 * Universal Persistent AI Task Context (task-scoped, provider-independent).
 * Builder owns memory across multiple bounded AI requests within ONE CREATE/BUILD/IMPROVE/UPGRADE.
 * Does NOT assume providers remember prior HTTP calls.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const als = new AsyncLocalStorage();
const META = 'task-context.json';
const MAX_EVENTS = 80;
const MAX_DECISIONS = 40;
const MAX_FILES = 60;
const MAX_ERRORS = 30;

function now() {
  return new Date().toISOString();
}

export function emptyTaskContext(overrides = {}) {
  return {
    sessionId: randomUUID(),
    taskType: 'IMPROVE',
    taskMode: null,
    originalRequest: '',
    projectId: null,
    projectSlug: null,
    provider: null,
    model: null,
    projectArchitecture: [],
    executionPlan: [],
    acceptanceCriteria: [],
    completedTasks: [],
    pendingTasks: [],
    technicalDecisions: [],
    modifiedFiles: [],
    readFiles: [],
    readFileMeta: {},
    protectedFiles: [],
    commandsExecuted: [],
    previousResults: [],
    detectedErrors: [],
    repairHistory: [],
    strategyHistory: [],
    scopeExpansions: [],
    verificationResults: [],
    browserEvidence: [],
    taskEvidence: null,
    impactSummary: null,
    understanding: null,
    verificationPlan: null,
    memoryApplied: [],
    stageHistory: [],
    resumedFrom: null,
    events: [],
    currentStage: 'init',
    status: 'active',
    fullStatus: 'active',
    createdAt: now(),
    updatedAt: now(),
    ...overrides,
  };
}

export function getActiveTaskContext() {
  return als.getStore() || null;
}

export function runWithTaskContext(ctx, fn) {
  if (!ctx) return fn();
  return als.run(ctx, fn);
}

/** Bind context for the remainder of the current async resource (CREATE/UPGRADE job handlers). */
export function enterTaskContext(ctx) {
  if (!ctx) return;
  if (typeof als.enterWith === 'function') als.enterWith(ctx);
}

export function createTaskContext({
  taskType = 'IMPROVE',
  taskMode = null,
  originalRequest = '',
  projectId = null,
  projectSlug = null,
  provider = null,
  model = null,
  protectedFiles = [],
  executionPlan = [],
  acceptanceCriteria = [],
} = {}) {
  const normType = String(taskType || 'IMPROVE').toUpperCase();
  return emptyTaskContext({
    taskType: normType,
    taskMode: taskMode ? String(taskMode).toUpperCase() : null,
    originalRequest: String(originalRequest || '').slice(0, 4000),
    projectId,
    projectSlug,
    provider,
    model,
    protectedFiles: (protectedFiles || []).map(String).slice(0, MAX_FILES),
    executionPlan: (executionPlan || []).slice(0, 40),
    acceptanceCriteria: (acceptanceCriteria || []).slice(0, 40),
    currentStage: 'analyze',
    status: 'active',
    fullStatus: 'active',
  });
}

function touch(ctx, patch = {}) {
  if (!ctx) return null;
  Object.assign(ctx, patch, { updatedAt: now() });
  return ctx;
}

export function appendTaskEvent(event = {}, targetCtx = null) {
  const ctx = targetCtx || getActiveTaskContext();
  if (!ctx) return null;
  const entry = {
    at: now(),
    type: event.type || 'note',
    stage: event.stage || ctx.currentStage,
    task: event.task || null,
    provider: event.provider || null,
    model: event.model || null,
    summary: String(event.summary || event.message || '').slice(0, 500),
    files: Array.isArray(event.files) ? event.files.map(String).slice(0, 20) : undefined,
    ok: event.ok,
  };
  ctx.events = [...(ctx.events || []), entry].slice(-MAX_EVENTS);
  if (entry.provider) ctx.provider = entry.provider;
  if (entry.model) ctx.model = entry.model;
  ctx.updatedAt = now();
  return entry;
}

export function updateTaskProgress(patch = {}, targetCtx = null) {
  const ctx = targetCtx || getActiveTaskContext();
  if (!ctx) return null;
  if (patch.currentStage) ctx.currentStage = patch.currentStage;
  if (patch.taskMode) ctx.taskMode = String(patch.taskMode).toUpperCase();
  if (patch.resumedFrom !== undefined) ctx.resumedFrom = patch.resumedFrom;
  if (patch.status) {
    ctx.status = patch.status;
    ctx.fullStatus = patch.status;
  }
  if (Array.isArray(patch.projectArchitecture)) {
    ctx.projectArchitecture = patch.projectArchitecture.slice(0, 40);
  }
  if (Array.isArray(patch.executionPlan)) {
    ctx.executionPlan = patch.executionPlan.slice(0, 40);
  }
  if (Array.isArray(patch.acceptanceCriteria)) {
    ctx.acceptanceCriteria = patch.acceptanceCriteria.slice(0, 40);
  }
  if (Array.isArray(patch.completedTasks)) {
    ctx.completedTasks = unique([...(ctx.completedTasks || []), ...patch.completedTasks]).slice(-40);
  }
  if (Array.isArray(patch.pendingTasks)) {
    ctx.pendingTasks = patch.pendingTasks.slice(0, 40);
  }
  if (Array.isArray(patch.technicalDecisions)) {
    ctx.technicalDecisions = [...(ctx.technicalDecisions || []), ...patch.technicalDecisions.map((d) => String(d).slice(0, 400))].slice(-MAX_DECISIONS);
  }
  if (Array.isArray(patch.modifiedFiles)) {
    ctx.modifiedFiles = unique([...(ctx.modifiedFiles || []), ...patch.modifiedFiles]).slice(-MAX_FILES);
  }
  if (Array.isArray(patch.readFiles)) {
    ctx.readFiles = unique([...(ctx.readFiles || []), ...patch.readFiles]).slice(-120);
  }
  if (patch.readFileMeta && typeof patch.readFileMeta === 'object') {
    const nextMeta = { ...(ctx.readFileMeta && typeof ctx.readFileMeta === 'object' ? ctx.readFileMeta : {}) };
    for (const [k, v] of Object.entries(patch.readFileMeta)) {
      if (k && v && typeof v === 'object') nextMeta[String(k)] = v;
    }
    const keys = Object.keys(nextMeta);
    if (keys.length > 120) {
      for (const dropKey of keys.slice(0, keys.length - 120)) delete nextMeta[dropKey];
    }
    ctx.readFileMeta = nextMeta;
  }
  if (patch.impactSummary && typeof patch.impactSummary === 'object') {
    ctx.impactSummary = patch.impactSummary;
  }
  if (patch.understanding && typeof patch.understanding === 'object') {
    ctx.understanding = patch.understanding;
  }
  if (patch.verificationPlan && typeof patch.verificationPlan === 'object') {
    ctx.verificationPlan = patch.verificationPlan;
  }
  if (Array.isArray(patch.memoryApplied)) {
    ctx.memoryApplied = unique([...(ctx.memoryApplied || []), ...patch.memoryApplied]).slice(-40);
  }
  if (Array.isArray(patch.commandsExecuted)) {
    ctx.commandsExecuted = [...(ctx.commandsExecuted || []), ...patch.commandsExecuted].slice(-60);
  }
  if (Array.isArray(patch.detectedErrors)) {
    ctx.detectedErrors = [...(ctx.detectedErrors || []), ...patch.detectedErrors.map((e) => String(e).slice(0, 400))].slice(-MAX_ERRORS);
  }
  if (Array.isArray(patch.verificationResults)) {
    ctx.verificationResults = [...(ctx.verificationResults || []), ...patch.verificationResults].slice(-30);
  }
  if (Array.isArray(patch.browserEvidence)) {
    ctx.browserEvidence = [...(ctx.browserEvidence || []), ...patch.browserEvidence].slice(-20);
  }
  if (Array.isArray(patch.scopeExpansions)) {
    ctx.scopeExpansions = [...(ctx.scopeExpansions || []), ...patch.scopeExpansions].slice(-30);
  }
  if (Array.isArray(patch.strategyHistory)) {
    ctx.strategyHistory = [...(ctx.strategyHistory || []), ...patch.strategyHistory].slice(-30);
  }
  if (Array.isArray(patch.stageHistory)) {
    ctx.stageHistory = [...(ctx.stageHistory || []), ...patch.stageHistory].slice(-80);
  }
  if (Array.isArray(patch.repairHistory)) {
    ctx.repairHistory = [...(ctx.repairHistory || []), ...patch.repairHistory].slice(-30);
  }
  if (Array.isArray(patch.previousResults)) {
    ctx.previousResults = [...(ctx.previousResults || []), ...patch.previousResults.map((r) => String(r).slice(0, 500))].slice(-30);
  }
  if (patch.taskEvidence && typeof patch.taskEvidence === 'object') {
    ctx.taskEvidence = patch.taskEvidence;
  }
  if (patch.provider) ctx.provider = patch.provider;
  if (patch.model) ctx.model = patch.model;
  ctx.updatedAt = now();
  return ctx;
}

export function compactTaskContext(ctx = getActiveTaskContext()) {
  if (!ctx) return null;
  return {
    sessionId: ctx.sessionId,
    taskType: ctx.taskType,
    taskMode: ctx.taskMode || null,
    originalRequest: String(ctx.originalRequest || '').slice(0, 1200),
    provider: ctx.provider,
    model: ctx.model,
    currentStage: ctx.currentStage,
    status: ctx.status,
    fullStatus: ctx.fullStatus || ctx.status,
    resumedFrom: ctx.resumedFrom || null,
    executionPlan: (ctx.executionPlan || []).slice(0, 40),
    acceptanceCriteria: (ctx.acceptanceCriteria || []).slice(0, 20),
    completedTasks: (ctx.completedTasks || []).slice(-12),
    pendingTasks: (ctx.pendingTasks || []).slice(0, 12),
    technicalDecisions: (ctx.technicalDecisions || []).slice(-12),
    modifiedFiles: (ctx.modifiedFiles || []).slice(-24),
    readFiles: (ctx.readFiles || []).slice(-40),
    protectedFiles: (ctx.protectedFiles || []).slice(0, 24),
    impactSummary: ctx.impactSummary || null,
    understanding: ctx.understanding || null,
    verificationPlan: ctx.verificationPlan || null,
    memoryApplied: (ctx.memoryApplied || []).slice(-20),
    commandsExecuted: (ctx.commandsExecuted || []).slice(-15),
    detectedErrors: (ctx.detectedErrors || []).slice(-8),
    taskOutcome: ctx.taskOutcome || null,
    verificationStatus: ctx.verificationStatus || null,
    verificationResults: (ctx.verificationResults || []).slice(-6),
    browserEvidence: (ctx.browserEvidence || []).slice(-5).map((b) => ({
      sessionId: b?.sessionId || null,
      url: b?.url || null,
      verdict: b?.verdict || b?.summary?.verdict || null,
      at: b?.at || null,
      failedChecks: Number(b?.failedChecks || 0),
      screenshots: Array.isArray(b?.screenshots) ? b.screenshots.slice(0, 3) : [],
    })),
    scopeExpansions: (ctx.scopeExpansions || []).slice(-10),
    strategyHistory: (ctx.strategyHistory || []).slice(-10),
    repairHistory: (ctx.repairHistory || []).slice(-6),
    stageHistory: (ctx.stageHistory || []).slice(-20),
    recentEvents: (ctx.events || []).slice(-10).map((e) => ({
      at: e.at,
      type: e.type,
      stage: e.stage,
      task: e.task,
      provider: e.provider,
      summary: e.summary,
      ok: e.ok,
    })),
  };
}

/** Compact text block injected into AI system/prompt for continuity */
export function buildTaskContextBlock(ctx = getActiveTaskContext()) {
  const c = compactTaskContext(ctx);
  if (!c) return '';
  const lines = [
    '### PERSISTENT TASK CONTEXT (Builder-managed; same logical session across requests)',
    `sessionId: ${c.sessionId}`,
    `taskType: ${c.taskType}${c.taskMode ? ` | mode: ${c.taskMode}` : ''}`,
    `stage: ${c.currentStage} | status: ${c.status}`,
    c.provider || c.model ? `provider/model: ${c.provider || '?'} / ${c.model || '?'}` : null,
    `originalRequest: ${c.originalRequest}`,
    c.completedTasks?.length ? `completed: ${c.completedTasks.join(' | ')}` : null,
    c.pendingTasks?.length ? `pending: ${c.pendingTasks.join(' | ')}` : null,
    c.technicalDecisions?.length ? `decisions: ${c.technicalDecisions.join(' || ')}` : null,
    c.modifiedFiles?.length ? `modifiedFiles: ${c.modifiedFiles.join(', ')}` : null,
    c.readFiles?.length ? `readFiles(${c.readFiles.length}): ${c.readFiles.slice(-16).join(', ')}` : null,
    c.protectedFiles?.length ? `protectedFiles: ${c.protectedFiles.join(', ')}` : null,
    c.impactSummary ? `impact: risk=${c.impactSummary.riskLevel || 'low'} blast=${c.impactSummary.blastRadius ?? 0} layers=${(c.impactSummary.layersImpacted || []).join(',')}` : null,
    c.understanding ? `understanding: ok=${Boolean(c.understanding.ok)} cov=${Math.round(Number(c.understanding.coverage || 0) * 100)}%` : null,
    c.verificationPlan?.requiredLayers?.length ? `requiredVerifyLayers: ${c.verificationPlan.requiredLayers.join(', ')}` : null,
    c.memoryApplied?.length ? `memoryApplied: ${c.memoryApplied.slice(-8).join(', ')}` : null,
    c.detectedErrors?.length ? `errors: ${c.detectedErrors.join(' || ')}` : null,
    c.verificationResults?.length ? `verification: ${JSON.stringify(c.verificationResults).slice(0, 800)}` : null,
    c.strategyHistory?.length ? `strategies: ${JSON.stringify(c.strategyHistory.slice(-4)).slice(0, 500)}` : null,
    c.repairHistory?.length ? `repairs: ${JSON.stringify(c.repairHistory).slice(0, 600)}` : null,
    c.recentEvents?.length ? `recentEvents: ${JSON.stringify(c.recentEvents).slice(0, 900)}` : null,
    'Rules: continue from this state; do not redo completed work; do not drop protected files; fix only proven issues.',
  ].filter(Boolean);
  return lines.join('\n');
}

export async function saveTaskCheckpoint(projects, project, ctx = getActiveTaskContext()) {
  if (!projects || !project || !ctx) return null;
  const snapshot = {
    ...compactTaskContext(ctx),
    executionPlan: (ctx.executionPlan || []).slice(0, 40),
    acceptanceCriteria: (ctx.acceptanceCriteria || []).slice(0, 40),
    readFiles: (ctx.readFiles || []).slice(-120),
    readFileMeta: ctx.readFileMeta || {},
    impactSummary: ctx.impactSummary || null,
    understanding: ctx.understanding || null,
    verificationPlan: ctx.verificationPlan || null,
    memoryApplied: (ctx.memoryApplied || []).slice(-40),
    commandsExecuted: (ctx.commandsExecuted || []).slice(-60),
    browserEvidence: (ctx.browserEvidence || []).slice(-20),
    scopeExpansions: (ctx.scopeExpansions || []).slice(-30),
    strategyHistory: (ctx.strategyHistory || []).slice(-30),
    stageHistory: (ctx.stageHistory || []).slice(-80),
    taskEvidence: ctx.taskEvidence || null,
    events: (ctx.events || []).slice(-MAX_EVENTS),
    fullStatus: ctx.fullStatus || ctx.status,
  };
  await projects.saveMetadata(project, META, snapshot);
  return snapshot;
}

export async function loadTaskCheckpoint(projects, project) {
  if (!projects || !project) return null;
  const prev = await projects.readMetadata(project, META, null);
  if (!prev || typeof prev !== 'object') return null;
  const fullStatus = prev.fullStatus || prev.status || 'active';
  return emptyTaskContext({
    ...prev,
    fullStatus,
    status: prev.status === 'closed' ? 'closed' : 'active',
  });
}

export function closeTaskContext({ status = 'completed', summary = '' } = {}) {
  const ctx = getActiveTaskContext();
  if (!ctx) return null;
  ctx.status = status;
  ctx.fullStatus = status;
  ctx.currentStage = 'finalize';
  if (summary) {
    ctx.previousResults = [...(ctx.previousResults || []), String(summary).slice(0, 500)].slice(-30);
  }
  appendTaskEvent({ type: 'session_close', summary: summary || status, ok: status === 'completed' });
  ctx.updatedAt = now();
  return ctx;
}

function unique(arr) {
  return [...new Set((arr || []).filter(Boolean).map(String))];
}

/** Inject compact task context into system string (idempotent-ish). */
export function applyTaskContextToSystem(system = '') {
  const block = buildTaskContextBlock();
  if (!block) return system || '';
  if (String(system).includes('PERSISTENT TASK CONTEXT')) return system;
  return `${String(system || '').trim()}\n\n${block}`.trim();
}

export default {
  createTaskContext,
  getActiveTaskContext,
  runWithTaskContext,
  enterTaskContext,
  appendTaskEvent,
  updateTaskProgress,
  compactTaskContext,
  buildTaskContextBlock,
  saveTaskCheckpoint,
  loadTaskCheckpoint,
  closeTaskContext,
  applyTaskContextToSystem,
  emptyTaskContext,
};
