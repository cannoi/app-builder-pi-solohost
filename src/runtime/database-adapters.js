/**
 * Hybrid Full-stack Preview Engine 4.0 — Database adapter façade.
 * Never silently replaces a required database with an in-memory mock.
 * Each adapter reports whether it exercised a real database, explicit compatibility mode,
 * or remained unavailable / NOT_TESTED.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';

function result(partial) {
  return {
    adapter: partial.adapter,
    mode: partial.mode, // 'real' | 'compatibility' | 'unavailable'
    ok: Boolean(partial.ok),
    checks: partial.checks || [],
    summary: partial.summary || '',
    error: partial.error || null,
  };
}

async function loadOptionalPackage(pkgName, sourceDir = null) {
  try {
    return await import(pkgName);
  } catch {
    // Fallback to resolving from target project's node_modules
  }
  if (sourceDir) {
    try {
      const req = createRequire(path.join(path.resolve(sourceDir), 'package.json'));
      const mod = req(pkgName);
      return mod?.default ? mod : { ...mod, default: mod };
    } catch {
      return null;
    }
  }
  return null;
}

/** SQLite — native real database via node:sqlite or file probe */
export async function verifySqlite({ sourceDir, dbPath = null } = {}) {
  const checks = [];
  try {
    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = await import('node:sqlite'));
    } catch {
      return result({
        adapter: 'sqlite',
        mode: 'unavailable',
        ok: false,
        summary: 'node:sqlite not available in this Node runtime',
        error: 'NODE_SQLITE_UNAVAILABLE',
      });
    }
    const file = dbPath || path.join(sourceDir || process.cwd(), '.preview-qa-tmp.sqlite');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE IF NOT EXISTS _qa_probe (id INTEGER PRIMARY KEY, v TEXT)');
    db.prepare('INSERT INTO _qa_probe (v) VALUES (?)').run('ok');
    const row = db.prepare('SELECT v FROM _qa_probe ORDER BY id DESC LIMIT 1').get();
    checks.push({ name: 'crud_insert_select', pass: row?.v === 'ok' });
    db.exec('DELETE FROM _qa_probe');
    db.close();
    try { await fs.unlink(file); } catch { /* tmp */ }
    return result({
      adapter: 'sqlite',
      mode: 'real',
      ok: checks.every((c) => c.pass),
      checks,
      summary: 'SQLite real CRUD probe passed',
    });
  } catch (err) {
    return result({
      adapter: 'sqlite',
      mode: 'real',
      ok: false,
      checks,
      summary: 'SQLite probe failed',
      error: String(err?.message || err).slice(0, 300),
    });
  }
}

async function tryPgliteCompatibility(sourceDir = null) {
  const mod = await loadOptionalPackage('@electric-sql/pglite', sourceDir);
  const PGlite = mod?.PGlite || mod?.default?.PGlite;
  if (!PGlite) return null;
  const db = new PGlite();
  try {
    const res = await db.query('SELECT 1 AS ok');
    const val = res?.rows?.[0]?.ok;
    return result({
      adapter: 'postgresql',
      mode: 'compatibility',
      ok: val === 1,
      checks: [{ name: 'pglite_select_1', pass: val === 1 }],
      summary: 'PostgreSQL verified via PGlite compatibility adapter (not a live Postgres server)',
      error: val === 1 ? null : 'PGLITE_QUERY_FAILED',
    });
  } catch (err) {
    return result({
      adapter: 'postgresql',
      mode: 'compatibility',
      ok: false,
      summary: 'PGlite compatibility probe failed',
      error: String(err?.message || err).slice(0, 300),
    });
  } finally {
    await db.close?.().catch(() => {});
  }
}

