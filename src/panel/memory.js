/**
 * Workspace-isolated persistent 3-Layer Panel Memory (P1):
 * - Layer 1 (Conversation Memory): Zero-delete archiving in `panel_messages` (`archived = 1`),
 *   SQLite FTS5 + fallback retrieval, incremental semantic JSON summary, active `discussionLedger`
 *   for open/drafted/approved/dropped topics, and token-budgeted context assembly.
 * - Layer 2 (Project Memory): Structured architecture, MUST/SHOULD requirements, ADRs, conventions,
 *   known issues, change/acceptance history, rejected approaches, synced to `metadata/project-memory.json`
 *   + `metadata/project-memory.md` and carried across ZIP export/import.
 * - Layer 3 (Global User Preferences): Cross-project user habits/preferences with toggle & reset,
 *   strict provenance (explicit / confirmed / >=3 repeated), never overriding explicit instructions.
 * - Legacy P0 migration: migrates pre-upgrade `balanced`/`auto` autonomy to `ask` once with notice;
 *   `autonomyLevel` never bypasses manual Mission plan approval.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactText, redactDeep } from './redact.js';
import { buildWorkspaceDigestFromDisk } from './digest-helper.js';
import { tokenizeQuery } from '../agent/project-model.js';

export const GENERAL_PROJECT_KEY = '_general';
export const VERIFIED_LESSON_KINDS = Object.freeze([
  'verified_fix',
  'verified_pattern',
  'avoid_mistake',
  'architecture_constraint',
  'verification_note',
]);
const SUMMARY_KEEP_RECENT = 8;
const SUMMARY_TRIGGER_COUNT = 14;

const SENSITIVE_PREF_KEY_RE = /(api[_-]?key|token|secret|password|passwd|private[_-]?key|religion|politic|health|medical|salary|ssn|bank|card)/i;

export function approxTokens(text = '') {
  const s = String(text || '');
  return s ? Math.ceil(s.length / 4) : 0;
}

export function normalizeProjectKey(projectKey) {
  const raw = String(projectKey || '').trim();
  if (!raw || raw === GENERAL_PROJECT_KEY || raw === 'general' || raw === '__general__' || raw === 'new') return GENERAL_PROJECT_KEY;
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || GENERAL_PROJECT_KEY;
}

export function emptyProjectMemory() {
  return {
    purpose: '',
    targetUsers: '',
    requirements: [],
    decisions: [],
    architectureMap: {},
    codeConventions: [],
    knownIssues: [],
    changeHistory: [],
    acceptanceHistory: [],
    rejectedApproaches: [],
    verifiedLessons: [],
    glossary: {},
    source: 'panel',
    updatedAt: null,
  };
}

export function formatProjectMemoryMarkdown(mem = {}, projectName = 'Project') {
  const m = { ...emptyProjectMemory(), ...(mem && typeof mem === 'object' ? mem : {}) };
  const lines = [
    `# Project Memory — ${projectName}`,
    '',
    `Updated: ${m.updatedAt || 'never'}`,
    '',
    '## Purpose & Target Users',
    m.purpose ? `- Purpose: ${m.purpose}` : '- Purpose: (not set)',
    m.targetUsers ? `- Target users: ${m.targetUsers}` : '- Target users: (not set)',
    '',
    '## Requirements (MUST / SHOULD)',
  ];
  if (Array.isArray(m.requirements) && m.requirements.length) {
    for (const r of m.requirements) {
      const id = r.id || 'REQ';
      const lvl = r.level || 'MUST';
      const st = r.status || 'pending';
      lines.push(`- [${lvl}] ${id} (${st}): ${r.text || r.requirement || ''}${r.source ? ` _(source: ${r.source}, ${r.updatedAt || ''})_` : ''}`);
    }
  } else {
    lines.push('- (none recorded yet)');
  }
  lines.push('', '## Decisions (ADRs)');
  if (Array.isArray(m.decisions) && m.decisions.length) {
    for (const d of m.decisions) {
      lines.push(`- **${d.decision || ''}** (${d.date || ''})${d.reason ? ` — Reason: ${d.reason}` : ''}${Array.isArray(d.alternatives) && d.alternatives.length ? ` | Rejected: ${d.alternatives.join(', ')}` : ''}`);
    }
  } else {
    lines.push('- (none recorded yet)');
  }
  lines.push('', '## Architecture Map');
  const archEntries = Object.entries(m.architectureMap || {});
  if (archEntries.length) {
    for (const [k, v] of archEntries) {
      lines.push(`- \`${k}\`: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  } else {
    lines.push('- (none recorded yet)');
  }
  if (Array.isArray(m.codeConventions) && m.codeConventions.length) {
    lines.push('', '## Code Conventions');
    for (const c of m.codeConventions) lines.push(`- ${typeof c === 'string' ? c : (c.rule || JSON.stringify(c))}`);
  }
  lines.push('', '## Known Issues & Root Causes');
  if (Array.isArray(m.knownIssues) && m.knownIssues.length) {
    for (const issue of m.knownIssues) {
      lines.push(`- [${issue.status || 'open'}] ${issue.summary || issue.title || issue}${issue.rootCause ? ` — Root cause: ${issue.rootCause}` : ''}`);
    }
  } else {
    lines.push('- (none)');
  }
  lines.push('', '## Change & Acceptance History');
  if (Array.isArray(m.changeHistory) && m.changeHistory.length) {
    for (const ch of m.changeHistory.slice(-15)) {
      lines.push(`- ${ch.at || ''} | ${ch.title || ch.missionId || 'change'} (${(ch.filesChanged || []).slice(0, 6).join(', ')})`);
    }
  } else {
    lines.push('- (no changes recorded)');
  }
  if (Array.isArray(m.acceptanceHistory) && m.acceptanceHistory.length) {
    lines.push('', '### Acceptance Reviews');
    for (const acc of m.acceptanceHistory.slice(-10)) {
      lines.push(`- ${acc.at || ''} | ${acc.verdict || 'UNKNOWN'} (${acc.passedCount || 0}/${acc.totalCount || 0})${acc.acceptedPartial ? ' [accepted partial by user]' : ''}`);
    }
  }
  if (Array.isArray(m.rejectedApproaches) && m.rejectedApproaches.length) {
    lines.push('', '## Rejected Approaches');
    for (const rej of m.rejectedApproaches) lines.push(`- ${typeof rej === 'string' ? rej : `${rej.approach || ''} (${rej.reason || ''})`}`);
  }
  const activeLessons = (Array.isArray(m.verifiedLessons) ? m.verifiedLessons : []).filter((l) => l && l.stale !== true);
  if (activeLessons.length) {
    lines.push('', '## Verified Engineering Lessons');
    for (const l of activeLessons.slice(-20)) {
      const filesTxt = Array.isArray(l.files) && l.files.length ? ` [${l.files.slice(0, 4).join(', ')}]` : '';
      lines.push(`- [${l.kind || 'verified_fix'}] ${l.summary || ''}${filesTxt}${l.strategy ? ` (strategy: ${l.strategy})` : ''}`);
    }
  }
  const glossaryEntries = Object.entries(m.glossary || {});
  if (glossaryEntries.length) {
    lines.push('', '## Glossary');
    for (const [term, def] of glossaryEntries) lines.push(`- **${term}**: ${def}`);
  }
  return redactText(lines.join('\n') + '\n');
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
    this.#diskWriteChains = new Map();
    this.#runAutonomyMigrationOnce();
  }

  #digestRefreshPromises;
  #diskWriteChains;

  async flushProjectMemory() {
    let pending = [...this.#diskWriteChains.values()];
    while (pending.length > 0) {
      await Promise.allSettled(pending);
      pending = [...this.#diskWriteChains.values()];
    }
  }

  #runAutonomyMigrationOnce() {
    try {
      const done = this.getSetting('autonomyMigratedV117', false);
      if (done) return;
      const raw = this.getSetting('panelSettings', null);
      let migrated = false;
      if (raw && typeof raw === 'object' && ['balanced', 'auto'].includes(raw.autonomyLevel)) {
        const from = raw.autonomyLevel;
        this.setSetting('panelSettings', {
          ...raw,
          autonomyLevel: 'ask',
          autonomyMigratedFrom: from,
          autonomyMigratedNotice: `Legacy autonomy "${from}" migrated to "ask" (manual plan approval is always required).`,
          updatedAt: new Date().toISOString(),
        });
        migrated = true;
      }
      if (this.db) {
        try {
          const rows = this.db.all("SELECT project_key, autonomy_level, ui_state FROM panel_workspaces WHERE autonomy_level IN ('balanced','auto')");
          for (const row of rows) {
            const ui = safeParse(row.ui_state, {});
            ui.autonomyMigratedFrom = row.autonomy_level;
            ui.autonomyMigratedNotice = `Legacy autonomy "${row.autonomy_level}" migrated to "ask" (manual plan approval is always required).`;
            this.db.run(
              "UPDATE panel_workspaces SET autonomy_level = 'ask', ui_state = ? WHERE project_key = ?",
              JSON.stringify(ui),
              row.project_key,
            );
            migrated = true;
          }
        } catch { /* table may not exist in partial mocks */ }
      }
      if (migrated || raw) {
        this.setSetting('autonomyMigratedV117', true);
      }
    } catch { /* non-fatal */ }
  }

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
      autonomyMigratedFrom: raw?.autonomyMigratedFrom || null,
      autonomyMigratedNotice: raw?.autonomyMigratedNotice || null,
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
      ...(patch.ackAutonomyMigration ? { autonomyMigratedNotice: null } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.setSetting('panelSettings', next);
    return next;
  }

  ensureWorkspace(projectKey = GENERAL_PROJECT_KEY, hints = {}) {
    const key = normalizeProjectKey(projectKey);
    const now = new Date().toISOString();
    const globalDefaults = this.getGlobalSettings();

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
    byKey.set(GENERAL_PROJECT_KEY, this.ensureWorkspace(GENERAL_PROJECT_KEY));
    const projectList = typeof this.projects?.list === 'function' ? this.projects.list() : [];
    const liveIds = new Set(projectList.map((p) => p.id));
    for (const p of projectList) {
      byKey.set(p.id, this.ensureWorkspace(p.id, { projectId: p.id, projectName: p.name }));
    }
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

  appendMessage(projectKey, { role = 'user', content = '', provider = null, model = null, source = null, usedFallback = false, archived = false, meta = null } = {}) {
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
      archived: Boolean(archived),
      meta: safeMeta,
      createdAt: now,
    };

    if (this.db) {
      const info = this.db.run(
        `INSERT INTO panel_messages(project_key,role,content,provider,model,source,used_fallback,archived,meta,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        record.projectKey,
        record.role,
        record.content,
        record.provider,
        record.model,
        record.source,
        record.usedFallback ? 1 : 0,
        record.archived ? 1 : 0,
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

  getMessages(projectKey, limit = 60, { includeArchived = false } = {}) {
    const key = normalizeProjectKey(projectKey);
    const lim = Math.max(1, Math.min(500, Number(limit) || 60));
    if (this.db) {
      const sql = includeArchived
        ? 'SELECT * FROM panel_messages WHERE project_key = ? ORDER BY id DESC LIMIT ?'
        : 'SELECT * FROM panel_messages WHERE project_key = ? AND COALESCE(archived, 0) = 0 ORDER BY id DESC LIMIT ?';
      const rows = this.db.all(sql, key, lim);
      return rows.reverse().map(hydrateMessage);
    }
    const list = this.memMessages.get(key) || [];
    const filtered = includeArchived ? list : list.filter((m) => !m.archived);
    return filtered.slice(-lim);
  }

  getTotalMessageCount(projectKey) {
    const key = normalizeProjectKey(projectKey);
    if (this.db) {
      const row = this.db.get('SELECT COUNT(*) AS cnt FROM panel_messages WHERE project_key = ?', key);
      return Number(row?.cnt || 0);
    }
    return (this.memMessages.get(key) || []).length;
  }

  #maybeCompactConversation(projectKey) {
    // Only compact active (unarchived) turns beyond SUMMARY_TRIGGER_COUNT.
    // Zero DELETE: older messages are archived (`archived = 1`) and remain indexed via FTS5 + retrieval.
    const msgs = this.getMessages(projectKey, 250, { includeArchived: false });
    if (msgs.length <= SUMMARY_TRIGGER_COUNT) return;

    const ws = this.ensureWorkspace(projectKey);
    const keepCount = Math.min(SUMMARY_KEEP_RECENT, msgs.length);
    const older = msgs.slice(0, msgs.length - keepCount);
    const cutoffId = msgs[msgs.length - keepCount]?.id;
    if (!older.length) return;

    const snippet = older
      .map((m) => `${m.role}: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 160)}`)
      .join(' | ');
    const combined = [ws.rollingSummary, snippet].filter(Boolean).join('\n').slice(-6000);

    // Deterministic incremental semantic summary alongside rolling summary
    const prevSem = (ws.uiState || {}).semanticSummary || {
      goals: [],
      userWants: [],
      decisions: [],
      rejectedIdeas: [],
      openQuestions: [],
      archivedTurnsCount: 0,
    };
    const nextSem = mergeSemanticSummaryFromTurns(prevSem, older);
    const nextUi = { ...(ws.uiState || {}), semanticSummary: nextSem };

    this.updateWorkspace(projectKey, { rollingSummary: combined, uiState: nextUi });

    if (this.db && cutoffId) {
      this.db.run(
        'UPDATE panel_messages SET archived = 1 WHERE project_key = ? AND id < ? AND COALESCE(archived, 0) = 0',
        projectKey,
        cutoffId,
      );
    } else if (!this.db) {
      const all = this.memMessages.get(projectKey) || [];
      for (const m of all) {
        if (cutoffId && m.id < cutoffId) m.archived = true;
      }
      this.memMessages.set(projectKey, all);
    }
  }

  async summarizeConversationSemantic(projectKey, { aiComplete = null, language = 'English' } = {}) {
    const key = normalizeProjectKey(projectKey);
    const ws = this.ensureWorkspace(key);
    const archived = this.getMessages(key, 60, { includeArchived: true }).filter((m) => m.archived);
    if (!archived.length || typeof aiComplete !== 'function') {
      return (ws.uiState || {}).semanticSummary || null;
    }
    const prevSem = (ws.uiState || {}).semanticSummary || {};
    const excerpt = archived.slice(-18).map((m) => `[#${m.id} ${m.role}] ${String(m.content || '').slice(0, 350)}`).join('\n');
    try {
      const res = await aiComplete({
        task: 'PANEL_CHAT',
        json: true,
        projectKey: key,
        language,
        system: 'Extract an incremental JSON memory summary. Keep prior decisions and rejected ideas; do not drop open questions.',
        prompt: `PRIOR SUMMARY:\n${JSON.stringify(prevSem)}\n\nRECENT ARCHIVED MESSAGES:\n${redactText(excerpt)}\n\nReturn JSON: {"goals":[],"userWants":[],"decisions":[],"rejectedIdeas":[],"openQuestions":[],"prose":""}`,
      });
      const parsed = res?.json;
      if (parsed && typeof parsed === 'object') {
        const merged = {
          goals: dedupeStrings([...(prevSem.goals || []), ...(parsed.goals || [])]).slice(-10),
          userWants: dedupeStrings([...(prevSem.userWants || []), ...(parsed.userWants || [])]).slice(-15),
          decisions: dedupeStrings([...(prevSem.decisions || []), ...(parsed.decisions || [])]).slice(-15),
          rejectedIdeas: dedupeStrings([...(prevSem.rejectedIdeas || []), ...(parsed.rejectedIdeas || [])]).slice(-15),
          openQuestions: dedupeStrings([...(parsed.openQuestions || []), ...(parsed.openQuestions || [])]).slice(-12),
          prose: redactText(String(parsed.prose || ws.rollingSummary || '')).slice(0, 2000),
          archivedTurnsCount: archived.length,
          updatedAt: new Date().toISOString(),
        };
        this.updateWorkspace(key, {
          rollingSummary: merged.prose || ws.rollingSummary,
          uiState: { ...(ws.uiState || {}), semanticSummary: merged },
        });
        return merged;
      }
    } catch { /* non-fatal; deterministic summary remains intact */ }
    return prevSem;
  }

  searchMessages(projectKey, query = '', { limit = 8, includeArchived = true } = {}) {
    const key = normalizeProjectKey(projectKey);
    const clean = String(query || '').trim();
    const lim = Math.max(1, Math.min(30, Number(limit) || 8));
    if (!clean) {
      return this.getMessages(key, lim, { includeArchived });
    }

    const tokens = clean
      .toLowerCase()
      .split(/[\s,.;:!?()[\]{}"'`/\\<>|+=*~@#$%^&]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);

    if (this.db && tokens.length) {
      // 1. Try SQLite FTS5 match first
      try {
        const ftsExpr = tokens.slice(0, 8).map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
        const archClause = includeArchived ? '' : 'AND COALESCE(m.archived, 0) = 0';
        const rows = this.db.all(
          `SELECT m.* FROM panel_messages_fts f
           JOIN panel_messages m ON m.id = f.rowid
           WHERE f.content MATCH ? AND m.project_key = ? ${archClause}
           ORDER BY rank, m.id DESC LIMIT ?`,
          ftsExpr,
          key,
          lim,
        );
        if (rows.length) return rows.map(hydrateMessage);
      } catch {
        // Fall through to LIKE query when FTS5 unavailable or syntax fails
      }

      // 2. Fallback: parameterized SQL LIKE scan within strict project_key boundary
      const clauses = tokens.slice(0, 6).map(() => 'LOWER(content) LIKE ?');
      const params = tokens.slice(0, 6).map((t) => `%${t}%`);
      const archClause = includeArchived ? '' : 'AND COALESCE(archived, 0) = 0';
      const rows = this.db.all(
        `SELECT * FROM panel_messages WHERE project_key = ? ${archClause} AND (${clauses.join(' OR ')}) ORDER BY id DESC LIMIT ?`,
        key,
        ...params,
        lim,
      );
      return rows.map(hydrateMessage);
    }

    // 3. In-memory fallback
    const all = (this.memMessages.get(key) || []).filter((m) => includeArchived || !m.archived);
    const qLow = clean.toLowerCase();
    const scored = all.map((m) => {
      const txt = String(m.content || '').toLowerCase();
      let score = txt.includes(qLow) ? 10 : 0;
      for (const tok of tokens) {
        if (txt.includes(tok)) score += 2;
      }
      return { m, score };
    }).filter((x) => x.score > 0);
    scored.sort((a, b) => b.score - a.score || (b.m.id || 0) - (a.m.id || 0));
    return scored.slice(0, lim).map((x) => x.m);
  }

  buildTokenBudgetedContext(projectKey, query = '', {
    recentBudgetTokens = 6000,
    minRecentMessages = 30,
    topicsBudgetTokens = 1500,
    summaryBudgetTokens = 800,
    projectMemoryBudgetTokens = 1200,
    searchLimit = 6,
    isNewAppTurn = false,
  } = {}) {
    const key = normalizeProjectKey(projectKey);
    const isolateNewApp = key === GENERAL_PROJECT_KEY && Boolean(isNewAppTurn);
    const ws = this.ensureWorkspace(key);
    const allActiveAndRecent = isolateNewApp ? [] : this.getMessages(key, 120, { includeArchived: true });
    const totalCount = isolateNewApp ? 0 : this.getTotalMessageCount(key);

    // Collect recent verbatim turns without cutting messages at 600 chars
    const chosenRecent = [];
    let usedTokens = 0;
    for (let i = allActiveAndRecent.length - 1; i >= 0; i--) {
      const m = allActiveAndRecent[i];
      const msgTokens = approxTokens(m.content) + 12;
      const withinMin = chosenRecent.length < minRecentMessages;
      if (chosenRecent.length > 0 && usedTokens + msgTokens > recentBudgetTokens) {
        if (!withinMin || usedTokens >= recentBudgetTokens + 1500) break;
      }
      chosenRecent.unshift(m);
      usedTokens += msgTokens;
      if (chosenRecent.length >= 60) break;
    }
    const recentIds = new Set(chosenRecent.map((m) => m.id));

    // Open & drafted discussion topics (always included up to topicsBudgetTokens, except isolated new-app turns)
    const openTopics = isolateNewApp ? [] : this.getOpenTopics(key);
    const selectedTopics = [];
    let topicTokens = 0;
    for (let i = openTopics.length - 1; i >= 0; i--) {
      const t = openTopics[i];
      const tTokens = approxTokens(JSON.stringify(t));
      if (selectedTopics.length > 0 && topicTokens + tTokens > topicsBudgetTokens) break;
      selectedTopics.unshift(t);
      topicTokens += tTokens;
    }

    // Search older/archived messages outside the verbatim window matching query or open-topic keywords
    const searchQuery = isolateNewApp
      ? ''
      : [
          String(query || '').trim(),
          selectedTopics.map((t) => t.topic).slice(0, 3).join(' '),
        ].filter(Boolean).join(' ').trim();
    const retrievedRaw = searchQuery ? this.searchMessages(key, searchQuery, { limit: searchLimit + 6, includeArchived: true }) : [];
    const retrievedMessages = retrievedRaw.filter((m) => !recentIds.has(m.id)).slice(0, searchLimit);

    // Structured semantic summary + prose rolling summary
    const semanticSummary = isolateNewApp ? null : ((ws.uiState || {}).semanticSummary || null);
    const summaryRaw = isolateNewApp
      ? ''
      : (semanticSummary ? JSON.stringify(semanticSummary, null, 2) : (ws.rollingSummary || ''));
    const summaryText = summaryRaw.slice(0, summaryBudgetTokens * 4);

    // Layer 2 Project Memory (when attached to a project — never shared across projects)
    const projMem = key !== GENERAL_PROJECT_KEY ? this.getProjectMemory(key) : null;
    const projMemCompact = projMem && (projMem.purpose || projMem.requirements?.length || projMem.decisions?.length || projMem.knownIssues?.length || Object.keys(projMem.architectureMap || {}).length)
      ? {
          purpose: projMem.purpose,
          requirements: (projMem.requirements || []).slice(-20),
          decisions: (projMem.decisions || []).slice(-12),
          architectureMap: projMem.architectureMap || {},
          knownIssues: (projMem.knownIssues || []).slice(-10),
          rejectedApproaches: (projMem.rejectedApproaches || []).slice(-8),
        }
      : null;
    const projMemText = projMemCompact ? JSON.stringify(projMemCompact, null, 2).slice(0, projectMemoryBudgetTokens * 4) : '';

    // Layer 3 User Preferences (enabled only)
    const prefs = this.getUserPreferences();
    const activePrefs = prefs.enabled !== false ? summarizeActivePreferences(prefs) : null;

    const omittedTurns = Math.max(0, totalCount - chosenRecent.length - retrievedMessages.length);
    const omittedNotice = omittedTurns > 0
      ? `[CONTEXT DISCLOSURE: Showing ${chosenRecent.length} verbatim recent turns${retrievedMessages.length ? ` + ${retrievedMessages.length} retrieved older turns` : ''}; ${omittedTurns} earlier turns stored in searchable archive (use memory_search tool if older details are needed).]`
      : null;

    return redactDeep({
      projectKey: key,
      totalMessages: totalCount,
      recentMessages: chosenRecent,
      recentTokens: usedTokens,
      retrievedMessages,
      openTopics: selectedTopics,
      semanticSummary,
      summaryText,
      projectMemory: projMemCompact,
      projectMemoryText: projMemText,
      userPreferences: activePrefs,
      preferenceNotice: activePrefs ? buildPreferenceNotice(activePrefs) : null,
      omittedTurns,
      omittedNotice,
    });
  }

  // --- Discussion Ledger (Layer 1 structured open topics) ---
  getDiscussionLedger(projectKey) {
    const ws = this.ensureWorkspace(projectKey);
    return Array.isArray((ws.uiState || {}).discussionLedger) ? ws.uiState.discussionLedger : [];
  }

  upsertDiscussionTopic(projectKey, topic = {}) {
    const ws = this.ensureWorkspace(projectKey);
    const ui = { ...(ws.uiState || {}) };
    const ledger = Array.isArray(ui.discussionLedger) ? [...ui.discussionLedger] : [];
    const id = String(topic.id || `topic_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const idx = ledger.findIndex((x) => x.id === id);
    const existing = idx >= 0 ? ledger[idx] : null;
    const entry = {
      id,
      topic: redactText(String(topic.topic || existing?.topic || 'General topic')).slice(0, 200),
      userWants: dedupeStrings([...(existing?.userWants || []), ...(Array.isArray(topic.userWants) ? topic.userWants : [])]).map(redactText).slice(-20),
      decisions: dedupeStrings([...(existing?.decisions || []), ...(Array.isArray(topic.decisions) ? topic.decisions : [])]).map(redactText).slice(-20),
      openQuestions: dedupeStrings(
        topic.replaceOpenQuestions
          ? (Array.isArray(topic.openQuestions) ? topic.openQuestions : [])
          : [...(existing?.openQuestions || []), ...(Array.isArray(topic.openQuestions) ? topic.openQuestions : [])],
      ).map(redactText).slice(-20),
      rejected: dedupeStrings([...(existing?.rejected || []), ...(Array.isArray(topic.rejected) ? topic.rejected : [])]).map(redactText).slice(-20),
      status: ['open', 'drafted', 'approved', 'dropped'].includes(topic.status === 'resolved' ? 'approved' : topic.status)
        ? (topic.status === 'resolved' ? 'approved' : topic.status)
        : (existing?.status || 'open'),
      ...(topic.missionId ? { missionId: topic.missionId } : (existing?.missionId ? { missionId: existing.missionId } : {})),
      lastTouchedAt: new Date().toISOString(),
      sourceMessageIds: dedupeIds([...(existing?.sourceMessageIds || []), ...(Array.isArray(topic.sourceMessageIds) ? topic.sourceMessageIds : [])]).slice(-50),
    };
    if (idx >= 0) ledger[idx] = entry;
    else ledger.push(entry);
    ui.discussionLedger = ledger.slice(-40);
    this.updateWorkspace(projectKey, { uiState: ui });
    return entry;
  }

  getOpenTopics(projectKey) {
    return this.getDiscussionLedger(projectKey).filter((t) => t.status === 'open' || t.status === 'drafted');
  }

  updateDiscussionTopicStatus(projectKey, topicId, status, extras = {}) {
    const ledger = this.getDiscussionLedger(projectKey);
    const existing = ledger.find((t) => t.id === topicId);
    if (!existing) return null;
    const normalized = status === 'resolved' ? 'approved' : status;
    return this.upsertDiscussionTopic(projectKey, {
      ...existing,
      ...extras,
      id: existing.id,
      status: ['open', 'drafted', 'approved', 'dropped'].includes(normalized) ? normalized : existing.status,
    });
  }

  markTopicsApprovedForMission(projectKey, mission = null) {
    const key = normalizeProjectKey(projectKey);
    const ledger = this.getDiscussionLedger(key);
    if (!ledger.length) return [];
    const goalText = `${mission?.title || ''} ${mission?.goal || ''}`.toLowerCase();
    const updated = [];
    for (const topic of ledger) {
      if (topic.status !== 'open' && topic.status !== 'drafted') continue;
      const words = String(topic.topic || '').toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
      const overlaps = !goalText || words.some((w) => goalText.includes(w)) || ledger.filter((t) => t.status === 'open' || t.status === 'drafted').length <= 3;
      if (overlaps) {
        updated.push(this.updateDiscussionTopicStatus(key, topic.id, 'approved', { missionId: mission?.id || null }));
      }
    }
    return updated;
  }

  extractAndUpdateDiscussionTopics(projectKey, input = {}, extraOpts = {}) {
    const key = normalizeProjectKey(projectKey);
    let userText = '';
    let assistantText = '';
    let messageIds = [];
    let aiComplete = null;
    let language = 'English';
    if (Array.isArray(input)) {
      const users = input.filter((m) => m && m.role === 'user');
      const assistants = input.filter((m) => m && m.role === 'assistant');
      userText = users.map((m) => String(m.content || '')).filter(Boolean).join('\n');
      assistantText = assistants.map((m) => String(m.content || '')).filter(Boolean).join('\n');
      messageIds = input.map((m) => m?.id).filter((id) => id != null);
      aiComplete = extraOpts?.aiComplete || null;
      language = extraOpts?.language || 'English';
    } else if (input && typeof input === 'object') {
      ({ userText = '', assistantText = '', messageIds = [], aiComplete = null, language = 'English' } = input);
    }
    const cleanUser = String(userText || '').trim();
    if (!cleanUser || cleanUser.length < 4) return null;

    // Deterministic topic extraction first (zero AI cost, works offline & preserves every discussion)
    const deterministic = extractTopicDeterministic({ userText: cleanUser, assistantText, existingLedger: this.getDiscussionLedger(key), messageIds });
    let saved = deterministic ? this.upsertDiscussionTopic(key, deterministic) : null;

    // Optional non-blocking semantic refinement via cheap/fast AI if provided and message is rich
    if (typeof aiComplete === 'function' && cleanUser.length >= 28 && !/^\/|^(?:ok|yes|no|ừ|có)$/i.test(cleanUser)) {
      Promise.resolve().then(async () => {
        try {
          const open = this.getOpenTopics(key).slice(-6);
          const res = await aiComplete({
            task: 'PANEL_CHAT',
            json: true,
            projectKey: key,
            language,
            system: 'Extract/update open discussion topic JSON (memory logging only, NOT a plan). Return ONLY JSON.',
            prompt: `EXISTING OPEN TOPICS:\n${JSON.stringify(open)}\nUSER: ${redactText(cleanUser.slice(0, 1200))}\nASSISTANT: ${redactText(String(assistantText || '').slice(0, 900))}\nReturn JSON: {"id":"existing_or_new_slug","topic":"short title","userWants":[],"decisions":[],"openQuestions":[],"rejected":[],"status":"open|drafted|dropped"}`,
          });
          const p = res?.json;
          if (p && typeof p === 'object' && p.topic) {
            this.upsertDiscussionTopic(key, {
              ...p,
              sourceMessageIds: messageIds,
            });
          }
        } catch { /* keep deterministic topic */ }
      });
    }

    return saved;
  }

  // --- Layer 3: Cross-Project User Preferences ---
  getUserPreferences() {
    const stored = this.getSetting('userPreferences', null);
    const profile = this.getProfile() || {};
    const base = {
      enabled: true,
      language: profile.language || null,
      techLevel: profile.techLevel || null,
      commonAppTypes: [],
      designPrefs: {},
      featurePrefs: [],
      techHabits: {},
      explanationTone: '',
      alwaysAskBefore: [],
      acceptedChoices: [],
      rejectedChoices: [],
      provenance: {},
      updatedAt: null,
    };
    return stored && typeof stored === 'object' ? { ...base, ...stored } : base;
  }

  setUserPreferences(patch = {}, { merge = true, source = 'explicit', confirmed = false, repeatCount = 1 } = {}) {
    const cleanPatch = patch && typeof patch === 'object' ? { ...patch } : {};
    // Policy guard: refuse speculative auto-learning or sensitive inference unless explicit / confirmed / repeated >= 3x
    const allowedToPersist = source === 'explicit' || confirmed === true || Number(repeatCount) >= 3;
    if (!allowedToPersist) {
      return { saved: false, reason: 'PREFERENCE_REQUIRES_CONFIRMATION_OR_REPETITION', preferences: this.getUserPreferences() };
    }
    const sanitizedPatch = stripSensitivePreferenceFields(cleanPatch);
    const current = this.getUserPreferences();
    if (current.enabled === false && sanitizedPatch.enabled !== true) {
      return { saved: false, reason: 'PREFERENCES_DISABLED', preferences: current };
    }
    const next = merge ? { ...current, ...sanitizedPatch } : { ...sanitizedPatch };
    const now = new Date().toISOString();
    const prov = { ...(current.provenance || {}) };
    for (const k of Object.keys(sanitizedPatch)) {
      if (k !== 'provenance' && k !== 'updatedAt') {
        prov[k] = { source, confirmed: Boolean(confirmed || source === 'explicit'), repeatCount: Number(repeatCount) || 1, updatedAt: now };
      }
    }
    const safe = redactDeep({
      enabled: next.enabled !== false,
      language: next.language || null,
      techLevel: next.techLevel || null,
      commonAppTypes: dedupeStrings(next.commonAppTypes).slice(0, 20),
      designPrefs: typeof next.designPrefs === 'object' && next.designPrefs ? next.designPrefs : {},
      featurePrefs: dedupeStrings(next.featurePrefs).slice(0, 30),
      techHabits: typeof next.techHabits === 'object' && next.techHabits ? next.techHabits : {},
      explanationTone: String(next.explanationTone || '').slice(0, 120),
      alwaysAskBefore: dedupeStrings(next.alwaysAskBefore).slice(0, 20),
      acceptedChoices: Array.isArray(next.acceptedChoices) ? next.acceptedChoices.slice(-50) : [],
      rejectedChoices: Array.isArray(next.rejectedChoices) ? next.rejectedChoices.slice(-50) : [],
      provenance: prov,
      updatedAt: now,
    });
    this.setSetting('userPreferences', safe);
    return safe;
  }

  recordPreferenceChoice({ choice = '', category = 'feature', accepted = true, confirmed = false, evidence = '' } = {}) {
    const name = redactText(String(choice || '').trim()).slice(0, 120);
    if (!name || SENSITIVE_PREF_KEY_RE.test(name)) return this.getUserPreferences();
    const current = this.getUserPreferences();
    if (current.enabled === false) return current;

    const bucketKey = accepted ? 'acceptedChoices' : 'rejectedChoices';
    const list = Array.isArray(current[bucketKey]) ? [...current[bucketKey]] : [];
    const idx = list.findIndex((x) => (typeof x === 'string' ? x : x.choice)?.toLowerCase() === name.toLowerCase());
    const prev = idx >= 0 && typeof list[idx] === 'object' ? list[idx] : null;
    const count = Number(prev?.count || 0) + 1;
    const isConfirmed = Boolean(confirmed || prev?.confirmed || count >= 3);
    const updatedEntry = {
      choice: name,
      category: String(category || 'feature').slice(0, 40),
      count,
      confirmed: isConfirmed,
      confidence: isConfirmed ? 'high' : (count >= 2 ? 'medium' : 'low'),
      evidence: redactText(String(evidence || '').slice(0, 200)),
      lastAt: new Date().toISOString(),
    };
    if (idx >= 0) list[idx] = updatedEntry;
    else list.push(updatedEntry);

    const nextFeaturePrefs = [...(current.featurePrefs || [])];
    if (accepted && isConfirmed && category === 'feature' && !nextFeaturePrefs.includes(name)) {
      nextFeaturePrefs.push(name);
    }
    return this.setUserPreferences(
      {
        [bucketKey]: list.slice(-50),
        featurePrefs: nextFeaturePrefs,
      },
      { merge: true, source: confirmed ? 'confirmed' : 'repeated', confirmed, repeatCount: Math.max(count, 3) },
    );
  }

  clearUserPreferences() {
    this.setSetting('userPreferences', null);
    return true;
  }

  // --- Layer 2: Structured Project Memory (workspace + metadata/project-memory.json & .md) ---
  getProjectMemory(projectKey) {
    const key = normalizeProjectKey(projectKey);
    const ws = this.ensureWorkspace(key);
    const ui = ws.uiState || {};
    if (ui.projectMemory && typeof ui.projectMemory === 'object') {
      return { ...emptyProjectMemory(), ...ui.projectMemory };
    }
    return emptyProjectMemory();
  }

  async loadProjectMemoryFromDisk(projectKey) {
    const key = normalizeProjectKey(projectKey);
    const existing = this.getProjectMemory(key);
    if (key === GENERAL_PROJECT_KEY || !this.projects?.get) return existing;
    const proj = this.projects.get(key);
    if (!proj) return existing;
    try {
      const diskMem = await this.projects.readMetadata(proj, 'project-memory.json', null);
      if (diskMem && typeof diskMem === 'object' && (!existing.updatedAt || (diskMem.updatedAt && diskMem.updatedAt > existing.updatedAt))) {
        const clean = redactDeep({ ...emptyProjectMemory(), ...diskMem });
        const ws = this.ensureWorkspace(key);
        this.updateWorkspace(key, { uiState: { ...(ws.uiState || {}), projectMemory: clean } });
        return clean;
      }
    } catch { /* non-fatal */ }
    return existing;
  }

  updateProjectMemory(projectKey, patch = {}) {
    const key = normalizeProjectKey(projectKey);
    const current = this.getProjectMemory(key);
    const safePatch = redactDeep(patch && typeof patch === 'object' ? patch : {});
    const now = new Date().toISOString();
    const next = {
      ...emptyProjectMemory(),
      ...current,
      ...safePatch,
      requirements: Array.isArray(safePatch.requirements) ? safePatch.requirements.slice(-60) : current.requirements,
      decisions: Array.isArray(safePatch.decisions) ? safePatch.decisions.slice(-50) : current.decisions,
      knownIssues: Array.isArray(safePatch.knownIssues) ? safePatch.knownIssues.slice(-40) : current.knownIssues,
      changeHistory: Array.isArray(safePatch.changeHistory) ? safePatch.changeHistory.slice(-50) : current.changeHistory,
      acceptanceHistory: Array.isArray(safePatch.acceptanceHistory) ? safePatch.acceptanceHistory.slice(-30) : current.acceptanceHistory,
      rejectedApproaches: Array.isArray(safePatch.rejectedApproaches) ? safePatch.rejectedApproaches.slice(-40) : current.rejectedApproaches,
      verifiedLessons: Array.isArray(safePatch.verifiedLessons) ? safePatch.verifiedLessons.slice(-50) : (current.verifiedLessons || []),
      source: safePatch.source || current.source || 'panel',
      updatedAt: now,
    };
    const ui = { ...(this.ensureWorkspace(key).uiState || {}), projectMemory: next };
    this.updateWorkspace(key, { uiState: ui });

    // Persist JSON + Markdown sequentially per project to avoid concurrent write races
    if (key !== GENERAL_PROJECT_KEY && this.projects?.get) {
      const proj = this.projects.get(key);
      if (proj) {
        const md = formatProjectMemoryMarkdown(next, proj.name || key);
        const prev = this.#diskWriteChains.get(key) || Promise.resolve();
        const chain = prev.then(async () => {
          if (typeof this.projects.saveMetadata === 'function') {
            await Promise.resolve(this.projects.saveMetadata(proj, 'project-memory.json', next)).catch(() => {});
          }
          if (typeof this.projects.projectDir === 'function') {
            const mdPath = path.join(this.projects.projectDir(proj), 'metadata', 'project-memory.md');
            await fs.mkdir(path.dirname(mdPath), { recursive: true });
            await fs.writeFile(mdPath, md, 'utf8');
          }
        }).catch(() => {});
        this.#diskWriteChains.set(key, chain);
        chain.finally(() => {
          if (this.#diskWriteChains.get(key) === chain) this.#diskWriteChains.delete(key);
        });
      }
    }
    return next;
  }

  addProjectDecision(projectKey, { decision, reason = '', alternatives = [], date = null, source = 'panel' } = {}) {
    const mem = this.getProjectMemory(projectKey);
    const entry = {
      id: `adr_${Date.now()}`,
      decision: redactText(String(decision || '')).slice(0, 500),
      reason: redactText(String(reason || '')).slice(0, 800),
      alternatives: Array.isArray(alternatives) ? alternatives.map((a) => redactText(String(a))).slice(0, 10) : [],
      date: date || new Date().toISOString().slice(0, 10),
      source,
      updatedAt: new Date().toISOString(),
    };
    return this.updateProjectMemory(projectKey, { decisions: [...(mem.decisions || []), entry].slice(-50) });
  }

  syncFromMissionCompletion(projectKey, { mission = null, filesChanged = [], acceptance = null, sourceHash = null } = {}) {
    const key = normalizeProjectKey(projectKey);
    if (key === GENERAL_PROJECT_KEY || !mission) return null;
    const mem = this.getProjectMemory(key);
    const now = new Date().toISOString();

    const nextPurpose = mem.purpose || String(mission.goal || mission.title || '').slice(0, 500);
    const nextTargetUsers = mem.targetUsers || String(mission.brief?.targetUsers || '').slice(0, 300);

    // Merge requirements matrix
    const reqMap = new Map((mem.requirements || []).map((r) => [r.id || r.text, r]));
    const matrix = Array.isArray(mission.planSpec?.requirementsMatrix) ? mission.planSpec.requirementsMatrix : [];
    for (const r of matrix) {
      const id = r.id || `REQ-${reqMap.size + 1}`;
      const accItem = (acceptance?.items || []).find((i) => i.id === id || (i.requirement && i.requirement === r.requirement));
      reqMap.set(id, {
        id,
        level: r.level || 'MUST',
        text: redactText(String(r.requirement || r.text || '')).slice(0, 300),
        status: accItem?.status || (mission.status === 'done' ? 'PASS' : 'PENDING'),
        source: `mission:${mission.id}`,
        updatedAt: now,
      });
    }

    // Merge architectureMap entries from touched files
    const arch = { ...(mem.architectureMap || {}) };
    for (const t of mission.tasks || []) {
      if (t.status !== 'passed') continue;
      for (const tgt of (t.spec?.targets || [])) {
        if (tgt?.path && !arch[tgt.path]) {
          arch[tgt.path] = redactText(String(tgt.why || t.title || 'Updated module')).slice(0, 180);
        }
      }
    }

    const changeEntry = {
      missionId: mission.id,
      title: redactText(String(mission.title || '')).slice(0, 160),
      filesChanged: (Array.isArray(filesChanged) && filesChanged.length ? filesChanged : collectMissionFiles(mission)).slice(0, 30),
      sourceHash: sourceHash || null,
      status: mission.status,
      at: now,
    };

    const nextAcceptance = acceptance
      ? [...(mem.acceptanceHistory || []), {
          missionId: mission.id,
          verdict: acceptance.verdict || acceptance.status || (acceptance.fullPass ? 'PASS' : 'FAIL'),
          passedCount: Number(acceptance.passedCount || 0),
          totalCount: Number(acceptance.totalCount || 0),
          acceptedPartial: Boolean(acceptance.acceptedByUserPartial),
          gaps: (acceptance.gaps || []).slice(0, 8),
          at: now,
        }].slice(-30)
      : mem.acceptanceHistory || [];

    const nextIssues = [...(mem.knownIssues || [])];
    if (Array.isArray(acceptance?.gaps) && acceptance.gaps.length) {
      for (const gap of acceptance.gaps.slice(0, 5)) {
        nextIssues.push({
          id: `issue_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          status: acceptance.acceptedByUserPartial ? 'accepted_gap' : 'open',
          summary: redactText(String(gap.requirement || gap.reason || gap)).slice(0, 300),
          source: `acceptance:${mission.id}`,
          at: now,
        });
      }
    }

    const nextLessons = [...(mem.verifiedLessons || [])];
    const accEvidenceIds = Array.isArray(acceptance?.evidenceIds) ? acceptance.evidenceIds.filter(Boolean) : [];
    const missionPassed = mission.status === 'done' && (acceptance?.fullPass === true || acceptance?.verdict === 'PASS');
    if (missionPassed && accEvidenceIds.length > 0) {
      const admitted = admitVerifiedLesson(nextLessons, {
        kind: 'verified_fix',
        summary: `${mission.title || mission.goal || 'Mission completed'}`,
        files: changeEntry.filesChanged,
        evidenceIds: accEvidenceIds,
        verified: true,
        source: `mission:${mission.id}`,
      });
      if (admitted.accepted) {
        nextLessons.length = 0;
        nextLessons.push(...admitted.lessons);
      }
    }

    return this.updateProjectMemory(key, {
      purpose: nextPurpose,
      targetUsers: nextTargetUsers,
      requirements: [...reqMap.values()].slice(-60),
      architectureMap: arch,
      changeHistory: [...(mem.changeHistory || []), changeEntry].slice(-50),
      acceptanceHistory: nextAcceptance,
      knownIssues: nextIssues.slice(-40),
      verifiedLessons: nextLessons.slice(-50),
      source: `mission:${mission.id}`,
    });
  }

  recordVerifiedLesson(projectKey, lesson = {}, { projectModel = null } = {}) {
    const key = normalizeProjectKey(projectKey);
    if (key === GENERAL_PROJECT_KEY) return { accepted: false, reason: 'general_workspace' };
    const mem = this.getProjectMemory(key);
    const res = admitVerifiedLesson(mem.verifiedLessons || [], lesson, { projectModel });
    if (!res.accepted) return res;
    this.updateProjectMemory(key, { verifiedLessons: res.lessons });
    return res;
  }

  reconcileProjectMemoryWithModel(projectKey, projectModel = null) {
    const key = normalizeProjectKey(projectKey);
    if (key === GENERAL_PROJECT_KEY || !projectModel) return null;
    const mem = this.getProjectMemory(key);
    const reconciled = reconcileMemoryWithModel(mem, projectModel);
    if (!reconciled.changed) return reconciled;
    this.updateProjectMemory(key, { verifiedLessons: reconciled.memory.verifiedLessons });
    return reconciled;
  }

  selectRelevantMemory(projectKey, { query = '', targetFiles = [], limit = 6 } = {}) {
    const key = normalizeProjectKey(projectKey);
    if (key === GENERAL_PROJECT_KEY) {
      return { lessons: [], decisions: [], issues: [], rejected: [], appliedIds: [] };
    }
    const mem = this.getProjectMemory(key);
    return selectRelevantMemoryFromData(mem, { query, targetFiles, limit });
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
    const generalMsgs = this.getMessages(GENERAL_PROJECT_KEY, 500, { includeArchived: true });
    this.ensureWorkspace(targetKey, { projectId: project.id, projectName: project.name });

    // Migrate _general messages cleanly without deleting rows
    if (this.db) {
      this.db.run('UPDATE panel_messages SET project_key = ? WHERE project_key = ?', targetKey, GENERAL_PROJECT_KEY);
      this.db.run('UPDATE missions SET project_id = ? WHERE project_id = ? OR project_id IS NULL', targetKey, GENERAL_PROJECT_KEY);
    } else {
      const targetList = this.memMessages.get(targetKey) || [];
      for (const m of generalMsgs) {
        targetList.push({ ...m, projectKey: targetKey });
      }
      this.memMessages.set(targetKey, targetList);
      this.memMessages.set(GENERAL_PROJECT_KEY, []);
    }

    const genUi = generalWs.uiState || {};
    const targetWs = this.ensureWorkspace(targetKey);
    const mergedUi = {
      ...(targetWs.uiState || {}),
      ...genUi,
      discussionLedger: [
        ...((targetWs.uiState || {}).discussionLedger || []),
        ...(genUi.discussionLedger || []),
      ].slice(-40),
    };

    this.updateWorkspace(targetKey, {
      projectId: project.id,
      projectName: project.name,
      rollingSummary: generalWs.rollingSummary,
      modelMode: generalWs.modelMode,
      modelRef: generalWs.modelRef,
      fallbackAuto: generalWs.fallbackAuto,
      autonomyLevel: generalWs.autonomyLevel || 'ask',
      uiState: mergedUi,
      badges: generalWs.badges,
    });

    this.updateWorkspace(GENERAL_PROJECT_KEY, {
      rollingSummary: '',
      draft: '',
      uiState: { activeTab: 'chat', scrollTop: 0, intakeId: null, proposalId: null, discussionLedger: [], semanticSummary: null },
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
    archived: Boolean(row.archived),
    meta: safeParse(row.meta, null),
    createdAt: row.created_at,
  };
}

function safeParse(str, fallback) {
  try { return str ? JSON.parse(str) : fallback; } catch { return fallback; }
}

function dedupeStrings(arr) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(arr) ? arr : []) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function dedupeIds(arr) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(arr) ? arr : []) {
    if (item === null || item === undefined) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function mergeSemanticSummaryFromTurns(prev = {}, turns = []) {
  const goals = [...(prev.goals || [])];
  const userWants = [...(prev.userWants || [])];
  const decisions = [...(prev.decisions || [])];
  const rejectedIdeas = [...(prev.rejectedIdeas || [])];
  const openQuestions = [...(prev.openQuestions || [])];

  for (const m of turns) {
    const txt = redactText(String(m?.content || '').replace(/\s+/g, ' ').trim());
    if (!txt) continue;
    if (m.role === 'user') {
      if (/\?|why|how|should we|tại sao|như thế nào|hay là|nên/i.test(txt)) {
        openQuestions.push(txt.slice(0, 220));
      }
      if (/không dùng|bỏ|đừng|reject|avoid|not use|tránh|skip/i.test(txt)) {
        rejectedIdeas.push(txt.slice(0, 220));
      }
      if (/chốt|quyết định|dùng|prefer|must|cần|muốn|want|build|tạo/i.test(txt)) {
        userWants.push(txt.slice(0, 240));
      }
      if (goals.length < 3 && txt.length >= 12) goals.push(txt.slice(0, 200));
    } else if (m.role === 'assistant') {
      if (/decided|approved|chốt|đã quyết|selected approach|phương án/i.test(txt)) {
        decisions.push(txt.slice(0, 220));
      }
    }
  }

  return {
    goals: dedupeStrings(goals).slice(-8),
    userWants: dedupeStrings(userWants).slice(-14),
    decisions: dedupeStrings(decisions).slice(-14),
    rejectedIdeas: dedupeStrings(rejectedIdeas).slice(-12),
    openQuestions: dedupeStrings(openQuestions).slice(-10),
    archivedTurnsCount: Number(prev.archivedTurnsCount || 0) + turns.length,
    updatedAt: new Date().toISOString(),
  };
}

function extractTopicDeterministic({ userText = '', assistantText = '', existingLedger = [], messageIds = [] }) {
  const clean = String(userText || '').trim();
  const isRejection = /bỏ|không cần|drop|forget|skip|cancel that/i.test(clean);
  const words = clean.toLowerCase().split(/\s+/).filter((w) => w.length >= 3).slice(0, 6);
  // Match existing open topic if >= 2 keywords overlap
  let matched = null;
  for (const t of [...existingLedger].reverse()) {
    if (t.status === 'dropped' || t.status === 'approved') continue;
    const topicText = `${t.topic} ${(t.userWants || []).join(' ')}`.toLowerCase();
    const overlap = words.filter((w) => topicText.includes(w)).length;
    if (overlap >= 2 || (words.length === 1 && overlap === 1)) {
      matched = t;
      break;
    }
  }
  const topicTitle = matched?.topic || clean.slice(0, 90);
  const id = matched?.id || `topic_${createHash('sha1').update(topicTitle.toLowerCase()).digest('hex').slice(0, 8)}`;
  const openQuestions = [];
  if (/[?？]/.test(clean)) openQuestions.push(clean.slice(0, 200));
  const decisions = [];
  if (/chốt|đồng ý|dùng|prefer|decided|use\s+/i.test(clean)) decisions.push(clean.slice(0, 200));
  const rejected = [];
  if (/không dùng|bỏ|tránh|reject|don't use|no\s+/i.test(clean)) rejected.push(clean.slice(0, 200));

  return {
    id,
    topic: topicTitle,
    userWants: clean && !isRejection ? [clean.slice(0, 220)] : [],
    decisions,
    openQuestions,
    rejected,
    status: isRejection ? 'dropped' : (/plan|đề xuất|propos/i.test(String(assistantText || '')) ? 'drafted' : (matched?.status || 'open')),
    sourceMessageIds: messageIds,
  };
}

function stripSensitivePreferenceFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (SENSITIVE_PREF_KEY_RE.test(k)) continue;
    if (typeof v === 'string' && SENSITIVE_PREF_KEY_RE.test(v)) continue;
    out[k] = v;
  }
  return out;
}

