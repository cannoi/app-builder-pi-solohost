/**
 * Workspace-isolated persistent Panel Memory:
 * - Global user profile (`panelProfile` setting: preferred language, technical level)
 * - Per-workspace conversation history in `panel_messages` with automatic rolling summarization
 * - Per-workspace `projectDigest` with source tree hash + updatedAt timestamp
 * - Per-workspace draft, active tab/scroll UI state, and badge state (`running`, `needsDecision`, `unread`)
 * - Works gracefully with optional/null DB in standalone unit tests (in-memory fallback)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactText, redactDeep } from './redact.js';
import { buildWorkspaceDigestFromDisk } from './digest-helper.js';

export const GENERAL_PROJECT_KEY = '_general';
const SUMMARY_KEEP_RECENT = 10;
const SUMMARY_TRIGGER_COUNT = 22;

export function normalizeProjectKey(projectKey) {
  const raw = String(projectKey || '').trim();
  if (!raw || raw === GENERAL_PROJECT_KEY || raw === 'general' || raw === 'new') return GENERAL_PROJECT_KEY;
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || GENERAL_PROJECT_KEY;
}

export class PanelMemory {
  constructor({ db = null, cfg = null, projects = null, log = null } = {}) {
    this.db = db;
    this.cfg = cfg;
    this.projects = projects;
    this.log = log;
    this.dataDir = cfg?.dataDir || path.resolve(process.cwd(), 'data');
    this.memWorkspaces = new Map();
    this.memMessages = new Map();
    this.memSettings = new Map();
    this.#digestRefreshPromises = new Map();
  }

  #digestRefreshPromises;

  workspaceDir(projectKey) {
    const key = normalizeProjectKey(projectKey);
    return path.join(this.dataDir, 'panel', 'workspaces', key);
  }

  getSetting(key, fallback = null) {
    if (this.db?.setting) return this.db.setting(key, fallback);
    return this.memSettings.has(key) ? this.memSettings.get(key) : fallback;
  }

  setSetting(key, value) {
    if (this.db?.setSetting) {
      this.db.setSetting(key, value);
      return value;
    }
    this.memSettings.set(key, value);
    return value;
  }

  getProfile() {
    const raw = this.getSetting('panelProfile', null);
    const base = { language: 'English', techLevel: 'simple', updatedAt: null };
    return raw && typeof raw === 'object' ? { ...base, ...raw } : base;
  }

  updateProfile(patch = {}) {
    const current = this.getProfile();
    const next = {
      ...current,
      ...(patch.language ? { language: String(patch.language).slice(0, 40) } : {}),
      ...(patch.techLevel && ['simple', 'technical'].includes(patch.techLevel) ? { techLevel: patch.techLevel } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.setSetting('panelProfile', next);
    return next;
  }

  getGlobalSettings() {
    const raw = this.getSetting('panelSettings', null);
    return {
      defaultModelMode: raw?.defaultModelMode || 'auto', // auto | follow_builder | specific
      defaultModelRef: raw?.defaultModelRef || '',
      fallbackAuto: raw?.fallbackAuto !== false,
      autonomyLevel: ['ask', 'balanced', 'auto'].includes(raw?.autonomyLevel) ? raw.autonomyLevel : 'ask',
      activeProjectKey: raw?.activeProjectKey || GENERAL_PROJECT_KEY,
      updatedAt: raw?.updatedAt || null,
    };
  }

  updateGlobalSettings(patch = {}) {
    const cur = this.getGlobalSettings();
    const next = {
      ...cur,
      ...(patch.defaultModelMode && ['auto', 'follow_builder', 'specific'].includes(patch.defaultModelMode)
        ? { defaultModelMode: patch.defaultModelMode }
        : {}),
      ...(patch.defaultModelRef !== undefined ? { defaultModelRef: String(patch.defaultModelRef || '').slice(0, 160) } : {}),
      ...(patch.fallbackAuto !== undefined ? { fallbackAuto: Boolean(patch.fallbackAuto) } : {}),
      ...(patch.autonomyLevel && ['ask', 'balanced', 'auto'].includes(patch.autonomyLevel)
        ? { autonomyLevel: patch.autonomyLevel }
        : {}),
      ...(patch.activeProjectKey !== undefined ? { activeProjectKey: normalizeProjectKey(patch.activeProjectKey) } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.setSetting('panelSettings', next);
    return next;
  }

  ensureWorkspace(projectKey = GENERAL_PROJECT_KEY, hints = {}) {
    const key = normalizeProjectKey(projectKey);
    const now = new Date().toISOString();
    const globalDefaults = this.getGlobalSettings();

    // Resolve live project metadata if Projects manager is present
    let liveProject = null;
    if (key !== GENERAL_PROJECT_KEY && this.projects?.get) {
      liveProject = this.projects.get(key) || null;
    }

    let existing = this.#getWorkspaceRow(key);
    if (!existing) {
      const created = {
        projectKey: key,
        projectId: key === GENERAL_PROJECT_KEY ? null : (liveProject?.id || hints.projectId || key),
        projectName: key === GENERAL_PROJECT_KEY
          ? (hints.projectName || 'General')
          : (liveProject?.name || hints.projectName || key),
        status: (key !== GENERAL_PROJECT_KEY && this.projects && !liveProject) ? 'archived' : 'active',
        modelMode: globalDefaults.defaultModelMode || 'auto',
        modelRef: globalDefaults.defaultModelRef || '',
        fallbackAuto: globalDefaults.fallbackAuto !== false,
        autonomyLevel: globalDefaults.autonomyLevel || 'ask',
        draft: '',
        uiState: { activeTab: 'chat', scrollTop: 0, intakeId: null, proposalId: null },
        rollingSummary: '',
        digest: null,
        badges: { running: false, needsDecision: false, unread: 0 },
        createdAt: now,
        updatedAt: now,
      };
      this.#saveWorkspaceRow(created);
      return created;
    }

    // Reconcile project existence / rename safely (never silently delete!)
    let dirty = false;
    if (key !== GENERAL_PROJECT_KEY && this.projects) {
      if (!liveProject && existing.status !== 'archived') {
        existing.status = 'archived';
        existing.archiveReason = 'Project missing or removed';
        dirty = true;
      } else if (liveProject) {
        if (existing.status === 'archived') {
          existing.status = 'active';
          dirty = true;
        }
        if (liveProject.name && liveProject.name !== existing.projectName) {
          existing.projectName = liveProject.name;
          dirty = true;
        }
        if (liveProject.id && existing.projectId !== liveProject.id) {
          existing.projectId = liveProject.id;
          dirty = true;
        }
      }
    }
    if (dirty) {
      existing.updatedAt = now;
      this.#saveWorkspaceRow(existing);
    }
    return existing;
  }

  getWorkspace(projectKey = GENERAL_PROJECT_KEY) {
    return this.ensureWorkspace(projectKey);
  }

  listWorkspaces() {
    const byKey = new Map();
    // 1. Always ensure _general exists
    byKey.set(GENERAL_PROJECT_KEY, this.ensureWorkspace(GENERAL_PROJECT_KEY));
    // 2. Ensure all active projects have workspaces
    const projectList = typeof this.projects?.list === 'function' ? this.projects.list() : [];
    const liveIds = new Set(projectList.map((p) => p.id));
    for (const p of projectList) {
      byKey.set(p.id, this.ensureWorkspace(p.id, { projectId: p.id, projectName: p.name }));
    }
    // 3. Also load any persisted/archived workspaces in SQLite or memory
    const rows = this.#allWorkspaceRows();
    for (const row of rows) {
      if (!byKey.has(row.projectKey)) {
        if (row.projectKey !== GENERAL_PROJECT_KEY && this.projects && !liveIds.has(row.projectKey) && row.status !== 'archived') {
          row.status = 'archived';
          this.#saveWorkspaceRow(row);
        }
        byKey.set(row.projectKey, row);
      }
    }
    return [...byKey.values()].sort((a, b) => {
      if (a.projectKey === GENERAL_PROJECT_KEY) return -1;
      if (b.projectKey === GENERAL_PROJECT_KEY) return 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  updateWorkspace(projectKey, patch = {}) {
    const ws = this.ensureWorkspace(projectKey);
    const next = {
      ...ws,
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.projectName !== undefined ? { projectName: String(patch.projectName || '') } : {}),
      ...(patch.status && ['active', 'archived'].includes(patch.status) ? { status: patch.status } : {}),
      ...(patch.modelMode && ['auto', 'follow_builder', 'specific'].includes(patch.modelMode) ? { modelMode: patch.modelMode } : {}),
      ...(patch.modelRef !== undefined ? { modelRef: String(patch.modelRef || '').slice(0, 160) } : {}),
      ...(patch.fallbackAuto !== undefined ? { fallbackAuto: Boolean(patch.fallbackAuto) } : {}),
      ...(patch.autonomyLevel && ['ask', 'balanced', 'auto'].includes(patch.autonomyLevel) ? { autonomyLevel: patch.autonomyLevel } : {}),
      ...(patch.draft !== undefined ? { draft: redactText(String(patch.draft || '')).slice(0, 12000) } : {}),
      ...(patch.uiState ? { uiState: { ...(ws.uiState || {}), ...patch.uiState } } : {}),
      ...(patch.rollingSummary !== undefined ? { rollingSummary: redactText(String(patch.rollingSummary || '')).slice(0, 8000) } : {}),
      ...(patch.digest !== undefined ? { digest: redactDeep(patch.digest) } : {}),
      ...(patch.badges ? { badges: { ...(ws.badges || {}), ...patch.badges } } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.#saveWorkspaceRow(next);
    return next;
  }

  setWorkspaceBadges(projectKey, patch = {}) {
    return this.updateWorkspace(projectKey, { badges: patch });
  }

  markUnread(projectKey, delta = 1) {
    const ws = this.ensureWorkspace(projectKey);
    const cur = Number(ws.badges?.unread || 0);
    return this.setWorkspaceBadges(projectKey, { unread: delta === 0 ? 0 : Math.max(0, cur + delta) });
  }

  appendMessage(projectKey, { role = 'user', content = '', provider = null, model = null, source = null, usedFallback = false, meta = null } = {}) {
    const key = normalizeProjectKey(projectKey);
    this.ensureWorkspace(key);
    const safeContent = redactText(String(content || '')).slice(0, 24000);
    const safeMeta = meta ? redactDeep(meta) : null;
    const now = new Date().toISOString();
    const record = {
      projectKey: key,
      role: String(role || 'user').slice(0, 24),
      content: safeContent,
      provider: provider ? String(provider).slice(0, 80) : null,
      model: model ? String(model).slice(0, 120) : null,
      source: source ? String(source).slice(0, 80) : null,
      usedFallback: Boolean(usedFallback),
      meta: safeMeta,
      createdAt: now,
    };

    if (this.db) {
      const info = this.db.run(
        `INSERT INTO panel_messages(project_key,role,content,provider,model,source,used_fallback,meta,created_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
        record.projectKey,
        record.role,
        record.content,
        record.provider,
        record.model,
        record.source,
        record.usedFallback ? 1 : 0,
        record.meta ? JSON.stringify(record.meta) : null,
        record.createdAt,
      );
      record.id = Number(info?.lastInsertRowid || 0);
    } else {
      const list = this.memMessages.get(key) || [];
      record.id = list.length + 1;
      list.push(record);
      this.memMessages.set(key, list);
    }

    this.updateWorkspace(key, {});
    this.#maybeCompactConversation(key);
    return record;
  }

  getMessages(projectKey, limit = 60) {
    const key = normalizeProjectKey(projectKey);
    const lim = Math.max(1, Math.min(300, Number(limit) || 60));
    if (this.db) {
      const rows = this.db.all(
        `SELECT * FROM panel_messages WHERE project_key = ? ORDER BY id DESC LIMIT ?`,
        key,
        lim,
      );
      return rows.reverse().map(hydrateMessage);
    }
    const list = this.memMessages.get(key) || [];
    return list.slice(-lim);
  }

  #maybeCompactConversation(projectKey) {
    const msgs = this.getMessages(projectKey, 200);
    if (msgs.length <= SUMMARY_TRIGGER_COUNT) return;
    const ws = this.ensureWorkspace(projectKey);
    const older = msgs.slice(0, msgs.length - SUMMARY_KEEP_RECENT);
    const snippet = older
      .map((m) => `${m.role}: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 160)}`)
      .join(' | ');
    const combined = [ws.rollingSummary, snippet].filter(Boolean).join('\n').slice(-4000);
    this.updateWorkspace(projectKey, { rollingSummary: combined });
    if (this.db) {
      const cutoffId = msgs[msgs.length - SUMMARY_KEEP_RECENT]?.id;
      if (cutoffId) {
        this.db.run('DELETE FROM panel_messages WHERE project_key = ? AND id < ?', projectKey, cutoffId);
      }
    } else {
      this.memMessages.set(projectKey, msgs.slice(-SUMMARY_KEEP_RECENT));
    }
  }

  async refreshDigest(projectKey, { force = false, background = true } = {}) {
    const key = normalizeProjectKey(projectKey);
    const ws = this.ensureWorkspace(key);
    if (key === GENERAL_PROJECT_KEY || !this.projects?.get) return ws.digest || null;
    const project = this.projects.get(key);
    if (!project) return ws.digest || null;
    const sourceDir = this.projects.sourceDir(project.slug);

    if (force || !background) {
      const next = await buildWorkspaceDigestFromDisk({ project, sourceDir, currentDigest: ws.digest, force });
      if (next) this.updateWorkspace(key, { digest: next });
      return next || ws.digest || null;
    }

    // Non-blocking background refresh (P10): schedule once per key without stalling chat
    if (!this.#digestRefreshPromises.has(key)) {
      const jobPromise = new Promise((resolve) => {
        setImmediate(async () => {
          try {
            const next = await buildWorkspaceDigestFromDisk({ project, sourceDir, currentDigest: ws.digest, force: false });
            if (next) this.updateWorkspace(key, { digest: next });
            resolve(next || ws.digest || null);
          } catch (err) {
            this.log?.warn?.('panel.digest.background_refresh_failed', { key, error: err?.message });
            resolve(ws.digest || null);
          } finally {
            this.#digestRefreshPromises.delete(key);
          }
        });
      });
      this.#digestRefreshPromises.set(key, jobPromise);
    }

    return ws.digest ? { ...ws.digest, stale: true } : null;
  }

  async flushDigestRefresh(projectKey) {
    const key = normalizeProjectKey(projectKey);
    const pending = this.#digestRefreshPromises.get(key);
    if (pending) return pending;
    return this.ensureWorkspace(key).digest || null;
  }

  async attachGeneralToProject(project) {
    if (!project?.id) return null;
    const targetKey = project.id;
    const generalWs = this.ensureWorkspace(GENERAL_PROJECT_KEY);
    const generalMsgs = this.getMessages(GENERAL_PROJECT_KEY, 200);
    this.ensureWorkspace(targetKey, { projectId: project.id, projectName: project.name });

    // Migrate _general workspace state & messages into the newly created project workspace cleanly
    for (const m of generalMsgs) {
      this.appendMessage(targetKey, m);
    }
    this.updateWorkspace(targetKey, {
      projectId: project.id,
      projectName: project.name,
      rollingSummary: generalWs.rollingSummary,
      modelMode: generalWs.modelMode,
      modelRef: generalWs.modelRef,
      fallbackAuto: generalWs.fallbackAuto,
      autonomyLevel: generalWs.autonomyLevel || 'ask',
      uiState: generalWs.uiState,
      badges: generalWs.badges,
    });

    if (this.db) {
      this.db.run('UPDATE missions SET project_id = ? WHERE project_id = ? OR project_id IS NULL', targetKey, GENERAL_PROJECT_KEY);
      this.db.run('DELETE FROM panel_messages WHERE project_key = ?', GENERAL_PROJECT_KEY);
    } else {
      this.memMessages.set(GENERAL_PROJECT_KEY, []);
    }
    this.updateWorkspace(GENERAL_PROJECT_KEY, {
      rollingSummary: '',
      draft: '',
      uiState: { activeTab: 'chat', scrollTop: 0, intakeId: null, proposalId: null },
      badges: { running: false, needsDecision: false, unread: 0 },
    });
    return this.getWorkspace(targetKey);
  }

  async clearWorkspace(projectKey, { confirm = false } = {}) {
    if (!confirm) {
      const err = new Error('Confirmation required to clear Panel workspace memory.');
      err.code = 'CONFIRM_REQUIRED';
      throw err;
    }
    const key = normalizeProjectKey(projectKey);
    if (this.db) {
      this.db.run('DELETE FROM panel_messages WHERE project_key = ?', key);
      this.db.run('DELETE FROM panel_workspaces WHERE project_key = ?', key);
    } else {
      this.memMessages.delete(key);
      this.memWorkspaces.delete(key);
    }
    await fs.rm(this.workspaceDir(key), { recursive: true, force: true }).catch(() => {});
    return this.ensureWorkspace(key);
  }

  async writeWorkspaceArtifact(projectKey, relName, data) {
    const dir = this.workspaceDir(projectKey);
    await fs.mkdir(dir, { recursive: true });
    const safeName = String(relName || 'data.json').replace(/[^a-zA-Z0-9._-]/g, '_');
    const target = path.join(dir, safeName);
    const body = typeof data === 'string' ? redactText(data) : JSON.stringify(redactDeep(data), null, 2);
    await fs.writeFile(target, body, 'utf8');
    return target;
  }

  #getWorkspaceRow(key) {
    if (this.db) {
      const row = this.db.get('SELECT * FROM panel_workspaces WHERE project_key = ?', key);
      return row ? hydrateWorkspace(row) : null;
    }
    return this.memWorkspaces.get(key) || null;
  }

  #allWorkspaceRows() {
    if (this.db) {
      return this.db.all('SELECT * FROM panel_workspaces ORDER BY updated_at DESC').map(hydrateWorkspace);
    }
    return [...this.memWorkspaces.values()];
  }

  #saveWorkspaceRow(ws) {
    if (this.db) {
      this.db.run(
        `INSERT INTO panel_workspaces(
          project_key,project_id,project_name,status,model_mode,model_ref,fallback_auto,autonomy_level,
          draft,ui_state,rolling_summary,digest,badges,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project_key) DO UPDATE SET
          project_id=excluded.project_id,
          project_name=excluded.project_name,
          status=excluded.status,
          model_mode=excluded.model_mode,
          model_ref=excluded.model_ref,
          fallback_auto=excluded.fallback_auto,
          autonomy_level=excluded.autonomy_level,
          draft=excluded.draft,
          ui_state=excluded.ui_state,
          rolling_summary=excluded.rolling_summary,
          digest=excluded.digest,
          badges=excluded.badges,
          updated_at=excluded.updated_at`,
        ws.projectKey,
        ws.projectId || null,
        ws.projectName || '',
        ws.status || 'active',
        ws.modelMode || 'auto',
        ws.modelRef || '',
        ws.fallbackAuto === false ? 0 : 1,
        ['ask', 'balanced', 'auto'].includes(ws.autonomyLevel) ? ws.autonomyLevel : 'ask',
        ws.draft || '',
        JSON.stringify(ws.uiState || {}),
        ws.rollingSummary || '',
        ws.digest ? JSON.stringify(ws.digest) : null,
        JSON.stringify(ws.badges || { running: false, needsDecision: false, unread: 0 }),
        ws.createdAt || new Date().toISOString(),
        ws.updatedAt || new Date().toISOString(),
      );
      return ws;
    }
    this.memWorkspaces.set(ws.projectKey, { ...ws });
    return ws;
  }
}

function hydrateWorkspace(row) {
  return {
    projectKey: row.project_key,
    projectId: row.project_id || null,
    projectName: row.project_name || row.project_key,
    status: row.status || 'active',
    modelMode: row.model_mode || 'auto',
    modelRef: row.model_ref || '',
    fallbackAuto: row.fallback_auto !== 0,
    autonomyLevel: ['ask', 'balanced', 'auto'].includes(row.autonomy_level) ? row.autonomy_level : 'ask',
    draft: row.draft || '',
    uiState: safeParse(row.ui_state, { activeTab: 'chat', scrollTop: 0 }),
    rollingSummary: row.rolling_summary || '',
    digest: safeParse(row.digest, null),
    badges: safeParse(row.badges, { running: false, needsDecision: false, unread: 0 }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateMessage(row) {
  return {
    id: row.id,
    projectKey: row.project_key,
    role: row.role,
    content: row.content,
    provider: row.provider || null,
    model: row.model || null,
    source: row.source || null,
    usedFallback: Boolean(row.used_fallback),
    meta: safeParse(row.meta, null),
    createdAt: row.created_at,
  };
}

function safeParse(str, fallback) {
  try { return str ? JSON.parse(str) : fallback; } catch { return fallback; }
}

export function hashSourceManifest(files = []) {
  const h = createHash('sha256');
  for (const f of [...files].sort()) h.update(String(f)).update('\n');
  return h.digest('hex').slice(0, 16);
}

export default PanelMemory;
