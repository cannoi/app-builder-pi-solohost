/**
 * Shared SQLite Repository Layer using built-in node:sqlite (Node >= 22.5).
 * Idempotent migrations, search/filter/sort/pagination, and JSON backup/restore.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function resolveDataDir() {
  const configured = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.resolve(process.cwd(), 'data'));
  fs.mkdirSync(configured, { recursive: true });
  return configured;
}

export function openAppDatabase({ dataDir = resolveDataDir(), blueprint = null } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');

  const migrations = [
    {
      name: '001_core_tables',
      sql: `
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          applied_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_records (
          id TEXT PRIMARY KEY,
          entity TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          data_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_app_records_entity_updated ON app_records(entity, updated_at DESC);
        CREATE TABLE IF NOT EXISTS app_users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'member',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `,
    },
  ];

  // Ensure schema_migrations exists before querying it
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TEXT NOT NULL);`);
  const checkMig = db.prepare('SELECT name FROM schema_migrations WHERE name = ?');
  const insertMig = db.prepare('INSERT OR IGNORE INTO schema_migrations (name, applied_at) VALUES (?, ?)');

  for (const mig of migrations) {
    const existing = checkMig.get(mig.name);
    if (!existing) {
      db.exec(mig.sql);
      insertMig.run(mig.name, new Date().toISOString());
    }
  }

  // Idempotent blueprint migration tracking
  if (blueprint && Array.isArray(blueprint.entities)) {
    const migName = `bp_${blueprint.blueprintHash || 'default'}`;
    if (!checkMig.get(migName)) {
      insertMig.run(migName, new Date().toISOString());
    }
  }

  const getSettingStmt = db.prepare('SELECT value FROM app_settings WHERE key = ?');
  const setSettingStmt = db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  );

  function getSetting(key, fallback = null) {
    const row = getSettingStmt.get(String(key));
    return row ? row.value : fallback;
  }

  function setSetting(key, value) {
    setSettingStmt.run(String(key), String(value), new Date().toISOString());
  }

  function seedIfEmpty(defaultEntity, seedRows = []) {
    if (!Array.isArray(seedRows) || seedRows.length === 0) return 0;
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM app_records WHERE entity = ?').get(defaultEntity);
    if (countRow && countRow.cnt > 0) return 0;
    if (getSetting(`seeded_${defaultEntity}`) === '1') return 0;
    let added = 0;
    for (const item of seedRows) {
      createRecord(defaultEntity, item);
      added += 1;
    }
    setSetting(`seeded_${defaultEntity}`, '1');
    return added;
  }

  function syncSeedByKey(defaultEntity, seedRows = [], matchField = 'sku') {
    if (!Array.isArray(seedRows) || seedRows.length === 0) return 0;
    const existing = listRecords(defaultEntity, { page: 1, pageSize: 500 }).items || [];
    const seen = new Set(existing.map((r) => String(r[matchField] || r.name || '').trim().toLowerCase()).filter(Boolean));
    let added = 0;
    for (const item of seedRows) {
      const k = String(item?.[matchField] || item?.name || '').trim().toLowerCase();
      if (k && seen.has(k)) continue;
      createRecord(defaultEntity, item);
      if (k) seen.add(k);
      added += 1;
    }
    return added;
  }

  function extractTitle(data) {
    return String(
      data.name || data.title || data.guest_name || data.player_name || data.patient_name || data.email || data.id || 'Item',
    ).slice(0, 160);
  }

  function hydrateRow(row) {
    if (!row) return null;
    let data = {};
    try { data = JSON.parse(row.data_json || '{}'); } catch {}
    return {
      ...data,
      id: row.id,
      entity: row.entity,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function listRecords(entity, { q = '', status = '', sort = 'updated_desc', page = 1, pageSize = 20 } = {}) {
    const rows = db.prepare('SELECT * FROM app_records WHERE entity = ?').all(entity).map(hydrateRow);
    const searchLower = String(q || '').trim().toLowerCase();
    const statusClean = String(status || '').trim().toLowerCase();
    let filtered = rows.filter((item) => {
      if (statusClean && String(item.status || '').toLowerCase() !== statusClean) return false;
      if (!searchLower) return true;
      return JSON.stringify(item).toLowerCase().includes(searchLower);
    });

    filtered.sort((a, b) => {
      if (sort === 'title_asc') return extractTitle(a).localeCompare(extractTitle(b));
      if (sort === 'updated_asc') return String(a.updated_at).localeCompare(String(b.updated_at));
      return String(b.updated_at).localeCompare(String(a.updated_at));
    });

    const p = Math.max(1, Number(page) || 1);
    const ps = Math.max(1, Math.min(100, Number(pageSize) || 20));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / ps));
    const items = filtered.slice((p - 1) * ps, p * ps);
    return { items, total, page: p, pageSize: ps, totalPages };
  }

  function getRecord(entity, id) {
    const row = db.prepare('SELECT * FROM app_records WHERE entity = ? AND id = ?').get(entity, String(id));
    return hydrateRow(row);
  }

  function createRecord(entity, payload = {}) {
    const now = new Date().toISOString();
    const id = String(payload.id || `rec_${randomUUID().slice(0, 10)}`);
    const clean = { ...payload };
    delete clean.id;
    delete clean.entity;
    delete clean.created_at;
    delete clean.updated_at;
    const title = extractTitle(clean);
    const status = String(clean.status || 'active');
    db.prepare(
      'INSERT INTO app_records (id, entity, title, status, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, entity, title, status, JSON.stringify(clean), now, now);
    return getRecord(entity, id);
  }

  function updateRecord(entity, id, patch = {}) {
    const existing = getRecord(entity, id);
    if (!existing) return null;
    const merged = { ...existing, ...patch };
    delete merged.id;
    delete merged.entity;
    delete merged.created_at;
    delete merged.updated_at;
    const now = new Date().toISOString();
    const title = extractTitle(merged);
    const status = String(merged.status || existing.status || 'active');
    db.prepare('UPDATE app_records SET title = ?, status = ?, data_json = ?, updated_at = ? WHERE entity = ? AND id = ?')
      .run(title, status, JSON.stringify(merged), now, entity, String(id));
    return getRecord(entity, id);
  }

  function deleteRecord(entity, id) {
    const res = db.prepare('DELETE FROM app_records WHERE entity = ? AND id = ?').run(entity, String(id));
    return Number(res.changes || 0) > 0;
  }

  function exportBackup() {
    const records = db.prepare('SELECT * FROM app_records ORDER BY created_at ASC').all().map((r) => ({
      id: r.id,
      entity: r.entity,
      title: r.title,
      status: r.status,
      data: JSON.parse(r.data_json || '{}'),
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
    const settings = db.prepare('SELECT key, value FROM app_settings').all();
    return {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      dbPath,
      records,
      settings,
    };
  }

  function restoreBackup(backup = {}) {
    if (!backup || !Array.isArray(backup.records)) {
      throw Object.assign(new Error('Invalid backup format: records[] missing'), { code: 'INVALID_BACKUP' });
    }
    const upsertRec = db.prepare(
      `INSERT INTO app_records (id, entity, title, status, data_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         entity = excluded.entity,
         title = excluded.title,
         status = excluded.status,
         data_json = excluded.data_json,
         updated_at = excluded.updated_at`,
    );
    let restored = 0;
    for (const r of backup.records) {
      if (!r?.id || !r?.entity) continue;
      const now = new Date().toISOString();
      upsertRec.run(
        String(r.id),
        String(r.entity),
        String(r.title || 'Item'),
        String(r.status || 'active'),
        JSON.stringify(r.data || {}),
        String(r.created_at || now),
        String(r.updated_at || now),
      );
      restored += 1;
    }
    if (Array.isArray(backup.settings)) {
      for (const s of backup.settings) {
        if (s?.key) setSetting(s.key, s.value ?? '');
      }
    }
    return { ok: true, restored };
  }

  function ping() {
    const row = db.prepare('SELECT 1 AS ok').get();
    return row?.ok === 1;
  }

  function stats(entity) {
    const rows = db.prepare('SELECT status, data_json FROM app_records WHERE entity = ?').all(entity);
    const byStatus = {};
    for (const r of rows) {
      byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    }
    return { total: rows.length, byStatus };
  }

  function close() {
    try { db.close(); } catch {}
  }

  return {
    db,
    dbPath,
    dataDir,
    ping,
    getSetting,
    setSetting,
    seedIfEmpty,
    syncSeedByKey,
    listRecords,
    getRecord,
    createRecord,
    updateRecord,
    deleteRecord,
    exportBackup,
    restoreBackup,
    stats,
    close,
  };
}