function summarizeActivePreferences(prefs) {
  const out = {};
  if (prefs.language) out.language = prefs.language;
  if (prefs.techLevel) out.techLevel = prefs.techLevel;
  if (prefs.commonAppTypes?.length) out.commonAppTypes = prefs.commonAppTypes;
  if (prefs.designPrefs && Object.keys(prefs.designPrefs).length) out.designPrefs = prefs.designPrefs;
  if (prefs.featurePrefs?.length) out.featurePrefs = prefs.featurePrefs;
  if (prefs.techHabits && Object.keys(prefs.techHabits).length) out.techHabits = prefs.techHabits;
  if (prefs.explanationTone) out.explanationTone = prefs.explanationTone;
  if (prefs.alwaysAskBefore?.length) out.alwaysAskBefore = prefs.alwaysAskBefore;
  return Object.keys(out).length ? out : null;
}

function buildPreferenceNotice(active) {
  const parts = [];
  if (active.featurePrefs?.length) parts.push(`features: ${active.featurePrefs.slice(0, 4).join(', ')}`);
  if (active.designPrefs && Object.keys(active.designPrefs).length) parts.push(`design: ${JSON.stringify(active.designPrefs).slice(0, 120)}`);
  if (active.techHabits && Object.keys(active.techHabits).length) parts.push(`tech: ${JSON.stringify(active.techHabits).slice(0, 120)}`);
  return parts.length ? `Using your saved preferences (${parts.join(' | ')}). Explicit prompt instructions always override defaults.` : null;
}

