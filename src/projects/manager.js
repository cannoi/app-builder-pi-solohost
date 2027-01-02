import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runInTaskSandbox } from './task-sandbox.js';
import fs from 'node:fs/promises';
import { uuid, safeSlug } from '../utils/ids.js';
import { ensureDir, listFiles, dirSizeBytes, readJson, writeJson } from '../utils/fsx.js';
import { backupProject, assertSafeProjectPath, isVaultPath } from './protection.js';
import { pickProjectName, isPlaceholderName } from './naming.js';
export { AcceptanceState, deriveAcceptanceState, isUserFacingSuccess, successMessageAllowed } from './acceptance-status.js';

const execFileAsync = promisify(execFile);
const VALID_GH_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export const STATES = [
  'IDEA', 'PLANNING', 'WAITING_INPUT', 'READY_TO_BUILD', 'BUILDING', 'TESTING', 'REPAIRING',
  'SECURITY_CHECK', 'SANDBOX', 'WAITING_APPROVAL', 'TEMPLATE_SAMPLE_PENDING', 'INCOMPLETE',
  'RELEASED', 'DEPLOYED', 'FAILED', 'ROLLED_BACK', 'ARCHIVED',
  'UPGRADE_INSPECTING', 'UPGRADE_READY', 'UPGRADE_DIAGNOSING', 'UPGRADE_WAITING_APPROVAL', 'UPGRADING',
];
const RETENTION_DAYS = 30;

const UNFINISHED_STATUSES = new Set([
  'IDEA', 'PLANNING', 'WAITING_INPUT', 'READY_TO_BUILD', 'BUILDING', 'TESTING', 'REPAIRING', 'FAILED',
]);
const DEDUPE_WINDOW_MS = 30 * 60 * 1000;

