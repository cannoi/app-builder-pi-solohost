import path from 'node:path';
import { loadConfig, validateConfig } from './config/index.js';
import { createLogger } from './utils/logger.js';
import { openDb } from './storage/db.js';
import { AIGateway } from './ai/gateway.js';
import { normalizeDeepSeekModel } from './ai/providers/deepseek.js';
import { ProjectManager } from './projects/manager.js';
import { markUpgradeInterrupted } from './upgrade/session.js';
import { SnapshotStore } from './projects/snapshots.js';
import { pruneOrphanSandboxes } from './projects/task-sandbox.js';
import { JobQueue } from './jobs/queue.js';
import { registerPipeline } from './jobs/pipeline.js';
import { GitHubManager } from './github/manager.js';
import { ReleaseManager } from './release/manager.js';
import { BuildRunner } from './docker/runner.js';
import { Sandbox } from './sandbox/native.js';
import { registerRoutes } from './api/routes.js';
import { createApp, listen } from './http.js';
import { createPreviewHandler, createPreviewUpgradeHandler } from './preview.js';
import { gcDocker, reapIdlePreviews } from './docker/cleanup.js';
import { mountUniversalModules } from './universal/mount-universal.js';
import { mountAgentUi } from './agent/ui-mount.js';
import { createEngineeringToolkit } from './engineering/index.js';
import { PanelService } from './panel/service.js';

const cfg = loadConfig();
const log = createLogger(cfg.logLevel);

// Failure must not cascade: a single unforeseen bug (e.g. a reference error deep
// in a raw event-handler callback, outside any request's try/catch) must never
// take the whole server process down and break every other project/request until
// a manual restart. Log it and keep serving instead.
process.on('uncaughtException', (err) => { log.error('Uncaught exception (process kept alive)', { error: err?.message, stack: err?.stack }); });
process.on('unhandledRejection', (err) => { log.error('Unhandled rejection (process kept alive)', { error: err?.message || String(err) }); });

const db = openDb(cfg.dataDir);
hydrateSecrets(cfg, db);
const check = validateConfig(cfg);
for (const w of check.warnings) log.warn(w);