function collectMissionFiles(mission) {
  const set = new Set();
  for (const t of mission?.tasks || []) {
    for (const f of t.result?.filesChanged || []) set.add(f);
  }
  return [...set];
}

export function hashSourceManifest(files = []) {
  const h = createHash('sha256');
  for (const f of [...files].sort()) h.update(String(f)).update('\n');
  return h.digest('hex').slice(0, 16);
}

/**
 * Admit a lesson into verifiedLessons ONLY when explicitly verified with evidence IDs,
 * redacted against secrets, and deduplicated by signature/summary.
 */
export function admitVerifiedLesson(existingLessons = [], lesson = {}, { projectModel = null } = {}) {
  const list = Array.isArray(existingLessons) ? [...existingLessons] : [];
  if (!lesson || typeof lesson !== 'object') return { accepted: false, reason: 'invalid_lesson', lessons: list };
  if (lesson.verified !== true) return { accepted: false, reason: 'not_verified', lessons: list };
  const evidenceIds = Array.isArray(lesson.evidenceIds)
    ? [...new Set(lesson.evidenceIds.map(String).filter(Boolean))].slice(0, 20)
    : [];
  if (!evidenceIds.length) return { accepted: false, reason: 'missing_evidence_ids', lessons: list };

  const kind = VERIFIED_LESSON_KINDS.includes(lesson.kind) ? lesson.kind : 'verified_fix';
  const summary = redactText(String(lesson.summary || '').trim()).slice(0, 320);
  if (summary.length < 4) return { accepted: false, reason: 'empty_summary', lessons: list };

  const files = Array.isArray(lesson.files)
    ? [...new Set(lesson.files.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))].slice(0, 20)
    : [];
  const tags = Array.isArray(lesson.tags)
    ? [...new Set(lesson.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean))].slice(0, 12)
    : [];
  const sig = createHash('sha256').update(`${kind}|${summary.toLowerCase()}|${lesson.fingerprint || ''}`).digest('hex').slice(0, 12);
  const now = new Date().toISOString();

  const existingIdx = list.findIndex((item) => item && (item.signature === sig || (lesson.id && item.id === lesson.id)));
  const record = redactDeep({
    id: lesson.id || `lsn_${sig}`,
    signature: sig,
    kind,
    summary,
    files,
    tags,
    strategy: lesson.strategy ? String(lesson.strategy).slice(0, 60) : null,
    avoidStrategy: lesson.avoidStrategy ? String(lesson.avoidStrategy).slice(0, 60) : null,
    fingerprint: lesson.fingerprint ? String(lesson.fingerprint).slice(0, 120) : null,
    evidenceIds,
    verified: true,
    stale: false,
    source: String(lesson.source || 'agent').slice(0, 80),
    sourceHash: projectModel?.sourceHash || lesson.sourceHash || null,
    hits: existingIdx >= 0 ? Number(list[existingIdx]?.hits || 1) + 1 : 1,
    createdAt: existingIdx >= 0 ? (list[existingIdx]?.createdAt || now) : now,
    updatedAt: now,
  });

  if (existingIdx >= 0) {
    list[existingIdx] = record;
  } else {
    list.push(record);
  }
  return {
    accepted: true,
    lesson: record,
    deduplicated: existingIdx >= 0,
    lessons: list.slice(-50),
  };
}

