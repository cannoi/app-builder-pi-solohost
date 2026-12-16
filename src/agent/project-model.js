/**
 * ProjectModel — static understanding layer (P1 of Unified Agent plan).
 * Builds a deterministic graph of the project without AI calls:
 *   - file inventory + entrypoints
 *   - import/require graph (bounded)
 *   - server routes ↔ client fetch/API calls
 *   - package.json scripts / deps
 *   - DB / env signals
 * Cache: metadata/project-model.json keyed by sourceHash.
 *
 * Understanding Gate: before first write, require high coverage of
 * affected files (default ≥ 95% of direct + 1-hop dependents).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectRoutes } from '../engineering/intel/routes.js';
import { inspectDeps } from '../engineering/intel/deps.js';
import { inspectEnv } from '../engineering/intel/env.js';
import { buildFingerprint } from '../engineering/intel/fingerprint.js';

const MODEL_FILE = 'project-model.json';
const MAX_FILES = 400;
const MAX_GRAPH_NODES = 220;
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'snapshots',
  'artifacts', 'data', 'logs', '.next', 'vendor', 'public/downloads',
]);

function now() {
  return new Date().toISOString();
}

function hashStr(s) {
  return createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16);
}

async function safeRead(abs, max = 256 * 1024) {
  try {
    const st = await fs.stat(abs);
    if (!st.isFile() || st.size > max) return null;
    return await fs.readFile(abs, 'utf8');
  } catch {
    return null;
  }
}

async function walkFiles(root, rel = '', out = [], depth = 0) {
  if (out.length >= MAX_FILES || depth > 12) return out;
  let entries = [];
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (out.length >= MAX_FILES) break;
    const name = ent.name;
    if (name.startsWith('.') && name !== '.env.example') continue;
    const nextRel = rel ? `${rel}/${name}` : name;
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      await walkFiles(root, nextRel, out, depth + 1);
    } else if (ent.isFile()) {
      const ext = path.extname(name).toLowerCase();
      if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.html', '.css', '.yml', '.yaml', '.md'].includes(ext)
        || name === 'Dockerfile' || name === 'package.json' || name === 'package-lock.json') {
        out.push(nextRel.replace(/\\/g, '/'));
      }
    }
  }
  return out;
}

function extractImports(text, fileRel) {
  const imports = [];
  if (!text) return imports;
  const re = /(?:import\s+(?:[\w*{}\s,]+\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const spec = m[1];
    if (!spec || spec.startsWith('node:') || (!spec.startsWith('.') && !spec.startsWith('/'))) continue;
    imports.push({ from: fileRel, to: spec, kind: 'static' });
  }
  return imports;
}

/**
 * Build or load ProjectModel for a source directory.
 * @param {string} sourceDir absolute path
 * @param {{ force?: boolean }} opts
 */
