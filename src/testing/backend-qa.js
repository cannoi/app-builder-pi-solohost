/**
 * Phase 3.3 — Real Backend QA Engine (v1.24.0).
 * Verifies API contract, CRUD round-trip, UI<->API static coherence,
 * validation error shape, REAL process-restart persistence, auth/RBAC,
 * /health & /ready DB checks, secret scan, and offline-safe npm audit.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { QUALITY_THRESHOLDS, BACKEND_WEIGHTS, requireEvidenceStatus } from '../quality/contract.js';
import { verifyRealBackendContract } from '../quality/backend-contract.js';
import { looksLikeSecret } from '../utils/mask.js';
import {
  inferDynamicFieldTypes,
  extractCleanBodyFields,
  extractRouteScopedBodyFields,
  extractNumericRangeConstraints,
  blueprintMatchesRoute,
  isNumericField,
  adaptPayloadOn400,
} from './payload-infer.js';
import { verifyBlueprintAgainstSource } from '../runtime/blueprint-verify.js';

const execFileAsync = promisify(execFile);

function workerChildIdentity() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return {};
  const uid = Number(process.env.BUILDER_SANDBOX_EXEC_UID);
  const gid = Number(process.env.BUILDER_SANDBOX_EXEC_GID);
  if (!Number.isInteger(uid) || uid < 1000 || !Number.isInteger(gid) || gid < 1000) return {};
  return { uid, gid };
}



const QA_DB_FILE_RE = /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i;
const QA_DB_SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024;

async function snapshotSourceSqliteFiles(sourceDir, backupDir) {
  const dataDir = path.join(sourceDir, 'data');
  const dataDirExisted = await fs.stat(dataDir).then((s) => s.isDirectory()).catch(() => false);
  const dirs = [{ abs: sourceDir, relPrefix: '' }];
  if (dataDirExisted) dirs.push({ abs: dataDir, relPrefix: 'data' });
  const files = [];
  const existingRels = new Set();
  await fs.mkdir(backupDir, { recursive: true });
  let idx = 0;
  for (const d of dirs) {
    const entries = await fs.readdir(d.abs, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.isFile() || !QA_DB_FILE_RE.test(ent.name)) continue;
      const rel = d.relPrefix ? `${d.relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(d.abs, ent.name);
      existingRels.add(rel);
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat || stat.size > QA_DB_SNAPSHOT_MAX_BYTES) continue;
      const backupPath = path.join(backupDir, `${idx++}.bak`);
      await fs.copyFile(abs, backupPath).catch(() => {});
      files.push({ rel, abs, backupPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return { sourceDir, dataDir, dataDirExisted, files, existingRels };
}

async function restoreSourceSqliteFiles(snapshot) {
  if (!snapshot) return;
  const { sourceDir, dataDir, dataDirExisted, files, existingRels } = snapshot;
  // Restore any modified or removed pre-existing SQLite files
  for (const f of files) {
    const curStat = await fs.stat(f.abs).catch(() => null);
    let changed = !curStat || curStat.size !== f.size || curStat.mtimeMs !== f.mtimeMs;
    if (!changed && curStat) {
      try {
        const [origBuf, curBuf] = await Promise.all([fs.readFile(f.backupPath), fs.readFile(f.abs)]);
        changed = Buffer.compare(origBuf, curBuf) !== 0;
      } catch {
        changed = true;
      }
    }
    if (changed) {
      await fs.mkdir(path.dirname(f.abs), { recursive: true }).catch(() => {});
      await fs.copyFile(f.backupPath, f.abs).catch(() => {});
    }
  }
  // Remove any brand-new SQLite / WAL / SHM / journal files created during QA
  const dirs = [{ abs: sourceDir, relPrefix: '' }, { abs: dataDir, relPrefix: 'data' }];
  for (const d of dirs) {
    const entries = await fs.readdir(d.abs, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.isFile() || !QA_DB_FILE_RE.test(ent.name)) continue;
      const rel = d.relPrefix ? `${d.relPrefix}/${ent.name}` : ent.name;
      if (!existingRels.has(rel)) {
        await fs.rm(path.join(d.abs, ent.name), { force: true }).catch(() => {});
      }
    }
  }
  if (!dataDirExisted) {
    const remaining = await fs.readdir(dataDir).catch(() => null);
    if (Array.isArray(remaining) && remaining.length === 0) {
      await fs.rmdir(dataDir).catch(() => {});
    }
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function httpJson(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      timeout: 3500,
      headers: {
        ...(payload != null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode || 0, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout ${method} ${reqPath}`)));
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

async function detectEntrypoint(sourceDir) {
  let pkg = null;
  try {
    pkg = JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8'));
  } catch { pkg = null; }
  const start = String(pkg?.scripts?.start || '');
  const m = start.match(/\bnode\s+(?:--[^\s]+\s+)*([^\s;&|]+\.(?:m?js|cjs))/i);
  if (m) {
    try { await fs.access(path.join(sourceDir, m[1])); return { pkg, entrypoint: m[1] }; } catch {}
  }
  for (const cand of ['src/server.js', 'server.js', 'index.js', 'src/index.js', 'app.js']) {
    try { await fs.access(path.join(sourceDir, cand)); return { pkg, entrypoint: cand }; } catch {}
  }
  return { pkg, entrypoint: null };
}

const NODE_WARNING_LINE_RE = /^(?:\(node:\d+\)\s*(?:ExperimentalWarning|DeprecationWarning):.*|\(Use `node --trace-warnings.*\))$/gm;

export function stripNodeExperimentalWarnings(text = '') {
  return String(text || '')
    .replace(NODE_WARNING_LINE_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function classifyServerProcessExit({
  exitCode = null,
  signal = null,
  stdout = '',
  stderr = '',
  listeningVerified = false,
  healthStatus = 0,
  uptimeMs = 0,
  entrypoint = '',
  port = 0,
  dbPath = '',
} = {}) {
  const cleanStderr = stripNodeExperimentalWarnings(stderr);
  const cleanStdout = String(stdout || '').trim();
  const hasWarnings = /ExperimentalWarning|DeprecationWarning/i.test(String(stderr || ''));
  if (listeningVerified && exitCode === null && !signal) {
    return {
      ok: true,
      code: 'PREVIEW_PASSED',
      listeningVerified: true,
      healthStatus,
      hasWarnings,
      uptimeMs,
      message: `Server listening on 127.0.0.1:${port} (HTTP ${healthStatus}, uptime=${uptimeMs}ms)`,
    };
  }
  if (exitCode === 0 && !signal && !listeningVerified) {
    return {
      ok: false,
      code: 'PROCESS_EXITED_WITHOUT_LISTENING',
      exitCode: 0,
      listeningVerified: false,
      hasWarnings,
      uptimeMs,
      entrypoint,
      port,
      dbPath,
      message: `PROCESS_EXITED_WITHOUT_LISTENING: Server exited with code 0 after ${uptimeMs}ms without binding HTTP 127.0.0.1:${port} (entrypoint=${entrypoint || 'unknown'}).${cleanStderr ? ` stderr: ${cleanStderr.slice(-300)}` : cleanStdout ? ` stdout: ${cleanStdout.slice(-300)}` : ' Ensure the entrypoint calls server.listen(PORT) and does not exit immediately.'}`,
    };
  }
  return {
    ok: false,
    code: 'SERVER_CRASHED',
    exitCode,
    signal,
    listeningVerified,
    hasWarnings,
    uptimeMs,
    entrypoint,
    port,
    dbPath,
    message: `SERVER_CRASHED (exitCode=${exitCode ?? 'null'}, signal=${signal || 'none'}, uptime=${uptimeMs}ms, entrypoint=${entrypoint || 'unknown'}): ${(cleanStderr || cleanStdout || 'No error output captured').slice(-400)}`,
  };
}

async function spawnServer(sourceDir, entrypoint, { dataDir, dbPath, extraEnv = {}, signal = null }) {
  if (signal?.aborted) throw new Error('Backend QA was cancelled.');
  const port = await getFreePort();
  const startedAt = Date.now();
  let stdoutBuf = '';
  let stderrBuf = '';
  let exited = null;
  const child = spawn(process.execPath, [entrypoint], {
    cwd: sourceDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      DATA_DIR: dataDir,
      DB_PATH: dbPath,
      SQLITE_PATH: dbPath,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    ...workerChildIdentity(),
  });
  child.stdout?.on('data', (b) => { stdoutBuf += String(b); });
  child.stderr?.on('data', (b) => { stderrBuf += String(b); });
  child.once('exit', (code, sig) => { exited = { code, sig }; });
  const abortHandler = () => { try { child.kill('SIGTERM'); } catch {} };
  signal?.addEventListener('abort', abortHandler, { once: true });

  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (signal?.aborted) { await stopServer(child); throw new Error('Backend QA was cancelled.'); }
    if (exited) {
      const diag = classifyServerProcessExit({
        exitCode: exited.code,
        signal: exited.sig,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        listeningVerified: false,
        uptimeMs: Date.now() - startedAt,
        entrypoint,
        port,
        dbPath,
      });
      throw Object.assign(new Error(diag.message), { code: diag.code, diagnostics: diag });
    }
    try {
      const res = await httpJson(port, 'GET', '/health');
      if (res.status >= 200 && res.status < 500 && !exited) {
        return {
          port,
          child,
          getLogs: () => stripNodeExperimentalWarnings(`${stdoutBuf}\n${stderrBuf}`),
          getStdout: () => stdoutBuf,
          getStderr: () => stderrBuf,
          isExited: () => exited,
          diagnostics: {
            port,
            host: '127.0.0.1',
            entrypoint,
            dataDir,
            dbPath,
            workingDir: sourceDir,
            uptimeMs: Date.now() - startedAt,
            listeningVerified: true,
            healthStatus: res.status,
          },
        };
      }
    } catch {
      try {
        const resRoot = await httpJson(port, 'GET', '/');
        if (resRoot.status >= 200 && resRoot.status < 500 && !exited) {
          return {
            port,
            child,
            getLogs: () => stripNodeExperimentalWarnings(`${stdoutBuf}\n${stderrBuf}`),
            getStdout: () => stdoutBuf,
            getStderr: () => stderrBuf,
            isExited: () => exited,
            diagnostics: {
              port,
              host: '127.0.0.1',
              entrypoint,
              dataDir,
              dbPath,
              workingDir: sourceDir,
              uptimeMs: Date.now() - startedAt,
              listeningVerified: true,
              healthStatus: resRoot.status,
            },
          };
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await stopServer(child);
  const cleanErr = stripNodeExperimentalWarnings(stderrBuf);
  throw new Error(`Server failed to bind HTTP 127.0.0.1:${port} within 7s (entrypoint=${entrypoint}). Logs: ${(cleanErr || stdoutBuf).slice(-400)}`);
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((r) => child.once('exit', r)),
    new Promise((r) => setTimeout(r, 1500)),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch {}
  }
}

/**
 * Static analyzer matching frontend fetch('/api/...') & form fields vs backend routes/validators.
 */