/**
 * Reconcile verifiedLessons against live ProjectModel files so deleted-file lessons become stale.
 */
export function reconcileMemoryWithModel(mem = {}, projectModel = null) {
  const safeMem = { ...emptyProjectMemory(), ...(mem && typeof mem === 'object' ? mem : {}) };
  if (!projectModel || !Array.isArray(projectModel.files) || !projectModel.files.length) {
    return { changed: false, staleCount: 0, memory: safeMem };
  }
  const fileSet = new Set(projectModel.files.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')));
  let changed = false;
  let staleCount = 0;
  const nextLessons = (Array.isArray(safeMem.verifiedLessons) ? safeMem.verifiedLessons : []).map((l) => {
    if (!l || typeof l !== 'object') return l;
    const files = Array.isArray(l.files) ? l.files.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean) : [];
    const shouldBeStale = files.length > 0 && files.every((f) => !fileSet.has(f));
    if (shouldBeStale) staleCount += 1;
    if (Boolean(l.stale) !== shouldBeStale) {
      changed = true;
      return { ...l, stale: shouldBeStale, reconciledAt: new Date().toISOString() };
    }
    return l;
  });
  return {
    changed,
    staleCount,
    memory: { ...safeMem, verifiedLessons: nextLessons },
  };
}

/**
 * Deterministically select only the highest-relevance verified lessons, decisions, issues, and rejections.
 */
