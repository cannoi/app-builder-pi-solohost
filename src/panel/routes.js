/**
 * Panel & Mission HTTP API Routes (`/api/panel/*`).
 * Honors `PANEL_MISSIONS=off` kill switch cleanly and preserves strict projectKey isolation.
 */
import { normalizeProjectKey, GENERAL_PROJECT_KEY } from './memory.js';
import { missionsEnabled } from './service.js';
import { redactDeep } from './redact.js';
import { getSelfAuditReport } from './self-tuner.js';
import { computeSelfAuditMetrics } from '../selftune/metrics.js';
import { toggleRule, deleteRule } from '../selftune/rules.js';
import { buildUserErrorReport } from '../selftune/brief.js';
import { digestAttachments } from './attachment-digest.js';
import { stageUploadedFiles } from './attachment-staging.js';
import { readUnifiedLoopState } from './unified-state.js';
import path from 'node:path';

const MAX_INTAKE_FILE_BYTES = 64 * 1024 * 1024;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function normalizeIntakeFiles(files) {
  return files.map((file, index) => {
    if (Buffer.isBuffer(file?.buffer)) return file;
    const encoded = file?.base64;
    if (typeof encoded !== 'string' || !BASE64_RE.test(encoded)) {
      throw Object.assign(new Error(`File ${index + 1} has an invalid upload format.`), { code: 'INVALID_FILE' });
    }
    if (encoded.length > Math.ceil(MAX_INTAKE_FILE_BYTES / 3) * 4) {
      throw Object.assign(new Error(`File ${file.name || index + 1} exceeds 64MB limit.`), { code: 'FILE_TOO_LARGE' });
    }
    const buffer = Buffer.from(encoded, 'base64');
    if (buffer.length > MAX_INTAKE_FILE_BYTES) {
      throw Object.assign(new Error(`File ${file.name || index + 1} exceeds 64MB limit.`), { code: 'FILE_TOO_LARGE' });
    }
    if (file.size !== undefined && Number(file.size) !== buffer.length) {
      throw Object.assign(new Error(`File ${file.name || index + 1} has an invalid size.`), { code: 'INVALID_FILE' });
    }
    return {
      originalname: String(file.name || file.originalname || `upload-${index + 1}`),
      mimetype: String(file.mime || file.mimetype || 'application/octet-stream'),
      buffer,
    };
  });
}