/** PostgreSQL — real pg driver connection when URL provided; optional PGlite only if compatibility=true */
export async function verifyPostgres({ connectionString = null, sourceDir = null, compatibility = false } = {}) {
  const url = connectionString || process.env.POSTGRES_URL || (
    process.env.DATABASE_URL && /postgres/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : ''
  );

  if (!url || !/postgres/i.test(url)) {
    if (compatibility) {
      const compatRes = await tryPgliteCompatibility(sourceDir);
      if (compatRes) return compatRes;
    }
    return result({
      adapter: 'postgresql',
      mode: 'unavailable',
      ok: false,
      summary: 'No PostgreSQL connection string — not tested (will not silently mock)',
      error: 'POSTGRES_URL_MISSING',
    });
  }

  const pgMod = await loadOptionalPackage('pg', sourceDir);
  const Client = pgMod?.Client || pgMod?.default?.Client;
  if (!Client) {
    if (compatibility) {
      const compatRes = await tryPgliteCompatibility(sourceDir);
      if (compatRes) return compatRes;
    }
    return result({
      adapter: 'postgresql',
      mode: 'unavailable',
      ok: false,
      summary: 'PostgreSQL URL present but pg client not installed in Builder/project — mark NOT_TESTED',
      error: 'POSTGRES_CLIENT_NOT_BUNDLED',
    });
  }

  const client = new Client({ connectionString: url, connectionTimeoutMillis: 2500 });
  try {
    await client.connect();
    const res = await client.query('SELECT 1 AS ok');
    const pass = Number(res?.rows?.[0]?.ok) === 1;
    return result({
      adapter: 'postgresql',
      mode: 'real',
      ok: pass,
      checks: [{ name: 'pg_select_1', pass }],
      summary: pass ? 'PostgreSQL real connection SELECT 1 passed' : 'PostgreSQL query returned unexpected result',
      error: pass ? null : 'POSTGRES_QUERY_FAILED',
    });
  } catch (err) {
    return result({
      adapter: 'postgresql',
      mode: 'real',
      ok: false,
      summary: 'PostgreSQL connection failed',
      error: String(err?.message || err).slice(0, 300),
    });
  } finally {
    await client.end().catch(() => {});
  }
}

export async function verifyMysql({ connectionString = null, sourceDir = null } = {}) {
  const url = connectionString || process.env.MYSQL_URL || (
    process.env.DATABASE_URL && /mysql|mariadb/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : ''
  );
  if (!url) {
    return result({
      adapter: 'mysql',
      mode: 'unavailable',
      ok: false,
      summary: 'MySQL/MariaDB URL missing — require real service for FULL verification',
      error: 'MYSQL_URL_MISSING',
    });
  }
  const mod = await loadOptionalPackage('mysql2/promise', sourceDir);
  const createConnection = mod?.createConnection || mod?.default?.createConnection;
  if (!createConnection) {
    return result({
      adapter: 'mysql',
      mode: 'unavailable',
      ok: false,
      summary: 'MySQL URL present but mysql2 client not installed — mark NOT_TESTED',
      error: 'MYSQL_NOT_BUNDLED',
    });
  }
  let conn = null;
  try {
    conn = await createConnection({ uri: url, connectTimeout: 2500 });
    const [rows] = await conn.query('SELECT 1 AS ok');
    const pass = Number(rows?.[0]?.ok) === 1;
    return result({
      adapter: 'mysql',
      mode: 'real',
      ok: pass,
      checks: [{ name: 'mysql_select_1', pass }],
      summary: pass ? 'MySQL real SELECT 1 probe passed' : 'MySQL SELECT 1 unexpected result',
      error: pass ? null : 'MYSQL_QUERY_FAILED',
    });
  } catch (err) {
    return result({
      adapter: 'mysql',
      mode: 'real',
      ok: false,
      summary: 'MySQL connection failed',
      error: String(err?.message || err).slice(0, 300),
    });
  } finally {
    await conn?.end?.().catch(() => {});
  }
}

export async function verifyMongo({ connectionString = null, sourceDir = null } = {}) {
  const url = connectionString || process.env.MONGO_URL || process.env.MONGODB_URI || (
    process.env.DATABASE_URL && /mongodb/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : ''
  );
  if (!url) {
    return result({
      adapter: 'mongodb',
      mode: 'unavailable',
      ok: false,
      summary: 'MongoDB URI missing — require real service for FULL verification',
      error: 'MONGO_URL_MISSING',
    });
  }
  const mod = await loadOptionalPackage('mongodb', sourceDir);
  const MongoClient = mod?.MongoClient || mod?.default?.MongoClient;
  if (!MongoClient) {
    return result({
      adapter: 'mongodb',
      mode: 'unavailable',
      ok: false,
      summary: 'MongoDB URI present but mongodb driver not installed — mark NOT_TESTED',
      error: 'MONGO_NOT_BUNDLED',
    });
  }
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 2500 });
  try {
    await client.connect();
    const ping = await client.db().command({ ping: 1 });
    const pass = Boolean(ping?.ok);
    return result({
      adapter: 'mongodb',
      mode: 'real',
      ok: pass,
      checks: [{ name: 'mongo_ping', pass }],
      summary: pass ? 'MongoDB real ping passed' : 'MongoDB ping failed',
      error: pass ? null : 'MONGO_PING_FAILED',
    });
  } catch (err) {
    return result({
      adapter: 'mongodb',
      mode: 'real',
      ok: false,
      summary: 'MongoDB connection failed',
      error: String(err?.message || err).slice(0, 300),
    });
  } finally {
    await client.close().catch(() => {});
  }
}

