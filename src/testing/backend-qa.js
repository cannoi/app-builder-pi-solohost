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

const execFileAsync = promisify(execFile);

function workerChildIdentity() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return {};
  const uid = Number(process.env.BUILDER_SANDBOX_EXEC_UID);
  const gid = Number(process.env.BUILDER_SANDBOX_EXEC_GID);
  if (!Number.isInteger(uid) || uid < 1000 || !Number.isInteger(gid) || gid < 1000) return {};
  return { uid, gid };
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

async function spawnServer(sourceDir, entrypoint, { dataDir, dbPath, extraEnv = {}, signal = null }) {
  if (signal?.aborted) throw new Error('Backend QA was cancelled.');
  const port = await getFreePort();
  let logs = '';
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
  child.stdout?.on('data', (b) => { logs += String(b); });
  child.stderr?.on('data', (b) => { logs += String(b); });
  child.once('exit', (code, sig) => { exited = { code, sig }; });
  const abortHandler = () => { try { child.kill('SIGTERM'); } catch {} };
  signal?.addEventListener('abort', abortHandler, { once: true });

  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (signal?.aborted) { await stopServer(child); throw new Error('Backend QA was cancelled.'); }
    if (exited) {
      throw new Error(`Server exited prematurely (${exited.code}): ${logs.slice(-400)}`);
    }
    try {
      const res = await httpJson(port, 'GET', '/health');
      if (res.status >= 200 && res.status < 500) {
        return { port, child, getLogs: () => logs, isExited: () => exited };
      }
    } catch {
      try {
        const resRoot = await httpJson(port, 'GET', '/');
        if (resRoot.status >= 200 && resRoot.status < 500) {
          return { port, child, getLogs: () => logs, isExited: () => exited };
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await stopServer(child);
  throw new Error(`Server failed to bind port ${port} within 7s. Logs: ${logs.slice(-400)}`);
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

export function discoverCandidateApiRoutes(serverText = '', uiText = '', preferredRoute = null) {
  const declared = new Map();
  const addRoute = (rawPath, scoreBoost = 0) => {
    const clean = String(rawPath || '').split('?')[0].replace(/\/+$/, '');
    const m = clean.match(/^\/api\/([A-Za-z0-9_-]+)$/);
    if (!m) return;
    const name = m[1];
    if (UTILITY_RESOURCE_RE.test(name)) return;
    const full = `/api/${name}`;
    const prev = declared.get(full) || 0;
    declared.set(full, Math.max(prev, scoreBoost));
  };

  for (const m of serverText.matchAll(/\.(post|get)\(\s*['"`](\/api\/[^'"`]+)['"`]/gi)) {
    addRoute(m[2], m[1].toUpperCase() === 'POST' ? 3 : 1);
  }
  for (const m of serverText.matchAll(/['"`](\/api\/[A-Za-z0-9_-]+)\/?['"`]/g)) {
    const win = serverText.slice(m.index, m.index + 260);
    addRoute(m[1], /POST/.test(win) ? 3 : 1);
  }
  for (const m of uiText.matchAll(/fetch\s*\(\s*[`'"](\/api\/[A-Za-z0-9_-]+)\/?[`'"]/gi)) {
    const win = uiText.slice(m.index, m.index + 160);
    addRoute(m[1], /POST/i.test(win) ? 2 : 1);
  }

  const orderedDeclared = [...declared.entries()]
    .sort((a, b) => {
      const nameA = a[0].slice(5);
      const nameB = b[0].slice(5);
      const secDiff = Number(SECONDARY_RESOURCE_RE.test(nameA)) - Number(SECONDARY_RESOURCE_RE.test(nameB));
      if (secDiff !== 0) return secDiff;
      return b[1] - a[1];
    })
    .map(([r]) => r);

  const defaults = [
    '/api/products', '/api/items', '/api/menu', '/api/tasks', '/api/todos',
    '/api/notes', '/api/contacts', '/api/records', '/api/posts', '/api/entries',
    '/api/categories', '/api/orders', '/api/bookings', '/api/invoices', '/api/cart',
  ];

  const seen = new Set();
  const result = [];
  const pushUnique = (r) => {
    if (!r || seen.has(r)) return;
    seen.add(r);
    result.push(r);
  };

  if (preferredRoute) pushUnique(preferredRoute);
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

function inferFieldValue(fieldName, markerValue, sampleItem, usesNodeSqlite = false) {
  const lower = String(fieldName || '').toLowerCase();
  if (/email/.test(lower)) return 'qa@example.com';
  if (/phone|tel|mobile/.test(lower)) return '0901234567';
  if (/date|due|time/.test(lower)) return '2026-06-01';
  if (/price|cost|amount|total|fee|subtotal/.test(lower)) return Number(sampleItem?.price || 25000);
  if (/stock|qty|quantity|count|inventory|sort|rank/.test(lower)) return 10;
  if (/product_id|productid|item_id|itemid|menu_id|menuid|category_id|categoryid/.test(lower)) return sampleItem?.id ?? 1;
  if (/^(?:items|lines|order_items|orderitems|cart_items|products)$/i.test(lower)) return [sampleItem];
  if (/tags|toppings|options/.test(lower)) return [];
  if (/^(?:active|available|in_stock|enabled|completed|done|paid|is_)/i.test(lower)) return usesNodeSqlite ? 1 : true;
  if (/status|state/.test(lower)) return 'active';
  if (/category|type|role|unit|size/.test(lower)) return 'default';
  return markerValue;
}

function buildSmartQaPayload({ entity, activeRoute, serverText = '', uiText = '', seededItems = [], catalogItems = [], markerValue }) {
  const fromEntity = buildValidPayloadFromEntity(entity);
  if (fromEntity) return fromEntity;

  const resourceName = activeRoute.replace(/^\/api\//, '');
  const isSecondaryOrder = SECONDARY_RESOURCE_RE.test(resourceName);
  const usesNodeSqlite = /DatabaseSync|node:sqlite/i.test(serverText);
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

  // 1. Seeded record shape is the most truthful runtime schema signal.
  const firstSeed = seededItems[0];
  if (firstSeed && typeof firstSeed === 'object' && !Array.isArray(firstSeed)) {
    for (const [k, v] of Object.entries(firstSeed)) {
      if (['id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'].includes(k)) continue;
      if (typeof v === 'number') {
        payload[k] = /price|cost|amount|total|fee/i.test(k) ? (v > 0 ? v : 25000) : (v > 0 ? v : 10);
      } else if (typeof v === 'boolean') {
        payload[k] = usesNodeSqlite ? (v ? 1 : 0) : v;
      } else if (Array.isArray(v)) {
        payload[k] = isSecondaryOrder && /items|products|lines/i.test(k) ? [sampleItem] : [];
      } else if (typeof v === 'string') {
        if (/email/i.test(k)) payload[k] = 'qa@example.com';
        else if (/status|state|category|type|role|unit|size/i.test(k) && v.trim()) payload[k] = v;
        else payload[k] = inferFieldValue(k, markerValue, sampleItem, usesNodeSqlite);
      }
    }
  }

  // 2. Supplement NOT NULL SQL columns for the matching table + req.body + UI input names.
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
  for (const m of serverText.matchAll(/(?:req\.body|body|payload|data)\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
    discoveredFields.add(m[1]);
  }
  for (const m of serverText.matchAll(/const\s*\{([^}]{1,200})\}\s*=\s*(?:req\.)?body/g)) {
    m[1].split(',').map((s) => s.split(':')[0].split('=')[0].trim()).filter(Boolean).forEach((f) => discoveredFields.add(f));
  }
  for (const m of uiText.matchAll(/<(?:input|select|textarea)\b[^>]*(?:name|id)=["']([A-Za-z_][A-Za-z0-9_-]*)["']/gi)) {
    const f = m[1].replace(/-/g, '_');
    if (!/search|filter|q|tab|modal|btn/i.test(f)) discoveredFields.add(f);
  }

  for (const field of [...discoveredFields].slice(0, 14)) {
    if (['id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'].includes(field)) continue;
    if (payload[field] !== undefined) continue;
    payload[field] = inferFieldValue(field, markerValue, sampleItem, usesNodeSqlite);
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

  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-qa-'));
  await fs.chmod(tmpData, 0o777).catch(() => {});
  const dbPath = path.join(tmpData, 'qa.sqlite');
  let srv1 = null;
  let srv2 = null;

  try {
    const uiApi = await analyzeUiApiCoherence(sourceDir, bp);
    const secScan = await scanSourceSecurity(sourceDir);
    const audit = await runOfflineSafeAudit(sourceDir, pkg, signal);
    const { serverText, uiText } = await readProjectTextsForQa(sourceDir);

    srv1 = await spawnServer(sourceDir, entrypoint, { dataDir: tmpData, dbPath, extraEnv, signal });
    const port1 = srv1.port;

    // 1. Health & Ready
    const healthRes = await httpJson(port1, 'GET', '/health');
    const readyRes = await httpJson(port1, 'GET', '/ready').catch(() => ({ status: 404, json: null }));
    const healthOk = healthRes.status === 200 && Boolean(healthRes.json?.ok !== false);
    const readyOk = readyRes.status === 200
      ? Boolean(readyRes.json?.ok !== false && readyRes.json?.db)
      : healthOk;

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
    const markerValue = `PersistMarker_${Date.now().toString(36)}`;
    const validPayload = buildSmartQaPayload({
      entity,
      activeRoute,
      serverText,
      uiText,
      seededItems,
      catalogItems,
      markerValue,
    });
    const firstStrKey = Object.keys(validPayload).find((k) => (
      typeof validPayload[k] === 'string'
      && !/email|phone|tel|date|time|status|state|category|type|role|unit|size/i.test(k)
      && !['enum'].includes(String(entity?.fields?.find((f) => f.name === k)?.type || '').toLowerCase())
    ))
      || Object.keys(validPayload).find((k) => typeof validPayload[k] === 'string' && !k.includes('email') && k !== 'status')
      || 'name';
    if (typeof validPayload[firstStrKey] === 'string' || validPayload[firstStrKey] == null) {
      validPayload[firstStrKey] = markerValue;
    }

    const logOffsetBeforeCreate = srv1.getLogs().length;
    const createRes = await httpJson(port1, 'POST', activeRoute, validPayload, authHeaders);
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
      ? `GET ${activeRoute} returned HTTP ${listRes.status || 0} (expected 200 JSON)`
      : !createOk
        ? (postHttpOk
          ? `POST ${activeRoute} returned HTTP ${createRes.status} without a record id and the item was not found in GET ${activeRoute} (keys: ${createRes.json && typeof createRes.json === 'object' ? Object.keys(createRes.json).join(', ') || 'empty' : 'non-JSON'}). Return { id, ...record } and persist to DB.`
          : `POST ${activeRoute} returned HTTP ${createRes.status || 0}${createErrorText ? `: ${createErrorText}` : ''}${createLogTail ? ` | server: ${createLogTail}` : ''}`)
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

    const evidenceRef = {
      type: 'backend_qa_run',
      route: activeRoute,
      createStatus: createRes.status,
      createError: createErrorText || null,
      badPostStatus: badPost.status,
      survivedRestart: survivedMarker,
      skippedPersistenceBecauseCreateFailed: !createOk,
      idempotentBootOk,
      healthStatus: healthRes.status,
      readyStatus: readyRes.status,
      score,
    };

    const statusCheck = requireEvidenceStatus(
      score >= QUALITY_THRESHOLDS.BACKEND_MIN && secScan.critical === 0 && survivedMarker ? 'PASS' : 'FAIL',
      evidenceRef,
    );

    return {
      ok: statusCheck.status === 'PASS',
      status: statusCheck.status,
      score,
      threshold: QUALITY_THRESHOLDS.BACKEND_MIN,
      reason: statusCheck.status === 'PASS' ? null : (!createOk || !apiContractOk ? crudDetail : (!survivedMarker ? persistenceDetail : null)),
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
          ok: crudOk,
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
          ok: survivedMarker,
          skippedBecauseCreateFailed: !createOk,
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
    await fs.rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
}

export default {
  analyzeUiApiCoherence,
  scanSourceSecurity,
  runBackendQa,
  discoverCandidateApiRoutes,
};
