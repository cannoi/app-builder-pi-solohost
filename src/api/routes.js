import path from 'node:path';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { publicConfig } from '../config/index.js';
import { catalog, locales } from '../i18n/index.js';
import { scanProject } from '../security/scanner.js';
import { classifyAction } from '../security/policy.js';
import { importZipBuffer } from '../projects/importer.js';
import { listFiles } from '../utils/fsx.js';
import { maskKey } from '../utils/mask.js';
import { saveAttachment, attachmentList } from '../projects/attachments.js';
import { powerWarning } from '../docker/modes.js';
import { preflightPrompt } from '../ai/prompts.js';
import { uuid } from '../utils/ids.js';
import { runWithUsageContext } from '../ai/usage-context.js';
import { normalizeDeepSeekModel } from '../ai/providers/deepseek.js';
import { inferAction, parseGithubRepoUrl } from '../scripts/ops.js';
import { createEngineeringToolkit } from '../engineering/index.js';
import { normalizeEngineeringFeatures, resolveEngineeringState, setRuntimeEngineeringSettings } from '../engineering/config.js';
import { createProjectZip } from '../projects/exporter.js';
import { gcDocker } from '../docker/cleanup.js';
import { readTemplateCatalog, searchTemplates, listTemplateCategories, getTemplateById, matchTemplates, instantiateTemplateProject, catalogHealth } from '../templates/library.js';
import { createBugFixPlan, inferCurrentAction } from '../agent/orchestrator.js';
import { detectUserLanguage, resolveEffectiveLanguage, languageInstructionFor } from '../ai/language.js';
import { PROVIDER_CATALOG, catalogEntry } from '../ai/hub/catalog.js';
import { resetBreakers } from '../ai/client.js';
import { buildVerificationSummary } from '../jobs/verification.js';
import { registerPanelRoutes } from '../panel/routes.js';
import { PanelService } from '../panel/service.js';
import { recoverDraftFilesIfEmpty } from '../jobs/post-gen-normalizer.js';
import { normalizeSelectedElement } from '../shared/selected-element.js';
import { TurnStreamRegistry, StreamFrameBatcher } from '../ai/streaming/turn-stream.js';
import { listProviderDefinitions, buildProviderSettingsPublic, validateProviderSubmission, partitionProviderFields, migrateLegacyConnections } from '../ai/hub/provider-settings.js';
import { IncrementalBlockParser } from '../ai/streaming/incremental-block-parser.js';
import { redactProviderSecrets, sanitizeApiKey } from '../ai/hub/credentials.js';
import { computeProjectPreviewReadiness } from '../projects/preview-readiness.js';
import { buildPlainProgress } from '../jobs/progress-stages.js';
import { runProductUserAgent, auditZeroAiRuntimeSource, isSafeLocalTarget } from '../testing/product-user-agent.js';
import { prepareProjectIntelligence } from '../agent/project-intelligence.js';
import { checkSystemReadiness } from '../runtime/lifecycle.js';
import { buildFaultSummary } from '../jobs/fault.js';

const activeAiTurns = new TurnStreamRegistry();

