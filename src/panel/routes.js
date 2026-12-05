/**
 * Panel & Mission HTTP API Routes (`/api/panel/*`).
 * Honors `PANEL_MISSIONS=off` kill switch cleanly and preserves strict projectKey isolation.
 */
import { normalizeProjectKey, GENERAL_PROJECT_KEY } from './memory.js';
import { missionsEnabled } from './service.js';
import { redactDeep } from './redact.js';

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
        metrics,
        profile: panel.memory.getProfile(),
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
      if (active && ['running', 'paused', 'blocked', 'approved', 'awaiting_approval'].includes(active.status)) {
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

  app.get('/api/panel/missions/:id', (req, res) => {
    try {
      const expected = req.query?.projectKey ? normalizeProjectKey(req.query.projectKey) : null;
      const mission = panel.store.getMission(req.params.id, { expectedProjectKey: expected });
      if (!mission) return res.status(404).json({ ok: false, error: 'Mission not found' });
      res.json({ ok: true, mission });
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
      });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403, INVALID_STATE: 400 };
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

  app.post('/api/panel/missions/:id/resume', async (req, res) => {
    if (!guardMissions(req, res)) return;
    try {
      const expected = req.body?.projectKey ? normalizeProjectKey(req.body.projectKey) : null;
      const mission = await panel.dispatcher.resume(req.params.id, {
        expectedProjectKey: expected,
        autoRun: req.body?.autoRun !== false,
      });
      res.json({ ok: true, mission });
    } catch (err) {
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403, INVALID_STATE: 400, RECOVERY_BUDGET_EXHAUSTED: 409 };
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
      const codeMap = { NOT_FOUND: 404, WORKSPACE_ISOLATION: 403, APPROVAL_REQUIRED: 400 };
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
}

export default registerPanelRoutes;