function parseRedisTarget(rawUrl) {
  try {
    const u = new URL(rawUrl.includes('://') ? rawUrl : `redis://${rawUrl}`);
    return {
      host: u.hostname || '127.0.0.1',
      port: Number(u.port || 6379),
      password: u.password ? decodeURIComponent(u.password) : null,
    };
  } catch {
    return null;
  }
}

function pingRedisTcp({ host, port, password = null, timeoutMs = 2000 }) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let buf = '';
    let settled = false;
    const finish = (ok, err = null) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({ ok, error: err });
    };
    const timer = setTimeout(() => finish(false, 'REDIS_TIMEOUT'), timeoutMs);
    sock.once('error', (err) => {
      clearTimeout(timer);
      finish(false, String(err?.code || err?.message || err).slice(0, 200));
    });
    sock.once('connect', () => {
      const cmd = password
        ? `*2\r\n$4\r\nAUTH\r\n$${Buffer.byteLength(password)}\r\n${password}\r\n*1\r\n$4\r\nPING\r\n`
        : '*1\r\n$4\r\nPING\r\n';
      sock.write(cmd);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (/\+PONG\b/i.test(buf)) {
        clearTimeout(timer);
        finish(true, null);
      } else if (/^-ERR|^-NOAUTH|^-WRONGPASS/i.test(buf)) {
        clearTimeout(timer);
        finish(false, buf.trim().slice(0, 200));
      }
    });
  });
}

export async function verifyRedis({ connectionString = null } = {}) {
  const url = connectionString || process.env.REDIS_URL || process.env.VALKEY_URL || '';
  if (!url) {
    return result({
      adapter: 'redis',
      mode: 'unavailable',
      ok: false,
      summary: 'Redis/Valkey URL missing — require real service for FULL verification',
      error: 'REDIS_NOT_BUNDLED',
    });
  }
  const target = parseRedisTarget(url);
  if (!target || !Number.isFinite(target.port) || target.port <= 0) {
    return result({
      adapter: 'redis',
      mode: 'unavailable',
      ok: false,
      summary: 'Invalid Redis connection URL',
      error: 'REDIS_URL_INVALID',
    });
  }
  const probe = await pingRedisTcp(target);
  if (probe.ok) {
    return result({
      adapter: 'redis',
      mode: 'real',
      ok: true,
      checks: [{ name: 'resp_ping', pass: true }],
      summary: `Redis RESP PING succeeded (${target.host}:${target.port})`,
    });
  }
  return result({
    adapter: 'redis',
    mode: 'unavailable',
    ok: false,
    checks: [{ name: 'resp_ping', pass: false }],
    summary: `Redis unreachable at ${target.host}:${target.port}`,
    error: probe.error || 'REDIS_UNREACHABLE',
  });
}

/**
 * Run adapters required by detectDatabaseRequirements().
 * Honest evaluation: never reports ok: true if any required adapter is unavailable or failed.
 */
export async function verifyRequiredDatabases(requirements = [], ctx = {}) {
  const out = [];
  for (const req of requirements) {
    const id = String(req.id || '').toLowerCase();
    const adapterCtx = {
      ...ctx,
      connectionString: ctx.connectionString || req.connectionString || null,
      compatibility: ctx.compatibility ?? (req.mode === 'compatibility'),
    };
    if (id === 'sqlite') out.push(await verifySqlite(adapterCtx));
    else if (id === 'postgresql' || id === 'postgres') out.push(await verifyPostgres(adapterCtx));
    else if (id === 'mysql' || id === 'mariadb') out.push(await verifyMysql(adapterCtx));
    else if (id === 'mongodb' || id === 'mongo') out.push(await verifyMongo(adapterCtx));
    else if (id === 'redis' || id === 'valkey') out.push(await verifyRedis(adapterCtx));
    else {
      out.push(result({
        adapter: id || 'unknown',
        mode: 'unavailable',
        ok: false,
        summary: `No adapter for ${id}`,
        error: 'ADAPTER_MISSING',
      }));
    }
  }

  const unavailableAdapters = out.filter((r) => r.mode === 'unavailable').map((r) => r.adapter);
  const failedAdapters = out.filter((r) => !r.ok && r.mode !== 'unavailable').map((r) => r.adapter);
  const compatibilityUsed = out.some((r) => r.mode === 'compatibility');
  const allPassed = out.length === 0 || out.every((r) => r.ok === true);

  return {
    ok: allPassed,
    allTested: out.length === 0 || unavailableAdapters.length === 0,
    compatibilityUsed,
    unavailableAdapters,
    failedAdapters,
    results: out,
  };
}

export default {
  verifySqlite,
  verifyPostgres,
  verifyMysql,
  verifyMongo,
  verifyRedis,
  verifyRequiredDatabases,
};