export function registerRoutes(r, app) {
  const { cfg, db, jobs, projects, snapshots, github, releases, runner, ai, engineering, log, panel } = app;

  const ensureFree = (projectId, res) => {
    if (app.state?.degraded) {
      res.status(503).json({
        error: 'Server is restarting safely; please retry shortly.',
        restarting: true,
      });
      return false;
    }
    const activeMission = projectId ? panel?.dispatcher?.isProjectMissionActive?.(projectId) : null;
    if (activeMission) {
      const current = jobs.runningJob(projectId);
      res.status(202).json({
        busy: true,
        missionActive: true,
        missionId: activeMission.missionId,
        reused: Boolean(current),
        jobId: current?.id || activeMission.currentJobId || null,
        stage: current?.stage || 'running',
        message: 'A Mission plan is currently running on this project. Wait for it to finish or pause it first.',
      });
      return false;
    }
    const busy = projectId && typeof jobs.isProjectBusy === 'function'
      ? jobs.isProjectBusy(projectId)
      : jobs.isBusy(projectId);
    if (!busy) {
      const waiting = typeof jobs.waitingRetryJob === 'function' ? jobs.waitingRetryJob(projectId) : null;
      if (waiting) {
        res.status(202).json({
          busy: true,
          waitingRetry: true,
          reused: true,
          jobId: waiting.id,
          status: waiting.status,
          stage: waiting.stage || 'waiting_retry',
          retryAt: waiting.retry_at || null,
          retryCount: Number(waiting.retry_count || 0),
          maxRetries: Number(waiting.max_retries || 3),
          retryReason: waiting.retry_reason || waiting.error || null,
          message: 'A task is scheduled for automatic retry. Wait for retry, tap Retry Now, or Pause/Cancel it first.',
        });
        return false;
      }
      return true;
    }
    const current = jobs.runningJob(projectId);
    res.status(202).json({
      busy: true,
      reused: true,
      jobId: current?.id || null,
      stage: current?.stage || 'running',
      message: 'An action is already running. I kept the current job and will follow its result instead of starting a duplicate action.'
    });
    return false;
  };

  r.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      version: cfg.version,
      ai: (cfg.ai.geminiKey || cfg.ai.deepseekKey) ? 'configured' : 'missing',
      github: github.configured() ? 'configured' : 'optional',
      engine: cfg.runtime?.podman?.apiUrl ? 'podman-sandbox' : 'native-preview',
      preview: { mode: cfg.runtime?.mode || 'auto', containerSandbox: Boolean(cfg.runtime?.podman?.apiUrl), dockerSocket: false },
    });
  });

  r.get('/ready', (_req, res) => {
    const readiness = checkSystemReadiness({ db, jobs, state: app.state || null });
    res.status(readiness.ready ? 200 : 503).json(readiness);
  });

  // Local-first model stream transport. The web renderer consumes SSE; this is not Electron IPC.
  r.post('/api/ai/stream', async (req, res) => {
    const body = req.body || {};
    const turnId = String(body.turnId || '').trim();
    if (!turnId || turnId.length > 128) return res.status(400).json({ error: 'A valid turnId is required.' });
    if (!Array.isArray(body.messages) && !String(body.prompt || '').trim()) return res.status(400).json({ error: 'A prompt or message history is required.' });
    let turn;
    try { turn = activeAiTurns.begin(turnId); } catch (error) { return res.status(400).json({ error: error.message }); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    let closed = false;
    const isGone = () => closed || res.destroyed || res.writableEnded || res.closed || req.aborted || Boolean(req.socket?.destroyed);
    const safeWrite = (chunk) => {
      if (isGone()) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        closed = true;
        return false;
      }
    };
    safeWrite(`event: ready\ndata: ${JSON.stringify({ turnId, seq: 0 })}\n\n`);
    let doneSent = false;
    const batcher = new StreamFrameBatcher((batch) => {
      if (isGone()) {
        batcher.abort();
        return;
      }
      for (const item of batch) {
        if (!safeWrite(`event: chunk\ndata: ${JSON.stringify(item)}\n\n`)) {
          batcher.abort();
          turn.cancel('client disconnected');
          return;
        }
      }
    }, { intervalMs: 32, maxBatch: 48 });
    const onClose = () => {
      closed = true;
      batcher.abort();
      turn.cancel('client disconnected');
    };
    res.once('close', onClose);
    res.once('error', onClose);
    req.once('aborted', onClose);
    try {
      const iterable = ai.stream({
        task: String(body.task || 'USER_CHAT').slice(0, 80),
        prompt: String(body.prompt || '').slice(0, 100000),
        system: String(body.system || '').slice(0, 30000),
        messages: Array.isArray(body.messages) ? body.messages.slice(-100) : null,
        modelRef: body.modelRef && typeof body.modelRef === 'object' ? body.modelRef : String(body.modelRef || '').slice(0, 256),
        explicitModel: Boolean(body.explicitModel),
        projectId: String(body.projectId || '').slice(0, 128),
        sessionKey: String(body.sessionKey || body.conversationId || body.projectId || '').slice(0, 160),
        tools: Array.isArray(body.tools) ? body.tools.slice(0, 32) : null,
        toolChoice: body.toolChoice || null,
        requireTools: Boolean(body.requireTools),
        streamApi: body.streamApi === 'responses' ? 'responses' : 'chat_completions',
        signal: turn.signal,
        timeoutMs: Math.min(180000, Math.max(1000, Number(body.timeoutMs) || 60000)),
        jobId: `stream:${turnId}`,
        // Cap output for token-saving quick chats; 0 = provider default for long agent tasks
        maxTokens: Math.min(4096, Math.max(0, Number(body.maxTokens) || 0)) || undefined,
      });
      const parseArtifacts = body.parseArtifacts === true || body.parseArtifacts === '1';
      const artifactParser = parseArtifacts ? new IncrementalBlockParser() : null;
      let lastModelRef = null;
      for await (const chunk of iterable) {
        if (turn.signal.aborted || isGone()) break;
        if (chunk?.modelRef) lastModelRef = chunk.modelRef;
        if (chunk?.type === 'done') doneSent = true;
        batcher.push(turn.next(chunk));
        const textDelta = chunk?.type === 'text' ? (chunk?.delta ?? chunk?.text) : null;
        if (artifactParser && textDelta) {
          for (const ev of artifactParser.push(String(textDelta))) {
            batcher.push(turn.next({ type: ev.type === 'artifact_delta' ? 'artifact_delta' : (ev.type === 'artifact' ? 'artifact' : 'artifact_event'), ...ev, modelRef: lastModelRef }));
          }
        }
      }
      if (artifactParser && !isGone()) {
        for (const ev of artifactParser.finish()) {
          batcher.push(turn.next({ type: ev.type === 'artifact_delta' ? 'artifact_delta' : (ev.type === 'artifact' ? 'artifact' : 'artifact_event'), ...ev, modelRef: lastModelRef }));
        }
      }
      if (!doneSent && !turn.signal.aborted && !isGone()) batcher.push(turn.next({ type: 'done', modelRef: lastModelRef }));
    } catch (error) {
      if (!turn.signal.aborted && !isGone()) batcher.push(turn.next({ type: 'error', error: { code: String(error?.code || 'AI_STREAM_ERROR'), message: redactProviderSecrets(String(error?.message || 'AI stream failed')).slice(0, 500) } }));
    } finally {
      if (isGone()) batcher.abort();
      else batcher.close();
      turn.finish();
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
      req.removeListener('aborted', onClose);
      if (!res.destroyed && !res.writableEnded) {
        try { res.end(); } catch { /* closed */ }
      }
    }
  });

  
  // Schema-driven provider settings (Dyad-style; secrets never leave the server)
  r.get('/api/ai/hub/last-route-selection', (_req, res) => {
    try {
      const hub = ai?.hub || ai;
      res.json({ ok: true, selection: typeof hub?.lastRouteSelection === 'function' ? hub.lastRouteSelection() : null });
    } catch (err) {
      res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  r.get('/api/ai/hub/provider-definitions', (_req, res) => {
    try {
      res.json({ ok: true, definitions: listProviderDefinitions() });
    } catch (err) {
      res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  r.get('/api/ai/hub/provider-settings', (_req, res) => {
    try {
      const hub = ai?.hub || ai;
      res.json({ ok: true, ...buildProviderSettingsPublic(hub) });
    } catch (err) {
      res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

r.post('/api/ai/stream/:turnId/stop', (req, res) => {
    const stopped = activeAiTurns.cancel(String(req.params.turnId || ''), 'user stop');
    res.json({ ok: true, stopped });
  });

  // ---- Template Library: catalog metadata, deterministic matching, safe source instantiation ----
  r.get('/api/templates', async (req, res) => {
    try {
      const items = await searchTemplates(cfg.templatesDir, {
        q: req.query.q || req.query.query || '',
        category: req.query.category || '',
        kind: req.query.kind || '',
      });
      res.json({ templates: items, total: items.length, catalog: catalogHealth(await readTemplateCatalog(cfg.templatesDir)) });
    } catch (err) {
      res.status(500).json({ error: 'TEMPLATE_LIST_FAILED', message: String(err.message || err) });
    }
  });

  r.get('/api/templates/categories', async (req, res) => {
    try {
      res.json({ categories: await listTemplateCategories(cfg.templatesDir, req.query.locale || 'en') });
    } catch (err) {
      res.status(500).json({ error: 'TEMPLATE_CATEGORIES_FAILED', message: String(err.message || err) });
    }
  });

  r.get('/api/templates/catalog-health', async (_req, res) => {
    try {
      res.json(catalogHealth(await readTemplateCatalog(cfg.templatesDir)));
    } catch (err) {
      res.status(500).json({ error: 'CATALOG_HEALTH_FAILED', message: String(err.message || err) });
    }
  });

  r.post('/api/templates/match', async (req, res) => {
    try {
      const query = String(req.body?.query || req.body?.idea || '').trim();
      if (!query) return res.status(400).json({ error: 'QUERY_REQUIRED' });
      const result = await matchTemplates(cfg.templatesDir, query, { limit: req.body?.limit || 8 });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: 'TEMPLATE_MATCH_FAILED', message: String(err.message || err) });
    }
  });

  r.post('/api/templates/create-from-match', async (req, res) => {
    try {
      const templateId = String(req.body?.templateId || '').trim();
      const idea = String(req.body?.idea || '').trim();
      if (!templateId) return res.status(400).json({ error: 'TEMPLATE_ID_REQUIRED' });
      if (!idea) return res.status(400).json({ error: 'IDEA_REQUIRED' });
      const result = await instantiateTemplateProject({
        templatesDir: cfg.templatesDir, projects, jobs, templateId, idea,
        name: String(req.body?.name || '').trim(),
      });
      res.status(201).json(result);
    } catch (err) {
      const code = err.code || 'TEMPLATE_CREATE_FAILED';
      const status = code === 'TEMPLATE_NOT_FOUND' ? 404 : code === 'TEMPLATE_NOT_INSTANTIABLE' ? 409 : 400;
      res.status(status).json({ error: code, message: String(err.message || err) });
    }
  });

  r.get('/api/templates/:id', async (req, res) => {
    try {
      const item = await getTemplateById(cfg.templatesDir, req.params.id);
      if (!item) return res.status(404).json({ error: 'TEMPLATE_NOT_FOUND' });
      res.json(item);
    } catch (err) {
      res.status(400).json({ error: err.code || 'TEMPLATE_GET_FAILED', message: String(err.message || err) });
    }
  });

  r.post('/api/templates/:id/instantiate', async (req, res) => {
    try {
      const result = await instantiateTemplateProject({
        templatesDir: cfg.templatesDir, projects, jobs, templateId: req.params.id,
        idea: String(req.body?.idea || '').trim(),
        name: String(req.body?.name || '').trim(),
      });
      res.status(201).json(result);
    } catch (err) {
      const code = err.code || 'TEMPLATE_INSTANTIATE_FAILED';
      const status = code === 'TEMPLATE_NOT_FOUND' ? 404 : code === 'TEMPLATE_NOT_INSTANTIABLE' ? 409 : 400;
      res.status(status).json({ error: code, message: String(err.message || err) });
    }
  });

  r.get('/api/activity/unified', (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 100, 500);
      const rows = app?.activity?.list ? app.activity.list({ limit }) : [];
      res.json({ ok: true, events: rows || [] });
    } catch {
      res.json({ ok: true, events: [] });
    }
  });


  r.get('/api/status', (_req, res) => {
    const status = publicConfig(cfg);
    Object.assign(status.ai, ai.status());
    res.json(status);
  });

  r.get('/api/i18n', (req, res) => {
    const locale = String(req.query.locale || cfg.locale || 'en');
    res.json({ locale, locales, strings: catalog(locale) });
  });

  r.get('/api/settings', (_req, res) => {
    res.json({
      ...publicConfig(cfg),
      ai: { ...publicConfig(cfg).ai, geminiModel: ai.status().geminiModel },
      setupComplete: Boolean(db.setting('setupComplete', false)),
      powerWarning: powerWarning(),
      engineering: resolveEngineeringState({ cfg, db }),
      engineeringSettings: db.setting('engineeringSettings', null),
      masked: {
        podman: cfg.runtime?.podman?.apiUrl ? '[configured]' : '',
        gemini: maskKey(cfg.ai.geminiKey),
        deepseek: maskKey(cfg.ai.deepseekKey),
        github: maskKey(cfg.github.token),
      },
    });
  });

  r.post('/api/settings', async (req, res) => {
    const body = req.body || {};
    const allowed = ['AI_PROVIDER', 'AI_MODE', 'GEMINI_API_KEY', 'GEMINI_MODEL', 'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'GITHUB_TOKEN', 'GITHUB_OWNER', 'APP_LOCALE', 'PODMAN_API_URL', 'SANDBOX_PODMAN_API_URL', 'CONTAINER_SANDBOX_PODMAN_API_URL', 'FEEDBACK_HUB_URL', 'FEEDBACK_APP_ID', 'ENABLE_MADE_BY_BADGE'];
    const applied = [];
    const stored = db.setting('runtimeSecrets', {}) || {};
    const oldGeminiKey = stored.GEMINI_API_KEY || cfg.ai.geminiKey || '';
    const oldProvider = String(cfg.ai.provider || 'gemini').toLowerCase();
    const oldGeminiModel = String(cfg.ai.geminiModel || '');
    const oldDeepseekModel = String(cfg.ai.deepseekModel || '');
    for (const key of allowed) {
      // Empty secret fields mean "keep the existing value", not "erase it".
      // Non-secret Feedback Hub settings are allowed to be cleared explicitly.
      if ((key === 'FEEDBACK_HUB_URL' || key === 'FEEDBACK_APP_ID') && body[key] != null && String(body[key]).trim() === '') {
        delete process.env[key];
        delete stored[key];
        applied.push(key);
        continue;
      }
      if (body[key] != null && String(body[key]) !== '') {
        process.env[key] = String(body[key]);
        stored[key] = process.env[key];
        applied.push(key);
      }
    }
    if (typeof body.madeByBadge === 'boolean') {
      const val = body.madeByBadge ? 'true' : 'false';
      process.env.ENABLE_MADE_BY_BADGE = val;
      stored.ENABLE_MADE_BY_BADGE = val;
      applied.push('ENABLE_MADE_BY_BADGE');
    }
    if (body.setupComplete) db.setSetting('setupComplete', true);
    if ((stored.GEMINI_API_KEY && stored.GEMINI_API_KEY !== oldGeminiKey) || (body.GEMINI_MODEL != null && String(body.GEMINI_MODEL) !== oldGeminiModel) || (body.AI_PROVIDER != null && String(body.AI_PROVIDER).toLowerCase() !== oldProvider)) db.setSetting('geminiStickyModel', '');
    db.setSetting('runtimeSecrets', stored);
    const catalogIds = new Set(PROVIDER_CATALOG.map((p) => p.id));
    const selectedProvider = String(process.env.AI_PROVIDER || cfg.ai.provider || 'gemini').toLowerCase();
    cfg.ai.provider = catalogIds.has(selectedProvider) ? selectedProvider : 'gemini';
    cfg.ai.mode = (process.env.AI_MODE || cfg.ai.mode || 'single').toLowerCase() === 'council' ? 'council' : 'single';
    cfg.ai.geminiKey = process.env.GEMINI_API_KEY || cfg.ai.geminiKey;
    cfg.ai.geminiModel = process.env.GEMINI_MODEL || cfg.ai.geminiModel;
    cfg.ai.deepseekKey = process.env.DEEPSEEK_API_KEY || cfg.ai.deepseekKey;
    cfg.ai.deepseekModel = normalizeDeepSeekModel(process.env.DEEPSEEK_MODEL || cfg.ai.deepseekModel || 'deepseek-v4-flash');
    if (body.DEEPSEEK_MODEL != null) cfg.ai.deepseekModel = normalizeDeepSeekModel(body.DEEPSEEK_MODEL);
    if (!cfg.branding) cfg.branding = {};
    cfg.branding.madeByBadge = String(process.env.ENABLE_MADE_BY_BADGE ?? 'true').toLowerCase() !== 'false' && process.env.ENABLE_MADE_BY_BADGE !== '0';
    cfg.github.token = process.env.GITHUB_TOKEN || cfg.github.token;
    cfg.github.owner = process.env.GITHUB_OWNER || cfg.github.owner;
    cfg.runtime.podman.apiUrl = process.env.PODMAN_API_URL || process.env.SANDBOX_PODMAN_API_URL || process.env.CONTAINER_SANDBOX_PODMAN_API_URL || cfg.runtime.podman.apiUrl || '';
    cfg.feedbackHub.url = String(process.env.FEEDBACK_HUB_URL || cfg.feedbackHub.url || '').replace(/\/$/, '');
    cfg.feedbackHub.appId = String(process.env.FEEDBACK_APP_ID || cfg.feedbackHub.appId || 'app-builder-pi-solohost');
    runner.configurePodman?.(cfg.runtime.podman.apiUrl);
    ai.refresh();

    if (body.engineeringMode !== undefined || body.engineeringFeatures !== undefined || body.engineering !== undefined) {
      const prevEng = db.setting('engineeringSettings', {}) || {};
      const rawMode = body.engineeringMode !== undefined ? body.engineeringMode : body.engineering?.mode;
      const modeLower = String(rawMode || '').toLowerCase().trim();
      const nextMode = rawMode !== undefined
        ? (['auto', 'on', 'off', 'shadow'].includes(modeLower) ? modeLower : (prevEng.mode || 'auto'))
        : (prevEng.mode || 'auto');
      const rawFeats = body.engineeringFeatures !== undefined ? body.engineeringFeatures : body.engineering?.features;
      const nextFeats = normalizeEngineeringFeatures({ ...(prevEng.features || {}), ...(rawFeats || {}) });
      const nextEng = { mode: nextMode, features: nextFeats, updatedAt: new Date().toISOString() };
      db.setSetting('engineeringSettings', nextEng);
      setRuntimeEngineeringSettings(nextEng);
      engineering?.refresh?.();
      applied.push('ENGINEERING_TOOLKIT');
    }

    let discovery = null;
    if (body.discoverGemini === true && cfg.ai.geminiKey) {
      try { discovery = await ai.discoverGemini(Boolean(body.forceGeminiDiscovery)); }
      catch (err) { discovery = { error: friendly(err) }; }
    }
    res.json({
      ok: true,
      applied,
      discovery,
      engineering: resolveEngineeringState({ cfg, db }),
      status: { ...publicConfig(cfg), ai: { ...publicConfig(cfg).ai, geminiModel: ai.status().geminiModel } },
    });
  });


  // Legacy alias — never expose ingestToken to the browser
  r.get('/api/shfh-config', (_req, res) => {
    const hub = cfg.feedbackHub || {};
    const hubUrl = String(hub.url || process.env.SHFH_HUB_URL || '').replace(/\/$/, '');
    res.json({
      hubId: hub.hubId || process.env.SHFH_HUB_ID || '',
      hubUrl,
      formUrl: hubUrl ? hubUrl + '/feedback' : '',
      appId: hub.appId || 'app-builder-pi-solohost',
      appName: hub.appName || 'App Builder — Pi SoloHost',
      version: cfg.version,
      platform: 'solohost',
      enabled: hub.enabled !== false,
    });
  });

  // legacy /api/feedback/submit removed — use Universal Feedback POST /api/feedback

  r.get('/api/activity/global', async (req, res) => {
    const limit = Math.min(Number(req.query?.limit || 80), 200);
    const projectId = String(req.query?.projectId || '');
    try {
      if (projectId) {
        const project = projects.get(projectId);
        if (!project) return res.status(404).json({ error: 'Project not found.' });
        const activity = await projects.readMetadata(project, 'activity.json', []);
        const jobsList = jobs.list({ projectId, limit: 30 });
        return res.json({ activity: (Array.isArray(activity) ? activity : []).slice(-limit), jobs: jobsList });
      }
      const recent = jobs.list({ limit });
      return res.json({ activity: [], jobs: recent });
    } catch (err) {
      res.status(500).json({ error: String(err.message || err) });
    }
  });

  r.get('/api/ai/hub', (_req, res) => {
    res.json(ai.hub.publicState());
  });


  // Robot panel chat — SAME AIGateway as main Builder (Gemini/DeepSeek/Hub).
  // Prefer this path so the panel never depends on a second Universal AI plane.

  // SoloHost field policy + validation
  r.get('/api/projects/:id/solohost/fields', async (req, res) => {
    try {
      const p = projects.get(req.params.id);
      if (!p) return res.status(404).json({ error: 'Project not found' });
      const { suggestPolicy, loadFieldPolicy, policyHash } = await import('../release/solohost-fields.js');
      const { inventoryFromSource } = await import('../release/solohost.js');
      const source = projects.sourceDir(p.slug);
      const path = await import('node:path');
      const inventory = await inventoryFromSource(source);
      const metaDir = path.join(projects.projectDir(p), 'metadata');
      const saved = await loadFieldPolicy(metaDir);
      const suggestions = {
        full: suggestPolicy(inventory, 'full'),
        defaults: suggestPolicy(inventory, 'defaults'),
        auth: suggestPolicy(inventory, 'auth'),
        custom: suggestPolicy(inventory, 'custom'),
      };
      res.json({
        inventory,
        inventoryHash: policyHash(inventory),
        policy: saved,
        suggestions,
      });
    } catch (err) {
      res.status(500).json({ error: err.message || 'fields failed' });
    }
  });

  r.post('/api/projects/:id/solohost/fields', async (req, res) => {
    try {
      const p = projects.get(req.params.id);
      if (!p) return res.status(404).json({ error: 'Project not found' });
      const { saveFieldPolicy, policyHash } = await import('../release/solohost-fields.js');
      const path = await import('node:path');
      const metaDir = path.join(projects.projectDir(p), 'metadata');
      const { validatePolicyBody } = await import('../release/solohost-fields.js');
      const body = validatePolicyBody(req.body || {});
      const policy = {
        ...body,
        inventoryHash: req.body?.inventoryHash || null,
        userConfirmed: true,
        source: 'user',
        updatedAt: new Date().toISOString(),
      };
      await saveFieldPolicy(metaDir, policy);
      res.json({ ok: true, policy });
    } catch (err) {
      res.status(500).json({ error: err.message || 'save policy failed' });
    }
  });

  r.post('/api/projects/:id/solohost/validate', async (req, res) => {
    try {
      const p = projects.get(req.params.id);
      if (!p) return res.status(404).json({ error: 'Project not found' });
      const source = projects.sourceDir(p.slug);
      const result = await releases.validateSoloHost(source, {
        acceptUnverified: req.body?.acceptUnverified === true,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message || 'validate failed' });
    }
  });

  r.post('/api/projects/:id/solohost/preview-env', async (req, res) => {
    try {
      const p = projects.get(req.params.id);
      if (!p) return res.status(404).json({ error: 'Project not found' });
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      const source = projects.sourceDir(p.slug);
      const configOptionsYaml = await fs.readFile(path.join(source, 'solohost', 'config_options.yml'), 'utf8');
      const { previewEnv } = await import('../release/solohost-api.js');
      const data = await previewEnv({ configOptionsYaml, values: req.body?.values || {} });
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err.message || 'preview-env failed' });
    }
  });

  // Unified v1.12.0 Panel Coordinator routes (workspaces, models, intake, chat, missions)
  const panelService = panel || new PanelService({ cfg, db, ai, projects, jobs, runner, log });
  registerPanelRoutes(r, panelService);

  const closeApprovedDraftMission = (projectKey, missionId = '') => {
    try {
      const store = panelService?.store;
      if (!store) return;
      const targetId = String(missionId || '').trim();
      if (targetId && store.getMission?.(targetId)?.status === 'draft') {
        store.recordEvent?.(targetId, null, 'mission_handed_off_to_builder', 'Approved by user; keeping mission record active during execution.');
      }
      store.supersedeDraftMissions?.(projectKey, {
        keepMissionId: targetId || null,
        reason: 'Superseded upon user approval of active Builder plan.',
      });
    } catch { /* non-fatal draft cleanup */ }
  };

  const stopProjectJobsBeforeRestore = async (projectId) => {
    if (typeof jobs?.cancelProjectAndWait === 'function') {
      return jobs.cancelProjectAndWait(projectId);
    }
    const active = jobs?.runningJob?.(projectId, { includeWaitingRetry: true });
    return active ? { ok: false, activeJobIds: [active.id] } : { ok: true, cancelledJobIds: [] };
  };
  const restoreProjectUnderLock = async (projectId, operation) => {
    const afterJobsStop = async () => {
      const store = panelService?.store;
      if (store?.listMissions && store?.settleOutstandingAiReservationsAsEstimate) {
        for (const mission of store.listMissions({ projectId, limit: 100 })) {
          const settled = store.settleOutstandingAiReservationsAsEstimate(mission.id);
          if (!settled?.ok) {
            throw Object.assign(new Error(`Could not settle pending AI usage before restoring project files (${settled?.code || 'unknown'}).`), {
              code: 'MISSION_USAGE_SETTLEMENT_FAILED',
            });
          }
        }
      }
      return operation();
    };
    if (typeof jobs?.withProjectMutation === 'function') {
      return jobs.withProjectMutation(projectId, afterJobsStop);
    }
    const stopped = await stopProjectJobsBeforeRestore(projectId);
    if (!stopped.ok) return stopped;
    return { ok: true, value: await afterJobsStop() };
  };
  const markProjectMissionsRolledBack = async (projectId, snapshot) => {
    const store = panelService?.store;
    const rolledBackAt = new Date().toISOString();
    if (store?.listMissions && store?.updateMission) {
      for (const mission of store.listMissions({ projectId, limit: 100 })) {
        const currentMission = store.getMission?.(mission.id) || mission;
        if (['done', 'cancelled', 'rolled_back', 'draft', 'awaiting_approval'].includes(currentMission.status)) continue;
        store.updateMission(currentMission.id, {
          status: 'rolled_back',
          usage: {
            ...(currentMission.usage || {}),
            rolledBackAt,
            rolledBackSnapshotId: snapshot?.id || null,
          },
        });
        for (const task of currentMission.tasks || []) {
          if (!task.jobId) continue;
          store.updateTask(currentMission.id, task.id, {
            ...(task.status === 'running' ? { status: 'paused' } : {}),
            jobId: null,
          }, currentMission.planVersion);
        }
        store.recordEvent?.(
          currentMission.id,
          null,
          'project_rolled_back',
          'The project was restored to an earlier snapshot. This mission cannot be resumed against the rolled-back files.',
          { snapshotId: snapshot?.id || null, reason: snapshot?.reason || null },
        );
      }
    }

    const project = projects.get(projectId);
    for (const file of ['action-session.json', 'upgrade-session.json']) {
      const session = await projects.readMetadata(project, file, null);
      if (!session || typeof session !== 'object') continue;
      await projects.saveMetadata(project, file, {
        ...session,
        status: 'rolled_back',
        resumable: false,
        jobId: null,
        rolledBackAt,
        rolledBackSnapshotId: snapshot?.id || null,
      });
    }
  };

  r.get('/api/ai/catalog/full', (req, res) => {
    const q = String(req.query?.q || '');
    const tier = String(req.query?.tier || '');
    const privacy = String(req.query?.privacy || '');
    const filter = String(req.query?.filter || '');
    const createOnly = req.query?.createOnly === '1' || req.query?.createOnly === 'true';
    const cardFreeOnly = req.query?.cardFree === '1' || req.query?.cardFree === 'true';
    res.json(ai.hub.fullCatalog({ search: q, tier, cardFreeOnly, privacy, filter, createOnly }));
  });

  r.get('/api/ai/catalog/best-picks', (_req, res) => {
    const full = ai.hub.fullCatalog();
    res.json({ attribution: full.attribution, picks: full.bestPicks });
  });

  // Discover models using Provider + API key from Settings form (before or after Add).
  r.post('/api/ai/hub/discover', async (req, res) => {
    try {
      const body = req.body || {};
      const provider = String(body.provider || '').toLowerCase().trim();
      const rawApiKey = sanitizeApiKey(body.apiKey || body.apiToken || '');
      const accountId = String(body.accountId || body.config?.accountId || '').trim();
      const organization = String(body.organization || body.config?.organization || '').trim();
      const rawBaseUrl = String(body.baseUrl || body.config?.baseUrl || '').trim() || (accountId ? String(catalogEntry(provider)?.baseUrl || '') : '');
      const baseUrl = rawBaseUrl && accountId ? rawBaseUrl.replace(/\{accountId\}|\{account_id\}/g, encodeURIComponent(accountId)) : rawBaseUrl;
      const allowPrivateLan = Boolean(body.allowPrivateLan);
      const isPersonalAiHub = Boolean(body.isPersonalAiHub);
      const reqConfig = {
        ...(body.config && typeof body.config === 'object' ? body.config : {}),
        ...(accountId ? { accountId } : {}),
        ...(organization ? { organization } : {}),
      };
      if (!provider) return res.status(400).json({ error: 'Choose an AI provider.' });
      // Prefer form key; else reuse stored connection key for that provider (or 'local' for local runtimes)
      let key = rawApiKey;
      let url = baseUrl;
      if (!key) {
        const st = ai.hub.state();
        const row = (st.connections || []).find((c) => c.provider === provider) || (st.connections || [])[0];
        if (row && (row.provider === provider || !rawBaseUrl)) {
          key = ai.hub.key(row);
          url = url || row.baseUrl || '';
        }
        if (!key && (provider === 'ollama' || provider === 'lmstudio' || isPersonalAiHub)) {
          key = 'local';
        }
        if (!key) return res.status(400).json({ error: 'Paste an API key first, or Add a provider, then Load models.' });
      }
      const probed = await ai.hub.testConnection({
        provider,
        apiKey: key,
        baseUrl: url,
        accountId,
        config: Object.keys(reqConfig).length ? reqConfig : null,
        model: body.model,
        allowPrivateLan,
        isPersonalAiHub,
      });
      const models = Array.isArray(probed?.models) ? probed.models : [];
      // If this provider already connected, merge models onto it for the dropdown
      const st = ai.hub.state();
      const existing = (st.connections || []).find((c) => c.provider === provider);
      if (existing && models.length) {
        const map = new Map((existing.models || []).map((m) => [m.id || m, typeof m === 'object' ? m : { id: m }]));
        for (const m of models) {
          const id = m.id || m;
          if (!id) continue;
          const prev = map.get(id);
          if (!prev) {
            map.set(id, typeof m === 'object' ? { ...m, id, verified: !!m.verified, displayName: m.displayName || id } : { id, verified: false, displayName: id });
          } else if (typeof m === 'object') {
            map.set(id, {
              ...prev,
              ...m,
              id,
              verified: Boolean(prev.verified || m.verified),
              displayName: prev.manual ? prev.displayName : (m.displayName || prev.displayName || id),
            });
          }
        }
        ai.hub.upsertConnection({
          id: existing.id,
          provider: existing.provider,
          baseUrl: url || existing.baseUrl,
          ...(accountId ? { accountId } : {}),
          ...(Object.keys(reqConfig).length ? { config: reqConfig } : {}),
          credentialRef: existing.credentialRef,
          status: probed?.healthState === 'HEALTHY' ? 'VERIFIED' : (existing.status || 'READY'),
          healthState: probed?.healthState || existing.healthState || 'CONNECTED',
          models: [...map.values()].slice(0, 400),
          lastVerified: existing.lastVerified || null,
          lastError: null,
        });
      }
      res.json({
        ok: true,
        models,
        verifiedModel: probed?.verifiedModel || models[0]?.id || null,
        healthState: probed?.healthState || 'CONNECTED',
        warning: probed?.warning || null,
        hub: ai.hub.publicState(),
      });
    } catch (err) {
      const cls = err.classify || { user: err.message };
      const safeErr = redactProviderSecrets(String(cls.user || err.message || 'Discovery failed.'));
      res.status(400).json({ error: safeErr, code: cls.code || err.code || 'DISCOVER_FAILED', ...(cls.subCode ? { subCode: cls.subCode } : {}), ...(cls.expectedProvider ? { expectedProvider: cls.expectedProvider } : {}), requiresLanConfirm: Boolean(err.requiresLanConfirm) });
    }
  });

  r.post('/api/ai/hub/connect', async (req, res) => {
    const body = req.body || {};
    const provider = String(body.provider || '').toLowerCase().trim();
    const rawApiKey = sanitizeApiKey(body.apiKey || body.apiToken || '');
    const accountId = String(body.accountId || body.config?.accountId || '').trim();
    const organization = String(body.organization || body.config?.organization || '').trim();
    const rawBaseUrl = String(body.baseUrl || body.config?.baseUrl || '').trim() || (accountId ? String(catalogEntry(provider)?.baseUrl || '') : '');
    const baseUrl = rawBaseUrl && accountId ? rawBaseUrl.replace(/\{accountId\}|\{account_id\}/g, encodeURIComponent(accountId)) : rawBaseUrl;
    const allowPrivateLan = Boolean(body.allowPrivateLan);
    const isPersonalAiHub = Boolean(body.isPersonalAiHub);
    const reqConfig = {
      ...(body.config && typeof body.config === 'object' ? body.config : {}),
      ...(accountId ? { accountId } : {}),
      ...(organization ? { organization } : {}),
    };
    if (!provider) return res.status(400).json({ error: 'Choose a provider.' });
    const apiKey = rawApiKey || ((provider === 'ollama' || provider === 'lmstudio' || isPersonalAiHub) ? 'local' : '');
    if (!apiKey) return res.status(400).json({ error: 'Paste an API key.' });
    try {
      const probed = await ai.hub.testConnection({
        provider,
        apiKey,
        baseUrl,
        accountId,
        config: Object.keys(reqConfig).length ? reqConfig : null,
        model: body.model,
        allowPrivateLan,
        isPersonalAiHub,
      });
      const models = Array.isArray(probed?.models) ? probed.models : [];
      const st = ai.hub.state();
      const requestedId = String(body.connectionId || body.id || '').trim();
      const existing = (st.connections || []).find((c) => (requestedId && c.id === requestedId) || (!requestedId && c.provider === provider && c.provider !== 'custom'));
      const id = requestedId || existing?.id || `${provider}-${Date.now().toString(36)}`;
      ai.hub.upsertConnection({
        id,
        provider,
        apiKey,
        ...(existing?.credentialRef ? { credentialRef: existing.credentialRef } : {}),
        ...(body.displayName ? { displayName: String(body.displayName).trim().slice(0, 80) } : {}),
        baseUrl,
        ...(accountId ? { accountId } : {}),
        ...(Object.keys(reqConfig).length ? { config: reqConfig } : {}),
        allowPrivateLan,
        isPersonalAiHub,
        keyLabel: body.keyLabel || 'Default',
        expiresAt: body.expiresAt || null,
        status: models.some((m) => m && m.verified === true) ? 'VERIFIED' : (models.length ? 'READY' : 'UNVERIFIED'),
        healthState: probed?.healthState || (models.length ? 'CONNECTED' : 'UNKNOWN'),
        models,
        lastVerified: models.some((m) => m && m.verified === true) ? new Date().toISOString() : null,
        lastError: null,
      });
      ai.refresh();
      resetBreakers();
      const verifiedModel = models.find((m) => m && m.verified)?.id || models[0]?.id || probed?.verifiedModel || null;
      res.json({ ok: true, connectionId: id, models, verifiedModel, healthState: probed?.healthState || 'CONNECTED', warning: probed?.warning || null, keyInfo: probed?.keyInfo || null, hub: ai.hub.publicState() });
    } catch (err) {
      const cls = err.classify || { user: err.message };
      const safeErr = redactProviderSecrets(String(cls.user || err.message || 'Connection failed.'));
      res.status(400).json({ error: safeErr, code: cls.code || err.code || 'UNKNOWN_PROVIDER_ERROR', ...(cls.subCode ? { subCode: cls.subCode } : {}), ...(cls.expectedProvider ? { expectedProvider: cls.expectedProvider } : {}), requiresLanConfirm: Boolean(err.requiresLanConfirm) });
    }
  });

  r.post('/api/ai/hub/refresh', async (req, res) => {
    const id = String(req.body?.id || '');
    const row = ai.hub.state().connections.find((c) => c.id === id);
    if (!row) return res.status(404).json({ error: 'Connection not found.' });
    try {
      const models = await ai.hub.discover(row, { force: true, allowFallback: false });
      const verified = (row.models || []).filter((m) => m.verified === true);
      const next = models.map((m) => ({ ...m, verified: m.deprecated ? false : verified.some((v) => (v.id || v) === m.id) }));
      ai.hub.upsertConnection({ id: row.id, provider: row.provider, baseUrl: row.baseUrl, credentialRef: row.credentialRef, status: row.status, models: next, lastVerified: row.lastVerified, lastError: null });
      res.json({ ok: true, models: next, hub: ai.hub.publicState() });
    } catch (err) {
      const cls = err.classify || { user: err.message, code: 'UNKNOWN_PROVIDER_ERROR' };
      const safeErr = redactProviderSecrets(String(cls.user || err.message || 'Refresh failed.'));
      res.status(400).json({ error: safeErr, code: cls.code });
    }
  });

  r.post('/api/ai/hub/refresh-all', async (_req, res) => {
    try {
      const out = await ai.hub.refreshStaleConnections({ force: true, maxAgeMs: 0 });
      const hub = ai.hub.publicState();
      res.json({
        ok: true,
        checked: out.checked,
        results: out.results,
        totalModels: Array.isArray(hub.availableModels) ? hub.availableModels.length : 0,
        hub,
      });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not refresh models.' });
    }
  });

  r.post('/api/ai/hub/models/upsert', (req, res) => {
    try {
      const body = req.body || {};
      const nested = body.model && typeof body.model === 'object' ? body.model : {};
      const out = ai.hub.upsertManualModel({
        connectionId: String(body.connectionId || body.id || ''),
        provider: String(body.provider || ''),
        oldModelId: String(body.oldModelId || ''),
        modelId: String(body.modelId || nested.id || ''),
        displayName: String(body.displayName || nested.displayName || ''),
        lockAfterSave: Boolean(body.lockAfterSave),
      });
      ai.refresh();
      res.json({ ...out, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not save model.' });
    }
  });

  r.post('/api/ai/hub/models/delete', (req, res) => {
    try {
      const out = ai.hub.deleteManualModel({
        connectionId: String(req.body?.connectionId || ''),
        provider: String(req.body?.provider || ''),
        modelId: String(req.body?.modelId || ''),
      });
      ai.refresh();
      res.json({ ...out, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not delete model.' });
    }
  });

  r.post('/api/ai/hub/remove', (req, res) => {
    const id = String(req.body?.id || '');
    if (!id) return res.status(400).json({ error: 'Missing connection id.' });
    ai.hub.removeConnection(id);
    ai.refresh();
    resetBreakers();
    res.json({ ok: true, hub: ai.hub.publicState() });
  });

  r.post('/api/ai/hub/health', async (req, res) => {
    try {
      const id = req.body?.id ? String(req.body.id) : null;
      const results = await ai.hub.runHealthCheck(id);
      res.json({ ok: true, results, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Health check failed.' });
    }
  });

  r.post('/api/ai/hub/probe-capabilities', async (req, res) => {
    try {
      const id = String(req.body?.id || '');
      const model = req.body?.model ? String(req.body.model) : '';
      if (!id) return res.status(400).json({ error: 'Missing connection id.' });
      const result = await ai.hub.probeCapabilitiesForConnection(id, model);
      res.json({ ...result, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Capability probe failed.' });
    }
  });

  r.get('/api/ai/hub/usage', (_req, res) => {
    res.json({ ok: true, usage: ai.hub.usageSummary() });
  });

  r.post('/api/ai/hub/keys/add', (req, res) => {
    try {
      const { id, apiKey, label, expiresAt, activate } = req.body || {};
      const cleanKey = sanitizeApiKey(apiKey);
      if (!id || !cleanKey) return res.status(400).json({ error: 'Connection id and API key are required.' });
      ai.hub.addKeyToConnection(String(id), { apiKey: cleanKey, label, expiresAt, activate: Boolean(activate) });
      ai.refresh();
      resetBreakers();
      res.json({ ok: true, hub: ai.hub.publicState() });
    } catch (err) {
      const cls = err.classify || { user: err.message };
      const safeErr = redactProviderSecrets(String(cls.user || err.message || 'Could not add key.'));
      res.status(400).json({ error: safeErr, code: cls.code || err.code || 'UNKNOWN_PROVIDER_ERROR', ...(cls.subCode ? { subCode: cls.subCode } : {}), ...(cls.expectedProvider ? { expectedProvider: cls.expectedProvider } : {}) });
    }
  });

  r.post('/api/ai/hub/keys/activate', (req, res) => {
    try {
      const { id, keyRef } = req.body || {};
      if (!id || !keyRef) return res.status(400).json({ error: 'Connection id and keyRef are required.' });
      ai.hub.activateKey(String(id), String(keyRef));
      ai.refresh();
      resetBreakers();
      res.json({ ok: true, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not switch active key.' });
    }
  });

  r.post('/api/ai/hub/keys/remove', (req, res) => {
    try {
      const { id, keyRef } = req.body || {};
      if (!id || !keyRef) return res.status(400).json({ error: 'Connection id and keyRef are required.' });
      ai.hub.removeKey(String(id), String(keyRef));
      ai.refresh();
      resetBreakers();
      res.json({ ok: true, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not remove key.' });
    }
  });

  r.post('/api/ai/hub/backup/export', (req, res) => {
    try {
      const passphrase = String(req.body?.passphrase || '');
      const backup = ai.hub.exportEncryptedBackup(passphrase);
      res.json({ ok: true, backup });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not export backup.' });
    }
  });

  r.post('/api/ai/hub/backup/import', (req, res) => {
    try {
      const { backup, passphrase, merge } = req.body || {};
      const out = ai.hub.importEncryptedBackup(backup, String(passphrase || ''), { merge: merge !== false });
      ai.refresh();
      res.json({ ...out, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not import backup.' });
    }
  });

  // Import a user-supplied model id list into the preferred (or first) connection.
  r.post('/api/ai/hub/models/import', (req, res) => {
    try {
      const raw = req.body?.models;
      const list = Array.isArray(raw)
        ? raw
        : String(raw || '')
          .split(/[\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      const ids = [...new Set(list.map((x) => String(x).replace(/^models\//, '').trim()).filter(Boolean))].slice(0, 400);
      if (!ids.length) return res.status(400).json({ error: 'No model ids found. Upload a JSON array or one model id per line.' });
      const hub = ai.hub.publicState();
      const preferred = String(req.body?.provider || hub.preferredProvider || req.body?.connectionId || '').trim();
      let conn = (hub.connections || []).find((c) => c.id === preferred || c.provider === preferred);
      if (!conn) conn = (hub.connections || [])[0];
      if (!conn) return res.status(400).json({ error: 'Add a provider token first, then upload a model list.' });
      const existing = new Map((conn.models || []).map((m) => [m.id || m, m]));
      for (const id of ids) {
        if (!existing.has(id)) existing.set(id, { id, verified: false, displayName: id, manual: true, source: 'manual' });
      }
      const models = [...existing.values()].slice(0, 400);
      ai.hub.upsertConnection({
        id: conn.id,
        provider: conn.provider,
        baseUrl: conn.baseUrl,
        credentialRef: conn.credentialRef,
        status: conn.status || 'READY',
        models,
        lastVerified: conn.lastVerified || null,
        lastError: null,
      });
      // Never auto-pin ids[0] when importing a model list — let tier-based routing pick the strongest model automatically.
      const currentPreferred = ai.hub.selectedModels();
      res.json({ ok: true, imported: ids.length, models, preferredModels: currentPreferred, hub: ai.hub.publicState() });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not import model list.' });
    }
  });

  r.post('/api/ai/hub/routing', (req, res) => {
    ai.hub.setRouting({
      mode: req.body?.mode,
      preferredProvider: req.body?.preferredProvider,
      preferredModel: req.body?.preferredModel,
      preferredModels: req.body?.preferredModels,
      routingMode: req.body?.routingMode,
      autoTier: req.body?.autoTier,
      aiUsageLevel: req.body?.aiUsageLevel,
      allowPaidFallback: req.body?.allowPaidFallback,
      freeOnly: req.body?.freeOnly,
      providerFreeMode: req.body?.providerFreeMode,
      setProviderFreeMode: req.body?.setProviderFreeMode,
      strictProvider: req.body?.strictProvider,
      allowCrossProvider: req.body?.allowCrossProvider,
      lockPreferredModel: req.body?.lockPreferredModel,
      allowSensitiveOnTrainingProviders: req.body?.allowSensitiveOnTrainingProviders,
      taskRouting: req.body?.taskRouting,
      budget: req.body?.budget,
      catalogUpdateEnabled: req.body?.catalogUpdateEnabled,
    });
    ai.refresh();
    resetBreakers();
    res.json({ ok: true, hub: ai.hub.publicState(), applied: true });
  });

  r.get('/api/ai/gemini/discover', async (req, res) => {
    if (!cfg.ai.geminiKey) {
      return res.json({
        ok: false,
        reason: 'Paste a Gemini API key, then tap Detect again.',
        model: null,
      });
    }
    try {
      const force = String(req.query.force || '') === '1';
      const result = await ai.discoverGemini(force);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.json({
        ok: false,
        reason: friendlyDiscover(err),
        model: null,
      });
    }
  });

  r.get('/api/activity', (req, res) => {
    const list = jobs.list({ projectId: req.query.projectId, limit: 20 });
    const items = list.map((row) => {
      const full = jobs.get(row.id) || row;
      return {
        id: row.id,
        projectId: row.project_id,
        type: row.type,
        status: row.status,
        stage: row.stage,
        error: row.error,
        running: row.status === 'running' || row.status === 'queued',
        events: full.events || [],
        summary: summarizeJob(full),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
    res.json({ items, running: items.some((i) => i.running) });
  });

  const projectBrief = (p) => ({
    ...brief(p),
    ...computeProjectPreviewReadiness(p, { projects }),
  });

  r.get('/api/projects', (_req, res) => {
    res.json(projects.list().map(projectBrief));
  });

  // Safe repository/project rename: distinguishes display name, read-only local folder (slug), and optional GitHub repo rename.
  r.post('/api/projects/:id/rename', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const displayName = req.body?.displayName ?? req.body?.name ?? '';
    const githubRepoName = req.body?.githubRepoName ? String(req.body.githubRepoName).trim() : '';
    const confirmGithubRename = req.body?.confirmGithubRename === true;
    try {
      const result = await projects.renameProject(p, {
        displayName,
        githubRepoName,
        confirmGithubRename,
        github,
        jobs,
      });
      res.json({
        ...result,
        project: projectBrief(result.project),
      });
    } catch (err) {
      const status = Number(err?.status) || 400;
      res.status(status).json({
        ok: false,
        code: err?.code || 'RENAME_FAILED',
        error: String(err?.message || 'Unable to rename project.'),
      });
    }
  });

  r.post('/api/projects/:id/remember', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const message = String(req.body?.message || '').trim();
    const role = ['user', 'assistant', 'system', 'ai'].includes(req.body?.role) ? req.body.role : 'system';
    const isEphemeral = req.body?.ephemeral === true
      || /^(?:↻\s+.+\s+is still running|⚠\s*Last issue:|⏹\s*Cancelled|Project:\s+|Đã mở\s+|Opened\s+|Abierto\s+|Ouvert\s*:|Đã hủy)/i.test(message);
    if (!message || isEphemeral) return res.json({ ok: true, skipped: true });
    const mapped = role === 'ai' ? 'assistant' : role;
    const clipped = message.slice(0, 4000);
    // RC7 dedupe: prevent double-writing messages already saved by server within 60 seconds
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const targetNorm = norm(clipped);
    try {
      const recent = (await projects.chatHistory(p)).slice(-12);
      const nowMs = Date.now();
      const dup = recent.find((row) => {
        if (!row) return false;
        const rRole = row.role === 'ai' ? 'assistant' : row.role;
        if (rRole !== mapped) return false;
        const ts = Date.parse(row.createdAt || '');
        if (Number.isFinite(ts) && (nowMs - ts) > 60_000) return false;
        return norm(row.message) === targetNorm;
      });
      if (dup) return res.json({ ok: true, deduped: true });
    } catch { /* non-fatal dedupe check */ }
    await projects.chat(p, clipped, mapped);
    res.json({ ok: true });
  });

  r.get('/api/projects/:id/diagnostics', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const { buildDiagnosticBundle } = await import('../shared/turn-report.js');
    const bundle = await buildDiagnosticBundle(projects, project);
    if (String(req.query.download || '') === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${String(project.slug || 'app').replace(/[^a-z0-9-_]/gi, '_')}-diagnostics.json"`);
    }
    return res.json(bundle);
  });

  r.get('/api/projects/:id/explain', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const locale = String(req.query.locale || req.headers['accept-language'] || 'en');
    const { explainProjectInPlainLanguage } = await import('../quality/app-explainer.js');
    const summary = await explainProjectInPlainLanguage(projects.sourceDir(project.slug), {
      language: locale,
      projectName: project.name,
    });
    return res.json({ ok: true, projectId: project.id, ...summary });
  });

  r.get('/api/projects/:id/import-diff', async (req, res) => {
    const project = projects.get(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const stored = await projects.readMetadata(project, 'import-diff.json', null);
    if (!stored) return res.status(404).json({ error: 'No import comparison yet. Import a ZIP first.', code: 'NO_IMPORT_DIFF' });
    const locale = String(req.query.locale || 'en').toLowerCase().startsWith('vi') ? 'vi' : 'en';
    const { formatDiffBrief } = await import('../projects/import-diff.js');
    return res.json({
      ok: true,
      diff: stored,
      brief: formatDiffBrief(stored, { locale, full: true }),
      summary: stored.summary,
    });
  });

  r.get('/api/projects/:id', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const files = await projects.sourceFiles(p);
    const analysis = await projects.readMetadata(p, 'requirements.json', {});
    const plan = await projects.readMetadata(p, 'architecture.json', {});
    const tests = await projects.readMetadata(p, 'test-plan.json', {});
    const security = await projects.readMetadata(p, 'security.json', {});
    const runtime = await projects.readMetadata(p, 'runtime.json', {});
    const snaps = snapshots.list(p.id);
    const rels = releases.list(p.id);
    const chat = await projects.chatHistory(p);
    const attachments = await attachmentList(projects.projectDir(p));
    const workPlan = await projects.readMetadata(p, 'work-plan.json', null);
    const workHistory = await projects.workHistory(p);
    const handoff = await projects.readMetadata(p, 'handoff.json', {});
    const upgradeSession = await projects.readMetadata(p, 'upgrade-session.json', null);
    const actionSession = await projects.readMetadata(p, 'action-session.json', null);
    const orchestratorPlan = await projects.readMetadata(p, 'orchestrator-plan.json', null);
    if (orchestratorPlan && !orchestratorPlan.currentAction) {
      orchestratorPlan.currentAction = inferCurrentAction({ plan: orchestratorPlan, status: orchestratorPlan.status });
    }
    const acceptanceMeta = await projects.readMetadata(p, 'acceptance.json', null);
    const verificationSummary = tests?.verificationSummary
      ? tests.verificationSummary
      : buildVerificationSummary({ ...(tests || {}), runtime, acceptance: acceptanceMeta });
    res.json({ ...projectBrief(p), files, analysis, plan, tests, security, runtime, snapshots: snaps, releases: rels, chat, attachments, workPlan, workHistory, handoff, upgradeSession, actionSession, orchestratorPlan, verificationSummary });
  });

  const CHAT_TTL_MS = 30 * 60 * 1000;
  const isAffirmativeBuildReply = (txt) => {
    const s = String(txt || '').trim().toLowerCase().replace(/[.!,]+$/g, '');
    if (!s || s.length > 64 || s.includes('?')) return false;
    return /^(?:ok(?:ay|i)?|yes|yep|yeah|sure|go|go ahead|start|ready|build it|create it|do it|let'?s go|ừ|uhm|vâng|có|được|đồng ý|sẵn sàng|bắt đầu|tạo đi|tạo ngay|làm đi|làm ngay|tiếp tục|triển khai)$/i.test(s);
  };
  const looksLikeAppConcept = (txt) => {
    const s = String(txt || '').trim();
    if (!s || s.includes('?') || s.length < 6) return false;
    if (/^(?:cách|hướng dẫn|làm sao|tại sao|how|what|why|help|giúp)/i.test(s)) return false;
    return /(?<![\p{L}\p{N}_])(?:app|ứng dụng|game|trò chơi|web|tool|công cụ|hệ thống|quản lý|tracker|dashboard|pos|bán hàng|bệnh viện|crm|erp|bot|portal|booking)(?![\p{L}\p{N}_])/iu.test(s);
  };
  const readChatStore = () => {
    try {
      const raw = typeof db?.setting === 'function' ? db.setting('preProjectChat', { sessions: {} }) : { sessions: {} };
      const sessions = raw && typeof raw.sessions === 'object' ? { ...raw.sessions } : {};
      const cutoff = Date.now() - CHAT_TTL_MS;
      for (const [k, v] of Object.entries(sessions)) {
        if (!v || Number(v.updatedAt || 0) < cutoff) delete sessions[k];
      }
      return { sessions };
    } catch { return { sessions: {} }; }
  };
  const writeChatSession = (sid, sess) => {
    try {
      if (typeof db?.setSetting !== 'function') return;
      const store = readChatStore();
      store.sessions[sid] = { ...sess, updatedAt: Date.now() };
      const entries = Object.entries(store.sessions).sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0)).slice(0, 20);
      db.setSetting('preProjectChat', { sessions: Object.fromEntries(entries) });
    } catch { /* non-fatal */ }
  };

  const parseBoolFlag = (v) => {
    if (v === undefined || v === null || v === '') return false;
    if (v === true || v === 1) return true;
    const s = String(v).trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'on' || s === 'yes';
  };
  const parseSelectedElement = (raw) => normalizeSelectedElement(raw);

  r.post('/api/chat', async (req, res) => {
    const message = String(req.body?.message || req.body?.idea || '').trim();
    if (!message) return res.status(400).json({ error: 'Tell me what you want to build or ask.' });
    if (!ensureFree(null, res)) return;
    const rawSid = String(req.body?.sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'default';
    const chatStore = readChatStore();
    const session = chatStore.sessions[rawSid] || { messages: [], pendingIdea: '', awaitingBuildConfirm: false };
    const uiLocale = String(req.body?.uiLocale || '').trim();
    const acceptLanguage = String(req.headers['accept-language'] || '').trim();
    const planOnly = parseBoolFlag(req.body?.planOnly);
    const approvedPlan = parseBoolFlag(req.body?.approvedPlan);
    const autoRun = parseBoolFlag(req.body?.autoRun);
    const approvedPlanText = String(req.body?.approvedPlanText || '').trim().slice(0, 3000);
    const selectedElement = parseSelectedElement(req.body?.selectedElement);
    const githubRepo = parseGithubRepoUrl(message);
    if (githubRepo) {
      writeChatSession(rawSid, { messages: [], pendingIdea: '', awaitingBuildConfirm: false });
      const job = jobs.enqueue({ type: 'upgrade_github_import', payload: { url: githubRepo.url, uiLocale, acceptLanguage } });
      setImmediate(() => jobs.kick(job));
      return res.status(202).json({ jobId: job.id, message: 'GitHub Upgrade Workshop started.', route: 'upgrade' });
    }
    const files = Array.isArray(req.body?.files) ? req.body.files : [];
    // Never pollute the core project idea with [APPROVED PLAN ...] text.
    let resolvedIdea = message.split(/\[APPROVED PLAN/i)[0].trim() || message;
    if (approvedPlan) {
      writeChatSession(rawSid, { messages: [], pendingIdea: '', awaitingBuildConfirm: false });
      closeApprovedDraftMission('_general', req.body?.missionId);
    } else if (session.pendingIdea && isAffirmativeBuildReply(message)) {
      resolvedIdea = session.pendingIdea;
      writeChatSession(rawSid, { messages: [...(session.messages || []), { role: 'user', text: message.slice(0, 300), at: Date.now() }].slice(-6), pendingIdea: '', awaitingBuildConfirm: false });
    } else {
      try {
        const routed = await runWithUsageContext({
          jobId: `chat-route:${uuid()}`,
        }, () => ai.completeJson({
          task: 'USER_CHAT',
          system: 'You route first messages. Return only JSON. Build when the user asks to create/modify an app or confirms a pending app idea.',
          prompt: preflightPrompt(message, {
            selectedLocale: uiLocale,
            acceptLanguage,
            history: session.messages || [],
            pendingIdea: session.pendingIdea || '',
            awaitingBuildConfirm: Boolean(session.awaitingBuildConfirm),
          }),
          images: [],
        }));
        if (String(routed.json?.route || '').toLowerCase() !== 'build') {
          const replyText = String(routed.json?.reply || '').trim() || 'I can answer questions here. Tell me when you want me to build an app.';
          const nextPending = String(routed.json?.candidate_idea || '').trim()
            || (looksLikeAppConcept(message) ? message.slice(0, 500) : session.pendingIdea || '');
          const asksConfirm = Boolean(nextPending && /\?\s*$|sẵn sàng|bắt đầu|tạo.*ngay|would you like|want me to.*build|ready to build/i.test(replyText));
          const nextMsgs = [
            ...(session.messages || []),
            { role: 'user', text: message.slice(0, 800), at: Date.now() },
            { role: 'assistant', text: replyText.slice(0, 800), at: Date.now() },
          ].slice(-6);
          writeChatSession(rawSid, { messages: nextMsgs, pendingIdea: nextPending, awaitingBuildConfirm: asksConfirm });
          return res.json({ reply: replyText, route: 'answer', planOnly, pendingIdea: nextPending || undefined });
        }
        const cand = String(routed.json?.resolved_idea || '').trim();
        if (cand && (isAffirmativeBuildReply(message) || message.length < 25)) resolvedIdea = cand;
        else if (isAffirmativeBuildReply(message) && session.pendingIdea) resolvedIdea = session.pendingIdea;
        writeChatSession(rawSid, { messages: [], pendingIdea: '', awaitingBuildConfirm: false });
      } catch (err) {
        const inferred = inferAction(message);
        if (inferred !== 'build' && !(session.pendingIdea && isAffirmativeBuildReply(message))) {
          const nextPending = looksLikeAppConcept(message) ? message.slice(0, 500) : (session.pendingIdea || '');
          writeChatSession(rawSid, {
            messages: [...(session.messages || []), { role: 'user', text: message.slice(0, 800), at: Date.now() }].slice(-6),
            pendingIdea: nextPending,
            awaitingBuildConfirm: false,
          });
          return res.json({ reply: `I could not analyze that request because the AI provider is unavailable. ${String(err.message || '').slice(0, 220)}`, route: 'answer' });
        }
        if (session.pendingIdea && isAffirmativeBuildReply(message)) resolvedIdea = session.pendingIdea;
        writeChatSession(rawSid, { messages: [], pendingIdea: '', awaitingBuildConfirm: false });
      }
    }
    const preferTemplate = parseBoolFlag(req.body?.preferTemplate);
    const forceNew = parseBoolFlag(req.body?.forceNew);
    let templateChoice = null;
    if (req.body?.templateChoice && typeof req.body.templateChoice === 'object' && !Array.isArray(req.body.templateChoice)) {
      templateChoice = req.body.templateChoice;
    } else if (typeof req.body?.templateChoice === 'string' && req.body.templateChoice.trim()) {
      try {
        const parsedTpl = JSON.parse(req.body.templateChoice);
        if (parsedTpl && typeof parsedTpl === 'object' && !Array.isArray(parsedTpl)) templateChoice = parsedTpl;
      } catch { /* ignore malformed templateChoice JSON */ }
    }
    const templateId = req.body?.templateId || templateChoice?.templateId || null;
    if (!forceNew) {
      const existingCreate = jobs.findActiveCreateJob(resolvedIdea);
      if (existingCreate) {
        return res.status(202).json({
          jobId: existingCreate.id,
          projectId: existingCreate.project_id || undefined,
          deduplicated: true,
          message: planOnly ? 'Planning app architecture…' : 'Builder already running for this idea.',
          route: planOnly ? 'plan' : 'build',
          planOnly,
          idea: resolvedIdea,
        });
      }
    }
    const job = jobs.enqueue({
      type: 'create_app',
      payload: {
        idea: resolvedIdea,
        approvedPlan: approvedPlan || undefined,
        approvedPlanText: approvedPlanText || undefined,
        autoRun,
        autoBuild: !planOnly,
        planOnly,
        skipQuestions: planOnly || approvedPlan,
        preferTemplate,
        forceNew,
        templateId,
        templateChoice,
        selectedElement,
        uiLocale,
        acceptLanguage,
      },
    });
    job._files = files;
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: planOnly ? 'Planning app architecture…' : 'Builder started.', route: planOnly ? 'plan' : 'build', planOnly, idea: resolvedIdea });
  });

  r.post('/api/projects', (req, res) => {
    const idea = String(req.body?.idea || '').trim();
    if (!idea) return res.status(400).json({ error: 'Describe your idea first.' });
    if (!ensureFree(null, res)) return;
    const uiLocale = String(req.body?.uiLocale || '').trim();
    const acceptLanguage = String(req.headers['accept-language'] || '').trim();
    const forceNew = parseBoolFlag(req.body?.forceNew);
    if (!forceNew) {
      const existingCreate = jobs.findActiveCreateJob(idea);
      if (existingCreate) {
        return res.status(202).json({
          jobId: existingCreate.id,
          projectId: existingCreate.project_id || undefined,
          deduplicated: true,
          message: 'Builder already running for this idea.',
        });
      }
    }
    const job = jobs.enqueue({ type: 'create_app', payload: { idea, autoBuild: Boolean(req.body.autoBuild), skipQuestions: Boolean(req.body.skipQuestions), forceNew, preferTemplate: (() => { const v = req.body?.preferTemplate; if (v === undefined || v === null || v === '') return false; if (v === true || v === 1) return true; const s = String(v).toLowerCase(); return s === 'true' || s === '1' || s === 'on' || s === 'yes'; })(), templateId: req.body?.templateId || null, uiLocale, acceptLanguage } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Builder started.' });
  });

  r.post('/api/projects/sandbox-demo', (_req, res) => {
    const job = jobs.enqueue({ type: 'sandbox_demo', payload: { idea: 'Sandbox App Benchmark' } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Sandbox benchmark started.' });
  });

  r.get('/api/sandbox-status', async (_req, res) => {
    const latest = projects.list().find((p) => /sandbox|benchmark/i.test(`${p.slug} ${p.name} ${p.idea || ''}`));
    if (!latest) return res.json({ ok: false, tested: false });
    const probe = await projects.readMetadata(latest, 'sandbox-probe.json', {});
    res.json({ ok: probe.ok === true, tested: Boolean(probe.at), at: probe.at || null, previewPath: probe.previewPath || null });
  });

  r.post('/api/projects/demo', (_req, res) => {
    const idea = 'Hello AI App: a tiny welcome page with a health check, so a first-time user can see Idea → Plan → Code → Test → Release without GitHub.';
    const job = jobs.enqueue({ type: 'create_app', payload: { idea, autoBuild: true, demo: true } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Demo started.' });
  });

  r.post('/api/projects/import', async (req, res) => {
    try {
      const uploaded = req.body?.file;
      if (!uploaded?.buffer) return res.status(400).json({ error: 'Upload a ZIP file.' });
      const idea = String(req.body.idea || req.body.note || `Imported app: ${uploaded.originalname || 'upload.zip'}`);
      const upgradeMode = req.body.upgrade === true || req.body.upgrade === 'true' || req.body.mode === 'upgrade';
      const job = jobs.enqueue({
        type: 'import_app',
        payload: {
          idea,
          filename: uploaded.originalname || 'upload.zip',
          improve: !upgradeMode && (req.body.improve === 'true' || req.body.improve === true),
          upgrade: upgradeMode,
          skipRepair: upgradeMode,
          mode: upgradeMode ? 'upgrade' : 'build',
        },
      });
      job._zip = uploaded.buffer;
      setImmediate(() => jobs.kick(job));
      res.status(202).json({ jobId: job.id, message: 'Import started.' });
    } catch (err) {
      res.status(500).json({ error: friendly(err) });
    }
  });

  r.post('/api/projects/:id/import', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const uploaded = req.body?.file;
    if (!uploaded?.buffer) return res.status(400).json({ error: 'Upload a ZIP file.' });
    const job = jobs.enqueue({
      type: 'import_app',
      projectId: p.id,
      payload: {
        projectId: p.id,
        idea: p.idea,
        filename: uploaded.originalname || 'upload.zip',
        replace: true,
        upgrade: true,
        skipRepair: true,
        mode: 'upgrade',
      },
    });
    job._zip = uploaded.buffer;
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Update from ZIP started.' });
  });


  r.post('/api/projects/:id/sandbox-command', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const command = String(req.body?.command || '').trim();
    if (!command) return res.status(400).json({ error: 'Sandbox command is empty.' });
    const job = jobs.enqueue({ type: 'sandbox_command', projectId: p.id, payload: { projectId: p.id, command, image: req.body?.image || null } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Sandbox command started.' });
  });

  r.post('/api/projects/upgrade/github', (req, res) => {
    const parsed = parseGithubRepoUrl(req.body?.url);
    if (!parsed) return res.status(400).json({ error: 'Use a public GitHub repository URL.' });
    const url = parsed.url;
    if (!ensureFree(null, res)) return;
    const job = jobs.enqueue({ type: 'upgrade_github_import', payload: { url } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'GitHub Upgrade Workshop started.' });
  });

  r.post('/api/projects/:id/diagnose', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const job = jobs.enqueue({ type: 'project_diagnose', projectId: p.id, payload: { projectId: p.id } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Project diagnosis started.' });
  });

  r.post('/api/projects/:id/advisor', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const job = jobs.enqueue({ type: 'builder_advisor', projectId: p.id, payload: { projectId: p.id, scope: req.body?.scope || '30d' } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Builder Advisor started.' });
  });

  r.post('/api/advisor/analyze', (req, res) => {
    if (!ensureFree(req.body?.projectId || null, res)) return;
    const job = jobs.enqueue({
      type: 'builder_advisor',
      projectId: req.body?.projectId || null,
      payload: { projectId: req.body?.projectId || null, scope: req.body?.scope || '30d' },
    });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Advisor analysis started. No files will be changed.' });
  });

  r.get('/api/projects/:id/diagnosis', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    res.json({ diagnosis: await projects.readMetadata(p, 'project-diagnosis.json', null), history: await projects.readMetadata(p, 'diagnosis-history.json', []) });
  });

  r.post('/api/projects/:id/upgrade/inspect', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const job = jobs.enqueue({ type: 'upgrade_inspect', projectId: p.id, payload: { projectId: p.id } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Upgrade inspection started.' });
  });

  r.post('/api/projects/:id/upgrade/request', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const request = String(req.body?.request || '').trim();
    const ruleText = String(req.body?.ruleText || '').trim();
    if (!request && !ruleText) return res.status(400).json({ error: 'Tell me what you want to improve, or attach a Rule file.' });
    const job = jobs.enqueue({ type: 'upgrade_request', projectId: p.id, payload: { projectId: p.id, request: request || 'Apply the attached Rule to this existing app.', ruleText } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Upgrade diagnosis started.' });
  });

  r.post('/api/projects/:id/upgrade/apply', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const job = jobs.enqueue({ type: 'upgrade_apply', projectId: p.id, payload: { projectId: p.id, request: req.body?.request || '', plan: req.body?.plan || null, approved: true } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Upgrade execution started.' });
  });

  r.post('/api/projects/:id/upgrade/resume', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const job = jobs.enqueue({ type: 'upgrade_resume', projectId: p.id, payload: { projectId: p.id } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Upgrade resume started from the saved session.' });
  });

  r.post('/api/projects/:id/improve/resume', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const session = await projects.readMetadata(p, 'action-session.json', null);
    const feedback = String(req.body?.feedback || session?.feedback || '').trim();
    if (!feedback) {
      return res.status(400).json({ error: 'No saved Improve request to resume. Send a new message instead.' });
    }
    const explicitKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
    const idempotencyKey = explicitKey || `improve-resume:${p.id}:${session?.updatedAt || session?.startedAt || session?.jobId || feedback.slice(0, 64)}`;
    if (!explicitKey && typeof jobs.findByIdempotencyKey === 'function') {
      const existing = jobs.findByIdempotencyKey(idempotencyKey, { type: 'improve', projectId: p.id });
      if (existing && !req.body?.force) {
        return res.status(202).json({ jobId: existing.id, deduplicated: true, message: 'Improve resume already started for this saved session.' });
      }
    }
    if (!ensureFree(p.id, res)) return;
    const job = jobs.enqueue({
      type: 'improve',
      projectId: p.id,
      idempotencyKey: req.body?.force ? null : idempotencyKey,
      payload: {
        projectId: p.id,
        feedback,
        risk: req.body?.risk || session?.risk || null,
        intent: req.body?.intent || session?.intent || null,
        checkpointStep: req.body?.checkpointStep || session?.checkpointStep || null,
        completedSteps: Array.isArray(session?.completedSteps) ? session.completedSteps : undefined,
        resume: true,
        idempotencyKey: req.body?.force ? undefined : idempotencyKey,
      },
    });
    if (!job?.deduplicated) setImmediate(() => jobs.kick(job));
    res.status(202).json({
      jobId: job.id,
      deduplicated: Boolean(job?.deduplicated),
      message: job?.deduplicated ? 'Improve resume already queued for this saved session.' : 'Improve resumed from the saved request.',
    });
  });

  r.get('/api/projects/:id/upgrade', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    res.json({
      baseline: await projects.readMetadata(p, 'upgrade-baseline.json', null),
      knowledge: await projects.readMetadata(p, 'upgrade-knowledge.json', null),
      plan: await projects.readMetadata(p, 'upgrade-plan.json', null),
      history: await projects.readMetadata(p, 'upgrade-history.json', []),
      repairs: await projects.readMetadata(p, 'upgrade-repair-history.json', []),
      session: await projects.readMetadata(p, 'upgrade-session.json', null),
      ruleExecution: await projects.readMetadata(p, 'upgrade-rule-execution.json', null),
      diagnosis: await projects.readMetadata(p, 'project-diagnosis.json', null),
      advisor: await projects.readMetadata(p, 'builder-advisor.json', null),
    });
  });

  r.post('/api/projects/:id/chat', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const selectedElement = parseSelectedElement(req.body?.selectedElement);
    const rawMessage = String(req.body?.message || '').trim();
    const message = rawMessage || (selectedElement ? `Improve this selected UI element: ${selectedElement.friendlyLabel || selectedElement.selector || selectedElement.tag}` : '');
    if (!message) return res.status(400).json({ error: 'Write a message first.' });
    const planOnly = parseBoolFlag(req.body?.planOnly);
    const approvedPlan = parseBoolFlag(req.body?.approvedPlan);
    const autoRun = parseBoolFlag(req.body?.autoRun);
    const approvedPlanText = String(req.body?.approvedPlanText || '').trim().slice(0, 3000);
    const missionId = String(req.body?.missionId || '').trim().slice(0, 120);
    if (approvedPlan) {
      closeApprovedDraftMission(p.id, missionId);
    }
    const githubRepo = parseGithubRepoUrl(message);
    if (githubRepo && String(p.status || '').startsWith('UPGRADE')) {
      const job = jobs.enqueue({ type: 'upgrade_github_import', payload: { url: githubRepo.url } });
      setImmediate(() => jobs.kick(job));
      return res.status(202).json({ jobId: job.id, message: 'GitHub Upgrade Workshop started.', route: 'upgrade' });
    }
    if (String(p.status || '').startsWith('UPGRADE')) {
      const job = jobs.enqueue({ type: 'upgrade_request', projectId: p.id, payload: { projectId: p.id, request: message, planOnly, selectedElement } });
      setImmediate(() => jobs.kick(job));
      return res.status(202).json({ jobId: job.id, message: 'Upgrade diagnosis started.', route: 'upgrade', planOnly });
    }
    const uiLocale = String(req.body?.uiLocale || '').trim();
    const acceptLanguage = String(req.headers['accept-language'] || '').trim();
    const job = jobs.enqueue({
      type: 'builder_chat',
      projectId: p.id,
      payload: {
        projectId: p.id,
        message,
        uiLocale,
        acceptLanguage,
        planOnly,
        missionId: missionId || undefined,
        approvedPlan: approvedPlan || undefined,
        approvedPlanText: approvedPlanText || undefined,
        autoRun,
        selectedElement,
      },
    });
    job._files = Array.isArray(req.body?.files) ? req.body.files : [];
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: planOnly ? 'Agent is preparing a plan…' : 'Builder is working.', planOnly });
  });

  r.post('/api/projects/:id/attachments', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const files = req.body?.files || (req.body?.file ? [req.body.file] : []);
    if (!Array.isArray(files) || !files.length) return res.status(400).json({ error: 'Attach a file first.' });
    const saved = [];
    for (const file of files.slice(0, 8)) {
      if (!file?.buffer) continue;
      if (file.buffer.length > 64 * 1024 * 1024) throw new Error('Each attachment must be 64 MB or smaller.');
      saved.push(await saveAttachment(projects.projectDir(p), file));
    }
    await projects.chat(p, `📎 Attached ${saved.length} file(s).`, 'system', { attachments: saved.map((x) => ({ name: x.name, bytes: x.bytes, kind: x.kind })) });
    res.json({ ok: true, attachments: saved.map((x) => ({ name: x.name, bytes: x.bytes, kind: x.kind })) });
  });

  r.get('/api/docker/containers', async (req, res) => {
    res.json(await runner.listContainers({ all: String(req.query.all || '') === '1' }));
  });

  r.post('/api/docker/gc', async (req, res) => {
    const p = req.body?.projectId ? projects.get(req.body.projectId) : null;
    const keepImage = p ? `paf-app:${p.slug}` : null;
    const keepContainer = p ? `paf-app-${p.slug}` : null;
    const removed = await gcDocker({ keepImage, keepContainer: req.body?.keepLive ? keepContainer : null, log: app.log });
    res.json({ ok: true, removed });
  });

  r.get('/api/docker/containers/:id', async (req, res) => {
    res.json(await runner.inspectContainer(req.params.id));
  });

  r.post('/api/docker/containers/:id/analyze', async (req, res) => {
    if (!ensureFree(null, res)) return;
    const info = await runner.inspectContainer(req.params.id);
    if (info.status !== 'passed') return res.status(400).json(info);
    const image = await runner.imageInfo(info.image);
    const history = await runner.imageHistory(info.image);
    const logs = await runner.logs(info.name || req.params.id);
    const findings = [];
    if (info.mounts?.some((m) => m.type === 'bind')) findings.push({ severity: 'warning', title: 'Host bind mount', detail: 'This container can access a host path.' });
    if (info.mounts?.some((m) => m.destination === '/var/run/docker.sock')) findings.push({ severity: 'critical', title: 'Docker socket', detail: 'This container has host Docker control.' });
    if (info.state !== 'running') findings.push({ severity: 'warning', title: 'Container not running', detail: `Current state: ${info.state}` });
    if (info.health === 'unhealthy') findings.push({ severity: 'critical', title: 'Readiness failure', detail: 'Docker reports the app as unhealthy.' });
    res.json({ status: findings.some((f) => f.severity === 'critical') ? 'WARNING' : 'PASS', container: info, image, history, logs, findings });
  });

  r.post('/api/docker/containers/:id/import', async (req, res) => {
    if (!ensureFree(null, res)) return;
    const info = await runner.inspectContainer(req.params.id);
    if (info.status !== 'passed') return res.status(400).json(info);
    const analysis = { name: info.name || info.image || 'Imported Docker App', slug: String(info.name || info.image || 'imported-app').replace(/[^a-z0-9-]/gi, '-').toLowerCase(), summary: `Imported running Docker app ${info.image}`, core_features: ['Imported container'], optional_features: [], recommended_stack: { docker: true, image: info.image }, risks: [], questions: [], estimated_complexity: 'medium', source: 'docker-container' };
    const plan = { name: analysis.name, summary: analysis.summary, architecture: { style: 'imported-container', components: ['docker-image'] }, features: [], testing_strategy: ['Container health', 'Security scan'], deployment_strategy: ['SoloHost Docker image'], decisions: [] };
    const project = await projects.create({ idea: `Imported running container: ${info.name || info.image}`, name: analysis.name, analysis, plan });
    const result = await runner.exportContainer(req.params.id, projects.sourceDir(project.slug));
    if (result.status !== 'passed') return res.status(400).json(result);
    await projects.saveMetadata(project, 'container-import.json', { container: info, image: await runner.imageInfo(info.image), importedAt: new Date().toISOString() });
    projects.setStatus(project, 'READY_TO_BUILD');
    res.json({ ok: true, projectId: project.id, result });
  });

  for (const action of ['build', 'test', 'run', 'stop', 'security', 'analyze', 'sandbox', 'github', 'release']) {
    r.post(`/api/projects/:id/${action}`, (req, res) => {
      const p = projects.get(req.params.id);
      if (!p) return res.status(404).json({ error: 'Project not found' });
      if (!ensureFree(p.id, res)) return;
      const perm = classifyAction(action === 'github' ? 'push_github' : action === 'release' ? 'publish_release' : action === 'run' ? 'run_tests' : 'run_tests');
      const confirmed = req.body?.confirm === true || req.body?.approved === true;
      if (['github', 'release', 'sandbox'].includes(action) && !confirmed && perm === 'CONFIRM') {
        return res.status(202).json({ needsConfirmation: true, action, permission: perm });
      }
      const job = jobs.enqueue({ type: action, projectId: p.id, payload: { projectId: p.id, ...req.body } });
      setImmediate(() => jobs.kick(job));
      res.status(202).json({ jobId: job.id, message: 'Job started.' });
    });
  }

  r.post('/api/projects/:id/answer', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const answers = req.body?.answers;
    if (!answers || typeof answers !== 'object') return res.status(400).json({ error: 'Choose an answer first.' });
    const uiLocale = String(req.body?.uiLocale || '').slice(0, 24);
    const acceptLanguage = String(req.headers['accept-language'] || '').slice(0, 120);
    const job = jobs.enqueue({ type: 'continue_build', projectId: p.id, payload: { projectId: p.id, answers, uiLocale, acceptLanguage } });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Build resumed.' });
  });

  r.post('/api/projects/:id/resume', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const note = String(req.body?.message || '').trim().slice(0, 1200);
    const explicitKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
    const latest = typeof jobs.latestJob === 'function' ? jobs.latestJob(p.id) : null;
    const latestFull = latest?.id ? jobs.get(latest.id) : null;
    const inheritedResumeKey = (
      !explicitKey
      && !req.body?.force
      && latest?.type === 'continue_build'
      && String(latestFull?.payload?.resumeNote || '') === note
      && latestFull?.payload?.idempotencyKey
    )
      ? String(latestFull.payload.idempotencyKey)
      : '';
    const idempotencyKey = explicitKey || inheritedResumeKey || `resume:${p.id}:${latest?.id || 'init'}:${note.slice(0, 48)}`;
    if (!req.body?.force && typeof jobs.findByIdempotencyKey === 'function') {
      const existing = jobs.findByIdempotencyKey(idempotencyKey, { type: 'continue_build', projectId: p.id });
      if (existing) {
        return res.status(202).json({
          jobId: existing.id,
          resumed: true,
          deduplicated: true,
          recoveredFiles: 0,
          message: 'Build resume already queued for this saved state.',
        });
      }
    }
    if (!ensureFree(p.id, res)) return;
    const reqMeta = await projects.readMetadata(p, 'requirements.json', {}).catch(() => ({}));
    const savedAnswers = (reqMeta && typeof reqMeta.answers === 'object' && reqMeta.answers) ? reqMeta.answers : {};
    const draftRecovery = await recoverDraftFilesIfEmpty(
      projects.sourceDir(p.slug),
      path.join(projects.projectDir(p), 'metadata', 'drafts'),
    ).catch(() => ({ recovered: false, count: 0 }));
    const uiLocale = String(req.body?.uiLocale || '').slice(0, 24);
    const acceptLanguage = String(req.headers['accept-language'] || '').slice(0, 120);
    const job = jobs.enqueue({
      type: 'continue_build',
      projectId: p.id,
      idempotencyKey: req.body?.force ? null : idempotencyKey,
      payload: {
        projectId: p.id,
        answers: savedAnswers,
        resumeNote: note || undefined,
        resumedFromDraft: draftRecovery.recovered,
        uiLocale,
        acceptLanguage,
        idempotencyKey: req.body?.force ? undefined : idempotencyKey,
      },
    });
    if (!job?.deduplicated) setImmediate(() => jobs.kick(job));
    res.status(202).json({
      jobId: job.id,
      resumed: true,
      deduplicated: Boolean(job?.deduplicated),
      recoveredFiles: draftRecovery.count || 0,
      message: job?.deduplicated
        ? 'Build resume already queued for this saved state.'
        : (draftRecovery.recovered
          ? `Recovered ${draftRecovery.count} draft file(s) and resumed the build.`
          : 'Build resumed from saved project context.'),
    });
  });

  r.get('/api/projects/:id/drafts', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const draftsRoot = path.join(projects.projectDir(p), 'metadata', 'drafts');
    try {
      const entries = await fs.readdir(draftsRoot, { withFileTypes: true });
      const drafts = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const token = entry.name;
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(token)) continue;
        const dir = path.join(draftsRoot, token);
        const stat = await fs.stat(dir).catch(() => null);
        const files = [];
        const walk = async (cur, rel = '') => {
          const list = await fs.readdir(cur, { withFileTypes: true }).catch(() => []);
          for (const it of list) {
            if (it.isSymbolicLink()) continue;
            const nextRel = rel ? `${rel}/${it.name}` : it.name;
            if (it.isDirectory()) await walk(path.join(cur, it.name), nextRel);
            else if (it.isFile()) files.push(nextRel);
            if (files.length >= 200) return;
          }
        };
        await walk(dir);
        drafts.push({
          token,
          fileCount: files.length,
          files: files.slice(0, 20),
          updatedAt: stat?.mtime?.toISOString() || null,
        });
      }
      drafts.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      res.json({ ok: true, drafts });
    } catch {
      res.json({ ok: true, drafts: [] });
    }
  });

  r.delete('/api/projects/:id/drafts/:token', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const token = String(req.params.token || '');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(token)) return res.status(400).json({ error: 'Invalid draft token.' });
    const draftsRoot = path.resolve(projects.projectDir(p), 'metadata', 'drafts');
    const target = path.resolve(draftsRoot, token);
    if (!target.startsWith(`${draftsRoot}${path.sep}`)) return res.status(400).json({ error: 'Invalid draft path.' });
    await fs.rm(target, { recursive: true, force: true });
    res.json({ ok: true, discarded: token });
  });

  r.post('/api/projects/:id/bug-plan', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const feedback = String(req.body?.feedback || req.body?.message || req.body?.goal || '').trim();
    if (!feedback) return res.status(400).json({ error: 'Describe the bug or issue first.' });
    const language = req.body?.language || resolveEffectiveLanguage({
      message: feedback,
      selectedLocale: req.body?.uiLocale || '',
      acceptLanguage: String(req.headers['accept-language'] || ''),
    });
    const runtime = await projects.readMetadata(p, 'runtime.json', null);
    const acceptancePlan = await projects.readMetadata(p, 'acceptance-plan.json', null);
    const plan = await createBugFixPlan({
      project: p,
      feedback,
      language,
      runtime,
      acceptancePlan,
      ai,
      useAi: req.body?.useAi === true,
    });
    await projects.saveMetadata(p, 'orchestrator-plan.json', plan).catch(() => {});
    res.json({ ok: true, plan });
  });

  r.post('/api/projects/:id/improve', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const feedback = String(req.body?.feedback || '').trim();
    if (!feedback) return res.status(400).json({ error: 'Tell AI what to improve.' });
    const uiLocale = String(req.body?.uiLocale || '').trim();
    const acceptLanguage = String(req.headers['accept-language'] || '').trim();
    const job = jobs.enqueue({ type: 'improve', projectId: p.id, payload: { projectId: p.id, feedback, uiLocale, acceptLanguage } });
    job._files = Array.isArray(req.body?.files) ? req.body.files : [];
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'AI improvement started.', attachments: job._files.length });
  });

  r.post('/api/projects/:id/ask', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const uiLocale = String(req.body?.uiLocale || '').trim();
    const acceptLanguage = String(req.headers['accept-language'] || '').trim();
    const job = jobs.enqueue({
      type: 'ask',
      projectId: p.id,
      payload: { projectId: p.id, question: req.body?.question, uiLocale, acceptLanguage },
    });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Job started.' });
  });

  r.post('/api/projects/:id/fix', (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const job = jobs.enqueue({
      type: 'apply_patch',
      projectId: p.id,
      payload: { projectId: p.id, files: req.body?.files || [] },
    });
    setImmediate(() => jobs.kick(job));
    res.status(202).json({ jobId: job.id, message: 'Job started.' });
  });

  r.get('/api/projects/:id/file', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const rel = String(req.query.path || '');
    const files = await listFiles(projects.sourceDir(p.slug));
    if (!files.includes(rel)) return res.status(404).json({ error: 'File not found' });
    const text = await fs.readFile(path.join(projects.sourceDir(p.slug), rel), 'utf8').catch(() => '');
    res.json({ path: rel, content: text });
  });

  r.get('/api/projects/:id/export', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const files = await listFiles(projects.sourceDir(p.slug));
    const bundle = [];
    for (const rel of files) {
      const content = await fs.readFile(path.join(projects.sourceDir(p.slug), rel), 'utf8').catch(() => null);
      if (content != null) bundle.push({ path: rel, content });
    }
    const projectMemory = await projects.readMetadata(p, 'project-memory.json', null).catch(() => null);
    res.json({ name: p.slug, files: bundle, ...(projectMemory ? { projectMemory } : {}) });
  });

  r.get('/api/projects/:id/download', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    let kind = String(req.query.kind || 'project');
    if (!['project', 'solohost'].includes(kind)) kind = 'project';
    const sourceDir = projects.sourceDir(p.slug);
    if (kind === 'solohost') {
      try { await fs.access(path.join(sourceDir, 'solohost', 'docker-compose.yml')); }
      catch { kind = 'project'; }
    }
    const artifact = await createProjectZip({ sourceDir, outputDir: path.join(projects.projectDir(p), 'artifacts'), slug: p.slug, kind, cfg });
    const data = await fs.readFile(artifact.path);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${artifact.filename}"`,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });

  async function resolveFallbackScript(preferredNames = []) {
    const roots = [
      path.resolve(process.cwd(), 'fallback'),
      path.resolve(process.cwd(), 'app', 'fallback'),
      path.resolve('/app/fallback'),
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fallback'),
    ];
    for (const root of roots) {
      for (const name of preferredNames) {
        const candidate = path.join(root, name);
        try { await fs.access(candidate); return { path: candidate, filename: name }; } catch {}
      }
    }
    return null;
  }

  async function sendFallbackScript(res, names, missing) {
    const hit = await resolveFallbackScript(names);
    if (!hit) return res.status(404).json({ error: missing });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${hit.filename}"`);
    createReadStream(hit.path).pipe(res);
  }

  r.get('/api/projects/:id/github-fallback', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    await sendFallbackScript(res, ['GitHub-ZIP-Image-Publisher-v5.0.ps1'], 'GitHub fallback script is not installed.');
  });

  r.get('/api/scripts/github-publisher', async (_req, res) => {
    await sendFallbackScript(res, ['GitHub-ZIP-Image-Publisher-v5.0.ps1'], 'GitHub fallback script is not installed.');
  });

  r.get('/api/scripts/run-docker-app', async (_req, res) => {
    await sendFallbackScript(res, ['run-docker-app.ps1'], 'Run-from-ZIP script is not installed.');
  });

  r.get('/api/projects/:id/image', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const runtime = await projects.readMetadata(p, 'runtime.json', {});
    if (runtime.imageFile?.status !== 'passed' || !runtime.imageFile?.path) return res.status(404).json({ error: 'No tested image file is available yet. Run the app first.' });
    res.setHeader('Content-Type', 'application/x-tar');
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(runtime.imageFile.path)}"`);
    createReadStream(runtime.imageFile.path).pipe(res);
  });

  // ---- Versions (clean copies saved before every plan; restore / delete only by explicit user action) ----
  r.get('/api/projects/:id/versions', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    res.json({ ok: true, versions: await snapshots.listVersions(p) });
  });

  r.get('/api/projects/:id/versions/:vid', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const v = await snapshots.getVersion(p, req.params.vid);
    if (!v) return res.status(404).json({ error: 'Version not found' });
    res.json({ ok: true, version: v });
  });

  r.post('/api/projects/:id/versions', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const v = await snapshots.createVersion(p, { trigger: 'manual', label: req.body?.label || '', prompt: req.body?.note || '' });
    res.json({ ok: true, version: { ...v, path: undefined } });
  });

  

  // Project vault backups (verified restore)
  r.get('/api/projects/:id/backups', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const { listProjectBackups } = await import('../projects/protection.js');
    res.json({ ok: true, backups: await listProjectBackups(cfg, p.slug) });
  });
  r.post('/api/projects/:id/backups', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    try {
      const { backupProject } = await import('../projects/protection.js');
      const result = await backupProject(cfg, p, { reason: req.body?.reason || 'manual' });
      res.json(result);
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e.message || e) });
    }
  });
  r.post('/api/projects/:id/backups/:backupId/restore', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    try {
      const { restoreProject } = await import('../projects/protection.js');
      const locked = await restoreProjectUnderLock(p.id, async () => {
        const result = await restoreProject(cfg, p.slug, req.params.backupId, { safetyBackup: true });
        if (result.ok || result.verified) {
          await markProjectMissionsRolledBack(p.id, {
            id: req.params.backupId,
            reason: 'project-vault-backup-restore',
          });
          projects.setStatus(p, 'ROLLED_BACK');
        }
        return result;
      });
      if (!locked.ok) {
        return res.status(409).json({
          error: 'Restore is waiting for active project work to stop. No files were restored; retry after the current step stops.',
          activeJobIds: locked.activeJobIds,
        });
      }
      res.status(locked.value.ok ? 200 : 400).json(locked.value);
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e.message || e) });
    }
  });

  r.post('/api/projects/:id/versions/:vid/restore', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (!ensureFree(p.id, res)) return;
    const v = await snapshots.getVersion(p, req.params.vid);
    if (!v) return res.status(404).json({ error: 'Version not found' });
    const result = await restoreProjectUnderLock(p.id, async () => {
      // Save the current app first so a restore can itself be undone; nothing is ever lost.
      await snapshots.createVersion(p, { trigger: 'restore', label: `v${v.number}` });
      const restored = await snapshots.restore(p, v.id);
      await markProjectMissionsRolledBack(p.id, restored);
      projects.setStatus(p, 'ROLLED_BACK');
      return { restored: v.number };
    });
    if (!result.ok) {
      return res.status(409).json({
        error: 'Rollback is waiting for active project work to stop. No files were restored; retry after the current step stops.',
        activeJobIds: result.activeJobIds,
      });
    }
    res.json({ ok: true, ...result.value });
  });

  r.post('/api/projects/:id/versions/:vid/delete', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Deleting a version requires confirm:true (explicit user action).' });
    try { res.json(await snapshots.deleteVersion(p, req.params.vid)); }
    catch (err) { res.status(404).json({ error: String(err.message || err) }); }
  });

  r.post('/api/projects/:id/rollback', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const snapId = req.body?.snapshotId;
    const list = snapshots.list(p.id);
    const target = snapId ? list.find((s) => s.id === snapId) : list[0];
    if (!target) return res.status(400).json({ error: 'No snapshot available yet.' });
    const result = await restoreProjectUnderLock(p.id, async () => {
      const restored = await snapshots.restore(p, target.id);
      await markProjectMissionsRolledBack(p.id, restored);
      projects.setStatus(p, 'ROLLED_BACK');
      return { snapshot: target };
    });
    if (!result.ok) {
      return res.status(409).json({
        error: 'Rollback is waiting for active project work to stop. No files were restored; retry after the current step stops.',
        activeJobIds: result.activeJobIds,
      });
    }
    res.json({ ok: true, ...result.value });
  });

  r.post('/api/projects/:id/delete', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    if (req.body?.confirm !== true) {
      return res.json({ needsConfirmation: true, action: 'delete_project' });
    }
    await projects.archive(p);
    res.json({ ok: true });
  });

  // Reconcile a stale client-side job id after refresh/reconnect. The UI can
  // safely ask for the project's current owner without creating a new action.
  r.get('/api/jobs/current', (req, res) => {
    const projectId = String(req.query.projectId || '').trim() || null;
    const current = (typeof jobs.runningJob === 'function'
      ? jobs.runningJob(projectId, { includeWaitingRetry: true })
      : jobs.runningJob(projectId)) || jobs.latestJob(projectId);
    const rm = current?.retry_meta && typeof current.retry_meta === 'object' ? current.retry_meta : null;
    res.json({
      active: Boolean(current && ['queued', 'running', 'cancelling', 'WAITING_RETRY'].includes(current.status)),
      waitingRetry: current?.status === 'WAITING_RETRY',
      recovered: Boolean(current),
      jobId: current?.id || null,
      projectId: current?.project_id || projectId,
      type: current?.type || null,
      stage: current?.stage || null,
      status: current?.status || null,
      retryAt: current?.retry_at || null,
      retryCount: Number(current?.retry_count || 0),
      maxRetries: Number(current?.max_retries || 3),
      retryReason: current?.retry_reason || null,
      recoveryState: rm?.recoveryState || (current?.status === 'WAITING_RETRY' ? 'RETRY_SCHEDULED' : null),
      errorCategory: rm?.errorCategory || rm?.lastErrorClass || null,
      provider: rm?.provider || null,
      model: rm?.model || null,
      savedFiles: Array.isArray(rm?.fileWrites) ? rm.fileWrites.slice(0, 20) : [],
      checkpointId: rm?.checkpointId || null,
      scheduleLadderMs: Array.isArray(rm?.scheduleLadderMs) ? rm.scheduleLadderMs : [60_000, 180_000, 600_000],
    });
  });

  r.get('/api/jobs/:id', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const out = sanitizeJob(job);
    let orchestratorPlan = job.result?.orchestratorPlan || null;
    if (!orchestratorPlan && job.project_id) {
      const p = projects.get(job.project_id);
      if (p) {
        const stored = await projects.readMetadata(p, 'orchestrator-plan.json', null).catch(() => null);
        if (stored && stored.jobId === job.id) orchestratorPlan = stored;
      }
    }
    if (orchestratorPlan) {
      if (!orchestratorPlan.currentAction) {
        orchestratorPlan.currentAction = inferCurrentAction({
          plan: orchestratorPlan,
          events: job.events,
          stage: job.stage,
          status: job.status,
          startedAt: Date.parse(job.created_at || '') || Date.now(),
        });
      }
      out.orchestratorPlan = orchestratorPlan;
    }
    out.currentAction = inferCurrentAction({
      plan: orchestratorPlan,
      events: job.events,
      stage: job.stage,
      status: job.status,
      startedAt: Date.parse(job.created_at || '') || Date.now(),
    });
    try {
      const pForJob = job.project_id ? projects.get(job.project_id) : null;
      const savedCheck = pForJob ? await projects.readMetadata(pForJob, 'product-check.json', null).catch(() => null) : null;
      const userLangMeta = pForJob ? await projects.readMetadata(pForJob, 'user-language.json', null).catch(() => null) : null;
      const lang = String(req.query.lang || userLangMeta?.language || userLangMeta?.lang || cfg?.defaultLanguage || 'vi');
      const hubEff = ai?.hub?.stickyInfo?.()?.efficiency || {};
      const resMeta = job.result && typeof job.result === 'object' ? job.result : {};
      const aiMetrics = {
        aiCalls: Number(resMeta.aiCalls ?? resMeta.agentLoop?.aiCalls ?? 0),
        tokens: Number(resMeta.tokensUsed ?? resMeta.agentLoop?.tokensUsed ?? 0),
        provider: resMeta.provider || ai?.hub?._lastRouteSelection?.provider || null,
        model: resMeta.model || ai?.hub?._lastRouteSelection?.model || null,
        stickyHits: Number(hubEff.stickyHits || 0),
        readCacheHits: Number(resMeta.readCacheHits ?? resMeta.agentLoop?.readCacheHits ?? 0),
        readCacheSavedBytes: Number(resMeta.readCacheSavedBytes ?? resMeta.agentLoop?.readCacheSavedBytes ?? 0),
        durationMs: Math.max(0, (Date.parse(job.updated_at || '') || Date.now()) - (Date.parse(job.created_at || '') || Date.now())),
      };
      const previewReady = typeof resMeta.previewReady === 'boolean'
        ? resMeta.previewReady
        : (typeof resMeta.previewUrl === 'string' && resMeta.previewUrl.length > 0 ? true : null);
      out.plainProgress = buildPlainProgress({
        stage: job.stage || '',
        status: job.status || '',
        plan: orchestratorPlan,
        events: job.events || [],
        previewReady,
        productCheck: savedCheck,
        aiMetrics,
        error: job.error || '',
        lang,
      });
      const latestEventFault = [...(job.events || [])].reverse().find((ev) => ev?.fault)?.fault || null;
      const activeFault = latestEventFault || resMeta?.fault || job.retry_meta?.fault || null;
      if (activeFault || ['failed', 'paused', 'WAITING_RETRY'].includes(job.status)) {
        out.faultSummary = buildFaultSummary({ fault: activeFault, job, lang });
      }
    } catch { /* non-fatal enrichment */ }
    res.json(out);
  });

  // Lets the UI stop waiting on a running job (send-button-turned-stop-button).
  // The underlying work may finish in the background, but the chat/composer is freed
  // immediately so the user isn't stuck if a step is taking too long.
  r.post('/api/jobs/:id/retry-now', (req, res) => {
    const existing = jobs.get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Job not found' });
    if (['queued', 'running', 'cancelling'].includes(existing.status)) {
      return res.json({ ...sanitizeJob(existing), alreadyRunning: true });
    }
    if (!['WAITING_RETRY', 'paused'].includes(existing.status)) {
      return res.status(409).json({ error: `Job cannot retry from status "${existing.status}".`, job: sanitizeJob(existing) });
    }
    const job = jobs.retryNow(req.params.id, { manual: true });
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.status(202).json(sanitizeJob(job));
  });

  r.post('/api/jobs/:id/resume', (req, res) => {
    const existing = jobs.get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Job not found' });
    if (['queued', 'running', 'cancelling'].includes(existing.status)) {
      return res.json({ ...sanitizeJob(existing), resumed: true, alreadyRunning: true });
    }
    if (!['paused', 'WAITING_RETRY'].includes(existing.status)) {
      return res.status(409).json({ error: `Job cannot resume from status "${existing.status}".`, job: sanitizeJob(existing) });
    }
    const job = jobs.retryNow(req.params.id, { manual: true });
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.status(202).json({ ...sanitizeJob(job), resumed: true });
  });

  r.post('/api/jobs/:id/pause', (req, res) => {
    const existing = jobs.get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Job not found' });
    const reason = String(req.body?.reason || 'Paused by user. Saved progress is preserved.').slice(0, 400);
    const job = jobs.pauseRetry(req.params.id, reason);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(sanitizeJob(job));
  });

  r.post('/api/jobs/:id/cancel', (req, res) => {
    const job = jobs.requestCancel(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(sanitizeJob(job));
  });

  r.get('/api/jobs', (req, res) => {
    res.json(jobs.list({ projectId: req.query.projectId }));
  });

  r.get('/api/projects/:id/intelligence', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const force = req.query.force === '1' || req.query.force === 'true';
    const q = String(req.query.q || '').slice(0, 400);
    const intel = await prepareProjectIntelligence({
      project: p,
      projects,
      panelMemory: panel?.memory || null,
      query: q,
      forceRefresh: force,
    });
    res.json({
      ok: true,
      projectId: p.id,
      functionalMap: intel?.functionalMap || null,
      safetyPlan: intel?.safetyPlan || null,
      taskState: intel?.taskState || null,
      metrics: intel?.metrics || null,
    });
  });

  r.get('/api/projects/:id/logs', async (req, res) => {
    if (String(req.query.type || '') === 'preview') {
      const p = projects.get(req.params.id);
      if (!p) return res.status(404).json({ error: 'Project not found' });
      const { readPreviewEvidence, filterPreviewLogs } = await import('../runtime/preview-evidence.js');
      const pathMod = await import('node:path');
      const metaDir = pathMod.join(projects.projectDir(p), 'metadata');
      const ev = await readPreviewEvidence(metaDir);
      return res.json(filterPreviewLogs(ev, {
        tail: Number(req.query.tail) || 80,
        level: req.query.level ? String(req.query.level) : null,
        since: req.query.since ? String(req.query.since) : null,
      }));
    }
    res.json(jobs.list({ projectId: req.params.id, limit: 50 }));
  });

  r.get('/api/projects/:id/preview-evidence', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const { readPreviewEvidence, filterPreviewLogs } = await import('../runtime/preview-evidence.js');
    const pathMod = await import('node:path');
    const metaDir = pathMod.join(projects.projectDir(p), 'metadata');
    const ev = await readPreviewEvidence(metaDir);
    res.json({
      projectId: p.id,
      ...filterPreviewLogs(ev, {
        tail: Number(req.query.tail) || 80,
        level: req.query.level ? String(req.query.level) : null,
        since: req.query.since ? String(req.query.since) : null,
      }),
    });
  });

  r.get('/api/projects/:id/browser-checks', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const { readBrowserChecks } = await import('../runtime/preview-evidence.js');
    const pathMod = await import('node:path');
    const metaDir = pathMod.join(projects.projectDir(p), 'metadata');
    res.json({
      projectId: p.id,
      ...(await readBrowserChecks({ metadataDir: metaDir, last: Number(req.query.last) || 5 })),
    });
  });

  // Deterministic Zero-AI Product-Using Agent check (read latest + static audit)
  r.get('/api/projects/:id/product-check', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const sourceDir = projects.sourceDir(p.slug);
    const saved = await projects.readMetadata(p, 'product-check.json', null).catch(() => null);
    const staticZeroAi = auditZeroAiRuntimeSource(sourceDir);
    res.json({
      projectId: p.id,
      latest: saved,
      staticZeroAi,
      aiCallsUsed: 0,
    });
  });

  r.post('/api/projects/:id/product-check', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const sourceDir = projects.sourceDir(p.slug);
    const manifestObj = p.manifest && typeof p.manifest === 'object' ? p.manifest : null;
    const runtimeMeta = await projects.readMetadata(p, 'runtime.json', null).catch(() => null);
    const candidateUrl = String(
      req.body?.url
      || runtimeMeta?.url
      || runtimeMeta?.previewUrl
      || (runtimeMeta?.port ? `http://127.0.0.1:${Number(runtimeMeta.port)}/` : '')
      || manifestObj?.previewUrl
      || (manifestObj?.previewPort ? `http://127.0.0.1:${Number(manifestObj.previewPort)}/` : '')
      || '',
    ).trim();
    if (!candidateUrl) {
      const staticZeroAi = auditZeroAiRuntimeSource(sourceDir);
      const result = {
        ok: null,
        verdict: 'NOT_TESTED',
        reason: 'No running local preview URL for this project.',
        aiCallsUsed: 0,
        persistenceVerified: false,
        zeroAiRuntimeCost: staticZeroAi.zeroAiRuntimeCost,
        staticAiAudit: staticZeroAi,
        checkedAt: new Date().toISOString(),
      };
      return res.json({ projectId: p.id, ...result });
    }
    if (!isSafeLocalTarget(candidateUrl)) {
      return res.status(400).json({ error: 'Target URL must be a safe local preview address (localhost / 127.0.0.1).' });
    }
    const metaDir = path.join(projects.projectDir(p), 'metadata', 'product-check-evidence');
    const report = await runProductUserAgent({
      url: candidateUrl,
      sourceDir,
      exerciseCrud: req.body?.exerciseCrud !== false,
      exerciseNavigation: req.body?.exerciseNavigation !== false,
      checkResponsive: req.body?.checkResponsive !== false,
      captureScreenshots: Boolean(req.body?.captureScreenshots),
      evidenceDir: req.body?.captureScreenshots ? metaDir : null,
      timeoutMs: Math.min(40_000, Math.max(8_000, Number(req.body?.timeoutMs || 25_000))),
    });
    const record = { ...report, checkedAt: new Date().toISOString() };
    await projects.saveMetadata(p, 'product-check.json', record).catch(() => {});
    res.json({ projectId: p.id, ...record });
  });

  r.post('/api/security/scan/:id', async (req, res) => {
    const p = projects.get(req.params.id);
    if (!p) return res.status(404).json({ error: 'Project not found' });
    res.json(await scanProject(projects.sourceDir(p.slug)));
  });

  r.get('/api/docker', (_req, res) => {
    const status = runner.status();
    res.json({
      ...status,
      warning: powerWarning(),
      safeByDefault: true,
      socketMountedByDefault: false,
    });
  });

  // ---- Engineering Toolkit (flag: off|shadow|on, default shadow) ----
  try {
    const toolkit = app.engineering || createEngineeringToolkit({ cfg, log });
    if (toolkit?.enabled) {
      r.get('/api/engineering/health', async (_req, res) => {
        res.json({ ok: true, ...(await toolkit.health()) });
      });
      r.get('/api/engineering/tools', async (_req, res) => {
        res.json({ ok: true, mode: toolkit.mode, tools: toolkit.registry.list() });
      });
      r.get('/api/engineering/discover', async (req, res) => {
        let sourceDir = null;
        const projectId = req.query?.projectId;
        if (projectId) {
          const p = projects.get(projectId);
          if (p) sourceDir = projects.sourceDir(p.slug);
        }
        const available = await toolkit.registry.discover({ sourceDir });
        res.json({ ok: true, mode: toolkit.mode, tools: available });
      });
      r.get('/api/engineering/context/:id', async (req, res) => {
        const p = projects.get(req.params.id);
        if (!p) return res.status(404).json({ ok: false, error: 'Project not found' });
        const ctx = await toolkit.loadContext(projects, p);
        res.json({ ok: true, mode: toolkit.mode, context: ctx });
      });
      r.post('/api/engineering/fingerprint/:id', async (req, res) => {
        const p = projects.get(req.params.id);
        if (!p) return res.status(404).json({ ok: false, error: 'Project not found' });
        const result = await toolkit.fingerprint(projects.sourceDir(p.slug));
        if (toolkit.mode !== 'off') {
          await toolkit.saveContext(projects, p, {
            architecture: result.data || null,
            currentStage: 'intel',
          }).catch(() => {});
        }
        res.json({ ok: true, mode: toolkit.mode, result });
      });

      r.post('/api/engineering/settings', async (req, res) => {
        const body = req.body || {};
        const prevEng = db.setting('engineeringSettings', {}) || {};
        const rawMode = body.mode !== undefined ? body.mode : body.engineeringMode;
        const modeLower = String(rawMode || '').toLowerCase().trim();
        const nextMode = rawMode !== undefined
          ? (['auto', 'on', 'off', 'shadow'].includes(modeLower) ? modeLower : (prevEng.mode || 'auto'))
          : (prevEng.mode || 'auto');
        const nextFeats = normalizeEngineeringFeatures({ ...(prevEng.features || {}), ...(body.features || body.engineeringFeatures || {}) });
        const nextEng = { mode: nextMode, features: nextFeats, updatedAt: new Date().toISOString() };
        db.setSetting('engineeringSettings', nextEng);
        setRuntimeEngineeringSettings(nextEng);
        toolkit.refresh?.();
        res.json({ ...(await toolkit.health()) });
      });

      // v1.10.0+: the source directory is ALWAYS resolved server-side from a known project id; any client
      // "sourceDir"/path in the body is ignored. Runtime/browser validation (boots the app from a temp copy)
      // is allowed only with flag=on and while no project job is running.
      r.post('/api/engineering/validate/:id', async (req, res) => {
        try {
          const p = projects.get(req.params.id);
          if (!p) return res.status(404).json({ ok: false, error: 'Project not found' });
          const sourceDir = projects.sourceDir(p.slug);
          const wantRuntime = toolkit.active && toolkit.features?.runtimeValidation !== false && Boolean(req.body?.runtime);
          if (wantRuntime && jobs.isBusy(p.id)) return res.status(409).json({ ok: false, error: 'A job is running for this project; try again when it finishes.' });
          const browser = wantRuntime && toolkit.features?.browserQa !== false && req.body?.browser !== false && Boolean(await toolkit.detectChromium?.().catch(() => null));
          const plan = await projects.readMetadata(p, 'architecture.json', {}).catch(() => ({}));
          const saveMetrics = path.join(projects.projectDir(p), 'metadata', 'engineering-metrics.json');
          const report = await toolkit.validate(sourceDir, {
            stopOnFail: false,
            runtime: wantRuntime,
            browser,
            tests: wantRuntime && Boolean(req.body?.tests),
            acceptanceChecks: plan?.acceptance_checks || [],
            saveMetrics,
          });
          await projects.saveMetadata(p, 'validation-report.json', { label: 'api', ...report }).catch(() => {});
          const prevHist = await projects.readMetadata(p, 'validation-history.json', []).catch(() => []);
          const nextHist = [...(Array.isArray(prevHist) ? prevHist : []), {
            label: 'api',
            at: new Date().toISOString(),
            status: report.status,
            score: report.score,
            summaryEn: report.summaryEn,
            summaryVi: report.summaryVi,
            steps: (report.steps || []).filter((s) => s.id !== 'report').map((s) => ({ id: s.id, status: s.status })),
            acceptanceCriteria: report.acceptanceCriteria || null,
            metrics: report.metrics || null,
          }].slice(-20);
          await projects.saveMetadata(p, 'validation-history.json', nextHist).catch(() => {});
          await toolkit.saveContext(projects, p, {
            validation: { status: report.status, summary: report.summaryEn, score: report.score },
            acceptanceCriteria: report.acceptanceCriteria || null,
            currentStage: 'validation',
          }).catch(() => {});
          res.json({ ok: true, mode: toolkit.mode, report: toolkit.redactDeep ? toolkit.redactDeep(report) : report });
        } catch (err) {
          res.status(err?.code === 'SHADOW_MUTATION' ? 500 : 400).json({ ok: false, code: err?.code || 'VALIDATION_ERROR', error: String(err?.message || err).slice(0, 400) });
        }
      });
      r.get('/api/engineering/report/:id', async (req, res) => {
        const p = projects.get(req.params.id);
        if (!p) return res.status(404).json({ ok: false, error: 'Project not found' });
        const report = await projects.readMetadata(p, 'validation-report.json', null);
        const history = await projects.readMetadata(p, 'validation-history.json', []);
        const metrics = await projects.readMetadata(p, 'engineering-metrics.json', null);
        const ctx = await toolkit.loadContext(projects, p).catch(() => null);
        res.json({
          ok: true,
          mode: toolkit.mode,
          report,
          history: Array.isArray(history) ? history : [],
          metrics,
          acceptanceCriteria: ctx?.acceptanceCriteria || report?.acceptanceCriteria || null,
        });
      });
      r.post('/api/engineering/shadow/:id', async (req, res) => {
        const p = projects.get(req.params.id);
        if (!p) return res.status(404).json({ ok: false, error: 'Project not found' });
        const taskType = ['create', 'improve', 'repair', 'upgrade', 'import'].includes(req.body?.taskType) ? req.body.taskType : 'improve';
        try {
          const out = await toolkit.runShadow(toolkit, {
            sourceDir: projects.sourceDir(p.slug),
            taskType,
            projects,
            project: p,
          });
          res.json({ ok: true, mode: toolkit.mode, result: out });
        } catch (err) {
          res.status(500).json({ ok: false, code: err?.code || 'SHADOW_ERROR', error: String(err?.message || err).slice(0, 400) });
        }
      });

      r.get('/api/engineering/checkpoints/:id', async (req, res) => {
        const p = projects.get(req.params.id);
        if (!p) return res.status(404).json({ ok: false, error: 'Project not found' });
        const rows = snapshots.list(p.id) || [];
        res.json({
          ok: true,
          mode: toolkit.mode,
          checkpoints: rows.slice(0, 20).map((r) => ({
            id: r.id, reason: r.reason, createdAt: r.created_at || r.createdAt, path: r.path,
          })),
        });
      });


    }
  } catch (err) {
    // Toolkit must never break core routes
  }

}