export function registerPanelRoutes(app, panel) {
  if (!app || !panel) return;

  // --- Section 4A-A: Independent Panel Model Selection ---
  app.get('/api/panel/models', (req, res) => {
    const projectKey = normalizeProjectKey(req.query?.projectKey || req.query?.projectId || GENERAL_PROJECT_KEY);
    res.json(panel.listAvailableModels({ projectKey }));
  });

  app.post('/api/panel/models/probe', async (req, res) => {
    try {
      const ref = String(req.body?.modelRef || req.body?.ref || '').trim();
      const out = await panel.probeModelRef(ref);
      res.status(out.ok ? 200 : 400).json(out);
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || 'Probe failed' });
    }
  });

  app.get('/api/panel/self-audit', async (_req, res) => {
    try {
      const [metrics, report] = await Promise.all([
        computeSelfAuditMetrics().catch(() => null),
        Promise.resolve(getSelfAuditReport()),
      ]);
      res.json({ ...report, ...(metrics || {}) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || 'Self-audit failed' });
    }
  });

  app.post('/api/panel/self-audit/rules/:id/toggle', async (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    const out = await toggleRule(req.params.id, enabled);
    if (!out) return res.status(404).json({ ok: false, error: 'Rule not found' });
    if (out.error) return res.status(400).json({ ok: false, error: out.error });
    res.json({ ok: true, rule: out });
  });

  app.delete('/api/panel/self-audit/rules/:id', async (req, res) => {
    const removed = await deleteRule(req.params.id);
    res.status(removed ? 200 : 404).json({ ok: removed });
  });

  app.get('/api/panel/report-error', async (req, res) => {
    try {
      const report = await buildUserErrorReport({
        jobId: req.query?.jobId || null,
        missionId: req.query?.missionId || null,
      });
      res.json({ ok: true, report });
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || 'Report generation failed' });
    }
  });

  app.get('/api/panel/settings', (_req, res) => {
    res.json({
      ok: true,
      settings: panel.memory.getGlobalSettings(),
      profile: panel.memory.getProfile(),
      missionsEnabled: missionsEnabled(),
    });
  });

  app.put('/api/panel/settings', (req, res) => {
    try {
      const b = req.body || {};
      const settings = panel.memory.updateGlobalSettings({
        defaultModelMode: b.defaultModelMode ?? b.mode,
        defaultModelRef: b.defaultModelRef ?? b.ref,
        fallbackAuto: b.fallbackAuto,
        activeProjectKey: b.activeProjectKey,
        autonomyLevel: b.autonomyLevel,
      });
      const profile = (b.language || b.techLevel)
        ? panel.memory.updateProfile({ language: b.language, techLevel: b.techLevel })
        : panel.memory.getProfile();
      res.json({ ok: true, settings, profile });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Invalid settings' });
    }
  });

  // --- Section 4A-B: Isolated Panel Workspaces ---
  app.get('/api/panel/workspaces', (_req, res) => {
    const workspaces = panel.memory.listWorkspaces().map((ws) => {
      const missions = panel.store.listMissions({ projectId: ws.projectKey, limit: 1 });
      const latestMission = missions[0] || null;
      return {
        ...ws,
        latestMission: latestMission
          ? { id: latestMission.id, status: latestMission.status, title: latestMission.title, progressPercent: latestMission.progressPercent }
          : null,
      };
    });
    res.json({ ok: true, workspaces, settings: panel.memory.getGlobalSettings() });
  });

  app.get('/api/panel/workspaces/:projectKey', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      if (key !== GENERAL_PROJECT_KEY) {
        await panel.memory.refreshDigest(key).catch(() => {});
      }
      const workspace = panel.memory.getWorkspace(key);
      const messages = panel.memory.getMessages(key, 80);
      const missions = panel.store.listMissions({ projectId: key, limit: 15 });
      const activeMission = missions[0] ? panel.store.getMission(missions[0].id) : null;
      const unifiedState = await readUnifiedLoopState({
        projects: panel.projects,
        projectKey: key,
        mission: activeMission,
      }).catch(() => null);
      const metrics = panel.store.metrics(key);
      // Clear unread when user opens/fetches the workspace explicitly if markRead=1
      if (req.query?.markRead === '1' && Number(workspace.badges?.unread || 0) > 0) {
        panel.memory.markUnread(key, 0);
      }
      res.json(redactDeep({
        ok: true,
        workspace,
        messages,
        missions,
        activeMission,
        unifiedState,
        metrics,
        profile: panel.memory.getProfile(),
        globalSettings: panel.memory.getGlobalSettings(),
        openTopics: panel.memory.getOpenTopics(key),
        preferences: panel.memory.getUserPreferences(),
      }));
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || 'Failed to load workspace' });
    }
  });

  app.put('/api/panel/workspaces/:projectKey/model', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const b = req.body || {};
      const mode = ['auto', 'follow_builder', 'specific'].includes(b.mode) ? b.mode : 'auto';
      const ref = mode === 'specific' ? String(b.ref || b.modelRef || '').trim() : '';
      if (mode === 'specific' && !ref) {
        return res.status(400).json({ ok: false, error: 'modelRef is required when mode is specific.' });
      }
      const patch = {
        modelMode: mode,
        modelRef: ref,
        ...(b.fallbackAuto !== undefined ? { fallbackAuto: Boolean(b.fallbackAuto) } : {}),
        ...(b.autonomyLevel !== undefined ? { autonomyLevel: b.autonomyLevel } : {}),
      };
      const workspace = panel.memory.updateWorkspace(key, patch);
      let probe = null;
      if (mode === 'specific' && b.probe !== false) {
        probe = await panel.probeModelRef(ref).catch((e) => ({ ok: false, error: e?.message }));
      }
      // Record model switch in active Mission timeline (Section 4A-A #6) without changing Builder Hub
      const active = panel.store.listMissions({ projectId: key, limit: 1 })[0];
      if (active && ['running', 'paused', 'blocked', 'approved', 'awaiting_approval', 'draft', 'acceptance_review'].includes(active.status)) {
        panel.store.updateMission(active.id, { panelModel: { mode, ref } });
        panel.store.recordEvent(active.id, null, 'model_changed', `Panel model switched to ${mode}${ref ? ` (${ref})` : ''} for upcoming calls.`, { mode, ref });
      }
      res.json({ ok: true, workspace, probe });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to save workspace model' });
    }
  });

  app.put('/api/panel/workspaces/:projectKey/autonomy', (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const level = String(req.body?.autonomyLevel || req.body?.level || '').trim();
      if (!['ask', 'balanced', 'auto'].includes(level)) {
        return res.status(400).json({ ok: false, error: 'autonomyLevel must be one of ask, balanced, auto.' });
      }
      const workspace = panel.memory.updateWorkspace(key, { autonomyLevel: level });
      res.json({ ok: true, workspace });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to save autonomy level' });
    }
  });

  app.put('/api/panel/workspaces/:projectKey/draft', (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const b = req.body || {};
      const workspace = panel.memory.updateWorkspace(key, {
        ...(b.draft !== undefined ? { draft: b.draft } : {}),
        ...(b.uiState ? { uiState: b.uiState } : {}),
      });
      res.json({ ok: true, workspace });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to save draft' });
    }
  });

  app.post('/api/panel/workspaces/:projectKey/clear', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const confirm = req.body?.confirm === true;
      const workspace = await panel.memory.clearWorkspace(key, { confirm });
      res.json({ ok: true, workspace });
    } catch (err) {
      const status = err?.code === 'CONFIRM_REQUIRED' ? 400 : 500;
      res.status(status).json({ ok: false, code: err?.code || 'CLEAR_FAILED', error: err?.message });
    }
  });

  // --- P0 Unified Panel Chat ---
  app.post('/api/panel/chat', async (req, res) => {
    const b = req.body || {};
    const projectKey = normalizeProjectKey(b.projectKey || b.context?.projectId || GENERAL_PROJECT_KEY);
    const result = await panel.handleChat({
      message: b.message,
      projectKey,
      uiLocale: b.uiLocale || b.context?.uiLocale || '',
      acceptLanguage: String(req.headers['accept-language'] || ''),
      history: b.history,
      context: b.context,
      userRequestedCrossProject: Boolean(b.allowCrossProject),
      makePlan: Boolean(b.makePlan),
    });
    res.status(result.status).json(result.body);
  });

  // --- v1.43.1 Attachment Digest: lets the AI Panel plan from the REAL content of attachments (no AI tokens) ---
  app.post('/api/panel/attachments/digest', async (req, res) => {
    try {
      const b = req.body || {};
      const incoming = Array.isArray(b.files) ? b.files : [];
      if (!incoming.length) return res.status(400).json({ ok: false, code: 'NO_FILES', error: 'No files to read.' });
      const files = normalizeIntakeFiles(incoming.slice(0, 8));
      const out = await digestAttachments(files);
      const dataDir = panel?.memory?.dataDir || path.resolve(process.cwd(), 'data');
      const stagingId = await stageUploadedFiles(dataDir, files, out.text).catch(() => null);
      res.json({
        ok: true,
        items: out.items.map((it) => ({ name: it.name, kind: it.kind, bytes: it.bytes, summary: it.summary, warnings: it.warnings })),
        text: out.text,
        warnings: out.warnings,
        ...(stagingId ? { stagingId } : {}),
      });
    } catch (err) {
      const status = ['FILE_TOO_LARGE', 'INVALID_FILE', 'ZIP_SLIP', 'ZIP_LIMIT', 'ZIP_BOMB', 'ZIP_SYMLINK'].includes(err?.code) ? 400 : 500;
      res.status(status).json({ ok: false, code: err?.code || 'DIGEST_ERROR', error: err?.message || 'Could not read the attachments.' });
    }
  });

  // --- P1 Intake (files + pasted text -> Brief + Questions + Proposals) ---
  app.post('/api/panel/intake', async (req, res) => {
    try {
      const b = req.body || {};
      const projectKey = normalizeProjectKey(b.projectKey || b.projectId || GENERAL_PROJECT_KEY);
      const incomingFiles = Array.isArray(b.files) ? b.files : (b.file ? [b.file] : []);
      const files = normalizeIntakeFiles(incomingFiles);
      const text = String(b.text || b.requirements || b.message || '');
      let answers = b.answers || null;
      if (typeof answers === 'string') {
        try { answers = JSON.parse(answers); } catch {}
      }
      if (!text.trim() && !files.length) {
        return res.status(400).json({ ok: false, error: 'Provide text requirements or upload at least one file.' });
      }
      const ws = panel.memory.getWorkspace(projectKey);
      const record = await panel.intake.process({
        projectKey,
        text,
        files,
        uiLocale: b.uiLocale || '',
        acceptLanguage: String(req.headers['accept-language'] || ''),
        modelSelection: { mode: ws.modelMode, ref: ws.modelRef, fallbackAuto: ws.fallbackAuto },
        answers,
      });
      res.json({ ok: true, intake: record });
    } catch (err) {
      const status = ['TEXT_TOO_LARGE', 'TOO_MANY_FILES', 'FILE_TOO_LARGE', 'INVALID_FILE', 'ZIP_SLIP', 'ZIP_LIMIT', 'ZIP_BOMB', 'ZIP_SYMLINK'].includes(err?.code) ? 400 : 500;
      res.status(status).json({ ok: false, code: err?.code || 'INTAKE_ERROR', error: err?.message || 'Intake failed' });
    }
  });

  app.post('/api/panel/intake/:id/confirm', async (req, res) => {
    try {
      const updated = await panel.intake.confirmBrief(req.params.id, req.body?.brief || {});
      res.json({ ok: true, intake: updated });
    } catch (err) {
      res.status(err?.code === 'NOT_FOUND' ? 404 : 400).json({ ok: false, error: err?.message });
    }
  });

  // --- P2/P3 Missions API ---
  const guardMissions = (_req, res) => {
    if (!missionsEnabled()) {
      res.status(503).json({ ok: false, code: 'MISSIONS_DISABLED', error: 'Panel missions are disabled (PANEL_MISSIONS=off).' });
      return false;
    }
    return true;
  };

  app.post('/api/panel/missions', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const b = req.body || {};
      const mission = await panel.createMission({
        projectKey: b.projectKey || b.projectId || GENERAL_PROJECT_KEY,
        title: b.title,
        goal: b.goal,
        brief: b.brief,
        proposal: b.proposal,
        intakeId: b.intakeId,
        tasks: b.tasks,
        budget: b.budget,
        uiLocale: b.uiLocale || '',
        acceptLanguage: String(req.headers['accept-language'] || ''),
      });
      res.status(201).json({ ok: true, mission });
    } catch (err) {
      const status = err?.code === 'BAD_INPUT' ? 400 : 500;
      res.status(status).json({ ok: false, code: err?.code || 'MISSION_CREATE_ERROR', error: err?.message });
    }
  });

  app.get('/api/panel/missions', (req, res) => {
    const pid = req.query?.projectKey || req.query?.projectId || null;
    const missions = panel.store.listMissions({ projectId: pid ? normalizeProjectKey(pid) : null });
    res.json({ ok: true, missions });
  });

  app.get('/api/panel/missions/:id', async (req, res) => {
    try {
      const expected = req.query?.projectKey ? normalizeProjectKey(req.query.projectKey) : null;
      const mission = panel.store.getMission(req.params.id, { expectedProjectKey: expected });
      if (!mission) return res.status(404).json({ ok: false, error: 'Mission not found' });
      const unifiedState = await readUnifiedLoopState({
        projects: panel.projects,
        projectKey: expected || mission.projectId || GENERAL_PROJECT_KEY,
        mission,
      }).catch(() => null);
      res.json(redactDeep({ ok: true, mission, unifiedState }));
    } catch (err) {
      res.status(err?.code === 'WORKSPACE_ISOLATION' ? 403 : 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/approve', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const mission = await panel.dispatcher.approve(req.params.id, {
        expectedProjectKey: expected,
        autoRun: Boolean(req.body?.autoRun),
        approvedByUser: req.body?.approvedByUser === true,
        planHash: req.body?.planHash || null,
      });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = {
        NOT_FOUND: 404,
        WORKSPACE_ISOLATION: 403,
        INVALID_STATE: 400,
        PLAN_NOT_APPROVED: 400,
        PLAN_HASH_MISSING: 400,
        PLAN_HASH_MISMATCH: 409,
        PROJECT_MISSION_ACTIVE: 409,
      };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/edit', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const mission = await panel.dispatcher.editPlan(req.params.id, {
        expectedProjectKey: expected,
        title: req.body?.title,
        tasks: req.body?.tasks,
        action: req.body?.action,
        chatInstruction: req.body?.chatInstruction || '',
      });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403, INVALID_STATE: 400 };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/pause', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const mission = await panel.dispatcher.pause(req.params.id, { expectedProjectKey: expected });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403 };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/auto', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const enabled = Boolean(req.body?.enabled);
      const mission = await panel.dispatcher.setAutoRun(req.params.id, {
        expectedProjectKey: expected,
        enabled,
      });
      res.json({ ok: true, mission, autoRun: Boolean(mission?.usage?.autoRun) });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403 };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/resume', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const mission = await panel.dispatcher.resume(req.params.id, {
        expectedProjectKey: expected,
        autoRun: req.body?.autoRun !== false,
        grantRecovery: req.body?.grantRecovery === true,
      });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403, INVALID_STATE: 400, RECOVERY_BUDGET_EXHAUSTED: 409, PROJECT_MISSION_ACTIVE: 409 };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/cancel', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const mission = await panel.dispatcher.cancel(req.params.id, { expectedProjectKey: expected });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403 };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/next', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const out = await panel.dispatcher.runNextTask(req.params.id, {
        expectedProjectKey: expected,
        confirmHighRisk: req.body?.confirmHighRisk === true,
        userAnswer: req.body?.userAnswer || null,
      });
      if (out.busy) return res.status(202).json({ ...out, waiting: true });
      if (out.needsConfirmation) return res.status(409).json(out);
      res.json(out);
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403, APPROVAL_REQUIRED: 400, PLAN_NOT_APPROVED: 400 };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.post('/api/panel/missions/:id/accept-partial', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const mission = await panel.dispatcher.acceptPartial(req.params.id, {
        expectedProjectKey: expected,
        reason: req.body?.reason || '',
      });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403, INVALID_STATE: 400 };
      res.status(codeMap[err?.code] || 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.get('/api/panel/missions/:id/events', (req, res) => {
    try {
      const expected = req.query?.projectKey ? normalizeProjectKey(req.query.projectKey) : null;
      const m = panel.store.getMission(req.params.id, { expectedProjectKey: expected });
      if (!m) return res.status(404).json({ ok: false, error: 'Mission not found' });
      res.json({ ok: true, events: m.events || [] });
    } catch (err) {
      res.status(err?.code === 'WORKSPACE_ISOLATION' ? 403 : 500).json({ ok: false, code: err?.code, error: err?.message });
    }
  });

  app.get('/api/panel/metrics', (req, res) => {
    const key = req.query?.projectKey ? normalizeProjectKey(req.query.projectKey) : null;
    res.json({ ok: true, metrics: panel.store.metrics(key) });
  });

  // --- Tier-3 User Preferences & Tier-2 Project Memory & Layer-1 Search ---
  app.get('/api/panel/preferences', (_req, res) => {
    res.json({ ok: true, preferences: panel.memory.getUserPreferences() });
  });

  app.put('/api/panel/preferences', (req, res) => {
    try {
      const patch = req.body?.patch && typeof req.body.patch === 'object' ? req.body.patch : (req.body || {});
      const preferences = panel.memory.setUserPreferences(patch, { source: 'explicit', confirmed: true });
      res.json({ ok: true, preferences });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to save preferences' });
    }
  });

  const handleClearPreferences = (_req, res) => {
    panel.memory.clearUserPreferences();
    res.json({ ok: true, cleared: true, preferences: panel.memory.getUserPreferences() });
  };
  if (typeof app.delete === 'function') {
    app.delete('/api/panel/preferences', handleClearPreferences);
  }
  app.post('/api/panel/preferences/reset', handleClearPreferences);

  app.get('/api/panel/workspaces/:projectKey/project-memory', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const mem = await panel.memory.loadProjectMemoryFromDisk(key);
      const { formatProjectMemoryMarkdown } = await import('./memory.js');
      const markdown = formatProjectMemoryMarkdown(mem);
      if (req.query?.format === 'md') {
        res.type('text/markdown').send(markdown);
        return;
      }
      res.json(redactDeep({
        ok: true,
        projectMemory: mem,
        markdown,
        openTopics: panel.memory.getOpenTopics(key),
        allTopics: panel.memory.getDiscussionLedger(key),
      }));
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || 'Failed to read project memory' });
    }
  });

  app.put('/api/panel/workspaces/:projectKey/project-memory', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const patch = req.body && typeof req.body === 'object' ? req.body : {};
      const mem = panel.memory.updateProjectMemory(key, patch);
      const { formatProjectMemoryMarkdown } = await import('./memory.js');
      res.json(redactDeep({ ok: true, projectMemory: mem, markdown: formatProjectMemoryMarkdown(mem) }));
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to update project memory' });
    }
  });

  app.get('/api/panel/workspaces/:projectKey/memory/search', (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const q = String(req.query?.q || req.query?.query || '').trim();
      const limit = Math.max(1, Math.min(30, Number(req.query?.limit) || 12));
      const matches = q ? panel.memory.searchMessages(key, q, { limit }) : [];
      res.json(redactDeep({
        ok: true,
        projectKey: key,
        query: q,
        matches,
        openTopics: panel.memory.getOpenTopics(key),
      }));
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || 'Memory search failed' });
    }
  });

  app.get('/api/panel/workspaces/:projectKey/blueprint', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const bp = await panel.readWorkspaceBlueprint(key);
      if (!bp) return res.json({ ok: true, blueprint: null, summary: null });
      const { summarizeBlueprintForUser } = await import('../blueprint/schema.js');
      const { suggestPresetsForIndustry } = await import('../design/presets/index.js');
      const summary = summarizeBlueprintForUser(bp, panel.memory.getProfile().language || 'English');
      const suggestedPresets = suggestPresetsForIndustry(bp.industry).map((p) => ({
        id: p.id, name: p.name, primary: p.light.primary, bg: p.light.bg,
      }));
      res.json(redactDeep({ ok: true, blueprint: bp, summary, suggestedPresets }));
    } catch (err) {
      res.status(500).json({ ok: false, error: err?.message || 'Failed to read blueprint' });
    }
  });

  app.post('/api/panel/workspaces/:projectKey/blueprint', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const b = req.body || {};
      const out = await panel.generateWorkspaceBlueprint({
        projectKey: key,
        idea: b.idea || b.goal || '',
        brief: b.brief || {},
        uiLocale: b.uiLocale || '',
        acceptLanguage: String(req.headers['accept-language'] || ''),
        useAi: b.useAi === true,
      });
      res.json(redactDeep(out));
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to generate blueprint' });
    }
  });

  app.post('/api/panel/workspaces/:projectKey/design-preset', async (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const b = req.body || {};
      const out = await panel.applyWorkspaceDesignPreset({
        projectKey: key,
        presetId: String(b.presetId || 'solo-modern'),
        primaryColor: b.primaryColor || null,
      });
      res.json(redactDeep(out));
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to switch design preset' });
    }
  });

  app.post('/api/panel/workspaces/:projectKey/topics', (req, res) => {
    try {
      const key = normalizeProjectKey(req.params.projectKey);
      const b = req.body || {};
      const dec = String(b.decision || b.decisionSummary || '').trim();
      const topic = panel.memory.upsertDiscussionTopic(key, {
        id: b.id || undefined,
        topic: b.topic || '',
        status: b.status || 'open',
        ...(dec ? { decisions: [dec] } : {}),
        missionId: b.missionId || null,
      });
      res.status(200).json(redactDeep({
        ok: true,
        topic,
        openTopics: panel.memory.getOpenTopics(key),
      }));
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || 'Failed to update topic' });
    }
  });
}

export default registerPanelRoutes;