export function normalizeIdeaKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export class ProjectManager {
  constructor({ cfg, db, log, snapshots, previewRunner = null }) {
    this.cfg = cfg;
    this.db = db;
    this.log = log;
    this.snapshots = snapshots;
    this.previewRunner = previewRunner;
    this.taskWorkspace = new AsyncLocalStorage();
    this.snapshots?.setSourceResolver?.((slug) => this.sourceDir(slug));
  }

  setPreviewRunner(runner) {
    this.previewRunner = runner || null;
  }

  projectRoot(slug) {
    return path.join(this.cfg.projectsDir, slug);
  }

  sourceDir(slug) {
    const active = this.taskWorkspace.getStore();
    if (active?.slug === String(slug) && active?.sourcePath) return active.sourcePath;
    return path.join(this.projectRoot(slug), 'source');
  }

  async #latestSourceMtimeMs(dir) {
    let maxMs = 0;
    const walk = async (cur, depth = 0) => {
      if (depth > 4) return;
      const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (['node_modules', '.git', '.builder-sandboxes', 'data', 'logs', 'tmp'].includes(e.name)) continue;
        const abs = path.join(cur, e.name);
        if (e.isDirectory()) { await walk(abs, depth + 1); continue; }
        if (!e.isFile()) continue;
        const st = await fs.stat(abs).catch(() => null);
        if (st && st.mtimeMs > maxMs) maxMs = st.mtimeMs;
      }
    };
    await walk(dir);
    return maxMs;
  }

  async ensurePreview(project, { sourceDir = null, restart = false, timeout = 45 } = {}) {
    if (!project?.slug) throw new Error('Valid project is required to start preview.');
    if (!this.previewRunner || typeof this.previewRunner.runApp !== 'function') {
      throw new Error('Preview runner is unavailable in this host context.');
    }
    const targetSource = path.resolve(sourceDir || this.sourceDir(project.slug));
    const slugName = String(project.slug);
    const sameSource = this.previewRunner.previewUsesSource?.({ projectSlug: slugName, sourcePath: targetSource }) === true;
    const liveStatus = sameSource ? await this.previewRunner.appStatus?.({ projectSlug: slugName }).catch(() => null) : null;
    const liveLogs = sameSource ? (this.previewRunner.getLiveLogs?.({ projectSlug: slugName }) || null) : null;
    const latestEditMs = sameSource && !restart && liveStatus?.status === 'running'
      ? await this.#latestSourceMtimeMs(targetSource).catch(() => Date.now())
      : 0;
    if (!restart && sameSource && liveStatus?.status === 'running' && liveStatus.hostPort && latestEditMs <= (liveLogs?.startedAt || 0)) {
      return {
        status: 'passed',
        health: true,
        hostPort: Number(liveStatus.hostPort),
        port: Number(liveStatus.hostPort),
        url: liveStatus.url || `http://127.0.0.1:${liveStatus.hostPort}/`,
        previewPath: `/preview/${slugName}/`,
        reused: true,
        sourcePath: targetSource,
      };
    }

    const { loadPreviewEnvMeta } = await import('../runtime/preview-env.js').catch(() => ({ loadPreviewEnvMeta: null }));
    const savedPreviewEnv = loadPreviewEnvMeta
      ? await loadPreviewEnvMeta(path.join(this.projectRoot(slugName), 'metadata')).catch(() => ({ values: {} }))
      : { values: {} };
    const result = await this.previewRunner.runApp({
      sourcePath: targetSource,
      projectSlug: slugName,
      timeout,
      keepRunning: true,
      skipVerification: true,
      envOverrides: savedPreviewEnv?.values || {},
      metadataDir: path.join(this.projectRoot(slugName), 'metadata'),
      artifactsDir: path.join(this.projectRoot(slugName), 'artifacts'),
      projectRoot: this.projectRoot(slugName),
    });
    const prevRuntime = await this.readMetadata(project, 'runtime.json', {}).catch(() => ({}));
    const port = Number(result?.hostPort || result?.port || 0) || null;
    const url = result?.url || (port ? `http://127.0.0.1:${port}/` : null);
    const liveNow = this.previewRunner.getLiveLogs?.({ projectSlug: slugName }) || null;
    const nextRuntime = {
      ...(prevRuntime && typeof prevRuntime === 'object' ? prevRuntime : {}),
      status: result?.status || 'failed',
      verificationStatus: result?.verificationStatus || (result?.status === 'passed' ? 'VERIFIED_HTTP' : 'FAILED'),
      hostPort: port,
      port,
      url,
      previewPath: result?.previewPath || `/preview/${slugName}/`,
      health: Boolean(result?.health),
      sourcePath: targetSource,
      error: result?.error || null,
      logs: liveNow?.logs || result?.logs || prevRuntime?.logs || '',
      startedBy: 'agent_tool',
      lastSeenAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await this.saveMetadata(project, 'runtime.json', nextRuntime).catch(() => {});
    if (result?.status !== 'passed' && result?.status !== 'preview_limited') {
      const err = new Error(result?.error || `Preview startup failed (${result?.reasonCode || 'PREVIEW_FAILED'}).`);
      err.code = result?.reasonCode || 'PREVIEW_START_FAILED';
      err.previewResult = result;
      throw err;
    }
    return {
      ...result,
      port,
      hostPort: port,
      url,
      reused: false,
    };
  }

  async getLivePreviewState(project) {
    if (!project?.slug) return null;
    const slugName = String(project.slug);
    const [liveStatus, savedRuntime, gwMod] = await Promise.all([
      this.previewRunner?.appStatus?.({ projectSlug: slugName }).catch(() => null),
      this.readMetadata(project, 'runtime.json', null).catch(() => null),
      import('../runtime/preview-gateway.js').catch(() => null),
    ]);
    const session = gwMod?.getPreviewSession?.(slugName) || null;
    const liveLogs = this.previewRunner?.getLiveLogs?.({ projectSlug: slugName }) || null;
    const livePort = Number(liveStatus?.hostPort || session?.hostPort || liveLogs?.hostPort || 0) || null;
    const savedPort = Number(savedRuntime?.hostPort || savedRuntime?.port || 0) || null;
    const port = livePort || savedPort || null;
    const status = liveStatus?.status && liveStatus.status !== 'stopped'
      ? (liveStatus.status === 'running' ? 'passed' : liveStatus.status)
      : (session?.hostPort ? 'passed' : (savedRuntime?.status || 'stopped'));
    return {
      status,
      liveStatus: liveStatus?.status || (session?.hostPort ? 'running' : 'stopped'),
      running: liveStatus?.status === 'running' || Boolean(session?.hostPort && liveStatus?.status !== 'stopped'),
      health: liveStatus?.status === 'running' ? true : Boolean(savedRuntime?.health),
      port,
      hostPort: port,
      url: liveStatus?.url || session?.upstream || (port ? `http://127.0.0.1:${port}/` : null),
      previewPath: savedRuntime?.previewPath || `/preview/${slugName}/`,
      sourcePath: liveLogs?.sourcePath || session?.meta?.sourcePath || savedRuntime?.sourcePath || null,
      error: liveStatus?.error || savedRuntime?.error || null,
      browserVerification: savedRuntime?.browserVerification || null,
      updatedAt: savedRuntime?.updatedAt || savedRuntime?.lastSeenAt || null,
    };
  }

  async getLivePreviewLogs(project) {
    if (!project?.slug) return null;
    const slugName = String(project.slug);
    const liveLogs = this.previewRunner?.getLiveLogs?.({ projectSlug: slugName }) || null;
    const savedRuntime = await this.readMetadata(project, 'runtime.json', null).catch(() => null);
    const combinedLogs = liveLogs?.logs || savedRuntime?.logs || '';
    if (!liveLogs && !savedRuntime) return null;
    return {
      status: liveLogs?.status || savedRuntime?.status || 'unknown',
      error: savedRuntime?.error || (liveLogs?.exitCode != null ? `Process exited with code ${liveLogs.exitCode}` : null),
      logs: combinedLogs,
      stdout: liveLogs?.stdout || '',
      stderr: liveLogs?.stderr || '',
      browserVerification: savedRuntime?.browserVerification || null,
    };
  }

  /** Run a code-changing job against a private per-task source copy and promote only successful results. */
  async withTaskSandbox(project, { jobId, log = this.log, snapshots = null, onBeforePromote = null } = {}, run) {
    if (!project?.slug || typeof run !== 'function') throw new Error('A valid project and task callback are required for the task sandbox.');
    const sourceRoot = path.join(this.projectRoot(project.slug), 'source');
    const beforePromoteHook = typeof onBeforePromote === 'function'
      ? onBeforePromote
      : (snapshots?.create
        ? async ({ jobId: tok, changedCount }) => {
            if (!changedCount) return;
            await snapshots.create(project, `before-promote-${String(tok || '').slice(0, 24)}`).catch(() => {});
          }
        : null);
    return runInTaskSandbox({
      projectRoot: this.projectRoot(project.slug),
      sourceRoot,
      jobId,
      log,
      onBeforePromote: beforePromoteHook,
      run: ({ sourcePath, sandboxRoot }) => this.taskWorkspace.run({ slug: String(project.slug), sourcePath, sandboxRoot }, run),
    });
  }

  async create({ idea, name, analysis = {}, plan = {}, forceNew = false }) {
    // Always derive a real display name — never leave the UI stuck on "New app".
    const display = pickProjectName({
      preferred: name,
      planName: plan?.name || plan?.title,
      analysisName: analysis?.name,
      idea: idea || analysis?.idea || '',
    });
    const baseSlug = safeSlug(analysis.slug || display);
    const ideaKey = normalizeIdeaKey(idea);
    let slug = baseSlug;
    const existingAny = this.db.get('SELECT * FROM projects WHERE slug = ?', baseSlug);
    const existingActive = existingAny && String(existingAny.status || '').toUpperCase() !== 'ARCHIVED' ? existingAny : null;
    const byIdea = (!forceNew && ideaKey && ideaKey.length >= 12)
      ? this.db.all("SELECT * FROM projects WHERE status != 'ARCHIVED' ORDER BY updated_at DESC LIMIT 40").find((row) => normalizeIdeaKey(row?.idea) === ideaKey)
      : null;
    const candidate = (!forceNew && byIdea) ? byIdea : existingActive;
    if (candidate && !forceNew) {
      const createdAtMs = Date.parse(candidate.created_at || '');
      const updatedAtMs = Date.parse(candidate.updated_at || candidate.created_at || '');
      const refMs = Number.isFinite(updatedAtMs) ? updatedAtMs : createdAtMs;
      const ageMs = Number.isFinite(refMs) ? (Date.now() - refMs) : Infinity;
      const sameName = String(candidate.name || '').trim().toLowerCase() === String(display || '').trim().toLowerCase();
      const sameIdea = Boolean(ideaKey && normalizeIdeaKey(candidate.idea) === ideaKey);
      const isUnfinished = UNFINISHED_STATUSES.has(String(candidate.status || '').toUpperCase());
      const latestJob = this.db.get(
        'SELECT status, error FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
        candidate.id,
      );
      const wasInterrupted = latestJob && (
        latestJob.status === 'failed'
        || /interrupted|restart/i.test(String(latestJob.error || ''))
        || latestJob.status === 'running'
        || latestJob.status === 'queued'
      );
      if (
        sameIdea && (
          (ageMs >= 0 && ageMs < DEDUPE_WINDOW_MS)
          || isUnfinished
          || wasInterrupted
          || (sameName && ageMs >= 0 && ageMs < 30000)
        )
      ) {
        this.log?.info?.('[projects] reusing existing project instead of duplicating', {
          slug: candidate.slug,
          status: candidate.status,
          sameIdea,
          wasInterrupted: Boolean(wasInterrupted),
        });
        return hydrate(candidate);
      }
    }
    if (existingAny) {
      slug = `${baseSlug}-${Date.now().toString(36).slice(-4)}`;
    }
    const id = uuid();
    const now = new Date().toISOString();
    const manifest = {
      id, name: display, slug, version: '0.1.0', created_at: now,
      stack: analysis.recommended_stack || {},
      status: 'PLANNING',
      ai_provider: this.cfg?.ai?.provider || process.env.AI_PROVIDER || 'gemini',
      container_engine: 'podman-api',
    };
    this.db.run(
      `INSERT INTO projects(id,slug,name,idea,status,version,stack,manifest,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id, slug, display, idea, 'PLANNING', '0.1.0',
      JSON.stringify(analysis.recommended_stack || {}),
      JSON.stringify(manifest), now, now,
    );
    const root = this.projectRoot(slug);
    for (const part of ['source', 'tests', 'artifacts', 'logs', 'snapshots', 'metadata']) {
      await ensureDir(path.join(root, part));
    }
    await writeJson(path.join(root, 'metadata', 'project.json'), manifest);
    await writeJson(path.join(root, 'metadata', 'requirements.json'), analysis);
    await writeJson(path.join(root, 'metadata', 'architecture.json'), plan);
    await writeJson(path.join(root, 'metadata', 'decisions.json'), plan.decisions || []);
    return this.get(id);
  }

  list() {
    return this.db.all("SELECT * FROM projects WHERE status != 'ARCHIVED' ORDER BY updated_at DESC").map(hydrate);
  }

  get(id) {
    const row = this.db.get('SELECT * FROM projects WHERE id = ?', id)
      || this.db.get('SELECT * FROM projects WHERE slug = ?', id);
    return row ? hydrate(row) : null;
  }

  setStatus(project, status) {
    if (!STATES.includes(status)) this.log.warn('Unknown status', { status });
    let next = status;
    // P0-B: do not stamp FAILED while a mission/job is still actively running.
    if (String(status).toUpperCase() === 'FAILED' && project?.id) {
      try {
        const staleMs = Number(process.env.BUILDER_ACTIVE_WORK_STALE_MS || 45 * 60 * 1000);
        const runningJob = this.db.get?.(
          "SELECT id, updated_at, created_at FROM jobs WHERE project_id = ? AND status IN ('queued','running','WAITING_RETRY') ORDER BY updated_at DESC LIMIT 1",
          project.id,
        );
        const runningMission = this.db.get?.(
          "SELECT id, updated_at FROM missions WHERE project_id = ? AND status IN ('running','approved') ORDER BY updated_at DESC LIMIT 1",
          project.id,
        );
        const jobFresh = runningJob && (Date.now() - Date.parse(runningJob.updated_at || runningJob.created_at || 0) < staleMs);
        const missionFresh = runningMission && (Date.now() - Date.parse(runningMission.updated_at || 0) < staleMs);
        if (jobFresh || missionFresh) {
          next = missionFresh ? 'BUILDING' : 'REPAIRING';
          this.log?.warn?.('Suppressed FAILED project status while work is active', {
            projectId: project.id,
            requested: status,
            applied: next,
            jobId: jobFresh ? runningJob?.id : null,
            missionId: missionFresh ? runningMission?.id : null,
            staleMs,
          });
        }
      } catch { /* best-effort */ }
    }
    const now = new Date().toISOString();
    const manifest = { ...(project.manifest || {}), status: next, updated_at: now };
    this.db.run(
      'UPDATE projects SET status=?, manifest=?, updated_at=? WHERE id=?',
      next, JSON.stringify(manifest), now, project.id,
    );
    return this.get(project.id);
  }

  async saveMetadata(project, file, data) {
    const dest = path.join(this.projectRoot(project.slug), 'metadata', file);
    await writeJson(dest, data);
    return dest;
  }

  /** Alias kept for pipeline/engine call sites that use the older name. */
  async updateMetadata(project, file, data) {
    return this.saveMetadata(project, file, data);
  }

  async readMetadata(project, file, fallback = null) {
    return readJson(path.join(this.projectRoot(project.slug), 'metadata', file), fallback);
  }

  projectDir(project) { return this.projectRoot(project.slug); }

  async chat(project, message, role = 'user', meta = {}) {
    const rows = pruneRows(await readJson(path.join(this.projectRoot(project.slug), 'metadata', 'chat.json'), []));
    const rawMsg = String(message || '');
    const safeMsg = rawMsg.length > 4000
      ? `${rawMsg.slice(0, 3900)}\n... [truncated ${rawMsg.length - 3900} chars]`
      : rawMsg;
    rows.push({ id: uuid(), role, message: safeMsg, meta, createdAt: new Date().toISOString() });
    const trimmed = rows.slice(-300);
    await writeJson(path.join(this.projectRoot(project.slug), 'metadata', 'chat.json'), trimmed);
    return trimmed;
  }

  async workHistory(project) {
    const file = path.join(this.projectRoot(project.slug), 'metadata', 'work-history.json');
    const rows = await readJson(file, []);
    return (Array.isArray(rows) ? rows : []).slice(-80);
  }

  async recordWorkHistory(project, entry = {}) {
    const file = path.join(this.projectRoot(project.slug), 'metadata', 'work-history.json');
    const rows = await this.workHistory(project);
    rows.push({
      id: entry.id || uuid(),
      type: String(entry.type || 'action'),
      status: String(entry.status || 'done'),
      summary: String(entry.summary || '').slice(0, 500),
      error: entry.error ? String(entry.error).slice(0, 700) : null,
      createdAt: entry.createdAt || new Date().toISOString(),
    });
    await writeJson(file, rows.slice(-80));
    return rows.slice(-80);
  }

  async chatHistory(project) {
    const file = path.join(this.projectRoot(project.slug), 'metadata', 'chat.json');
    const rows = pruneRows(await readJson(file, []));
    await writeJson(file, rows.slice(-300));
    return rows.slice(-300);
  }

  async startWorkPlan(project, { jobId = null, message = '', action = 'builder_chat', steps = [], language = 'en' } = {}) {
    const now = new Date().toISOString();
    const plan = {
      id: uuid(),
      jobId,
      action,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      language,
      request: String(message || '').slice(0, 4000),
      steps: (steps || []).map((step, index) => ({
        id: `step-${index + 1}`,
        order: index + 1,
        action: String(step.action || 'reply'),
        goal: String(step.goal || '').slice(0, 1200),
        tests: Array.isArray(step.tests) ? step.tests.slice(0, 6) : [],
        status: 'pending',
        startedAt: null,
        finishedAt: null,
        files: [],
        result: null,
        error: null,
        notes: [],
      })),
      reports: [],
      handoff: 'Plan created. Execute steps in order; preserve completed work and stop dependent steps after a failure.',
    };
    await this.saveMetadata(project, 'work-plan.json', plan);
    return plan;
  }

  async updateWorkPlan(project, patch = {}) {
    const current = await this.readMetadata(project, 'work-plan.json', null);
    if (!current) return null;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    if (patch.stepId) {
      next.steps = (current.steps || []).map((step) => step.id === patch.stepId
        ? {
            ...step,
            ...(patch.step || {}),
            updatedAt: next.updatedAt,
            ...(patch.step?.status === 'running' && !step.startedAt ? { startedAt: next.updatedAt } : {}),
            ...(patch.step?.status && ['done', 'failed', 'blocked'].includes(patch.step.status) ? { finishedAt: next.updatedAt } : {}),
          }
        : step);
      delete next.stepId;
      delete next.step;
    }
    await this.saveMetadata(project, 'work-plan.json', next);
    return next;
  }

  async finishWorkPlan(project, status = 'done', handoff = '') {
    return this.updateWorkPlan(project, {
      status,
      handoff: String(handoff || '').slice(0, 2400),
      finishedAt: new Date().toISOString(),
    });
  }

  async pruneRetention() {
    const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const project of this.list()) {
      const root = this.projectRoot(project.slug);
      for (const file of ['chat.json', 'activity.json']) {
        const full = path.join(root, 'metadata', file);
        const rows = await readJson(full, null);
        if (Array.isArray(rows)) {
          const kept = rows.filter((row) => {
            const stamp = Date.parse(row?.createdAt || row?.t || row?.updatedAt || '');
            return !Number.isFinite(stamp) || stamp >= cutoff;
          }).slice(-300);
          await writeJson(full, kept);
        }
      }
      const snapshotRoot = path.join(root, 'snapshots');
      const snapshotEntries = await fs.readdir(snapshotRoot, { withFileTypes: true }).catch(() => []);
      for (const entry of snapshotEntries) {
        const full = path.join(snapshotRoot, entry.name);
        const stat = await fs.stat(full).catch(() => null);
        if (stat && stat.mtimeMs < cutoff) await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async sourceFiles(project) {
    return listFiles(this.sourceDir(project.slug));
  }

  async backupNow(project, reason = 'manual') {
    return backupProject(this.cfg, project, { reason });
  }

  async sizeOk(project) {
    const bytes = await dirSizeBytes(this.projectRoot(project.slug));
    return bytes <= this.cfg.limits.maxProjectSizeMb * 1024 * 1024;
  }

  async renameProject(project, {
    displayName,
    githubRepoName = '',
    confirmGithubRename = false,
    github = null,
    jobs = null,
  } = {}) {
    if (!project?.id) {
      const err = new Error('Project not found.');
      err.status = 404;
      err.code = 'PROJECT_NOT_FOUND';
      throw err;
    }

    const nextDisplay = String(displayName ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (!nextDisplay || nextDisplay.length < 2 || nextDisplay.length > 80) {
      const err = new Error('Project display name must be between 2 and 80 characters.');
      err.status = 400;
      err.code = 'INVALID_DISPLAY_NAME';
      throw err;
    }
    if (/[\x00-\x1f\x7f<>]/.test(nextDisplay)) {
      const err = new Error('Project display name contains unsupported control characters.');
      err.status = 400;
      err.code = 'INVALID_DISPLAY_NAME';
      throw err;
    }

    // Refuse rename while any job or mission is actively running/queued/WAITING_RETRY.
    const activeJob = jobs?.runningJob?.(project.id, { includeWaitingRetry: true })
      || this.db.get?.(
        "SELECT id, status, type FROM jobs WHERE project_id = ? AND status IN ('queued','running','WAITING_RETRY') ORDER BY updated_at DESC LIMIT 1",
        project.id,
      );
    if (activeJob) {
      const err = new Error(`Cannot rename while job "${activeJob.type || activeJob.id}" is ${activeJob.status}. Wait or pause/cancel it first.`);
      err.status = 409;
      err.code = 'PROJECT_BUSY';
      throw err;
    }
    try {
      const activeMission = this.db.get?.(
        "SELECT id, status FROM missions WHERE project_id = ? AND status IN ('running','approved') ORDER BY updated_at DESC LIMIT 1",
        project.id,
      );
      if (activeMission) {
        const err = new Error('Cannot rename while a mission is actively running on this project.');
        err.status = 409;
        err.code = 'PROJECT_BUSY';
        throw err;
      }
    } catch (e) {
      if (e?.code === 'PROJECT_BUSY') throw e;
    }

    // Duplicate display-name guard across active projects (case-insensitive).
    const dup = this.list().find(
      (p) => p.id !== project.id && String(p.name || '').trim().toLowerCase() === nextDisplay.toLowerCase(),
    );
    if (dup) {
      const err = new Error(`Another project already uses the name "${nextDisplay}".`);
      err.status = 409;
      err.code = 'DUPLICATE_PROJECT_NAME';
      throw err;
    }

    const reqGhName = String(githubRepoName || '').trim();
    const wantsGhRename = Boolean(reqGhName);
    if (wantsGhRename) {
      if (!VALID_GH_REPO_RE.test(reqGhName) || reqGhName === '.' || reqGhName === '..' || /\.git$/i.test(reqGhName) || /\.\./.test(reqGhName)) {
        const err = new Error('Invalid GitHub repository name. Use letters, numbers, hyphens, underscores, or dots (max 100 chars, no trailing .git).');
        err.status = 400;
        err.code = 'INVALID_GITHUB_REPO_NAME';
        throw err;
      }
      if (!confirmGithubRename) {
        const err = new Error('Please explicitly confirm renaming the remote GitHub repository.');
        err.status = 400;
        err.code = 'GITHUB_RENAME_CONFIRM_REQUIRED';
        throw err;
      }
      if (!github?.configured?.()) {
        const err = new Error('GitHub is not configured. Add a token and owner in Settings first.');
        err.status = 400;
        err.code = 'GITHUB_NOT_CONFIGURED';
        throw err;
      }
    }

    // Snapshot previous state for atomic rollback on failure.
    const prevName = project.name;
    const prevManifest = { ...(project.manifest || {}) };
    const prevUpdatedAt = project.updated_at;
    const manifestPath = path.join(this.projectRoot(project.slug), 'metadata', 'project.json');
    const prevFileManifest = await readJson(manifestPath, null);
    const prevGhRepo = prevManifest.github_repo || prevManifest.githubRepo || prevFileManifest?.github_repo || project.slug;
    const prevGhOwner = prevManifest.github_owner || prevFileManifest?.github_owner || github?.cfg?.github?.owner || null;
    const prevRemoteUrl = prevManifest.github_url || prevFileManifest?.github_url || null;

    let ghResult = null;
    let remoteUpdated = false;
    let oldOriginUrl = null;
    const srcDir = this.sourceDir(project.slug);
    const gitDir = path.join(srcDir, '.git');
    const hasGit = await fs.stat(gitDir).then(() => true).catch(() => false);

    // Step 1: Perform remote GitHub rename FIRST if explicitly requested.
    if (wantsGhRename && reqGhName !== prevGhRepo) {
      ghResult = await github.renameRepo(prevGhRepo, reqGhName, { owner: prevGhOwner });
      // Update local git remote URL if source/.git exists (without touching commits/branches).
      if (hasGit) {
        try {
          const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: srcDir });
          oldOriginUrl = String(stdout || '').trim();
          const newOriginUrl = oldOriginUrl.startsWith('git@')
            ? `git@github.com:${ghResult.owner}/${ghResult.name}.git`
            : ghResult.cloneUrl;
          await execFileAsync('git', ['remote', 'set-url', 'origin', newOriginUrl], { cwd: srcDir });
          remoteUpdated = true;
        } catch (gitErr) {
          this.log?.warn?.('project.rename.git_remote_skip', { slug: project.slug, error: String(gitErr?.message || gitErr) });
        }
      }
    }

    // Step 2: Update SQLite + metadata/project.json atomically with rollback if write fails.
    const now = new Date().toISOString();
    const nextManifest = {
      ...prevManifest,
      name: nextDisplay,
      slug: project.slug, // Local folder name is strictly preserved for Git/source safety!
      previous_name: prevName,
      renamed_at: now,
      updated_at: now,
      ...(ghResult ? {
        github_owner: ghResult.owner,
        github_repo: ghResult.name,
        github_url: ghResult.htmlUrl,
        github_previous_repo: prevGhRepo,
      } : {}),
    };

    try {
      this.db.run(
        'UPDATE projects SET name=?, manifest=?, updated_at=? WHERE id=?',
        nextDisplay,
        JSON.stringify(nextManifest),
        now,
        project.id,
      );
      await ensureDir(path.join(this.projectRoot(project.slug), 'metadata'));
      await writeJson(manifestPath, nextManifest);
    } catch (persistErr) {
      // Atomic rollback of SQLite, metadata file, git remote URL, and best-effort GitHub revert.
      try {
        this.db.run(
          'UPDATE projects SET name=?, manifest=?, updated_at=? WHERE id=?',
          prevName,
          JSON.stringify(prevManifest),
          prevUpdatedAt || now,
          project.id,
        );
      } catch { /* ignore secondary rollback error */ }
      if (prevFileManifest) {
        await writeJson(manifestPath, prevFileManifest).catch(() => {});
      }
      if (remoteUpdated && oldOriginUrl && hasGit) {
        await execFileAsync('git', ['remote', 'set-url', 'origin', oldOriginUrl], { cwd: srcDir }).catch(() => {});
      }
      if (ghResult && prevGhRepo && prevGhRepo !== ghResult.name) {
        await github.renameRepo(ghResult.name, prevGhRepo, { owner: ghResult.owner }).catch(() => {});
      }
      throw persistErr;
    }

    const updated = this.get(project.id);
    return {
      ok: true,
      project: updated,
      previousDisplayName: prevName,
      displayName: updated.name,
      localFolderName: updated.slug,
      localFolderPreserved: true,
      githubRepoRenamed: Boolean(ghResult),
      githubRepoName: ghResult?.name || prevGhRepo || null,
      githubRepoUrl: ghResult?.htmlUrl || prevRemoteUrl || null,
      gitRemoteUpdated: remoteUpdated,
    };
  }

  async archive(project) {
    try {
      assertSafeProjectPath(this.cfg, this.projectRoot(project.slug));
      await backupProject(this.cfg, project, { reason: 'pre-archive' });
    } catch (e) {
      this.log?.warn?.('pre-archive backup failed', { error: String(e.message || e) });
    }
    const p = this.setStatus(project, 'ARCHIVED');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(this.cfg.workspaceDir, `archived-${project.slug}-${stamp}`);
    await fs.rename(this.projectRoot(project.slug), dest).catch(async () => {
      await ensureDir(dest);
    });
    return { ...p, archivedTo: dest };
  }
}

function hydrate(row) {
  return {
    ...row,
    stack: safeParse(row.stack, {}),
    manifest: safeParse(row.manifest, {}),
  };
}

function safeParse(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

function pruneRows(rows) {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const stamp = Date.parse(row?.createdAt || row?.t || row?.updatedAt || '');
    return !Number.isFinite(stamp) || stamp >= cutoff;
  });
}
