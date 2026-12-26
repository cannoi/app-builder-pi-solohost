import fs from 'node:fs/promises';
import path from 'node:path';
import { copyDir, ensureDir, snapshotCopyFilter, listFiles, dirSizeBytes } from '../utils/fsx.js';
import { uuid } from '../utils/ids.js';
import { walkManifest } from '../engineering/checkpoints/store.js';

/** Snapshot reasons that retention must never delete (D-05). */
export const PROTECTED_SNAPSHOT_REASON = /^(after-generate|after-template-instantiate|release|manual|user|pre-rollback|version|before-improve|before-improve-eng|pre-archive|pre-restore|safety)/i;

/** Reasons that must NEVER be deduplicated or evicted by retention. */
const PERMANENT_SNAPSHOT_REASON = /^(after-generate|after-template-instantiate|release|manual|user|pre-rollback|version|pre-archive|pre-restore|safety)/i;
const AUTO_PRE_IMPROVE_REASON = /^before-improve(?:-eng)?$/i;
const MAX_AUTO_PRE_IMPROVE = 2;

export function isProtectedSnapshot(row) {
  const reason = String(row?.reason || '');
  return PROTECTED_SNAPSHOT_REASON.test(reason) || /(^|[-_])(release|manual|user)/i.test(reason);
}

function manifestFingerprint(manifest = []) {
  if (!Array.isArray(manifest) || !manifest.length) return '';
  return manifest
    .filter((m) => m && m.path && m.path !== '.snapshot-files.json')
    .map((m) => `${m.path}:${m.hash || m.sha256 || m.size || ''}`)
    .sort()
    .join('\n');
}

export class SnapshotStore {
  constructor({ cfg, db, log }) {
    this.cfg = cfg;
    this.db = db;
    this.log = log;
    this.sourceResolver = null;
  }

  setSourceResolver(resolver) {
    this.sourceResolver = typeof resolver === 'function' ? resolver : null;
  }

  sourceDir(slug) {
    return this.sourceResolver?.(slug) || path.join(this.cfg.projectsDir, slug, 'source');
  }

  async create(project, reason = 'manual') {
    const src = this.sourceDir(project.slug);
    const reasonStr = String(reason || 'manual');
    const isPermanent = PERMANENT_SNAPSHOT_REASON.test(reasonStr) || /(^|[-_])(release|manual|user)/i.test(reasonStr);
    let srcManifest = null;
    if (!isPermanent && this.db?.get) {
      try {
        srcManifest = await walkManifest(src).catch(() => null);
        const srcFp = manifestFingerprint(srcManifest);
        if (srcFp) {
          const latest = this.db.get(
            'SELECT * FROM snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
            project.id,
          );
          if (latest?.path) {
            const raw = await fs.readFile(path.join(latest.path, '.snapshot-files.json'), 'utf8').catch(() => '');
            if (raw) {
              const prev = JSON.parse(raw);
              if (manifestFingerprint(prev?.manifest) === srcFp) {
                return { id: latest.id, path: latest.path, reason: latest.reason, reused: true };
              }
            }
          }
        }
      } catch { /* fall through and create a fresh snapshot */ }
    }
    const id = uuid();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(this.cfg.projectsDir, project.slug, 'snapshots', `${stamp}-${reasonStr}`);
    await ensureDir(dest);
    await copyDir(src, dest, { filter: snapshotCopyFilter });
    try {
      const files = await listFiles(dest);
      // Manifest with hashes (checkpoints/store.js walkManifest) so restore/diff can verify content.
      const manifest = srcManifest || await walkManifest(dest).catch(() => []);
      await fs.writeFile(path.join(dest, '.snapshot-files.json'), JSON.stringify({ files, manifest: manifest.filter((m) => m.path !== '.snapshot-files.json'), reason: reasonStr, at: new Date().toISOString() }));
    } catch { /* non-fatal */ }
    this.db.run(
      'INSERT INTO snapshots(id,project_id,reason,path,created_at) VALUES(?,?,?,?,?)',
      id, project.id, reasonStr, dest, new Date().toISOString(),
    );
    try { await this.pruneRetention(project.id, Number(this.cfg?.snapshotsKeep || 10)); } catch { /* ignore */ }
    return { id, path: dest, reason: reasonStr };
  }