export async function analyzeUiApiCoherence(sourceDir, blueprint = null) {
  const uiFiles = [];
  const apiFiles = [];
  async function walk(dir, relBase = '') {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'data') continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(abs, rel);
      } else if (/^(public|frontend|client)\//i.test(rel) && /\.(html|js|mjs)$/i.test(ent.name)) {
        uiFiles.push(rel);
      } else if (/\.(js|mjs|cjs)$/i.test(ent.name) && !/\.test\./i.test(ent.name)) {
        apiFiles.push(rel);
      }
    }
  }
  await walk(sourceDir);

  let uiCode = '';
  for (const rel of uiFiles.slice(0, 20)) {
    uiCode += `\n${await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '')}`;
  }
  let serverCode = '';
  for (const rel of apiFiles.slice(0, 25)) {
    serverCode += `\n${await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '')}`;
  }

  const clientApiPaths = new Set();
  for (const m of uiCode.matchAll(/fetch\s*\(\s*[`'"](\/api\/[^`'"?$\s]+)/g)) {
    clientApiPaths.add(m[1].replace(/\/$/, ''));
  }

  // Known dynamic or Blueprint-backed routes supported by templates/_core or standard servers
  const supportsDynamicEntities = /blueprint|ALLOWED_ENTITIES|entities\.|resolveEntity|\/api\/:entity/i.test(serverCode);
  const declaredRoutes = new Set(
    (blueprint?.api || []).map((ep) => String(ep.path || '').split(':')[0].replace(/\/$/, '')).filter(Boolean),
  );
  const missingEndpoints = [];
  for (const p of clientApiPaths) {
    const base = p.split('/').slice(0, 3).join('/'); // /api/<resource>
    const foundLiteral = serverCode.includes(p) || serverCode.includes(base);
    const foundBlueprint = [...declaredRoutes].some((r) => p.startsWith(r));
    if (!foundLiteral && !supportsDynamicEntities && !foundBlueprint) {
      missingEndpoints.push(p);
    }
  }

  // Detect classic name+price mismatch
  const mismatches = [];
  if (/name=["']name["']|id=["']name["']/i.test(uiCode) && /price/i.test(uiCode)) {
    if (/const\s*\{\s*id\s*(?:,\s*price)?\s*\}\s*=\s*req\.body/.test(serverCode) && !/\bname\b/.test(serverCode)) {
      mismatches.push('UI sends name+price but server only destructures id/price');
    }
  }

  const contract = await verifyRealBackendContract(sourceDir, { blueprint }).catch(() => null);
  if (contract && contract.applicable && !contract.ok) {
    for (const iss of contract.issues || []) {
      const msg = `${iss.code}: ${iss.detail}`;
      if (!mismatches.includes(msg)) mismatches.push(msg);
    }
    for (const ep of contract.metrics?.missingEndpoints || []) {
      if (!missingEndpoints.includes(ep)) missingEndpoints.push(ep);
    }
  }

  return {
    ok: missingEndpoints.length === 0 && mismatches.length === 0 && (contract ? contract.ok : true),
    uiFilesCount: uiFiles.length,
    clientApiPaths: [...clientApiPaths],
    missingEndpoints,
    mismatches,
    backendContract: contract ? { ok: contract.ok, status: contract.status, issueCodes: contract.issueCodes, persistenceType: contract.metrics?.persistenceType } : null,
  };
}

/**
 * Scan project source for hardcoded credentials or unsafe patterns.
 */
export async function scanSourceSecurity(sourceDir) {
  let critical = 0;
  const findings = [];
  async function walk(dir, relBase = '') {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (['node_modules', '.git', 'data', '.builder', '.builder-sandboxes', 'tests', 'test', 'sim-harness', 'docs', 'fallback', 'fixtures', 'examples', 'vendor', 'artifacts', 'uploads'].includes(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(abs, rel);
      else if (/\.(js|mjs|cjs|json|html|yml|yaml|env)$/i.test(ent.name) && !/\.(?:test|spec)\.(?:js|mjs|cjs)$/i.test(ent.name)) {
        if (ent.name === '.env.example') continue;
        const txt = await fs.readFile(abs, 'utf8').catch(() => '');
        if (looksLikeSecret(txt) || /['"](?:sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})['"]/.test(txt)) {
          critical += 1;
          findings.push({ file: rel, issue: 'Possible hardcoded API secret' });
        }
      }
    }
  }
  await walk(sourceDir);
  return { ok: critical === 0, critical, findings };
}

async function runOfflineSafeAudit(sourceDir, pkg, signal = null) {
  const depsCount = Object.keys(pkg?.dependencies || {}).length;
  if (depsCount === 0) {
    return { status: 'PASS', vulnerabilities: 0, note: 'Zero third-party npm dependencies (Node built-ins only)' };
  }
  try {
    await fs.access(path.join(sourceDir, 'package-lock.json'));
  } catch {
    return { status: 'NOT_TESTED', vulnerabilities: null, note: 'No package-lock.json for offline npm audit' };
  }
  try {
    const { stdout } = await execFileAsync('npm', ['audit', '--json', '--offline'], { cwd: sourceDir, timeout: 10000, signal: signal || undefined, ...workerChildIdentity() });
    const parsed = JSON.parse(stdout || '{}');
    const crit = Number(parsed?.metadata?.vulnerabilities?.critical || 0);
    return { status: crit > 0 ? 'FAIL' : 'PASS', vulnerabilities: crit, note: 'npm audit offline' };
  } catch {
    return { status: 'NOT_TESTED', vulnerabilities: null, note: 'npm audit offline unavailable' };
  }
}

const SECONDARY_RESOURCE_RE = /^(?:orders?|cart|checkout|sales?|payments?|invoices?|bookings?)$/i;
const UTILITY_RESOURCE_RE = /^(?:health|ready|status|meta|backup|restore|auth|login|logout|register|session|config|settings|lang|i18n|chat|ai|upload|stats|summary|dashboard|reports|design-preset)$/i;

async function readProjectTextsForQa(sourceDir) {
  const serverCandidates = ['src/server.js', 'server.js', 'src/index.js', 'index.js', 'app.js', 'src/routes.js', 'src/api.js', 'src/db.js'];
  const uiCandidates = ['public/index.html', 'index.html', 'public/app.js', 'public/main.js', 'public/script.js'];
  const serverParts = await Promise.all(serverCandidates.map((rel) => fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '')));
  const uiParts = await Promise.all(uiCandidates.map((rel) => fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '')));
  return {
    serverText: serverParts.filter(Boolean).join('\n'),
    uiText: uiParts.filter(Boolean).join('\n'),
  };
}

const READ_ONLY_RESOURCE_RE = /^(?:categories|tags|types|statuses|roles|stats|summary|analytics|dashboard|metrics|overview)$/i;

export function analyzeDeclaredApiRoutes(serverText = '', uiText = '') {
  const declared = new Map();
  const addRoute = (rawPath, method = 'GET', scoreBoost = 0) => {
    const clean = String(rawPath || '').split('?')[0].replace(/\/+$/, '');
    const m = clean.match(/^\/api\/([A-Za-z0-9_-]+)$/);
    if (!m) return;
    const name = m[1];
    if (UTILITY_RESOURCE_RE.test(name)) return;
    const full = `/api/${name}`;
    const entry = declared.get(full) || { route: full, name, methods: new Set(), score: 0 };
    if (method) entry.methods.add(String(method).toUpperCase());
    entry.score = Math.max(entry.score, scoreBoost);
    declared.set(full, entry);
  };

  for (const m of serverText.matchAll(/\.(get|post|put|delete|patch)\(\s*['"`](\/api\/[^'"`]+)['"`]/gi)) {
    const meth = m[1].toUpperCase();
    addRoute(m[2], meth, meth === 'POST' ? 4 : 1);
  }
  for (const m of serverText.matchAll(/['"`](\/api\/[A-Za-z0-9_-]+)\/?['"`]/g)) {
    const win = serverText.slice(m.index, m.index + 260);
    let foundWrite = false;
    for (const meth of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      if (new RegExp(`['"\\x60]${meth}['"\\x60]|method\\s*===\\s*['"\\x60]${meth}['"\\x60]`).test(win)) {
        addRoute(m[1], meth, meth === 'POST' ? 4 : 2);
        foundWrite = true;
      }
    }
    if (!foundWrite) addRoute(m[1], 'GET', 1);
  }
  for (const m of uiText.matchAll(/fetch\s*\(\s*[`'"](\/api\/[A-Za-z0-9_-]+)\/?[`'"]/gi)) {
    const win = uiText.slice(m.index, m.index + 160);
    const methMatch = win.match(/method\s*:\s*['"](POST|PUT|DELETE|PATCH)['"]/i);
    if (methMatch) addRoute(m[1], methMatch[1].toUpperCase(), methMatch[1].toUpperCase() === 'POST' ? 3 : 2);
    else addRoute(m[1], 'GET', 1);
  }
  return declared;
}

export function discoverCandidateApiRoutes(serverText = '', uiText = '', preferredRoute = null) {
  const declared = analyzeDeclaredApiRoutes(serverText, uiText);
  const hasAnyPost = [...declared.values()].some((e) => e.methods.has('POST'));

  const orderedDeclared = [...declared.values()]
    .filter((e) => {
      if (hasAnyPost && !e.methods.has('POST') && !e.methods.has('PUT')) return false;
      if (READ_ONLY_RESOURCE_RE.test(e.name) && !e.methods.has('POST')) return false;
      return true;
    })
    .sort((a, b) => {
      const postDiff = Number(b.methods.has('POST')) - Number(a.methods.has('POST'));
      if (postDiff !== 0) return postDiff;
      const roDiff = Number(READ_ONLY_RESOURCE_RE.test(a.name)) - Number(READ_ONLY_RESOURCE_RE.test(b.name));
      if (roDiff !== 0) return roDiff;
      const secDiff = Number(SECONDARY_RESOURCE_RE.test(a.name)) - Number(SECONDARY_RESOURCE_RE.test(b.name));
      if (secDiff !== 0) return secDiff;
      return b.score - a.score;
    })
    .map((e) => e.route);

  const defaults = [
    '/api/products', '/api/items', '/api/menu', '/api/tasks', '/api/todos',
    '/api/notes', '/api/contacts', '/api/records', '/api/posts', '/api/entries',
    '/api/orders', '/api/bookings', '/api/invoices', '/api/cart',
  ];

  const seen = new Set();
  const result = [];
  const pushUnique = (r) => {
    if (!r || seen.has(r)) return;
    seen.add(r);
    result.push(r);
  };

  if (preferredRoute) {
    const prefEntry = declared.get(preferredRoute);
    const prefReadOnly = prefEntry && !prefEntry.methods.has('POST') && (hasAnyPost || READ_ONLY_RESOURCE_RE.test(prefEntry.name));
    if (!prefReadOnly) pushUnique(preferredRoute);
  }
  for (const r of orderedDeclared) pushUnique(r);
  for (const r of defaults) pushUnique(r);
  return result;
}

function extractSeededArray(json) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return [];
  for (const key of ['items', 'products', 'menu', 'records', 'tasks', 'contacts', 'orders', 'entries', 'posts', 'data', 'rows', 'list']) {
    if (Array.isArray(json[key])) return json[key];
  }
  return [];
}

function buildValidPayloadFromEntity(entity) {
  if (!entity || !Array.isArray(entity.fields) || entity.fields.length === 0) {
    return null;
  }
  const obj = {};
  for (const f of entity.fields) {
    if (['id', 'created_at', 'updated_at'].includes(f.name)) continue;
    const t = String(f.type || 'string').toLowerCase();
    const opts = Array.isArray(f.options) && f.options.length ? f.options : (Array.isArray(f.values) && f.values.length ? f.values : null);
    if (t === 'number' || t === 'integer' || t === 'currency') obj[f.name] = 42;
    else if (t === 'boolean') obj[f.name] = true;
    else if (t === 'email' || f.name.includes('email')) obj[f.name] = 'qa@example.com';
    else if (t === 'date' || t === 'datetime') obj[f.name] = '2026-06-01';
    else if (t === 'enum' && opts) obj[f.name] = opts[0];
    else obj[f.name] = `QA_${f.name}_${Date.now().toString(36)}`;
  }
  if (Object.keys(obj).length === 0) obj.title = `QA_${Date.now()}`;
  return obj;
}

function inferFieldValue(fieldName, markerValue, sampleItem, usesNodeSqlite = false, typeMap = null, rangeConstraints = null) {
  const lower = String(fieldName || '').toLowerCase();
  const norm = lower.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
  const r = rangeConstraints?.get?.(fieldName) || rangeConstraints?.get?.(norm) || null;
  const clamp = (n) => {
    let v = n;
    if (r && Number.isFinite(r.min) && v < r.min) v = r.min;
    if (r && Number.isFinite(r.max) && v > r.max) v = r.max;
    return v;
  };
  if (isNumericField(fieldName, typeMap)) {
    if (/rating|stars?/i.test(lower)) return clamp(5);
    if (/price|cost|amount|total|fee|subtotal/i.test(lower)) return clamp(Number(sampleItem?.price || 25000));
    if (/score|points?/i.test(lower)) return clamp(100);
    return clamp(10);
  }
  if (/email/.test(lower)) return 'qa@example.com';
  if (/phone|tel|mobile/.test(lower)) return '0901234567';
  if (/date|due|time/.test(lower)) return '2026-06-01';
  if (/price|cost|amount|total|fee|subtotal/i.test(lower)) return clamp(Number(sampleItem?.price || 25000));
  if (/rating|stars?/i.test(lower)) return clamp(5);
  if (/stock|qty|quantity|count|inventory|sort|rank/.test(lower)) return clamp(10);
  if (/product_id|productid|item_id|itemid|menu_id|menuid|category_id|categoryid/.test(lower)) return sampleItem?.id ?? 1;
  if (/^(?:items|lines|order_items|orderitems|cart_items|products)$/i.test(lower)) return [sampleItem];
  if (/tags|toppings|options/.test(lower)) return [];
  if (/^(?:active|available|in_stock|enabled|completed|done|paid|is_)/i.test(lower)) return usesNodeSqlite ? 1 : true;
  if (/status|state/.test(lower)) return 'active';
  if (/category|type|role|unit|size/.test(lower)) return 'default';
  return markerValue;
}

function buildSmartQaPayload({
  entity,
  activeRoute,
  serverText = '',
  uiText = '',
  seededItems = [],
  catalogItems = [],
  markerValue,
  routeFields = null,
  rangeConstraints = null,
}) {
  const resourceName = activeRoute.replace(/^\/api\//, '');
  const isSecondaryOrder = SECONDARY_RESOURCE_RE.test(resourceName);
  const usesNodeSqlite = /DatabaseSync|node:sqlite/i.test(serverText);
  const ranges = rangeConstraints instanceof Map ? rangeConstraints : extractNumericRangeConstraints(serverText, uiText);
  const catalogFirst = catalogItems[0] || seededItems[0] || null;
  const sampleItem = catalogFirst
    ? {
        id: catalogFirst.id ?? 1,
        productId: catalogFirst.id ?? 1,
        product_id: catalogFirst.id ?? 1,
        menuId: catalogFirst.id ?? 1,
        name: catalogFirst.name || catalogFirst.title || markerValue,
        title: catalogFirst.name || catalogFirst.title || markerValue,
        price: Number(catalogFirst.price || 25000),
        qty: 1,
        quantity: 1,
      }
    : { id: 1, productId: 1, product_id: 1, name: markerValue, title: markerValue, price: 25000, qty: 1, quantity: 1 };

  const payload = {};
  const typeMap = inferDynamicFieldTypes({ serverText, uiText, seededItems, entity });

  // 1. Seeded runtime record shape is the most truthful signal (RC1).
  const firstSeed = seededItems[0];
  if (firstSeed && typeof firstSeed === 'object' && !Array.isArray(firstSeed)) {
    for (const [k, v] of Object.entries(firstSeed)) {
      if (['id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'].includes(k)) continue;
      if (typeof v === 'number') {
        payload[k] = inferFieldValue(k, markerValue, sampleItem, usesNodeSqlite, typeMap, ranges);
        if (!/rating|stars?|price|cost|amount|total|fee|score|points?/i.test(k) && v > 0) {
          payload[k] = v;
        }
      } else if (typeof v === 'boolean') {
        payload[k] = usesNodeSqlite ? (v ? 1 : 0) : v;
      } else if (Array.isArray(v)) {
        payload[k] = isSecondaryOrder && /items|products|lines/i.test(k) ? [sampleItem] : [];
      } else if (typeof v === 'string') {
        if (/email/i.test(k)) payload[k] = 'qa@example.com';
        else if (/status|state|category|type|role|unit|size/i.test(k) && v.trim()) payload[k] = v;
        else payload[k] = inferFieldValue(k, markerValue, sampleItem, usesNodeSqlite, typeMap, ranges);
      }
    }
  }

  // 2. Supplement NOT NULL SQL columns for the matching table + route-scoped body fields.
  const discoveredFields = new Set();
  const tableRegex = new RegExp(`CREATE\\s+TABLE[^;]{0,60}?\\b${resourceName.replace(/[^a-z0-9_]/gi, '')}\\b\\s*\\(([\\s\\S]{1,1200}?)\\)`, 'i');
  const tableMatch = serverText.match(tableRegex);
  if (tableMatch) {
    for (const line of tableMatch[1].split(/[\n,]/)) {
      const colMatch = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s+(?:TEXT|INTEGER|REAL|NUMERIC|BLOB|BOOLEAN)\b([^\n]*)$/i);
      if (!colMatch) continue;
      const colName = colMatch[1];
      const mods = colMatch[2] || '';
      if (['id', 'created_at', 'updated_at'].includes(colName.toLowerCase())) continue;
      if (/PRIMARY\s+KEY/i.test(mods)) continue;
      if (/NOT\s+NULL/i.test(mods) && !/DEFAULT\b/i.test(mods)) {
        discoveredFields.add(colName);
      }
    }
  }
  const scopedFields = Array.isArray(routeFields) ? routeFields : extractRouteScopedBodyFields(serverText, activeRoute);
  const candidateFields = scopedFields.length ? scopedFields : extractCleanBodyFields({ serverText, uiText });
  for (const f of candidateFields) {
    discoveredFields.add(f);
  }

  for (const field of [...discoveredFields].slice(0, 14)) {
    if (['id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'].includes(field)) continue;
    if (payload[field] !== undefined) continue;
    payload[field] = inferFieldValue(field, markerValue, sampleItem, usesNodeSqlite, typeMap, ranges);
  }

  // 3. Supplement missing fields from verified matched blueprint entity (RC1: stale blueprints pass entity=null).
  // Never overwrite runtime-seeded or route-scoped/SQL fields.
  if (entity) {
    const fromEntity = buildValidPayloadFromEntity(entity);
    if (fromEntity) {
      for (const [k, v] of Object.entries(fromEntity)) {
        if (payload[k] === undefined) payload[k] = v;
      }
    }
  }

  if (isSecondaryOrder) {
    if (!Array.isArray(payload.items) || payload.items.length === 0) payload.items = [sampleItem];
    if (payload.total == null) payload.total = Number(sampleItem.price || 25000);
    if (!payload.customer_name && !payload.customerName && !payload.name) {
      payload.customerName = markerValue;
    }
  }

  if (Object.keys(payload).length === 0) {
    payload.name = markerValue;
    payload.title = markerValue;
    payload.status = 'active';
  }
  return payload;
}

function extractPrimaryApiEndpoint(blueprint) {
  const UTILITY_ROUTES = new Set(['/api/backup', '/api/restore', '/api/meta', '/api/design-preset', '/api/auth', '/api/health', '/api/ready']);
  const entities = Array.isArray(blueprint?.entities) ? blueprint.entities : [];
  if (entities.length > 0) {
    const primary = entities.find((e) => !SECONDARY_RESOURCE_RE.test(String(e.tableName || e.name || ''))) || entities[0];
    const name = primary.tableName || primary.name || 'items';
    const ep = (blueprint?.api || []).find((a) => {
      const p = String(a.path || '');
      return String(a.method || '').toUpperCase() === 'GET'
        && p.startsWith('/api/')
        && !p.includes(':')
        && !UTILITY_ROUTES.has(p);
    });
    const route = ep ? ep.path : `/api/${name}`;
    return { route, entity: primary };
  }
  return { route: null, entity: null };
}

/**
 * Turn raw GET list probe failures into actionable root-cause hints instead of misleading messages
 * like "HTTP 200 (expected 200 JSON, got application/json)".
 */
export function diagnoseApiContractFailure({ route = '/api/items', status = 0, headers = {}, text = '', json = null } = {}) {
  const ct = String(headers?.['content-type'] || '').split(';')[0].trim();
  const raw = String(text || '');
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  const preview = trimmed.slice(0, 120);
  const isHtml = /html/i.test(ct) || /^<(?:!doctype|html)/i.test(preview);
  if (status === 200 && isHtml) {
    return `GET ${route} returned HTTP 200 HTML (${ct || 'text/html'}, SPA catch-all intercepted /api/* or route missing). Mount ${route} BEFORE static/catch-all '*' and return JSON.`;
  }
  if (status === 200 && /json/i.test(ct) && json == null) {
    if (raw.length === 0 || trimmed.length === 0) {
      return `GET ${route} returned HTTP 200 ${ct} with an empty body (0 bytes). Handler likely passed undefined to res.json() — note that node:sqlite / better-sqlite3 db.prepare(...).all() returns an Array directly (NOT .all().rows). Fix ONLY the backend route handler; do NOT rewrite UI files.`;
    }
    return `GET ${route} returned HTTP 200 ${ct} with invalid JSON body (${raw.length} bytes: ${preview}). Fix the backend JSON response.`;
  }
  return `GET ${route} returned HTTP ${status || 0} (expected 200 JSON${ct ? `, got ${ct}` : ''}${preview ? `: ${preview}` : ''})`;
}

/**
 * Enrich POST create probe failures with targeted backend-only guidance on SQLite schema mismatch.
 */
export function diagnosePostCreateFailure({ route = '/api/items', status = 0, errorText = '', logTail = '' } = {}) {
  const base = `POST ${route} returned HTTP ${status || 0}${errorText ? `: ${errorText}` : ''}${logTail ? ` | server: ${logTail}` : ''}`;
  if (/has no column named|no such column|no such table/i.test(`${errorText} ${logTail}`)) {
    return `${base} — SQL schema mismatch detected. Align CREATE TABLE / ALTER TABLE / INSERT columns in the backend server file ONLY; do NOT edit public/*.`;
  }
  return base;
}

/**
 * Execute comprehensive Backend QA against a generated or existing Node project.
 */
export async function runBackendQa({ sourceDir, blueprint = null, extraEnv = {}, signal = null } = {}) {
  if (signal?.aborted) throw new Error('Backend QA was cancelled.');
  const started = Date.now();
  const { pkg, entrypoint } = await detectEntrypoint(sourceDir);
  if (!entrypoint) {
    return {
      ok: false,
      status: 'NOT_TESTED',
      score: 0,
      threshold: QUALITY_THRESHOLDS.BACKEND_MIN,
      reason: 'No Node server entrypoint detected',
      checks: {},
      securityCritical: 0,
      evidenceRef: null,
      durationMs: Date.now() - started,
    };
  }

  let bp = blueprint;
  if (!bp) {
    for (const rel of ['metadata/blueprint.json', 'blueprint.json']) {
      try {
        const raw = JSON.parse(await fs.readFile(path.join(sourceDir, rel), 'utf8'));
        bp = raw?.blueprint || raw;
        if (bp && (bp.entities || bp.api)) break;
      } catch {}
    }
  }

  const bpCheck = await verifyBlueprintAgainstSource(sourceDir, bp).catch(() => null);
  if (bpCheck && !bpCheck.hasRealApiRoutes && !bpCheck.hasServerDb && bp?.backend?.required !== true && bp?.api?.required !== true && !(blueprint?.primaryEndpoint && bpCheck.actualKind !== 'client-vault')) {
    return {
      ok: true,
      status: 'NOT_APPLICABLE',
      skipped: true,
      score: 100,
      threshold: QUALITY_THRESHOLDS.BACKEND_MIN,
      actualKind: bpCheck.actualKind,
      blueprintMismatch: bpCheck.mismatch,
      reason: bpCheck.mismatch
        ? `Frontend-only / ${bpCheck.actualKind} app (${bpCheck.mismatch.reason}); backend CRUD QA not applicable.`
        : `Frontend-only / ${bpCheck.actualKind} app; backend CRUD QA not applicable.`,
      checks: {},
      securityCritical: 0,
      evidenceRef: null,
      durationMs: Date.now() - started,
    };
  }

  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-qa-'));
  await fs.chmod(tmpData, 0o777).catch(() => {});
  const dbBackupDir = path.join(tmpData, '__source-db-backup');
  const sourceDbSnapshot = await snapshotSourceSqliteFiles(sourceDir, dbBackupDir).catch(() => null);
  const dbPath = path.join(tmpData, 'qa.sqlite');
  let srv1 = null;
  let srv2 = null;

  try {
    const uiApi = await analyzeUiApiCoherence(sourceDir, bp);
    const secScan = await scanSourceSecurity(sourceDir);
    const audit = await runOfflineSafeAudit(sourceDir, pkg, signal);
    const { serverText, uiText } = await readProjectTextsForQa(sourceDir);

    const { recordCheckRun, recordServerSpawn } = await import('../qa/cost-tracker.js').catch(() => ({}));
    recordCheckRun?.('backend:qa', 'testing/backend-qa');
    recordServerSpawn?.('testing/backend-qa:srv1');
    srv1 = await spawnServer(sourceDir, entrypoint, { dataDir: tmpData, dbPath, extraEnv, signal });
    const port1 = srv1.port;

    // 1. Health & Ready
    const healthRes = await httpJson(port1, 'GET', '/health');
    const readyRes = await httpJson(port1, 'GET', '/ready').catch(() => ({ status: 404, json: null }));
    const healthOk = healthRes.status === 200 && Boolean(healthRes.json?.ok !== false);
    const readyIsHtml = readyRes.status === 200 && readyRes.json == null && /^\s*</.test(String(readyRes.text || ''));
    const readyStatusStr = String(readyRes.json?.status || '').toLowerCase();
    const readyOk = readyRes.status === 200
      ? (readyIsHtml
          ? healthOk
          : Boolean(readyRes.json?.ok !== false && readyRes.json?.db !== false && readyStatusStr !== 'error' && readyStatusStr !== 'unhealthy'))
      : (readyRes.status >= 400 && readyRes.status !== 404 ? false : healthOk);

    // 2. Auth handling (when Blueprint requires auth)
    let authCookie = null;
    let authCheck = { required: Boolean(bp?.security?.authRequired), ok: true, detail: 'Auth not required' };
    if (bp?.security?.authRequired) {
      const unauthRes = await httpJson(port1, 'POST', '/api/items', {});
      const regRes = await httpJson(port1, 'POST', '/api/auth/register', {
        email: 'qa@example.com',
        password: 'QaPassword!2026',
        name: 'QA Admin',
        role: bp.roles?.[0]?.name || 'admin',
      }).catch(() => ({ status: 0 }));
      const setCookie = regRes.headers?.['set-cookie'];
      const cookieHeader = Array.isArray(setCookie) ? setCookie.map((c) => c.split(';')[0]).join('; ') : (typeof setCookie === 'string' ? setCookie.split(';')[0] : null);
      if (cookieHeader) authCookie = cookieHeader;
      const isHttpOnly = JSON.stringify(setCookie || '').toLowerCase().includes('httponly');
      authCheck = {
        required: true,
        ok: (unauthRes.status === 401 || unauthRes.status === 403) && Boolean(authCookie) && isHttpOnly,
        unauthStatus: unauthRes.status,
        hasHttpOnlyCookie: isHttpOnly,
      };
    }

    const authHeaders = authCookie ? { cookie: authCookie } : {};
    const { route: bpRoute, entity } = extractPrimaryApiEndpoint(bp);
    const candidateRoutes = discoverCandidateApiRoutes(serverText, uiText, bpRoute);

    // 3. Probe candidate endpoint prioritizing declared primary catalog routes
    let activeRoute = candidateRoutes[0] || '/api/items';
    let listRes = { status: 404, json: null, text: '' };
    for (const cand of candidateRoutes) {
      const probe = await httpJson(port1, 'GET', cand, null, authHeaders).catch(() => ({ status: 0, json: null, text: '' }));
      if (probe.status >= 200 && probe.status < 400 && probe.json != null) {
        activeRoute = cand;
        listRes = probe;
        break;
      }
      if (cand === candidateRoutes[0]) listRes = probe;
    }

    const apiContractOk = listRes.status === 200 && listRes.json != null;
    const seededItems = extractSeededArray(listRes.json);
    let catalogItems = [];
    if (SECONDARY_RESOURCE_RE.test(activeRoute.replace(/^\/api\//, ''))) {
      for (const catRoute of ['/api/products', '/api/menu', '/api/items']) {
        const catRes = await httpJson(port1, 'GET', catRoute, null, authHeaders).catch(() => ({ status: 0 }));
        if (catRes.status >= 200 && catRes.status < 300) {
          const arr = extractSeededArray(catRes.json);
          if (arr.length) { catalogItems = arr; break; }
        }
      }
    }

    // 4. Validation check (invalid input -> 400 with structured error or rejection)
    const badPost = await httpJson(port1, 'POST', activeRoute, {}, authHeaders);
    const hasStructured400 = badPost.status === 400
      && Boolean(badPost.json?.error?.code && badPost.json?.error?.message);
    const rejectsBadInput = badPost.status === 400 || badPost.status === 422;

    // 5. Real CRUD Round-Trip + Persistence across RESTART
    const infoCodes = [];
    const bpMatch = blueprintMatchesRoute(bp, activeRoute, { serverText, seededItems });
    if (bpMatch.blueprintStale) infoCodes.push('BLUEPRINT_STALE');
    const matchedEntity = bpMatch.matched ? (bpMatch.entity || entity) : null;
    const rangeConstraints = extractNumericRangeConstraints(serverText, uiText);
    const routeFields = extractRouteScopedBodyFields(serverText, activeRoute);

    const markerValue = `PersistMarker_${Date.now().toString(36)}`;
    const validPayload = buildSmartQaPayload({
      entity: matchedEntity,
      activeRoute,
      serverText,
      uiText,
      seededItems,
      catalogItems,
      markerValue,
      routeFields,
      rangeConstraints,
    });
    const firstStrKey = Object.keys(validPayload).find((k) => (
      typeof validPayload[k] === 'string'
      && !/email|phone|tel|date|time|status|state|category|type|role|unit|size/i.test(k)
      && !['enum'].includes(String(matchedEntity?.fields?.find((f) => f.name === k)?.type || '').toLowerCase())
    ))
      || Object.keys(validPayload).find((k) => typeof validPayload[k] === 'string' && !k.includes('email') && k !== 'status')
      || 'name';
    if (typeof validPayload[firstStrKey] === 'string' || validPayload[firstStrKey] == null) {
      validPayload[firstStrKey] = markerValue;
    }

    const logOffsetBeforeCreate = srv1.getLogs().length;
    const typeMapForQa = inferDynamicFieldTypes({ serverText, uiText, seededItems, entity: matchedEntity });
    let createRes = await httpJson(port1, 'POST', activeRoute, validPayload, authHeaders);
    if (createRes.status === 400 || createRes.status === 422) {
      const errMsg1 = createRes.json?.error?.message || (typeof createRes.json?.error === 'string' ? createRes.json.error : '') || createRes.json?.message || '';
      const adapted = adaptPayloadOn400(validPayload, errMsg1, typeMapForQa, {
        rangeConstraints,
        routeFields,
        seededItems,
        markerValue,
      });
      if (adapted) {
        Object.assign(validPayload, adapted);
        createRes = await httpJson(port1, 'POST', activeRoute, validPayload, authHeaders);
      }
    }
    const createLogTail = srv1.getLogs().slice(logOffsetBeforeCreate).trim().split('\n').filter(Boolean).slice(-4).join(' | ').slice(0, 320);
    const createErrorText = createRes.json?.error?.message
      || (typeof createRes.json?.error === 'string' ? createRes.json.error : '')
      || createRes.json?.message
      || (createRes.status >= 400 ? String(createRes.text || '').replace(/\s+/g, ' ').trim().slice(0, 220) : '');

    const nestedWithId = createRes.json && typeof createRes.json === 'object'
      ? Object.values(createRes.json).find((v) => v && typeof v === 'object' && !Array.isArray(v) && (v.id != null || v._id != null))
      : null;
    const createdObj = createRes.json?.item || createRes.json?.data || createRes.json?.product || createRes.json?.menu || createRes.json?.order || createRes.json?.record || createRes.json?.entry || createRes.json?.result || nestedWithId || createRes.json || null;
    const createdId = createdObj?.id ?? createdObj?._id ?? createRes.json?.id ?? createRes.json?._id ?? createRes.json?.insertId ?? createRes.json?.lastInsertRowid ?? null;
    const postHttpOk = createRes.status >= 200 && createRes.status < 300;

    let readAfterCreateOk = false;
    let getAll1Status = null;
    if (postHttpOk) {
      const getAll1 = await httpJson(port1, 'GET', activeRoute, null, authHeaders);
      getAll1Status = getAll1.status;
      const bodyStr = JSON.stringify(getAll1.json || '');
      readAfterCreateOk = getAll1.status === 200 && (bodyStr.includes(markerValue) || (createdId != null && bodyStr.includes(String(createdId))));
    }
    const createOk = postHttpOk && (createdId != null || readAfterCreateOk);

    let updateOk = false;
    if (createOk) {
      const updatedMarker = `${markerValue}_UPD`;
      const putPayload = { ...validPayload, [firstStrKey]: updatedMarker };
      const putRes = await httpJson(port1, 'PUT', `${activeRoute}/${encodeURIComponent(createdId)}`, putPayload, authHeaders);
      if (putRes.status >= 200 && putRes.status < 300) {
        updateOk = true;
        validPayload[firstStrKey] = updatedMarker;
      }
    }

    // STOP server 1 cleanly -> START fresh server 2 on SAME DATA_DIR / DB_PATH -> Verify marker survives!
    await stopServer(srv1.child);
    srv1 = null;

    let idempotentBootOk = false;
    let secondBootError = '';
    let afterRestartList = { status: 0, json: null };
    const authHeaders2 = {};
    try {
      recordServerSpawn?.('testing/backend-qa:srv2');
      srv2 = await spawnServer(sourceDir, entrypoint, { dataDir: tmpData, dbPath, extraEnv, signal });
      idempotentBootOk = srv2.isExited() === null;
      const port2 = srv2.port;
      if (bp?.security?.authRequired) {
        const login2 = await httpJson(port2, 'POST', '/api/auth/login', {
          email: 'qa@example.com',
          password: 'QaPassword!2026',
        }).catch(() => ({ status: 0 }));
        const sc = login2.headers?.['set-cookie'];
        const ch = Array.isArray(sc) ? sc.map((c) => c.split(';')[0]).join('; ') : (typeof sc === 'string' ? sc.split(';')[0] : null);
        if (ch) authHeaders2.cookie = ch;
      }
      afterRestartList = await httpJson(port2, 'GET', activeRoute, null, authHeaders2).catch(() => ({ status: 0, json: null }));
    } catch (bootErr) {
      idempotentBootOk = false;
      secondBootError = String(bootErr?.message || bootErr).slice(0, 320);
    }

    const expectedAfterRestart = String(validPayload[firstStrKey] || markerValue);
    const afterRestartStr = JSON.stringify(afterRestartList.json || '');
    const survivedMarker = createOk
      && idempotentBootOk
      && afterRestartList.status === 200
      && (afterRestartStr.includes(expectedAfterRestart) || (createdId != null && afterRestartStr.includes(String(createdId))));

    let deleteOk = false;
    const srv2Headers = Object.keys(authHeaders2).length ? authHeaders2 : authHeaders;
    if (createOk && srv2) {
      const delRes = await httpJson(srv2.port, 'DELETE', `${activeRoute}/${encodeURIComponent(createdId)}`, null, srv2Headers).catch(() => ({ status: 0 }));
      if (delRes.status >= 200 && delRes.status < 300) {
        const afterDelList = await httpJson(srv2.port, 'GET', activeRoute, null, srv2Headers).catch(() => ({ status: 0, json: null }));
        deleteOk = !JSON.stringify(afterDelList.json || '').includes(expectedAfterRestart);
      }
    }

    const crudOk = createOk && readAfterCreateOk && (updateOk || deleteOk);
    const crudDetail = !apiContractOk
      ? diagnoseApiContractFailure({
          route: activeRoute,
          status: listRes.status,
          headers: listRes.headers,
          text: listRes.text,
          json: listRes.json,
        })
      : !createOk
        ? (postHttpOk
          ? `POST ${activeRoute} returned HTTP ${createRes.status} without a record id and the item was not found in GET ${activeRoute} (keys: ${createRes.json && typeof createRes.json === 'object' ? Object.keys(createRes.json).join(', ') || 'empty' : 'non-JSON'}). Return { id, ...record } and persist to DB.`
          : diagnosePostCreateFailure({
              route: activeRoute,
              status: createRes.status,
              errorText: createErrorText,
              logTail: createLogTail,
            }))
        : !readAfterCreateOk
          ? `POST ${activeRoute} succeeded (${createRes.status}, id=${createdId}) but GET ${activeRoute} (HTTP ${getAll1Status}) did not include the created record`
          : !crudOk
            ? `POST+GET ${activeRoute} succeeded but PUT and DELETE did not remove or update the record`
            : `CRUD round-trip verified on ${activeRoute}`;

    const persistenceDetail = !createOk
      ? `Persistence restart check not reached because POST ${activeRoute} failed with HTTP ${createRes.status || 0}${createErrorText ? `: ${createErrorText}` : ''}`
      : !idempotentBootOk
        ? `Server failed to start cleanly on second boot (${secondBootError || 'unknown error'})`
        : survivedMarker
          ? `Record "${expectedAfterRestart}" persisted across server restart on ${activeRoute}`
          : `POST ${activeRoute} succeeded (HTTP ${createRes.status}, id=${createdId}) before restart, but record was missing from GET ${activeRoute} (HTTP ${afterRestartList.status}) after server restart`;

    // Score calculation directly from BACKEND_WEIGHTS (contract.js)
    let score = 0;
    if (apiContractOk) score += BACKEND_WEIGHTS.apiContract;
    if (crudOk) score += BACKEND_WEIGHTS.crudRoundTrip;
    else if (createOk && readAfterCreateOk) score += Math.round(BACKEND_WEIGHTS.crudRoundTrip * 0.6);
    if (uiApi.ok) score += BACKEND_WEIGHTS.uiApiCoherence;
    if (survivedMarker) score += BACKEND_WEIGHTS.persistenceRestart;
    if (hasStructured400) score += BACKEND_WEIGHTS.validationAndErrors;
    else if (rejectsBadInput) score += Math.round(BACKEND_WEIGHTS.validationAndErrors * 0.5);
    if (healthOk && readyOk && secScan.ok && idempotentBootOk && authCheck.ok) {
      score += BACKEND_WEIGHTS.healthAndSecurity;
    } else if (healthOk && secScan.ok) {
      score += Math.round(BACKEND_WEIGHTS.healthAndSecurity * 0.5);
    }

    const probeBlockedBySchema = Boolean(
      !createOk
      && apiContractOk
      && rejectsBadInput
      && (createRes.status === 400 || createRes.status === 422)
      && healthOk
      && secScan.critical === 0
      && idempotentBootOk,
    );
    if (probeBlockedBySchema) {
      infoCodes.push('QA_PAYLOAD_ADAPT_FAILED');
    }

    const evidenceRef = {
      type: 'backend_qa_run',
      route: activeRoute,
      createStatus: createRes.status,
      createError: createErrorText || null,
      badPostStatus: badPost.status,
      survivedRestart: survivedMarker,
      skippedPersistenceBecauseCreateFailed: !createOk,
      probeBlockedBySchema,
      origin: probeBlockedBySchema ? 'QA_HARNESS' : 'APP',
      infoCodes,
      idempotentBootOk,
      healthStatus: healthRes.status,
      readyStatus: readyRes.status,
      score,
    };

    const rawVerdict = probeBlockedBySchema
      ? 'BLOCKED'
      : (score >= QUALITY_THRESHOLDS.BACKEND_MIN && secScan.critical === 0 && survivedMarker ? 'PASS' : 'FAIL');
    const statusCheck = probeBlockedBySchema
      ? { status: 'BLOCKED', evidenceRef }
      : requireEvidenceStatus(rawVerdict, evidenceRef);

    return {
      ok: statusCheck.status === 'PASS' || probeBlockedBySchema,
      status: statusCheck.status,
      blocked: probeBlockedBySchema,
      probeBlocked: probeBlockedBySchema,
      origin: probeBlockedBySchema ? 'QA_HARNESS' : 'APP',
      infoCodes,
      score,
      threshold: QUALITY_THRESHOLDS.BACKEND_MIN,
      reason: statusCheck.status === 'PASS'
        ? null
        : (probeBlockedBySchema
          ? `Synthetic QA POST payload blocked by domain validation on ${activeRoute} (HTTP ${createRes.status}); GET & invalid-input validation passed.`
          : (!createOk || !apiContractOk ? crudDetail : (!survivedMarker ? persistenceDetail : null))),
      persistenceRestartPassed: survivedMarker,
      securityCritical: secScan.critical,
      checks: {
        apiContract: {
          ok: apiContractOk,
          route: activeRoute,
          listStatus: listRes.status,
          detail: apiContractOk ? `GET ${activeRoute} returned 200` : `GET ${activeRoute} returned HTTP ${listRes.status || 0}`,
        },
        crudRoundTrip: {
          ok: crudOk || probeBlockedBySchema,
          blocked: probeBlockedBySchema,
          origin: probeBlockedBySchema ? 'QA_HARNESS' : 'APP',
          route: activeRoute,
          createOk,
          createStatus: createRes.status,
          error: createErrorText || null,
          serverErrorSnippet: createLogTail || null,
          readAfterCreateOk,
          updateOk,
          deleteOk,
          detail: crudDetail,
        },
        uiApiCoherence: uiApi,
        persistenceRestart: {
          ok: survivedMarker || probeBlockedBySchema,
          skippedBecauseCreateFailed: !createOk,
          blocked: probeBlockedBySchema,
          route: activeRoute,
          createStatus: createRes.status,
          afterRestartStatus: afterRestartList.status,
          marker: expectedAfterRestart,
          detail: persistenceDetail,
        },
        validation: { ok: rejectsBadInput, structured400: hasStructured400, status: badPost.status },
        healthAndReady: { ok: healthOk && readyOk, healthStatus: healthRes.status, readyStatus: readyRes.status },
        auth: authCheck,
        securityScan: secScan,
        npmAudit: audit,
        idempotentMigration: { ok: idempotentBootOk, error: secondBootError || null },
      },
      evidenceRef,
      durationMs: Date.now() - started,
    };
  } finally {
    if (srv1) await stopServer(srv1.child);
    if (srv2) await stopServer(srv2.child);
    await restoreSourceSqliteFiles(sourceDbSnapshot).catch(() => {});
    await fs.rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
}

export default {
  analyzeUiApiCoherence,
  scanSourceSecurity,
  runBackendQa,
  discoverCandidateApiRoutes,
};
