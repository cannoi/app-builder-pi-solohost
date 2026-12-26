/**
 * M2: Run Evidence Stamp, Static Route/DB Inspection, Boot Failure Diagnostics,
 * and Flaky Verify Tracker (bounded memory, 0 AI calls).
 */
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactText } from '../panel/redact.js';

const SKIP_DIRS = new Set(['node_modules', '.git', '.builder-sandboxes', 'logs', 'tmp', '.cache']);
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch']);

let _acornPromise = null;
async function loadAcorn() {
  if (!_acornPromise) {
    _acornPromise = Promise.all([
      import('acorn').catch(() => null),
      import('acorn-walk').catch(() => null),
    ]).then(([acorn, walk]) => (acorn && walk ? { acorn, walk } : null));
  }
  return _acornPromise;
}

async function listSourceFiles(sourceDir, maxFiles = 200) {
  const out = [];
  async function walkDir(dir, prefix = '') {
    if (out.length >= maxFiles) return;
    const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) { await walkDir(abs, rel); continue; }
      if (ent.isFile() && /\.(?:js|mjs|cjs|html|css|json)$/i.test(ent.name)) {
        out.push({ rel, abs });
      }
    }
  }
  await walkDir(sourceDir);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function computeSourceHash(sourceDir) {
  if (!sourceDir) return null;
  const files = await listSourceFiles(sourceDir);
  const hash = createHash('sha256');
  for (const f of files) {
    const content = await fsPromises.readFile(f.abs).catch(() => null);
    if (!content) continue;
    hash.update(f.rel).update('\0').update(content).update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Scan JS/MJS/CJS files using acorn + acorn-walk (with clean regex fallback when acorn is unavailable)
 * to extract Express/Router routes with file:line.
 */
export async function extractRouteTableStatic(sourceDir) {
  if (!sourceDir) return [];
  const files = (await listSourceFiles(sourceDir)).filter((f) => /\.(?:js|mjs|cjs)$/i.test(f.rel));
  const parser = await loadAcorn();
  const routes = [];
  const seen = new Set();

  const pushRoute = (method, route, file, line) => {
    const m = String(method || '').toUpperCase();
    const r = String(route || '').trim();
    if (!r.startsWith('/')) return;
    const key = `${m}:${r}:${file}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    routes.push({ method: m, route: r, file, line });
  };

  for (const f of files) {
    const code = await fsPromises.readFile(f.abs, 'utf8').catch(() => '');
    if (!code) continue;
    let parsedWithAcorn = false;
    if (parser) {
      try {
        const ast = parser.acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
        parser.walk.simple(ast, {
          CallExpression(node) {
            const callee = node.callee;
            if (callee?.type === 'MemberExpression' && !callee.computed) {
              const propName = String(callee.property?.name || '').toLowerCase();
              const objName = String(callee.object?.name || '').toLowerCase();
              if (ROUTE_METHODS.has(propName) && (objName === 'app' || objName === 'router' || objName.endsWith('router'))) {
                const arg0 = node.arguments?.[0];
                if (arg0?.type === 'Literal' && typeof arg0.value === 'string') {
                  pushRoute(propName, arg0.value, f.rel, node.loc?.start?.line || 1);
                }
              }
            }
          },
        });
        parsedWithAcorn = true;
      } catch {
        // Fall back to line-aware regex if syntax is non-standard or script-mode CJS
      }
    }
    if (!parsedWithAcorn) {
      const lines = code.split('\n');
      for (let i = 0; i < lines.length; i++) {
        for (const m of lines[i].matchAll(/\b(?:app|router|[A-Za-z_]*Router)\.(get|post|put|delete|patch)\(\s*['"`]([^'"`]+)['"`]/gi)) {
          pushRoute(m[1], m[2], f.rel, i + 1);
        }
      }
    }
  }
  return routes;
}