  // ---------------------------------------------------------------------------------------------------------
  // Versions: user-visible, clean (no node_modules/.env/logs) copies of the app taken BEFORE a plan runs.
  // Metadata (including the full prompt the user typed) lives in <project>/versions.json, outside the snapshot
  // folder so a restore never copies it into the app. Versions are protected from retention and are only deleted
  // when the user explicitly asks (deleteVersion).
  // ---------------------------------------------------------------------------------------------------------
  versionsFile(project) { return path.join(this.cfg.projectsDir, project.slug, 'versions.json'); }

  async readVersionMeta(project) {
    try { const d = JSON.parse(await fs.readFile(this.versionsFile(project), 'utf8')); return d && typeof d === 'object' ? d : {}; } catch { return {}; }
  }

  async writeVersionMeta(project, meta) {
    const file = this.versionsFile(project);
    await ensureDir(path.dirname(file));
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(meta, null, 2));
    await fs.rename(tmp, file);
  }

  /** Create a user-visible version. trigger: 'plan' | 'manual' | 'restore'. Never throws away anything. */
  async createVersion(project, { trigger = 'manual', label = '', prompt = '', missionId = '', planOutline = [] } = {}) {
    const snap = await this.create(project, `version-${trigger}`);
    const files = await listFiles(snap.path).catch(() => []);
    const bytes = await dirSizeBytes(snap.path).catch(() => 0);
    const meta = await this.readVersionMeta(project);
    meta[snap.id] = {
      id: snap.id,
      trigger,
      label: String(label || '').slice(0, 160),
      prompt: String(prompt || '').slice(0, 20000),
      missionId: String(missionId || ''),
      planOutline: (Array.isArray(planOutline) ? planOutline : []).map((x) => String(x).slice(0, 160)).slice(0, 20),
      fileCount: files.filter((f) => f !== '.snapshot-files.json').length,
      bytes,
      createdAt: new Date().toISOString(),
    };
    await this.writeVersionMeta(project, meta);
    return { ...meta[snap.id], path: snap.path };
  }

  async hasVersionForMission(project, missionId) {
    if (!missionId) return false;
    const meta = await this.readVersionMeta(project);
    return Object.values(meta).some((m) => m.missionId === missionId && m.trigger === 'plan');
  }

  /** Oldest → newest numbering (v1, v2…), returned newest first. Includes the original baseline as "initial". */
  async listVersions(project) {
    const meta = await this.readVersionMeta(project);
    const rows = this.list(project.id) || [];
    const byAge = [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const baseline = byAge.find((r) => /^(after-generate|after-template-instantiate)/i.test(String(r.reason || '')));
    const picked = byAge.filter((r) => meta[r.id] || r.id === baseline?.id);
    return picked.map((r, i) => {
      const m = meta[r.id] || { id: r.id, trigger: 'initial', label: '', prompt: '', planOutline: [], fileCount: null, bytes: null, createdAt: r.created_at };
      return { number: i + 1, id: r.id, trigger: m.trigger, label: m.label, createdAt: m.createdAt || r.created_at, fileCount: m.fileCount, bytes: m.bytes, hasPrompt: Boolean(m.prompt), exists: true };
    }).reverse();
  }

  async getVersion(project, versionId) {
    const list = await this.listVersions(project);
    const v = list.find((x) => x.id === versionId);
    if (!v) return null;
    const meta = (await this.readVersionMeta(project))[versionId] || {};
    return { ...v, prompt: meta.prompt || '', planOutline: meta.planOutline || [], missionId: meta.missionId || '' };
  }

  /** Only called from an explicit user action. */
  async deleteVersion(project, versionId) {
    const row = this.db.get('SELECT * FROM snapshots WHERE id = ? AND project_id = ?', versionId, project.id);
    if (!row) throw new Error('Version not found');
    await fs.rm(row.path, { recursive: true, force: true });
    this.db.run('DELETE FROM snapshots WHERE id = ?', versionId);
    const meta = await this.readVersionMeta(project);
    delete meta[versionId];
    await this.writeVersionMeta(project, meta);
    return { ok: true };
  }

  list(projectId) {
    return this.db.all(
      'SELECT * FROM snapshots WHERE project_id = ? ORDER BY created_at DESC',
      projectId,
    );
  }

  /**
   * Retention (D-05): never delete protected reasons (after-generate, release*, manual*, user*, pre-rollback)
   * or the very first snapshot (the original baseline); keep the newest snapshots up to `keep` in total
   * (at least one newest). Deletion is awaited and freed bytes are logged. Returns { removed, freedBytes }.
   * The return value is also usable as a number (removed count) for older callers.
   */
  async pruneRetention(projectId, keep = 10) {
    const rows = this.list(projectId);
    if (!Array.isArray(rows) || rows.length <= keep) return 0;
    const byAge = [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const keepIds = new Set();
    let autoPreImproveKept = 0;
    for (const r of rows) { // rows are newest first
      const reason = String(r?.reason || '');
      const permanent = PERMANENT_SNAPSHOT_REASON.test(reason) || /(^|[-_])(release|manual|user)/i.test(reason);
      if (permanent) {
        keepIds.add(r.id);
      } else if (AUTO_PRE_IMPROVE_REASON.test(reason) && autoPreImproveKept < MAX_AUTO_PRE_IMPROVE) {
        keepIds.add(r.id);
        autoPreImproveKept += 1;
      }
    }
    if (byAge[0]) keepIds.add(byAge[0].id);
    const newestBudget = Math.max(0, keep - keepIds.size);
    let added = 0;
    for (const r of rows) { // rows are newest first
      if (added >= newestBudget) break;
      if (keepIds.has(r.id)) continue;
      if (AUTO_PRE_IMPROVE_REASON.test(String(r?.reason || ''))) continue;
      keepIds.add(r.id);
      added += 1;
    }
    let removed = 0;
    let freedBytes = 0;
    for (const row of rows) {
      if (keepIds.has(row.id)) continue;
      try {
        const size = await dirSizeBytes(row.path).catch(() => 0);
        await fs.rm(row.path, { recursive: true, force: true });
        this.db.run('DELETE FROM snapshots WHERE id = ?', row.id);
        freedBytes += size;
        removed += 1;
      } catch (err) {
        this.log?.warn?.('Snapshot retention could not delete a snapshot', { id: row.id, error: String(err?.message || err) });
      }
    }
    if (removed) this.log?.info?.('Snapshot retention', { projectId, removed, freedBytes });
    this.lastPrune = { removed, freedBytes };
    return removed;
  }

  async restore(project, snapshotId) {
    const row = this.db.get(
      'SELECT * FROM snapshots WHERE id = ? AND project_id = ?',
      snapshotId, project.id,
    );
    if (!row) throw new Error('Snapshot not found');
    const dest = this.sourceDir(project.slug);
    try {
      const pre = path.join(this.cfg.projectsDir, project.slug, 'snapshots', `pre-rollback-${Date.now()}`);
      await ensureDir(pre);
      await copyDir(dest, pre, { filter: snapshotCopyFilter });
    } catch { /* ignore */ }
    await copyDir(row.path, dest, { filter: snapshotCopyFilter });
    try {
      const raw = await fs.readFile(path.join(row.path, '.snapshot-files.json'), 'utf8');
      const { files: snapFiles } = JSON.parse(raw);
      const allowed = new Set((snapFiles || []).filter((f) => f !== '.snapshot-files.json'));
      const current = await listFiles(dest);
      for (const rel of current) {
        if (rel === '.snapshot-files.json') continue;
        if (!allowed.has(rel)) {
          await fs.unlink(path.join(dest, rel)).catch(() => {});
        }
      }
    } catch { /* old snapshots without manifest */ }
    return row;
  }
}