export async function buildProjectModel(sourceDir, opts = {}) {
  const abs = path.resolve(sourceDir);
  const metaDir = path.join(abs, 'metadata');
  const modelPath = path.join(metaDir, MODEL_FILE);

  let fingerprint = null;
  try {
    fingerprint = await buildFingerprint(abs);
  } catch {
    fingerprint = { sourceHash: hashStr(String(Date.now())) };
  }
  const sourceHash = fingerprint?.sourceHash || hashStr(abs);

  if (!opts.force) {
    try {
      const raw = await fs.readFile(modelPath, 'utf8');
      const cached = JSON.parse(raw);
      if (cached?.sourceHash === sourceHash && cached?.version) {
        return { ...cached, fromCache: true };
      }
    } catch { /* rebuild */ }
  }

  const files = await walkFiles(abs);
  const edges = [];
  const nodes = new Set();
  for (const rel of files.slice(0, MAX_GRAPH_NODES)) {
    nodes.add(rel);
    if (!/\.(m?js|cjs|tsx?|jsx)$/i.test(rel)) continue;
    const text = await safeRead(path.join(abs, rel));
    for (const edge of extractImports(text, rel)) {
      edges.push(edge);
      // resolve relative roughly
      try {
        const dir = path.dirname(rel);
        let target = path.normalize(path.join(dir, edge.to)).replace(/\\/g, '/');
        if (!path.extname(target)) {
          for (const ext of ['.js', '.mjs', '.cjs', '/index.js']) {
            if (files.includes(target + ext)) {
              target = target + ext;
              break;
            }
          }
        }
        if (files.includes(target)) nodes.add(target);
      } catch { /* ignore */ }
    }
  }

  let routes = { server: [], client: [], warnings: [] };
  let deps = { dependencies: {}, scripts: {} };
  let env = { keys: [] };
  try {
    const routeInsp = await inspectRoutes(abs);
    if (routeInsp?.ok && routeInsp.data) {
      const d = routeInsp.data;
      routes = {
        server: d.serverRoutes || d.routes || d.server || [],
        client: d.clientCalls || d.client || [],
        warnings: d.warnings || d.unmatchedClientCalls || [],
      };
    }
  } catch { /* best-effort */ }
  try {
    const depInsp = await inspectDeps(abs);
    if (depInsp?.ok && depInsp.data) {
      deps = {
        dependencies: Object.fromEntries((depInsp.data.dependencies || []).map((d) => [d, true])),
        scripts: Object.fromEntries((depInsp.data.scripts || []).map((s) => [s, true])),
      };
    }
  } catch { /* best-effort */ }
  try {
    const envInsp = await inspectEnv(abs);
    if (envInsp?.ok && envInsp.data) {
      env = { keys: envInsp.data.used || envInsp.data.keys || envInsp.data.envKeys || [] };
    }
  } catch { /* best-effort */ }

  const hasApiRoutes = Array.isArray(routes.server)
    && routes.server.some((r) => /\/api/i.test(String(r.path || r.url || r.route || '')));
  const entrypoints = files.filter((f) =>
    /^(server|index|app|main)\.(m?js|cjs)$/i.test(path.basename(f))
    || f === 'package.json'
  );

  const model = {
    version: 1,
    builtAt: now(),
    sourceHash,
    fileCount: files.length,
    files: files.slice(0, MAX_FILES),
    entrypoints,
    importEdges: edges.slice(0, 800),
    routes: {
      server: (routes.server || []).slice(0, 80),
      client: (routes.client || []).slice(0, 80),
      warnings: (routes.warnings || []).slice(0, 20),
      hasApiRoutes: !!hasApiRoutes,
    },
    deps: {
      dependencies: deps.dependencies || {},
      scripts: deps.scripts || {},
    },
    envKeys: (env.keys || []).slice(0, 40),
    traits: {
      hasPackageJson: files.includes('package.json'),
      hasDockerfile: files.some((f) => /Dockerfile/i.test(f)),
      hasTests: files.some((f) => /test|spec/i.test(f)),
      likelySpaOnly: !hasApiRoutes && files.some((f) => f.endsWith('.html')),
    },
  };

  try {
    await fs.mkdir(metaDir, { recursive: true });
    await fs.writeFile(modelPath, JSON.stringify(model, null, 2), 'utf8');
  } catch { /* non-fatal */ }

  return { ...model, fromCache: false };
}

/**
 * Understanding Gate — deterministic coverage check before writes.
 * @returns {{ ok: boolean, coverage: number, unreadAffected: string[], report: object }}
 */
export function understandingGate(model, { affectedFiles = [], alreadyRead = [], minCoverage = 0.95 } = {}) {
  const affected = new Set(
    (affectedFiles || [])
      .map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean)
  );
  // expand 1-hop via import edges
  if (model?.importEdges) {
    for (const e of model.importEdges) {
      if (affected.has(e.from)) affected.add(path.normalize(e.to).replace(/\\/g, '/'));
      // reverse: if someone imports an affected file, readers of that importer matter less for write safety
    }
  }
  const readSet = new Set(
    (alreadyRead || []).map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, ''))
  );
  const unread = [...affected].filter((f) => !readSet.has(f) && model?.files?.includes?.(f));
  const total = Math.max(1, affected.size);
  const coverage = (total - unread.length) / total;
  const ok = coverage >= minCoverage && unread.length === 0; // strict: no write to unread
  return {
    ok,
    coverage,
    unreadAffected: unread.slice(0, 30),
    report: {
      affectedCount: affected.size,
      readCount: total - unread.length,
      minCoverage,
      traits: model?.traits || {},
      hasApiRoutes: !!model?.routes?.hasApiRoutes,
    },
  };
}

/**
 * Blueprint drift check against ProjectModel.
 * If blueprint demands API but model has none (SPA/password-manager case), mark drift.
 */
export function detectBlueprintDrift(blueprint, model) {
  if (!blueprint || !model) return { drifted: false };
  const bpHasApi = Array.isArray(blueprint.entities) && blueprint.entities.length > 0
    || /\/api\//.test(JSON.stringify(blueprint.routes || blueprint.api || {}));
  const modelHasApi = !!model.routes?.hasApiRoutes;
  const goalLooksGeneric = /fix\s*lỗi|fix\s*error|debug|repair|improve/i.test(String(blueprint.appName || blueprint.idea || ''));
  if (bpHasApi && !modelHasApi) {
    return {
      drifted: true,
      reason: 'Blueprint expects API/CRUD but ProjectModel found no server API routes (likely SPA or static app).',
      recommendation: 'Prefer ProjectModel; do not force Backend QA /api/tasks style checks.',
      goalLooksGeneric,
    };
  }
  if (goalLooksGeneric && bpHasApi && !modelHasApi) {
    return {
      drifted: true,
      reason: 'Generic repair goal produced a mismatched industry/API blueprint.',
      recommendation: 'Discard or regenerate blueprint from actual source signals.',
      goalLooksGeneric: true,
    };
  }
  return { drifted: false };
}

export default {
  buildProjectModel,
  understandingGate,
  detectBlueprintDrift,
};