function brief(p) {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    idea: p.idea,
    status: p.status,
    version: p.version,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    stack: p.stack,
  };
}

function sanitizeJob(job) {
  const rm = job.retry_meta && typeof job.retry_meta === 'object' ? job.retry_meta : null;
  return {
    id: job.id,
    projectId: job.project_id,
    type: job.type,
    status: job.status,
    stage: job.stage,
    result: job.result,
    error: job.error,
    retryAt: job.retry_at || null,
    retryCount: Number(job.retry_count || 0),
    maxRetries: Number(job.max_retries || 3),
    retryReason: job.retry_reason || null,
    retryMeta: rm ? {
      code: rm.code || null,
      delayMs: rm.delayMs || null,
      freeOnly: Boolean(rm.freeOnly),
      checkpointStep: rm.checkpointStep || null,
      checkpointId: rm.checkpointId || null,
      recoveryState: rm.recoveryState || null,
      errorCategory: rm.errorCategory || rm.lastErrorClass || null,
      lastErrorClass: rm.lastErrorClass || null,
      strategy: rm.strategy || null,
      scheduleLadderMs: Array.isArray(rm.scheduleLadderMs) ? rm.scheduleLadderMs : [60_000, 180_000, 600_000],
      provider: rm.provider || null,
      model: rm.model || null,
      savedFiles: Array.isArray(rm.fileWrites) ? rm.fileWrites.slice(0, 30) : [],
      fileWrites: Array.isArray(rm.fileWrites) ? rm.fileWrites.slice(0, 30) : [],
      completedToolCalls: Array.isArray(rm.completedToolCalls) ? rm.completedToolCalls.slice(-20) : [],
      pendingToolCalls: Array.isArray(rm.pendingToolCalls) ? rm.pendingToolCalls.slice(-20) : [],
      tokenUsage: rm.tokenUsage || null,
      firstFailedAt: rm.firstFailedAt || null,
      lastAttemptAt: rm.lastAttemptAt || null,
    } : null,
    events: job.events,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

function friendly(err) {
  return String(err.message || err);
}

function friendlyDiscover(err) {
  const m = String(err.message || err);
  if (/not configured/i.test(m)) return 'Paste a Gemini API key first.';
  if (/HTTP 400|HTTP 403|HTTP 401/.test(m)) return 'This Gemini key was rejected. Create a new key in Google AI Studio.';
  if (/HTTP 404/.test(m)) return 'Gemini could not list models for this key.';
  if (/fetch|network|ENOTFOUND|ECONN/.test(m)) return 'No network path to Google from this SoloHost.';
  return m.slice(0, 180);
}

function summarizeJob(job) {
  const events = job.events || [];
  const done = events.filter((e) => e.status === 'done' || e.status === 'running').map((e) => e.stage).filter(Boolean);
  const last = events[events.length - 1];
  const lines = [];
  if (job.status === 'running' || job.status === 'queued') lines.push(`Running: ${job.stage || job.type}`);
  else if (job.status === 'failed') lines.push(`Stopped: ${job.type} did not finish.`);
  else lines.push(`Stopped: ${job.type} finished.`);
  if (done.length) lines.push(`Done: ${[...new Set(done)].join(' → ')}`);
  if (job.error) lines.push(`Why not: ${job.error}`);
  else if (last?.message) lines.push(`Result: ${last.message}`);
  return lines.join(' ');
}
