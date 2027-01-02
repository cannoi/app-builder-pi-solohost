import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'factory.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  const wrapped = wrap(db);
  wrapped.pruneRetention();
  return wrapped;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      idea TEXT NOT NULL,
      status TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '0.1.0',
      stack TEXT,
      manifest TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      stage TEXT,
      payload TEXT,
      result TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      stage TEXT,
      status TEXT,
      message TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS job_ai_token_usage (
      job_id TEXT PRIMARY KEY,
      max_tokens INTEGER NOT NULL,
      used_tokens INTEGER NOT NULL DEFAULT 0,
      provider_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_tokens INTEGER NOT NULL DEFAULT 0,
      ai_calls INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS job_ai_token_reservations (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      estimated_tokens INTEGER NOT NULL,
      estimated_input_tokens INTEGER NOT NULL,
      max_output_tokens INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(job_id) REFERENCES job_ai_token_usage(job_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_job_ai_token_reservations_job ON job_ai_token_reservations(job_id);
    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      reason TEXT,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS builds (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT,
      status TEXT NOT NULL,
      steps TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS test_results (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT,
      status TEXT NOT NULL,
      report TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS releases (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      version TEXT NOT NULL,
      notes TEXT,
      github_url TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      task TEXT,
      provider TEXT,
      model TEXT,
      success INTEGER,
      duration_ms INTEGER,
      tokens INTEGER,
      error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS panel_workspaces (
      project_key TEXT PRIMARY KEY,
      project_id TEXT,
      project_name TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      model_mode TEXT NOT NULL DEFAULT 'auto',
      model_ref TEXT DEFAULT '',
      fallback_auto INTEGER NOT NULL DEFAULT 1,
      draft TEXT DEFAULT '',
      ui_state TEXT,
      rolling_summary TEXT DEFAULT '',
      digest TEXT,
      badges TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS panel_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_key TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      source TEXT,
      used_fallback INTEGER DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      meta TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_panel_messages_key ON panel_messages(project_key, id);
    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      goal TEXT,
      brief TEXT,
      status TEXT,
      plan_version INTEGER DEFAULT 1,
      plan_hash TEXT,
      plan_spec TEXT,
      approval TEXT,
      acceptance TEXT,
      language TEXT,
      panel_model TEXT,
      budget TEXT,
      usage TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_missions_project ON missions(project_id, updated_at);
    CREATE TABLE IF NOT EXISTS mission_tasks (
      id TEXT PRIMARY KEY,
      mission_id TEXT,
      plan_version INTEGER,
      ord INTEGER,
      title TEXT,
      spec TEXT,
      depends_on TEXT,
      risk TEXT,
      status TEXT,
      attempts INTEGER DEFAULT 0,
      job_id TEXT,
      result TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mission_tasks_mission ON mission_tasks(mission_id, plan_version, ord);
    CREATE TABLE IF NOT EXISTS mission_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mission_id TEXT,
      task_id TEXT,
      kind TEXT,
      message TEXT,
      data TEXT,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mission_events_mission ON mission_events(mission_id, id);
  `);
  // Safe additive migrations for existing databases (ignore if column already exists)
  const safeAddColumn = (table, column, ddl) => {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (!cols.includes(column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    } catch {
      // ignore duplicate / locked / older sqlite quirks
    }
  };
  safeAddColumn('panel_workspaces', 'autonomy_level', "autonomy_level TEXT NOT NULL DEFAULT 'ask'");
  safeAddColumn('panel_messages', 'archived', 'archived INTEGER NOT NULL DEFAULT 0');
  safeAddColumn('missions', 'plan_hash', 'plan_hash TEXT');
  safeAddColumn('missions', 'plan_spec', 'plan_spec TEXT');
  safeAddColumn('missions', 'approval', 'approval TEXT');
  safeAddColumn('missions', 'acceptance', 'acceptance TEXT');
  safeAddColumn('missions', 'evidence_pack', 'evidence_pack TEXT');
  safeAddColumn('jobs', 'retry_at', 'retry_at TEXT');
  safeAddColumn('jobs', 'retry_count', 'retry_count INTEGER NOT NULL DEFAULT 0');
  safeAddColumn('jobs', 'max_retries', 'max_retries INTEGER NOT NULL DEFAULT 3');
  safeAddColumn('jobs', 'retry_reason', 'retry_reason TEXT');
  safeAddColumn('jobs', 'retry_meta', 'retry_meta TEXT');
  safeAddColumn('jobs', 'idempotency_key', 'idempotency_key TEXT');
  safeAddColumn('jobs', 'last_progress_at', 'last_progress_at TEXT');
  safeAddColumn('jobs', 'run_generation', 'run_generation INTEGER NOT NULL DEFAULT 0');
  safeAddColumn('job_events', 'meta', 'meta TEXT');
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_retry ON jobs(status, retry_at);'); } catch { /* ignore */ }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_idempotency ON jobs(idempotency_key);'); } catch { /* ignore */ }

  // FTS5 full-text search index for panel_messages (safe fallback if SQLite omits FTS5)
  try {
    const ftsExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='panel_messages_fts'").get();
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS panel_messages_fts USING fts5(
        content,
        project_key UNINDEXED,
        role UNINDEXED,
        content='panel_messages',
        content_rowid='id'
      );
      CREATE TRIGGER IF NOT EXISTS panel_messages_ai AFTER INSERT ON panel_messages BEGIN
        INSERT INTO panel_messages_fts(rowid, content, project_key, role)
        VALUES (new.id, new.content, new.project_key, new.role);
      END;
      CREATE TRIGGER IF NOT EXISTS panel_messages_ad AFTER DELETE ON panel_messages BEGIN
        INSERT INTO panel_messages_fts(panel_messages_fts, rowid, content, project_key, role)
        VALUES ('delete', old.id, old.content, old.project_key, old.role);
      END;
      CREATE TRIGGER IF NOT EXISTS panel_messages_au AFTER UPDATE ON panel_messages BEGIN
        INSERT INTO panel_messages_fts(panel_messages_fts, rowid, content, project_key, role)
        VALUES ('delete', old.id, old.content, old.project_key, old.role);
        INSERT INTO panel_messages_fts(rowid, content, project_key, role)
        VALUES (new.id, new.content, new.project_key, new.role);
      END;
    `);
    if (!ftsExists) {
      db.exec("INSERT INTO panel_messages_fts(panel_messages_fts) VALUES('rebuild');");
    }
  } catch {
    // Non-fatal: search falls back to SQL LIKE / in-memory scan when FTS5 is unavailable.
  }
}

function withStateOrigin(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      if (err && typeof err === 'object' && !err.origin) {
        err.origin = 'state';
        if (!err.code && /locked|busy/i.test(String(err.message || ''))) err.code = 'SQLITE_BUSY';
      }
      throw err;
    }
  };
}

function wrap(db) {
  const get = withStateOrigin((sql, ...params) => db.prepare(sql).get(...params));
  const all = withStateOrigin((sql, ...params) => db.prepare(sql).all(...params));
  const run = withStateOrigin((sql, ...params) => db.prepare(sql).run(...params));

  return {
    raw: db,
    get,
    all,
    run,
    setting(key, fallback = null) {
      const row = get('SELECT value FROM settings WHERE key = ?', key);
      if (!row) return fallback;
      try { return JSON.parse(row.value); } catch { return row.value; }
    },
    setSetting(key, value) {
      run(
        'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        key,
        JSON.stringify(value),
      );
    },
    recordBuild({ projectId, jobId = null, status = 'unknown', steps = null } = {}) {
      if (!projectId) return null;
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      run(
        'INSERT INTO builds(id,project_id,job_id,status,steps,created_at) VALUES(?,?,?,?,?,?)',
        id,
        String(projectId),
        jobId ? String(jobId) : null,
        String(status || 'unknown'),
        steps == null ? null : JSON.stringify(steps),
        createdAt,
      );
      return { id, project_id: projectId, job_id: jobId, status, created_at: createdAt };
    },
    recordTestResult({ projectId, jobId = null, status = 'unknown', report = null } = {}) {
      if (!projectId) return null;
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      run(
        'INSERT INTO test_results(id,project_id,job_id,status,report,created_at) VALUES(?,?,?,?,?,?)',
        id,
        String(projectId),
        jobId ? String(jobId) : null,
        String(status || 'unknown'),
        report == null ? null : JSON.stringify(report),
        createdAt,
      );
      return { id, project_id: projectId, job_id: jobId, status, created_at: createdAt };
    },
    pruneRetention(days = 30) {
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      // Keep project/source data intact. Only operational history is ephemeral.
      run('DELETE FROM job_events WHERE job_id IN (SELECT id FROM jobs WHERE created_at < ?)', cutoff);
      run('DELETE FROM job_ai_token_usage WHERE updated_at < ?', cutoff);
      run('DELETE FROM jobs WHERE created_at < ?', cutoff);
      run('DELETE FROM ai_requests WHERE created_at < ?', cutoff);
      run('DELETE FROM builds WHERE created_at < ?', cutoff);
      run('DELETE FROM test_results WHERE created_at < ?', cutoff);
      run('DELETE FROM releases WHERE created_at < ?', cutoff);
      run('DELETE FROM snapshots WHERE created_at < ?', cutoff);
      return cutoff;
    },
    close() {
      db.close();
    },
  };
}