export async function detectDbMode(sourceDir) {
  if (!sourceDir) return { mode: 'unknown', evidence: [] };
  const files = (await listSourceFiles(sourceDir)).filter((f) => /\.(?:js|mjs|cjs)$/i.test(f.rel));
  const evidence = [];
  let hasMemorySqlite = false;
  let hasSqliteFile = false;
  let hasJsonStore = false;
  let hasRamArray = false;

  for (const f of files) {
    const text = await fsPromises.readFile(f.abs, 'utf8').catch(() => '');
    if (!text) continue;
    if (/['"`]:memory:['"`]/i.test(text)) {
      hasMemorySqlite = true;
      evidence.push(`${f.rel}:sqlite(:memory:)`);
    }
    if (/(?:Database|DatabaseSync|openDb)\s*\([^)]*(?:\.sqlite|\.db|DATA_DIR|dbPath)/i.test(text) || /['"`][^'"`\n]*\.(?:sqlite3?|db)['"`]/i.test(text)) {
      hasSqliteFile = true;
      evidence.push(`${f.rel}:sqlite_file`);
    }
    if (/(?:readFileSync|writeFileSync|readFile|writeFile)\s*\([^)]*\.json/i.test(text)) {
      hasJsonStore = true;
      evidence.push(`${f.rel}:json_file`);
    }
    if (/\b(?:const|let)\s+(?:items|products|orders|menu|cart|tasks|records|db)\s*=\s*\[\s*\]/i.test(text)) {
      hasRamArray = true;
      evidence.push(`${f.rel}:ram_array`);
    }
  }

  let mode = 'none';
  if (hasSqliteFile && !hasMemorySqlite) mode = 'sqlite_file';
  else if (hasMemorySqlite) mode = 'sqlite_memory';
  else if (hasJsonStore) mode = 'json_file';
  else if (hasRamArray) mode = 'ram_array';

  return { mode, hasMemorySqlite, hasSqliteFile, hasJsonStore, hasRamArray, evidence: evidence.slice(0, 10) };
}


export async function extractMountPrefixes(sourceDir) {
  if (!sourceDir) return [];
  const files = (await listSourceFiles(sourceDir)).filter((f) => /\.(?:js|mjs|cjs)$/i.test(f.rel));
  const out = new Set();
  for (const f of files) {
    const text = await fsPromises.readFile(f.abs, 'utf8').catch(() => '');
    for (const m of text.matchAll(/\b(?:app|router|\w*Router)\.use\(\s*['"`](\/[^'"`]*)['"`]\s*,/g)) out.add(m[1]);
    for (const m of text.matchAll(/\b(?:app|router|\w*Router)\.route\(\s*['"`](\/[^'"`]*)['"`]\s*\)/g)) out.add(m[1]);
  }
  return [...out].slice(0, 40);
}

export async function detectHttpTraits(sourceDir) {
  const traits = { usesExpressJson: null, usesReqBody: false, usesExpress: false };
  if (!sourceDir) return traits;
  const files = (await listSourceFiles(sourceDir)).filter((f) => /\.(?:js|mjs|cjs)$/i.test(f.rel));
  let json = false;
  for (const f of files) {
    const text = await fsPromises.readFile(f.abs, 'utf8').catch(() => '');
    if (/\bexpress\s*\(\s*\)/.test(text)) traits.usesExpress = true;
    if (/express\.json\s*\(|bodyParser\.json\s*\(|express\.urlencoded\s*\(/.test(text)) json = true;
    if (/\breq\.body\b/.test(text)) traits.usesReqBody = true;
  }
  traits.usesExpressJson = traits.usesExpress ? json : null;
  return traits;
}

export async function listProjectFiles(sourceDir, max = 60) {
  return (await listSourceFiles(sourceDir, max)).map((f) => f.rel);
}

function capTail2Kb(text = '') {
  const safe = redactText(String(text || ''));
  const buf = Buffer.from(safe, 'utf8');
  if (buf.length <= 2048) return safe;
  return buf.subarray(buf.length - 2048).toString('utf8');
}

export async function buildRunEvidenceStamp({
  sourceDir = null,
  entryFile = null,
  pid = null,
  startedAt = null,
  port = null,
  exitCode = null,
  stdoutTail = '',
  stderrTail = '',
  nodeVersion = process.version,
  rootStatus = null,
} = {}) {
  const [sourceHash, routeTable, dbMode, mountPrefixes, http, files] = await Promise.all([
    computeSourceHash(sourceDir),
    extractRouteTableStatic(sourceDir),
    detectDbMode(sourceDir),
    extractMountPrefixes(sourceDir),
    detectHttpTraits(sourceDir),
    listProjectFiles(sourceDir),
  ]);
  const boot = (rootStatus !== 200 && (stderrTail || stdoutTail || exitCode != null || port != null))
    ? await diagnoseBootFailure({ sourceDir, port, exitCode, stdoutTail, stderrTail, rootStatus })
    : null;
  return {
    ts: new Date().toISOString(),
    sourceHash,
    entryFile,
    pid: pid ?? null,
    startedAt: startedAt || new Date().toISOString(),
    port: port ?? null,
    nodeVersion,
    routeTable,
    mountPrefixes,
    dbMode,
    http,
    files,
    boot,
    rootStatus: rootStatus ?? null,
    stdoutTail: capTail2Kb(stdoutTail),
    stderrTail: capTail2Kb(stderrTail),
    exitCode: exitCode ?? null,
  };
}

export async function diagnoseBootFailure({
  sourceDir = null,
  port = null,
  exitCode = null,
  stdoutTail = '',
  stderrTail = '',
  rootStatus = null,
  healthStatus = null,
} = {}) {
  const files = sourceDir ? (await listSourceFiles(sourceDir)).filter((f) => /\.(?:js|mjs|cjs)$/i.test(f.rel)) : [];
  let usesEnvPort = false;
  let bindsZeroHost = false;
  let hasRootOrHealth = false;

  for (const f of files) {
    const text = await fsPromises.readFile(f.abs, 'utf8').catch(() => '');
    if (/process\.env\.PORT/.test(text)) usesEnvPort = true;
    if (/\.listen\s*\([^)]*['"`]0\.0\.0\.0['"`]/.test(text) || /HOST\s*=\s*['"`]0\.0\.0\.0['"`]/.test(text)) bindsZeroHost = true;
    if (/['"`]\/(?:health)?['"`]/.test(text)) hasRootOrHealth = true;
  }

  return {
    code: 'BOOT_FAILURE',
    port: port ?? null,
    exitCode: exitCode ?? null,
    usesEnvPort,
    bindsZeroHost,
    hasRootOrHealth,
    rootOk: rootStatus === 200,
    healthOk: healthStatus === 200,
    stdoutTail: capTail2Kb(stdoutTail),
    stderrTail: capTail2Kb(stderrTail),
  };
}

export class FlakyVerifyTracker {
  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  record(sourceHash, ok) {
    if (!sourceHash) return { flakyDetected: false, verifyUnstable: false, shouldCleanRetry: false };
    const prev = this.map.get(sourceHash);
    if (!prev) {
      if (this.map.size >= this.maxEntries) {
        const firstKey = this.map.keys().next().value;
        this.map.delete(firstKey);
      }
      this.map.set(sourceHash, { outcomes: [Boolean(ok)], retried: false, unstable: false });
      return { flakyDetected: false, verifyUnstable: false, shouldCleanRetry: false };
    }
    prev.outcomes.push(Boolean(ok));
    if (prev.outcomes.length > 6) prev.outcomes.shift();
    const hasBoth = prev.outcomes.includes(true) && prev.outcomes.includes(false);
    if (hasBoth && !prev.retried) {
      prev.retried = true;
      return { flakyDetected: true, verifyUnstable: false, shouldCleanRetry: true, code: 'FLAKY_VERIFY' };
    }
    if (hasBoth && prev.retried) {
      prev.unstable = true;
      return { flakyDetected: true, verifyUnstable: true, shouldCleanRetry: false, code: 'VERIFY_UNSTABLE', excludeFromRepairBudget: true };
    }
    return { flakyDetected: false, verifyUnstable: prev.unstable, shouldCleanRetry: false };
  }
}

export default {
  computeSourceHash,
  extractRouteTableStatic,
  detectDbMode,
  extractMountPrefixes,
  detectHttpTraits,
  buildRunEvidenceStamp,
  diagnoseBootFailure,
  FlakyVerifyTracker,
};