export function selectRelevantMemoryFromData(mem = {}, { query = '', targetFiles = [], limit = 6 } = {}) {
  const m = { ...emptyProjectMemory(), ...(mem && typeof mem === 'object' ? mem : {}) };
  const tokens = tokenizeQuery(query);
  const targets = new Set((Array.isArray(targetFiles) ? targetFiles : []).map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean));
  const scoreText = (text = '', files = []) => {
    let s = 0;
    const tTokens = tokenizeQuery(text);
    for (const tok of tokens) {
      if (tTokens.includes(tok)) s += 2;
    }
    for (const f of (Array.isArray(files) ? files : [])) {
      if (targets.has(String(f || '').replace(/\\/g, '/').replace(/^\.\//, ''))) s += 4;
    }
    return s;
  };

  const lessons = (Array.isArray(m.verifiedLessons) ? m.verifiedLessons : [])
    .filter((l) => l && l.verified === true && l.stale !== true)
    .map((l) => ({ item: l, score: scoreText(`${l.summary || ''} ${(l.tags || []).join(' ')} ${l.kind || ''}`, l.files) + (l.kind === 'avoid_mistake' ? 0.5 : 0) }))
    .filter((x) => x.score > 0 || (tokens.length === 0 && targets.size === 0))
    .sort((a, b) => b.score - a.score || String(b.item.updatedAt || '').localeCompare(String(a.item.updatedAt || '')))
    .slice(0, Math.max(1, Number(limit || 6)))
    .map((x) => x.item);

  const decisions = (Array.isArray(m.decisions) ? m.decisions : [])
    .map((d) => ({ item: d, score: scoreText(`${d?.decision || ''} ${d?.reason || ''}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.item);

  const issues = (Array.isArray(m.knownIssues) ? m.knownIssues : [])
    .filter((i) => i && i.status !== 'resolved')
    .map((i) => ({ item: i, score: scoreText(`${i?.summary || i?.title || ''} ${i?.rootCause || ''}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.item);

  const rejected = (Array.isArray(m.rejectedApproaches) ? m.rejectedApproaches : [])
    .map((r) => ({ item: r, score: scoreText(typeof r === 'string' ? r : `${r?.approach || ''} ${r?.reason || ''}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.item);

  return {
    lessons,
    decisions,
    issues,
    rejected,
    appliedIds: lessons.map((l) => l.id).filter(Boolean),
  };
}

export async function loadRelevantMemoryFromDisk(projectDir, { query = '', targetFiles = [], limit = 6 } = {}) {
  if (!projectDir) return { lessons: [], decisions: [], issues: [], rejected: [], appliedIds: [], raw: null };
  try {
    const jsonPath = path.join(projectDir, 'metadata', 'project-memory.json');
    const raw = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
    const clean = redactDeep({ ...emptyProjectMemory(), ...raw });
    return { ...selectRelevantMemoryFromData(clean, { query, targetFiles, limit }), raw: clean };
  } catch {
    return { lessons: [], decisions: [], issues: [], rejected: [], appliedIds: [], raw: null };
  }
}

export async function recordVerifiedLessonToDisk(projectDir, lesson = {}, { projectModel = null, projectName = 'Project' } = {}) {
  if (!projectDir) return { accepted: false, reason: 'missing_project_dir' };
  const jsonPath = path.join(projectDir, 'metadata', 'project-memory.json');
  const mdPath = path.join(projectDir, 'metadata', 'project-memory.md');
  let current = emptyProjectMemory();
  try {
    const existing = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
    if (existing && typeof existing === 'object') current = redactDeep({ ...emptyProjectMemory(), ...existing });
  } catch { /* create new */ }
  const res = admitVerifiedLesson(current.verifiedLessons || [], lesson, { projectModel });
  if (!res.accepted) return res;
  const next = { ...current, verifiedLessons: res.lessons, updatedAt: new Date().toISOString() };
  try {
    await fs.mkdir(path.dirname(jsonPath), { recursive: true });
    await fs.writeFile(jsonPath, JSON.stringify(next, null, 2), 'utf8');
    await fs.writeFile(mdPath, formatProjectMemoryMarkdown(next, projectName), 'utf8');
  } catch { /* non-fatal */ }
  return res;
}

export default PanelMemory;
