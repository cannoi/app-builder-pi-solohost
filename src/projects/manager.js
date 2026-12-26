import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runInTaskSandbox } from './task-sandbox.js';
import fs from 'node:fs/promises';
import { uuid, safeSlug } from '../utils/ids.js';
import { ensureDir, listFiles, dirSizeBytes, readJson, writeJson } from '../utils/fsx.js';
import { backupProject, assertSafeProjectPath, isVaultPath } from './protection.js';
import { pickProjectName, isPlaceholderName } from './naming.js';

const STATES = [
  'IDEA', 'PLANNING', 'WAITING_INPUT', 'READY_TO_BUILD', 'BUILDING', 'TESTING', 'REPAIRING',
  'SECURITY_CHECK', 'SANDBOX', 'WAITING_APPROVAL', 'RELEASED', 'DEPLOYED',
  'FAILED', 'ROLLED_BACK',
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
  constructor({ cfg, db, log, snapshots }) {
    this.cfg = cfg;
    this.db = db;
    this.log = log;
    this.snapshots = snapshots;
    this.taskWorkspace = new AsyncLocalStorage();
    this.snapshots?.setSourceResolver?.((slug) => this.sourceDir(slug));
  }

  projectRoot(slug) {
    return path.join(this.cfg.projectsDir, slug);
  }

  sourceDir(slug) {
    const active = this.taskWorkspace.getStore();
    if (active?.slug === String(slug) && active?.sourcePath) return active.sourcePath;
    return path.join(this.projectRoot(slug), 'source');
  }

  /** Run a code-changing job against a private per-task source copy and promote only successful results. */
  async withTaskSandbox(project, { jobId, log = this.log } = {}, run) {
    if (!project?.slug || typeof run !== 'function') throw new Error('A valid project and task callback are required for the task sandbox.');
    const sourceRoot = path.join(this.projectRoot(project.slug), 'source');
    return runInTaskSandbox({
      projectRoot: this.projectRoot(project.slug),
      sourceRoot,
      jobId,
      log,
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
    const existing = this.db.get('SELECT * FROM projects WHERE slug = ?', baseSlug);
    const byIdea = (!forceNew && ideaKey && ideaKey.length >= 12)
      ? this.db.all('SELECT * FROM projects ORDER BY updated_at DESC LIMIT 40').find((row) => normalizeIdeaKey(row?.idea) === ideaKey)
      : null;
    const candidate = (!forceNew && byIdea) ? byIdea : existing;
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
        (sameIdea && (ageMs >= 0 && ageMs < DEDUPE_WINDOW_MS || isUnfinished || wasInterrupted))
        || (sameName && ageMs >= 0 && ageMs < 30000)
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
    if (existing) {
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
    return this.db.all('SELECT * FROM projects ORDER BY updated_at DESC').map(hydrate);
  }

  get(id) {
    const row = this.db.get('SELECT * FROM projects WHERE id = ?', id)
      || this.db.get('SELECT * FROM projects WHERE slug = ?', id);
    return row ? hydrate(row) : null;
  }

  setStatus(project, status) {
    if (!STATES.includes(status)) this.log.warn('Unknown status', { status });
    const now = new Date().toISOString();
    const manifest = { ...(project.manifest || {}), status, updated_at: now };
    this.db.run(
      'UPDATE projects SET status=?, manifest=?, updated_at=? WHERE id=?',
      status, JSON.stringify(manifest), now, project.id,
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

  async archive(project) {
    try {
      assertSafeProjectPath(this.cfg, this.projectRoot(project.slug));
      await backupProject(this.cfg, project, { reason: 'pre-archive' });
    } catch (e) {
      this.log?.warn?.('pre-archive backup failed', { error: String(e.message || e) });
    }
    const p = this.setStatus(project, 'ROLLED_BACK');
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