const snapshots = new SnapshotStore({ cfg, db, log });
const projects = new ProjectManager({ cfg, db, log, snapshots });
projects.pruneRetention().catch((err) => log.warn('history retention cleanup skipped', { error: String(err.message || err) }));
const jobs = new JobQueue({
  db,
  log,
  onInterrupt: async (projectId, jobType, reason) => {
    try {
      const project = projects.get(projectId);
      if (!project) return;
      const type = String(jobType || '');
      if (type.startsWith('upgrade_')) {
        await markUpgradeInterrupted(projects, project, reason || 'Interrupted. Resume to continue.');
        return;
      }
      if (type === 'improve' || type === 'repair') {
        const prev = await projects.readMetadata(project, 'action-session.json', null) || {};
        await projects.saveMetadata(project, 'action-session.json', {
          ...prev,
          type,
          status: 'paused',
          resumable: true,
          reason: String(reason || '').slice(0, 800),
          updatedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      log.warn('onInterrupt pause failed', { error: String(err?.message || err), projectId, jobType });
    }
  },
  history: async (job, status) => {
    try {
      if (status === 'done' && (job.type === 'improve' || job.type === 'repair') && job.payload?.projectId) {
        const proj = projects.get(job.payload.projectId);
        if (proj) {
          const prev = await projects.readMetadata(proj, 'action-session.json', null);
          if (prev) await projects.saveMetadata(proj, 'action-session.json', { ...prev, status: 'completed', resumable: false, updatedAt: new Date().toISOString() });
        }
      }
    } catch { /* non-fatal */ }

  const project = projects.get(job.payload?.projectId);
  if (!project) return;
  const result = job.result || {};
  const summary = job.error
    ? String(job.error).split('\n')[0].slice(0, 500)
    : String(result.brief || result.reply || result.next || `Job ${job.type} finished.`).split('\n')[0].slice(0, 500);
  await projects.recordWorkHistory(project, { id: job.id, type: job.type, status, summary, error: job.error || null });
  // Durable activity trail for AI repair (fuller than chat alone)
  try {
    const prev = await projects.readMetadata(project, 'activity.json', []);
    const events = (job.events || []).slice(-12).map((e) => `${e.stage || ''}:${e.status || ''}:${String(e.message || '').slice(0, 160)}`).join(' | ');
    const row = {
      t: new Date().toISOString(),
      action: String(job.type || 'job'),
      status: String(status || job.status || ''),
      stage: job.stage || undefined,
      detail: [summary, events].filter(Boolean).join(' · ').slice(0, 1200),
      jobId: job.id,
      error: job.error ? String(job.error).slice(0, 800) : undefined,
      files: Array.isArray(result.files) ? result.files.slice(0, 20) : undefined,
    };
    await projects.saveMetadata(project, 'activity.json', [...(Array.isArray(prev) ? prev : []), row].slice(-200));
  } catch { /* never block job completion on activity write */ }
} });
const ai = new AIGateway({ cfg, db, log });
const github = new GitHubManager({ cfg, log });
const releases = new ReleaseManager({ cfg, db, log });
const runner = new BuildRunner({ cfg, log });
const sandbox = new Sandbox({ runner });

const ctx = { cfg, db, log, ai, projects, snapshots, jobs, github, releases, runner, sandbox };
// v1.11.0: create the Engineering Toolkit with db BEFORE the pipeline so Settings + flag precedence work live.
const engineering = createEngineeringToolkit({ cfg, db, log });
ctx.engineering = engineering;
const panel = new PanelService({ cfg, db, ai, projects, jobs, snapshots, runner, log });
ctx.panel = panel;
registerPipeline(ctx);
const resumed = jobs.resumeInterrupted();
if (resumed) log.warn('Marked interrupted jobs as failed', { count: resumed });
pruneOrphanSandboxes(cfg.projectsDir, { maxAgeMs: 0, log }).catch(() => {});
const pausedMissions = panel.recoverOnStartup();
if (pausedMissions) log.warn('Paused interrupted Panel missions after restart', { count: pausedMissions });

gcDocker({ cfg, log }).catch((err) => log.warn('startup preview cleanup skipped', { error: String(err.message || err) }));
const idleMs = Number(process.env.PREVIEW_IDLE_MS || 15 * 60 * 1000);
setInterval(() => {
  reapIdlePreviews({ projects, runner, idleMs, log }).catch((err) => log.warn('idle preview cleanup skipped', { error: String(err.message || err) }));
}, 60 * 1000).unref();
ai.startDailyModelRefresh?.();

const app = createApp();
registerRoutes(app, ctx);
mountUniversalModules(app, { cfg, log, builderAI: ai, panel });
mountAgentUi(app, { log });

const publicDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../public');
const server = listen(app, {
  port: cfg.port,
  bind: cfg.bind,
  publicDir,
  log,
  cfg,
  preview: createPreviewHandler({ projects, runner, log }),
});
server.on('upgrade', createPreviewUpgradeHandler());
log.info('Listening', {
  version: cfg.version,
  port: cfg.port,
  engine: 'native-preview',
  ai: cfg.ai.provider,
  open: `http://127.0.0.1:${cfg.port}/`,
});

function shutdown(signal) {
  log.info('Shutting down', { signal });
  ai.hub?.stopDailyRefresh?.();
  runner.stopAllPreviews?.().catch(() => {});
  import('./qa/browser/session.js').then((m) => m.closeAllBrowserSessions?.(signal)).catch(() => {});
  import('./qa/browser/engine.js').then((m) => m.closeSharedBrowser?.()).catch(() => {});
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

function hydrateSecrets(cfg, db) {
  const saved = db.setting('runtimeSecrets', null);
  if (!saved || typeof saved !== 'object') return;
  if (saved.AI_PROVIDER) { process.env.AI_PROVIDER = saved.AI_PROVIDER; cfg.ai.provider = saved.AI_PROVIDER; }
  if (saved.AI_MODE) { process.env.AI_MODE = saved.AI_MODE; cfg.ai.mode = saved.AI_MODE === 'council' ? 'council' : 'single'; }
  if (saved.GEMINI_API_KEY) { process.env.GEMINI_API_KEY = saved.GEMINI_API_KEY; cfg.ai.geminiKey = saved.GEMINI_API_KEY; }
  if (saved.GEMINI_MODEL) { process.env.GEMINI_MODEL = saved.GEMINI_MODEL; cfg.ai.geminiModel = saved.GEMINI_MODEL; }
  if (saved.DEEPSEEK_API_KEY) { process.env.DEEPSEEK_API_KEY = saved.DEEPSEEK_API_KEY; cfg.ai.deepseekKey = saved.DEEPSEEK_API_KEY; }
  if (saved.DEEPSEEK_MODEL) { process.env.DEEPSEEK_MODEL = normalizeDeepSeekModel(saved.DEEPSEEK_MODEL); cfg.ai.deepseekModel = normalizeDeepSeekModel(saved.DEEPSEEK_MODEL); }
  if (saved.GITHUB_TOKEN) { process.env.GITHUB_TOKEN = saved.GITHUB_TOKEN; cfg.github.token = saved.GITHUB_TOKEN; }
  if (saved.GITHUB_OWNER) { process.env.GITHUB_OWNER = saved.GITHUB_OWNER; cfg.github.owner = saved.GITHUB_OWNER; }
  if (saved.FEEDBACK_HUB_URL) { process.env.FEEDBACK_HUB_URL = saved.FEEDBACK_HUB_URL; cfg.feedbackHub.url = String(saved.FEEDBACK_HUB_URL).replace(/\/$/, ''); }
  if (saved.FEEDBACK_APP_ID) { process.env.FEEDBACK_APP_ID = saved.FEEDBACK_APP_ID; cfg.feedbackHub.appId = String(saved.FEEDBACK_APP_ID); }
  const podmanUrl = saved.PODMAN_API_URL || saved.SANDBOX_PODMAN_API_URL || saved.CONTAINER_SANDBOX_PODMAN_API_URL || '';
  if (podmanUrl) { process.env.PODMAN_API_URL = podmanUrl; cfg.runtime.podman.apiUrl = podmanUrl; }
  if (saved.ENABLE_MADE_BY_BADGE !== undefined) {
    process.env.ENABLE_MADE_BY_BADGE = String(saved.ENABLE_MADE_BY_BADGE);
    if (cfg.branding) cfg.branding.madeByBadge = String(saved.ENABLE_MADE_BY_BADGE).toLowerCase() !== 'false' && saved.ENABLE_MADE_BY_BADGE !== '0';
  }
}
