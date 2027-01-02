/**
 * ProjectModel v2 — Project Intelligence Engine (v1.37.0 — Phase 2).
 *
 * Deterministic, zero-AI static understanding layer:
 *   - File inventory with language, kind, size, mtimeMs, and content hash
 *   - Real content-based sourceHash (never static path-hash fallback)
 *   - Normalized relative-path ignore list (e.g. node_modules, data, public/downloads)
 *   - Tiered prioritization + explicit truncation & completeness report (never silent drops)
 *   - Dependency graph: static ESM, dynamic import(), re-export, require(), HTML/CSS assets,
 *     npm packages, TS/JS path aliases (tsconfig.json / jsconfig.json), resolved targets,
 *     and confidence ('confirmed' | 'inferred')
 *   - DB schemas, migrations, inferred/confirmed tables, and frontend <-> API <-> DB connections
 *   - Impact analysis (reverse/forward deps, impacted routes/tables, user journeys, suggested tests)
 *   - Incremental refresh & stale detection (isProjectModelStale / refreshProjectModel)
 *   - External cacheDir support so user app source/ is not polluted with metadata/project-model.json
 *
 * Preserves v1 exports: buildProjectModel, understandingGate, detectBlueprintDrift.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectRoutes } from '../engineering/intel/routes.js';
import { inspectDeps } from '../engineering/intel/deps.js';
import { inspectEnv } from '../engineering/intel/env.js';
import { buildFingerprint } from '../engineering/intel/fingerprint.js';
import { pyAnalyzeGraphAndTrace } from '../engineering/python-engine.js';

export const MODEL_VERSION = 2;
export const INTELLIGENCE_VERSION = 3;
const MODEL_FILE = 'project-model.json';

const DEFAULT_MAX_FILES = 800;
const DEFAULT_MAX_GRAPH_NODES = 400;
const DEFAULT_MAX_EDGES = 2500;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_DEPTH = 12;

const SKIP_DIR_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'coverage',
  'snapshots', 'artifacts', 'data', 'logs', '.next', '.nuxt', '.svelte-kit',
  'vendor', '.builder-sandboxes', '.aistudio', '.cache', 'tmp', '__pycache__',
  'project-vault', 'venv', '.venv', 'target', '.gradle', '.pytest_cache',
  '.mypy_cache', '__generated__',
]);

const SKIP_REL_PREFIXES = new Set([
  'public/downloads',
  'public/assets/aistudio',
]);

const ALLOWED_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.html', '.htm', '.css', '.scss', '.less',
  '.sql', '.prisma', '.vue', '.svelte', '.py', '.sh',
  '.yml', '.yaml', '.md', '.svg',
  '.go', '.rs', '.rb', '.php', '.java', '.kt', '.cs',
  '.toml', '.ini', '.cfg', '.graphql', '.gql', '.proto',
  '.ejs', '.hbs', '.pug', '.njk', '.jinja', '.jinja2', '.liquid',
]);

const ALLOWED_NAMES = new Set([
  'Dockerfile', 'package.json', 'package-lock.json',
  'tsconfig.json', 'jsconfig.json', '.env.example', '.env.sample', '.env.template',
  'Makefile', 'go.mod', 'go.sum', 'Cargo.toml', 'pyproject.toml',
  'requirements.txt', 'Pipfile', 'Gemfile', 'composer.json',
  'pom.xml', 'build.gradle', 'build.gradle.kts',
]);

const MANIFEST_NAME_RE = /^(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements\.txt|Pipfile|Gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?)$/i;
const INFRA_FILE_RE = /(?:^|\/)(?:Dockerfile|docker-compose\.ya?ml|Makefile|nginx\.conf|Procfile|\.env\.(?:example|sample|template))$/i;
const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template)$/i;

const JS_LIKE_RE = /\.(?:m?js|cjs|tsx?|jsx|vue|svelte)$/i;
const PY_LIKE_RE = /\.py$/i;
const GO_LIKE_RE = /\.go$/i;
const RS_LIKE_RE = /\.rs$/i;
const RB_LIKE_RE = /\.rb$/i;
const PHP_LIKE_RE = /\.php$/i;
const TEMPLATE_LIKE_RE = /\.(?:ejs|hbs|pug|njk|jinja2?|liquid)$/i;
const HTML_LIKE_RE = /\.html?$/i;
const CSS_LIKE_RE = /\.(?:css|scss|less)$/i;
const DB_SCHEMA_EXT_RE = /\.(?:sql|prisma|graphql|gql)$/i;
const DB_CODE_EXT_RE = /\.(?:m?js|cjs|tsx?|jsx|vue|svelte|py|go|rs|rb|php)$/i;
const GRAPH_EXT_RE = /\.(?:m?js|cjs|tsx?|jsx|vue|svelte|html?|css|scss|less|py|go|rs|rb|php|ejs|hbs|pug|njk|jinja2?|liquid)$/i;
const JSON_DATASTORE_RE = /(?:^|\/)(?:data|seeds?|fixtures?|catalog|products?|items?|menus?|records?|collections?|db|store)\/[^/]+\.json$/i;
const GENERIC_DATA_STEMS = new Set(['db', 'database', 'seed', 'seeds', 'store', 'data', 'config', 'package', 'tsconfig', 'jsconfig', 'manifest']);

const RESOLVE_EXTS = [
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.vue', '.svelte', '.css',
  '.py', '.go', '.rs', '.rb', '.php',
  '/index.js', '/index.mjs', '/index.cjs', '/index.ts', '/index.tsx', '/index.jsx',
  '/__init__.py', '/mod.rs',
];

const SQL_STOP_WORDS = new Set([
  'select', 'where', 'set', 'values', 'into', 'from', 'table', 'exists', 'if', 'not',
  'and', 'or', 'order', 'group', 'by', 'limit', 'offset', 'as', 'on', 'inner', 'left',
  'right', 'outer', 'join', 'union', 'all', 'distinct', 'null', 'true', 'false',
  'sqlite_master', 'sqlite_sequence', 'pragma', 'dual', 'index', 'view', 'trigger',
  'the', 'this', 'that', 'these', 'those', 'your', 'our', 'its', 'their', 'his', 'her',
  'an', 'any', 'each', 'every', 'new', 'old', 'node', 'disk', 'memory', 'file', 'files',
  'client', 'server', 'user', 'request', 'response', 'body', 'query', 'params', 'cache',
  'db', 'database', 'schema', 'state', 'store', 'local', 'remote', 'json', 'csv', 'html',
]);

function now() {
  return new Date().toISOString();
}

function normRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function hashStr(s) {
  return createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16);
}

export function detectLanguage(rel) {
  const base = path.basename(rel);
  if (base === 'Dockerfile') return 'dockerfile';
  if (base === 'Makefile') return 'makefile';
  const ext = path.extname(rel).toLowerCase();
  const map = {
    '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'jsx',
    '.ts': 'typescript', '.tsx': 'tsx', '.json': 'json',
    '.html': 'html', '.htm': 'html', '.css': 'css', '.scss': 'scss', '.less': 'less',
    '.sql': 'sql', '.prisma': 'prisma', '.vue': 'vue', '.svelte': 'svelte',
    '.py': 'python', '.sh': 'shell', '.yml': 'yaml', '.yaml': 'yaml',
    '.md': 'markdown', '.svg': 'svg',
    '.go': 'go', '.rs': 'rust', '.rb': 'ruby', '.php': 'php',
    '.java': 'java', '.kt': 'kotlin', '.cs': 'csharp',
    '.toml': 'toml', '.ini': 'ini', '.cfg': 'ini',
    '.graphql': 'graphql', '.gql': 'graphql', '.proto': 'proto',
    '.ejs': 'template', '.hbs': 'template', '.pug': 'template',
    '.njk': 'template', '.jinja': 'template', '.jinja2': 'template', '.liquid': 'template',
  };
  return map[ext] || 'text';
}

export function classifyFileKind(rel) {
  const n = normRel(rel);
  const base = path.basename(n).toLowerCase();
  const ext = path.extname(n).toLowerCase();

  if (/(?:^|\/)(?:tests?|__tests__|specs?|e2e)\//i.test(n) || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)
    || /_test\.go$/i.test(base) || /^test_.*\.py$/i.test(base) || /_test\.py$/i.test(base)) {
    return 'test';
  }
  if (/(?:^|\/)migrations?\//i.test(n) || /^\d{3,}[_-].*\.(?:sql|m?js|cjs|ts|py|go)$/i.test(base)) {
    return 'migration';
  }
  if (ext === '.sql' || ext === '.prisma' || ext === '.graphql' || ext === '.gql'
    || /(?:^|\/)(?:schema|models?)\.(?:[cm]?[jt]s|py|go|rs|rb|php)$/i.test(n)) {
    return 'db_schema';
  }
  if (MANIFEST_NAME_RE.test(base) || base === 'package-lock.json' || base === 'tsconfig.json' || base === 'jsconfig.json'
    || base === 'dockerfile' || SAFE_ENV_TEMPLATE_RE.test(base) || ext === '.yml' || ext === '.yaml' || ext === '.toml'
    || /(?:^|\/)config\//i.test(n) || /\.config\.[cm]?[jt]s$/i.test(base)) {
    return 'config';
  }
  if (ext === '.md') return 'doc';
  if (ext === '.svg') return 'asset';
  if (ext === '.sh' || /(?:^|\/)scripts?\//i.test(n)) return 'script';
  if (/(?:^|\/)(?:routes?|api|controllers?|handlers?)\//i.test(n) || /^(?:routes?|api|views)\.(?:[cm]?[jt]s|py|go|rs|rb|php)$/i.test(base)) {
    return 'route';
  }
  if (/^(?:server|index|app|main|manage|wsgi|asgi)\.(?:m?js|cjs|ts|py|go|rs|rb|php)$/i.test(base)
    && !/^(?:public|client|frontend|src\/(?:components|pages))\//i.test(n)) {
    return 'entrypoint';
  }
  if (/^(?:public|client|frontend|static|views|templates|pages|components|styles?)\//i.test(n)
    || /^src\/(?:components|pages|views|styles|client|ui)\//i.test(n)
    || ext === '.html' || ext === '.htm' || ext === '.css' || ext === '.scss' || ext === '.less'
    || ext === '.jsx' || ext === '.tsx' || ext === '.vue' || ext === '.svelte' || TEMPLATE_LIKE_RE.test(n)) {
    return 'frontend';
  }
  if (/^(?:src|server|backend|lib|services|middleware|db|internal|pkg|cmd|app)\//i.test(n)
    || JS_LIKE_RE.test(n) || PY_LIKE_RE.test(n) || GO_LIKE_RE.test(n) || RS_LIKE_RE.test(n) || RB_LIKE_RE.test(n) || PHP_LIKE_RE.test(n)) {
    return 'backend';
  }
  return 'other';
}

export function classifyLayer(rel, kind = classifyFileKind(rel)) {
  const n = normRel(rel);
  if (kind === 'db_schema' || kind === 'migration' || JSON_DATASTORE_RE.test(n)) return 'database';
  if (kind === 'test') return 'test';
  if (kind === 'config') return 'config';
  if (kind === 'doc' || kind === 'asset') return 'docs';
  if (kind === 'frontend') return 'ui';
  if (kind === 'route' || kind === 'entrypoint') return 'api';
  if (/(?:^|\/)(?:services?|lib|utils?|helpers?|core|shared|domain)\//i.test(n)) return 'service';
  if (kind === 'backend') return 'backend';
  return 'other';
}

function filePriority(rel) {
  const n = normRel(rel);
  if (/^(?:package\.json|tsconfig\.json|jsconfig\.json|Dockerfile|docker-compose\.ya?ml|server\.|index\.|app\.|src\/(?:server|index|app|main|db)\.)/i.test(n)) {
    return 0;
  }
  if (/^(?:src|server|backend|api|routes|db|prisma|migrations)\//i.test(n)) return 1;
  if (/^(?:public|client|frontend|pages|components|styles)\//i.test(n) || /\.html$/i.test(n)) return 2;
  if (/^(?:tests?|__tests__|specs?)\//i.test(n) || /\.(?:test|spec)\./i.test(n)) return 3;
  if (/\.json$|\.ya?ml$|\.sql$|\.prisma$/i.test(n)) return 4;
  return 5;
}

function shouldSkipDir(name, nextRel) {
  if (SKIP_DIR_NAMES.has(name)) return true;
  if (SKIP_REL_PREFIXES.has(nextRel)) return true;
  for (const pref of SKIP_REL_PREFIXES) {
    if (nextRel.startsWith(`${pref}/`)) return true;
  }
  return false;
}

async function walkAllCandidates(root, { maxDepth = DEFAULT_MAX_DEPTH, maxScan = 5000 } = {}) {
  const discovered = [];
  const skippedDepthDirs = [];
  let scanCapped = false;

  async function visit(rel, depth) {
    if (discovered.length >= maxScan) {
      scanCapped = true;
      return;
    }
    if (depth > maxDepth) {
      if (rel) skippedDepthDirs.push(rel);
      return;
    }
    let entries = [];
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (discovered.length >= maxScan) {
        scanCapped = true;
        return;
      }
      const name = ent.name;
      if (name.startsWith('.') && !SAFE_ENV_TEMPLATE_RE.test(name)) continue;
      if (ent.isSymbolicLink?.()) continue;
      const nextRel = rel ? `${rel}/${name}` : name;
      if (ent.isDirectory()) {
        if (shouldSkipDir(name, nextRel)) continue;
        await visit(nextRel, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(name).toLowerCase();
        if (ALLOWED_EXTS.has(ext) || ALLOWED_NAMES.has(name)) {
          discovered.push(normRel(nextRel));
        }
      }
    }
  }

  await visit('', 0);
  discovered.sort((a, b) => {
    const pa = filePriority(a);
    const pb = filePriority(b);
    return pa !== pb ? pa - pb : a.localeCompare(b);
  });
  return { discovered, skippedDepthDirs, scanCapped };
}

function stripJsonComments(text) {
  let out = '';
  let inStr = false;
  let quote = '';
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Load compilerOptions.baseUrl and compilerOptions.paths from tsconfig.json / jsconfig.json.
 */
export async function loadTsPathAliases(sourceDir) {
  const aliases = [];
  let baseUrl = '';
  let configFile = null;
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    try {
      const raw = await fs.readFile(path.join(sourceDir, name), 'utf8');
      const parsed = JSON.parse(stripJsonComments(raw));
      const co = parsed?.compilerOptions || {};
      if (co.baseUrl || co.paths) {
        configFile = name;
        baseUrl = normRel(co.baseUrl || '');
        const pathsObj = co.paths && typeof co.paths === 'object' ? co.paths : {};
        for (const [pattern, targets] of Object.entries(pathsObj)) {
          if (!Array.isArray(targets) || !targets.length) continue;
          aliases.push({
            pattern: String(pattern),
            targets: targets.map((t) => normRel(baseUrl ? path.posix.join(baseUrl, String(t)) : String(t))),
          });
        }
        break;
      }
    } catch { /* ignore invalid/missing config */ }
  }
  // Merge Node.js package.json subpath "imports" (#alias -> ./src/...)
  try {
    const rawPkg = await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(rawPkg);
    const imp = pkg?.imports && typeof pkg.imports === 'object' ? pkg.imports : null;
    if (imp) {
      for (const [pattern, targetVal] of Object.entries(imp)) {
        if (!pattern.startsWith('#')) continue;
        const targets = [];
        const collect = (v) => {
          if (typeof v === 'string') targets.push(normRel(v));
          else if (v && typeof v === 'object') {
            for (const nested of Object.values(v)) collect(nested);
          }
        };
        collect(targetVal);
        if (targets.length) {
          aliases.push({ pattern: String(pattern), targets: [...new Set(targets)] });
        }
      }
      if (!configFile && aliases.length) configFile = 'package.json#imports';
    }
  } catch { /* ignore */ }
  return { configFile, baseUrl, aliases };
}

function stripJsComments(text) {
  // Replace block/line comments with spaces while keeping string literals intact
  return String(text || '').replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (m, str) => (str ? str : ' '),
  );
}

function packageNameOf(spec) {
  const s = String(spec || '').trim();
  if (!s) return null;
  if (s.startsWith('@')) {
    const parts = s.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : s;
  }
  return s.split('/')[0];
}

function resolveCandidate(rawTarget, fileSet) {
  const clean = normRel(rawTarget.split('#')[0].split('?')[0]);
  if (!clean) return null;
  if (fileSet.has(clean)) return clean;
  if (!path.posix.extname(clean)) {
    for (const ext of RESOLVE_EXTS) {
      if (fileSet.has(clean + ext)) return clean + ext;
    }
  } else if (clean.endsWith('.js')) {
    // TypeScript ESM convention: import './foo.js' -> foo.ts / foo.tsx
    const stem = clean.slice(0, -3);
    for (const alt of ['.ts', '.tsx', '.mjs', '.jsx']) {
      if (fileSet.has(stem + alt)) return stem + alt;
    }
  }
  return null;
}

function resolveSpecifier(fromRel, spec, fileSet, aliasInfo, { isWebAsset = false } = {}) {
  const cleanSpec = String(spec || '').trim();
  if (!cleanSpec || cleanSpec.startsWith('node:') || /^(?:https?:|data:|mailto:|tel:|javascript:)/i.test(cleanSpec)) {
    return { resolved: null, external: true };
  }
  const stripped = cleanSpec.startsWith('#')
    ? cleanSpec.split('?')[0]
    : cleanSpec.split('#')[0].split('?')[0];
  if (stripped.startsWith('.')) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), stripped));
    return { resolved: resolveCandidate(joined, fileSet), external: false };
  }
  if (stripped.startsWith('/')) {
    const rel = stripped.replace(/^\/+/, '');
    const direct = resolveCandidate(rel, fileSet);
    if (direct) return { resolved: direct, external: false };
    if (isWebAsset) {
      for (const prefix of ['public', 'static', 'client', 'dist']) {
        const hit = resolveCandidate(`${prefix}/${rel}`, fileSet);
        if (hit) return { resolved: hit, external: false };
      }
    }
    return { resolved: null, external: false };
  }
  // TS/JS path alias resolution
  if (aliasInfo?.aliases?.length) {
    for (const al of aliasInfo.aliases) {
      if (al.pattern.includes('*')) {
        const [prefix, suffix] = al.pattern.split('*');
        if (stripped.startsWith(prefix) && stripped.endsWith(suffix)) {
          const mid = stripped.slice(prefix.length, stripped.length - suffix.length);
          for (const tgt of al.targets) {
            const expanded = tgt.replace('*', mid);
            const hit = resolveCandidate(expanded, fileSet);
            if (hit) return { resolved: hit, external: false, viaAlias: al.pattern };
          }
        }
      } else if (stripped === al.pattern) {
        for (const tgt of al.targets) {
          const hit = resolveCandidate(tgt, fileSet);
          if (hit) return { resolved: hit, external: false, viaAlias: al.pattern };
        }
      }
    }
  }
  if (aliasInfo?.baseUrl) {
    const hit = resolveCandidate(path.posix.join(aliasInfo.baseUrl, stripped), fileSet);
    if (hit) return { resolved: hit, external: false, viaAlias: `baseUrl:${aliasInfo.baseUrl}` };
  }
  // Relative web asset in HTML without leading './' (e.g. <script src="app.js">)
  if (isWebAsset) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), stripped));
    const hit = resolveCandidate(joined, fileSet) || resolveCandidate(`public/${stripped}`, fileSet);
    if (hit) return { resolved: hit, external: false };
  }
  return { resolved: null, external: false, isPackage: !isWebAsset };
}

function buildGoDirIndex(fileSet) {
  const dirMap = new Map();
  for (const rel of fileSet) {
    if (!GO_LIKE_RE.test(rel) || /_test\.go$/i.test(rel)) continue;
    const dir = path.posix.dirname(rel);
    if (!dirMap.has(dir)) dirMap.set(dir, []);
    dirMap.get(dir).push(rel);
  }
  return dirMap;
}

function extractEdgesFromText(text, fileRel, fileSet, aliasInfo, ecoCtx = null) {
  const edges = [];
  if (!text) return edges;
  const seen = new Set();

  const pushEdge = (to, kind, { isWebAsset = false, confidence = 'confirmed', forceResolved = undefined } = {}) => {
    const spec = String(to || '').trim();
    if (!spec || spec.startsWith('node:') || /^(?:https?:|data:|mailto:|tel:|javascript:)/i.test(spec)) return;
    if (spec.startsWith('#') && !aliasInfo?.aliases?.some((a) => a.pattern === spec || (a.pattern.includes('*') && spec.startsWith(a.pattern.split('*')[0])))) {
      return;
    }
    const res = forceResolved !== undefined
      ? { resolved: forceResolved, external: false }
      : resolveSpecifier(fileRel, spec, fileSet, aliasInfo, { isWebAsset });
    if (res.external) return;
    const finalKind = res.isPackage ? 'package' : kind;
    const pkg = res.isPackage ? packageNameOf(spec) : undefined;
    const key = `${fileRel}|${spec}|${finalKind}|${res.resolved || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({
      from: fileRel,
      to: spec,
      resolved: res.resolved || null,
      kind: finalKind,
      confidence,
      ...(res.viaAlias ? { viaAlias: res.viaAlias } : {}),
      ...(pkg ? { packageName: pkg } : {}),
    });
  };

  if (JS_LIKE_RE.test(fileRel)) {
    const clean = stripJsComments(text);
    const reExport = /\bexport\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = reExport.exec(clean)) !== null) pushEdge(m[1], 'reexport');

    const reStaticFrom = /\bimport\s+(?:type\s+)?[\w*{}\s,$]+?\s+from\s*['"]([^'"]+)['"]/g;
    while ((m = reStaticFrom.exec(clean)) !== null) pushEdge(m[1], 'static');
    const reStaticBare = /\bimport\s*['"]([^'"]+)['"]/g;
    while ((m = reStaticBare.exec(clean)) !== null) pushEdge(m[1], 'static');

    const reDyn = /\bimport\s*\(\s*(['"`])([^'"`]+)\1/g;
    while ((m = reDyn.exec(clean)) !== null) {
      const spec = m[2];
      if (spec.includes('${')) {
        const staticPrefix = spec.split('${')[0];
        if (staticPrefix.startsWith('.')) {
          pushEdge(staticPrefix, 'dynamic', { confidence: 'inferred' });
        }
      } else {
        pushEdge(spec, 'dynamic', { confidence: 'confirmed' });
      }
    }

    const reReq = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = reReq.exec(clean)) !== null) pushEdge(m[1], 'require');
  } else if (HTML_LIKE_RE.test(fileRel) || TEMPLATE_LIKE_RE.test(fileRel)) {
    const reSrc = /<script\b[^>]*\bsrc\s*=\s*['"]([^'"]+)['"]/gi;
    let m;
    while ((m = reSrc.exec(text)) !== null) pushEdge(m[1], 'asset', { isWebAsset: true });
    const reHref = /<link\b[^>]*\bhref\s*=\s*['"]([^'"]+)['"]/gi;
    while ((m = reHref.exec(text)) !== null) pushEdge(m[1], 'asset', { isWebAsset: true });
  } else if (CSS_LIKE_RE.test(fileRel)) {
    const reImp = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/gi;
    let m;
    while ((m = reImp.exec(text)) !== null) pushEdge(m[1], 'asset', { isWebAsset: true });
  } else if (PY_LIKE_RE.test(fileRel)) {
    const reFrom = /^\s*from\s+(\.{0,3}[A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/gm;
    let m;
    while ((m = reFrom.exec(text)) !== null) {
      const mod = m[1];
      if (mod.startsWith('.')) {
        const dots = mod.match(/^\.+/)[0].length;
        const rest = mod.slice(dots).replace(/\./g, '/');
        const prefix = dots === 1 ? './' : '../'.repeat(dots - 1);
        const relMod = rest ? `${prefix}${rest}` : prefix;
        const hit = resolveCandidate(path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), relMod)), fileSet);
        if (hit) pushEdge(mod, 'python_import', { forceResolved: hit });
      } else {
        const asPath = mod.replace(/\./g, '/');
        const hit = resolveCandidate(asPath, fileSet) || resolveCandidate(`src/${asPath}`, fileSet);
        pushEdge(mod, hit ? 'python_import' : 'package', { forceResolved: hit || null });
      }
    }
    const reImp = /^\s*import\s+([A-Za-z0-9_.]+)/gm;
    while ((m = reImp.exec(text)) !== null) {
      const mod = m[1];
      const asPath = mod.replace(/\./g, '/');
      const hit = resolveCandidate(asPath, fileSet) || resolveCandidate(`src/${asPath}`, fileSet);
      if (hit) pushEdge(mod, 'python_import', { forceResolved: hit });
    }
  } else if (GO_LIKE_RE.test(fileRel)) {
    const goMod = ecoCtx?.goModule || '';
    const goModDir = ecoCtx?.goModuleDir || '';
    const goDirs = ecoCtx?.goDirFiles || null;
    const reSingle = /^\s*import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/gm;
    const reBlock = /\bimport\s*\(([\s\S]*?)\)/g;
    const specs = [];
    let m;
    while ((m = reSingle.exec(text)) !== null) specs.push(m[1]);
    while ((m = reBlock.exec(text)) !== null) {
      const reLine = /^\s*(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/gm;
      let lm;
      while ((lm = reLine.exec(m[1])) !== null) specs.push(lm[1]);
    }
    for (const sp of specs) {
      if (goMod && sp.startsWith(`${goMod}/`) && goDirs) {
        const subDir = normRel(sp.slice(goMod.length + 1));
        const prefixed = goModDir && goModDir !== '.' ? normRel(path.posix.join(goModDir, subDir)) : subDir;
        const targets = goDirs.get(prefixed) || goDirs.get(subDir) || [];
        if (targets.length) {
          pushEdge(sp, 'go_import', { forceResolved: targets[0] });
          continue;
        }
      }
      pushEdge(sp, 'package', { forceResolved: null });
    }
  } else if (RS_LIKE_RE.test(fileRel)) {
    const dir = path.posix.dirname(fileRel);
    const reMod = /^\s*(?:pub\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm;
    let m;
    while ((m = reMod.exec(text)) !== null) {
      const hit = resolveCandidate(`${dir}/${m[1]}`, fileSet) || resolveCandidate(`${dir}/${m[1]}/mod.rs`, fileSet);
      if (hit) pushEdge(m[1], 'rust_mod', { forceResolved: hit });
    }
    const reUse = /^\s*(?:pub\s+)?use\s+crate::([A-Za-z0-9_:]+)/gm;
    while ((m = reUse.exec(text)) !== null) {
      const segs = m[1].split('::')[0];
      const hit = resolveCandidate(`src/${segs}`, fileSet) || resolveCandidate(`src/${segs}/mod.rs`, fileSet);
      if (hit) pushEdge(`crate::${segs}`, 'rust_use', { forceResolved: hit });
    }
  } else if (RB_LIKE_RE.test(fileRel)) {
    const reRel = /\brequire_relative\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = reRel.exec(text)) !== null) {
      const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), m[1]));
      const hit = resolveCandidate(joined, fileSet) || resolveCandidate(`${joined}.rb`, fileSet);
      if (hit) pushEdge(m[1], 'ruby_require', { forceResolved: hit });
    }
  } else if (PHP_LIKE_RE.test(fileRel)) {
    const reInc = /\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]([^'"]+)['"]/g;
    let m;
    while ((m = reInc.exec(text)) !== null) {
      const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), m[1].replace(/^\/+/, '')));
      const hit = resolveCandidate(joined, fileSet);
      if (hit) pushEdge(m[1], 'php_require', { forceResolved: hit });
    }
  }

  return edges;
}

function extractDbSignals(rel, text) {
  const defined = new Set();
  const referenced = new Set();
  const written = new Set();
  if (!text) return { defined: [], referenced: [], written: [], isSchemaFile: false };
  const isSchemaExt = DB_SCHEMA_EXT_RE.test(rel);
  let hasDdl = false;

  // Non-skipped JSON datastore file (e.g. seeds/catalog.json)
  if (JSON_DATASTORE_RE.test(rel)) {
    const stem = path.posix.basename(rel, '.json').toLowerCase().replace(/[^a-z0-9_]/g, '_');
    if (stem && stem.length >= 2 && !GENERIC_DATA_STEMS.has(stem)) {
      defined.add(stem);
      hasDdl = true;
    }
    return { defined: [...defined], referenced: [...referenced], written: [...written], isSchemaFile: hasDdl };
  }

  const reCreate = /\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?/gi;
  let m;
  while ((m = reCreate.exec(text)) !== null) {
    const name = m[1].toLowerCase();
    if (!SQL_STOP_WORDS.has(name)) {
      defined.add(name);
      written.add(name);
      hasDdl = true;
    }
  }
  if (/\.prisma$/i.test(rel)) {
    const reModel = /^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm;
    while ((m = reModel.exec(text)) !== null) {
      const name = m[1].toLowerCase();
      defined.add(name);
      hasDdl = true;
    }
  }
  // Drizzle ORM table declarations
  const reDrizzle = /\b(?:pgTable|sqliteTable|mysqlTable)\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g;
  while ((m = reDrizzle.exec(text)) !== null) {
    defined.add(m[1].toLowerCase());
    hasDdl = true;
  }
  // SQLAlchemy / Django / GORM models
  const reSqlAlch = /__tablename__\s*=\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g;
  while ((m = reSqlAlch.exec(text)) !== null) {
    defined.add(m[1].toLowerCase());
    hasDdl = true;
  }
  if (PY_LIKE_RE.test(rel)) {
    const reDjango = /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*models\.Model\s*\)/gm;
    while ((m = reDjango.exec(text)) !== null) {
      defined.add(m[1].toLowerCase());
      hasDdl = true;
    }
  }
  if (GO_LIKE_RE.test(rel)) {
    const reGorm = /func\s*\([^)]+\)\s*TableName\(\)\s*string\s*\{\s*return\s+"([A-Za-z_][A-Za-z0-9_]*)"/g;
    while ((m = reGorm.exec(text)) !== null) {
      defined.add(m[1].toLowerCase());
      hasDdl = true;
    }
  }

  // SQL DML table references + write detection (strip comments & ES import/export lines to avoid false positives)
  if (isSchemaExt || /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|prepare\s*\(|exec\s*\()/i.test(text)) {
    const sqlScanText = text
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ')
      .replace(/^\s*(?:import|export)\b[^;\n]*\bfrom\s+['"][^'"]+['"]/gm, ' ');
    const reRef = /\b(?:FROM|INTO|UPDATE|JOIN)\s+[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?/gi;
    while ((m = reRef.exec(sqlScanText)) !== null) {
      const name = m[1].toLowerCase();
      if (!SQL_STOP_WORDS.has(name) && name.length >= 2) referenced.add(name);
    }
    const reWrite = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?/gi;
    while ((m = reWrite.exec(sqlScanText)) !== null) {
      const name = m[1].toLowerCase();
      if (!SQL_STOP_WORDS.has(name) && name.length >= 2) written.add(name);
    }
  }

  // Code-level references to runtime data/<stem>.json datastores (runtime data/ is skipped in walk)
  const reDataJson = /['"`](?:\.{0,2}\/)*data\/([A-Za-z0-9_-]+)\.json['"`]/gi;
  while ((m = reDataJson.exec(text)) !== null) {
    const stem = m[1].toLowerCase().replace(/[^a-z0-9_]/g, '_');
    if (stem && stem.length >= 2 && !GENERIC_DATA_STEMS.has(stem)) {
      referenced.add(stem);
      if (/\b(?:writeFile|writeFileSync|saveJson|fs\.write)\b/i.test(text)) {
        written.add(stem);
      }
    }
  }

  return {
    defined: [...defined],
    referenced: [...referenced],
    written: [...written],
    isSchemaFile: isSchemaExt || hasDdl,
  };
}

function normalizeApiPath(raw = '') {
  const s = String(raw || '').trim().split('#')[0].split('?')[0];
  if (!s) return '';
  return s
    .replace(/\$\{[^}]+\}/g, ':param')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':param')
    .replace(/\/\d+(?=\/|$)/g, '/:param')
    .replace(/\/+$/, '') || '/';
}

function routePathOf(r) {
  if (typeof r === 'string') return r;
  return String(r?.path || r?.url || r?.route || '').trim();
}

function routeMethodOf(r) {
  return String(r?.method || 'GET').toUpperCase();
}

function routeFileOf(r) {
  const f = r?.file || r?.source || '';
  return f ? normRel(f) : null;
}

function extractUniversalRoutes(rel, text) {
  const found = [];
  if (!text) return found;
  let m;
  if (PY_LIKE_RE.test(rel)) {
    const rePy = /@(?:app|router|bp|blueprint)\.(get|post|put|patch|delete|route)\s*\(\s*['"]([^'"]+)['"]/gi;
    while ((m = rePy.exec(text)) !== null) {
      found.push({ method: m[1].toUpperCase() === 'ROUTE' ? 'GET' : m[1].toUpperCase(), path: m[2], file: rel });
    }
  } else if (GO_LIKE_RE.test(rel)) {
    const reGoHttp = /\b(?:http\.)?Handle(?:Func)?\s*\(\s*"([^"]+)"/g;
    while ((m = reGoHttp.exec(text)) !== null) found.push({ method: 'ALL', path: m[1], file: rel });
    const reGoRouter = /\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\s*\(\s*"([^"]+)"/g;
    while ((m = reGoRouter.exec(text)) !== null) found.push({ method: m[1].toUpperCase(), path: m[2], file: rel });
  } else if (RS_LIKE_RE.test(rel)) {
    const reActix = /#\[(get|post|put|patch|delete)\s*\(\s*"([^"]+)"/gi;
    while ((m = reActix.exec(text)) !== null) found.push({ method: m[1].toUpperCase(), path: m[2], file: rel });
    const reAxum = /\.route\s*\(\s*"([^"]+)"/g;
    while ((m = reAxum.exec(text)) !== null) found.push({ method: 'ALL', path: m[1], file: rel });
  } else if (RB_LIKE_RE.test(rel)) {
    const reRb = /^\s*(get|post|put|patch|delete)\s+['"]([^'"]+)['"]/gim;
    while ((m = reRb.exec(text)) !== null) found.push({ method: m[1].toUpperCase(), path: m[2], file: rel });
  } else if (PHP_LIKE_RE.test(rel)) {
    const rePhp = /Route::(get|post|put|patch|delete|any)\s*\(\s*['"]([^'"]+)['"]/gi;
    while ((m = rePhp.exec(text)) !== null) {
      found.push({ method: m[1].toUpperCase() === 'ANY' ? 'ALL' : m[1].toUpperCase(), path: m[2], file: rel });
    }
  }
  return found;
}

function mergeRoutes(baseRoutes, extraServerRoutes = []) {
  const server = [...(Array.isArray(baseRoutes?.server) ? baseRoutes.server : [])];
  const seen = new Set(server.map((r) => `${routeMethodOf(r)}|${normalizeApiPath(routePathOf(r))}|${routeFileOf(r) || ''}`));
  for (const r of extraServerRoutes) {
    const key = `${routeMethodOf(r)}|${normalizeApiPath(routePathOf(r))}|${routeFileOf(r) || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    server.push(r);
  }
  return {
    server,
    client: Array.isArray(baseRoutes?.client) ? baseRoutes.client : [],
    warnings: Array.isArray(baseRoutes?.warnings) ? baseRoutes.warnings : [],
  };
}

function detectEcosystem(inventory, textByFile = new Map()) {
  const manifests = [];
  const infraFiles = [];
  const langCount = new Map();
  const frameworks = new Set();
  const testRunners = new Set();
  const buildTools = new Set();
  let goModule = null;
  let goModuleDir = '';

  for (const item of inventory) {
    const rel = item.path;
    const base = path.posix.basename(rel);
    if (MANIFEST_NAME_RE.test(base)) manifests.push(rel);
    if (INFRA_FILE_RE.test(rel)) infraFiles.push(rel);
    if (item.language && item.language !== 'text' && item.language !== 'markdown' && item.language !== 'svg') {
      langCount.set(item.language, (langCount.get(item.language) || 0) + 1);
    }
    if (/vite\.config\./i.test(base)) buildTools.add('vite');
    if (/webpack\.config\./i.test(base)) buildTools.add('webpack');
    if (/next\.config\./i.test(base)) frameworks.add('nextjs');
    if (/nuxt\.config\./i.test(base)) frameworks.add('nuxt');
    if (/svelte\.config\./i.test(base)) frameworks.add('sveltekit');
    if (/pytest\.ini/i.test(base)) testRunners.add('pytest');
    if (base === 'go.mod') {
      const modText = textByFile.get(rel) || '';
      const mm = modText.match(/^\s*module\s+(\S+)/m);
      if (mm) {
        goModule = mm[1].trim();
        const dir = path.posix.dirname(rel);
        goModuleDir = dir === '.' ? '' : dir;
      }
    }
  }

  const pkgText = textByFile.get('package.json');
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      for (const fw of ['express', 'fastify', 'koa', 'hono', 'react', 'vue', 'svelte', 'next', 'nuxt', 'astro', 'nestjs']) {
        if (allDeps[fw] || allDeps[`@${fw}/core`]) frameworks.add(fw);
      }
      for (const tr of ['vitest', 'jest', 'mocha', 'playwright']) {
        if (allDeps[tr] || allDeps['@playwright/test']) testRunners.add(tr);
      }
      if (String(pkg.scripts?.test || '').includes('node --test')) testRunners.add('node:test');
      if (allDeps.vite) buildTools.add('vite');
      if (allDeps.typescript) buildTools.add('tsc');
    } catch { /* ignore */ }
  }

  const pyReq = `${textByFile.get('pyproject.toml') || ''}\n${textByFile.get('requirements.txt') || ''}`.toLowerCase();
  if (pyReq.trim()) {
    for (const fw of ['fastapi', 'flask', 'django', 'starlette']) {
      if (pyReq.includes(fw)) frameworks.add(fw);
    }
    if (pyReq.includes('pytest')) testRunners.add('pytest');
  }

  const sortedLangs = [...langCount.entries()].sort((a, b) => b[1] - a[1]).map(([l]) => l);
  let primary = 'unknown';
  if (manifests.some((m) => path.posix.basename(m) === 'package.json')) primary = 'node';
  else if (manifests.some((m) => path.posix.basename(m) === 'go.mod')) primary = 'go';
  else if (manifests.some((m) => path.posix.basename(m) === 'Cargo.toml')) primary = 'rust';
  else if (manifests.some((m) => /pyproject\.toml|requirements\.txt|Pipfile/i.test(m))) primary = 'python';
  else if (manifests.some((m) => path.posix.basename(m) === 'Gemfile')) primary = 'ruby';
  else if (manifests.some((m) => path.posix.basename(m) === 'composer.json')) primary = 'php';
  else if (manifests.some((m) => /pom\.xml|build\.gradle/i.test(m))) primary = 'jvm';
  else if (sortedLangs.length) primary = sortedLangs[0];

  return {
    primary,
    languages: sortedLangs.slice(0, 10),
    frameworks: [...frameworks].sort(),
    manifests: [...new Set(manifests)].sort(),
    goModule,
    goModuleDir,
    testRunners: [...testRunners].sort(),
    buildTools: [...buildTools].sort(),
    infraFiles: [...new Set(infraFiles)].sort(),
  };
}

function buildConnections(routes, edges, tableByFile) {
  const connections = [];
  const serverRoutes = Array.isArray(routes?.server) ? routes.server : [];
  const clientCalls = Array.isArray(routes?.client) ? routes.client : [];
  if (!serverRoutes.length || !clientCalls.length) return connections;

  const forwardDeps = new Map();
  for (const e of edges) {
    if (!e.resolved) continue;
    if (!forwardDeps.has(e.from)) forwardDeps.set(e.from, new Set());
    forwardDeps.get(e.from).add(e.resolved);
  }

  // Multi-hop BFS (up to depth 4) so route -> service -> repo -> db tables are connected
  const tablesForBackendFile = (file) => {
    const out = new Set();
    if (!file) return [];
    const seen = new Set([file]);
    const queue = [{ f: file, d: 0 }];
    while (queue.length) {
      const { f, d } = queue.shift();
      for (const t of (tableByFile.get(f) || [])) out.add(t);
      if (d >= 4) continue;
      for (const dep of (forwardDeps.get(f) || [])) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        queue.push({ f: dep, d: d + 1 });
      }
    }
    return [...out].sort();
  };

  const seen = new Set();
  for (const cc of clientCalls) {
    const cPath = normalizeApiPath(routePathOf(cc));
    if (!cPath) continue;
    const cMethod = routeMethodOf(cc);
    const cFile = routeFileOf(cc);
    for (const sr of serverRoutes) {
      const sPath = normalizeApiPath(routePathOf(sr));
      if (!sPath) continue;
      const exact = sPath === cPath;
      const prefixMatch = !exact && (cPath.startsWith(`${sPath}/`) || sPath.startsWith(`${cPath}/`));
      if (!exact && !prefixMatch) continue;
      const sMethod = routeMethodOf(sr);
      if (sMethod !== 'USE' && sMethod !== 'ALL' && cMethod && sMethod && cMethod !== sMethod && !prefixMatch) continue;
      const sFile = routeFileOf(sr);
      const key = `${cFile || ''}|${cMethod}|${cPath}|${sFile || ''}|${sPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      connections.push({
        frontendFile: cFile,
        clientCall: routePathOf(cc),
        method: sMethod === 'USE' || sMethod === 'ALL' ? cMethod : sMethod,
        apiPath: routePathOf(sr),
        backendFile: sFile,
        dbTables: tablesForBackendFile(sFile),
        confidence: exact ? 'confirmed' : 'inferred',
      });
    }
  }
  return connections.slice(0, 300);
}

function computeSourceHash(inventory) {
  const lines = [...inventory]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((item) => `${item.path}|${item.size}|${item.hash}`);
  return hashStr(lines.join('\n'));
}

async function inspectPackageJson(abs) {
  try {
    const raw = await fs.readFile(path.join(abs, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw);
    return {
      dependencies: pkg?.dependencies && typeof pkg.dependencies === 'object' ? { ...pkg.dependencies } : {},
      devDependencies: pkg?.devDependencies && typeof pkg.devDependencies === 'object' ? { ...pkg.devDependencies } : {},
      scripts: pkg?.scripts && typeof pkg.scripts === 'object' ? { ...pkg.scripts } : {},
      main: pkg?.main ? normRel(pkg.main) : null,
      type: pkg?.type || null,
    };
  } catch {
    return null;
  }
}

async function readFileEntry(abs, rel, maxFileBytes) {
  const full = path.join(abs, rel);
  try {
    const st = await fs.stat(full);
    if (!st.isFile()) return null;
    if (st.size > maxFileBytes) {
      return {
        entry: {
          path: rel,
          language: detectLanguage(rel),
          kind: classifyFileKind(rel),
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          hash: `size:${st.size}:mtime:${Math.round(st.mtimeMs)}`,
          skippedLarge: true,
        },
        text: null,
      };
    }
    const text = await fs.readFile(full, 'utf8');
    const lineCount = text ? text.split(/\r?\n/).length : 0;
    const kind = classifyFileKind(rel);
    return {
      entry: {
        path: rel,
        language: detectLanguage(rel),
        kind,
        layer: classifyLayer(rel, kind),
        lineCount,
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        hash: hashStr(text),
      },
      text,
    };
  } catch {
    return null;
  }
}

async function readIntelModules(abs) {
  let routes = { server: [], client: [], warnings: [] };
  let deps = { dependencies: {}, devDependencies: {}, scripts: {} };
  let env = { keys: [] };

  const pkg = await inspectPackageJson(abs);
  if (pkg) {
    deps = {
      dependencies: pkg.dependencies,
      devDependencies: pkg.devDependencies,
      scripts: pkg.scripts,
    };
  }

  const [routeInsp, depInsp, envInsp, fpInsp] = await Promise.all([
    inspectRoutes(abs).catch(() => null),
    pkg ? Promise.resolve(null) : inspectDeps(abs).catch(() => null),
    inspectEnv(abs).catch(() => null),
    buildFingerprint(abs).catch(() => null),
  ]);

  if (routeInsp?.ok && routeInsp.data) {
    const d = routeInsp.data;
    routes = {
      server: d.serverRoutes || d.routes || d.server || [],
      client: d.clientCalls || d.client || [],
      warnings: d.warnings || d.unmatchedClientCalls || [],
    };
  }
  if (!pkg && depInsp?.ok && depInsp.data) {
    deps = {
      dependencies: Object.fromEntries((depInsp.data.dependencies || []).map((d) => [d, true])),
      devDependencies: {},
      scripts: Object.fromEntries((depInsp.data.scripts || []).map((s) => [s, true])),
    };
  }
  if (envInsp?.ok && envInsp.data) {
    env = { keys: envInsp.data.used || envInsp.data.keys || envInsp.data.envKeys || [] };
  }
  const intelHash = fpInsp?.data?.hash || fpInsp?.sourceHash || null;
  return { routes, deps, env, intelHash, pkg };
}

function assembleModel({
  abs,
  sourceHash,
  intelHash,
  inventory,
  edges,
  dbSignalsByFile,
  routes,
  deps,
  env,
  pkg,
  aliasInfo,
  truncation,
  totalDiscovered,
  ecosystem = null,
}) {
  const files = inventory.map((i) => i.path);
  const hasApiRoutes = Array.isArray(routes.server)
    && routes.server.some((r) => /\/api(?:\/|$)/i.test(routePathOf(r)) || Boolean(routePathOf(r)));

  const entrypointSet = new Set();
  if (pkg?.main && files.includes(pkg.main)) entrypointSet.add(pkg.main);
  for (const item of inventory) {
    if (item.kind === 'entrypoint'
      || /^(?:server|index|app|main|manage|wsgi|asgi)\.(?:m?js|cjs|ts|py|go|rs|rb|php)$/i.test(path.basename(item.path))
      || MANIFEST_NAME_RE.test(path.basename(item.path))) {
      entrypointSet.add(item.path);
    }
  }
  const entrypoints = [...entrypointSet];

  // Aggregate DB tables & schema files
  const definedMap = new Map();
  const refMap = new Map();
  const writtenMap = new Map();
  const dbSchemas = new Set();
  const tableByFile = new Map();

  for (const item of inventory) {
    if (item.kind === 'db_schema') dbSchemas.add(item.path);
  }
  for (const [rel, sig] of dbSignalsByFile.entries()) {
    if (sig.isSchemaFile) dbSchemas.add(rel);
    for (const t of (sig.defined || [])) {
      if (!definedMap.has(t)) definedMap.set(t, new Set());
      definedMap.get(t).add(rel);
    }
    for (const t of (sig.referenced || [])) {
      if (!refMap.has(t)) refMap.set(t, new Set());
      refMap.get(t).add(rel);
    }
    for (const t of (sig.written || [])) {
      if (!writtenMap.has(t)) writtenMap.set(t, new Set());
      writtenMap.get(t).add(rel);
    }
  }
  const dbTables = [];
  const allTableNames = new Set([...definedMap.keys(), ...refMap.keys()]);
  for (const name of [...allTableNames].sort()) {
    const defIn = [...(definedMap.get(name) || [])].sort();
    const refBy = [...(refMap.get(name) || [])].sort();
    const wrBy = [...(writtenMap.get(name) || [])].sort();
    const confidence = defIn.length > 0 ? 'confirmed' : 'inferred';
    dbTables.push({ name, definedIn: defIn, referencedBy: refBy, writtenBy: wrBy, confidence });
    for (const f of [...defIn, ...refBy, ...wrBy]) {
      if (!tableByFile.has(f)) tableByFile.set(f, new Set());
      tableByFile.get(f).add(name);
    }
  }

  const migrations = inventory.filter((i) => i.kind === 'migration').map((i) => i.path);
  const frontendComponents = inventory.filter((i) => i.kind === 'frontend').map((i) => i.path);
  const backendFiles = inventory.filter((i) => i.kind === 'backend' || i.kind === 'route' || i.kind === 'entrypoint').map((i) => i.path);
  const configs = inventory.filter((i) => i.kind === 'config').map((i) => i.path);
  const tests = inventory.filter((i) => i.kind === 'test').map((i) => i.path);

  const connections = buildConnections(routes, edges, tableByFile);
  const dbSignalsObj = Object.fromEntries(dbSignalsByFile.entries());

  // Layer map & graph centrality metrics
  const layers = {};
  let totalLines = 0;
  for (const item of inventory) {
    layers[item.path] = item.layer || classifyLayer(item.path, item.kind);
    totalLines += Number(item.lineCount || 0);
  }
  const fanIn = {};
  const fanOut = {};
  for (const e of edges) {
    if (!e.resolved) continue;
    fanOut[e.from] = (fanOut[e.from] || 0) + 1;
    fanIn[e.resolved] = (fanIn[e.resolved] || 0) + 1;
  }
  const fanInTotal = Object.values(fanIn).reduce((acc, n) => acc + n, 0);
  const highFanInFiles = Object.entries(fanIn)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([f, count]) => ({ path: f, fanIn: count }));

  const warnings = [];
  if (truncation.filesTruncated) {
    warnings.push(`File inventory capped at ${truncation.limits.maxFiles} (${truncation.omittedFilesCount} file(s) omitted).`);
  }
  if (truncation.graphTruncated) {
    warnings.push(`Import graph analysis capped at ${truncation.limits.maxGraphNodes} nodes.`);
  }
  if (truncation.edgesTruncated) {
    warnings.push(`Import edges capped at ${truncation.limits.maxEdges}.`);
  }
  if (truncation.skippedLargeFiles.length) {
    warnings.push(`${truncation.skippedLargeFiles.length} file(s) exceeded ${truncation.limits.maxFileBytes} bytes and were not parsed for imports.`);
  }
  if (truncation.skippedDepthDirs.length) {
    warnings.push(`${truncation.skippedDepthDirs.length} directory/ies exceeded max depth ${truncation.limits.maxDepth}.`);
  }

  const completeness = {
    complete: warnings.length === 0,
    totalDiscovered,
    indexedFiles: files.length,
    graphNodes: Math.min(files.length, truncation.limits.maxGraphNodes),
    warnings,
  };

  return {
    version: MODEL_VERSION,
    intelligenceVersion: INTELLIGENCE_VERSION,
    rootName: path.basename(abs),
    builtAt: now(),
    sourceHash,
    intelHash,
    fileCount: files.length,
    files,
    inventory,
    entrypoints,
    ecosystem: ecosystem || { primary: 'unknown', languages: [], frameworks: [], manifests: [], goModule: null, testRunners: [], buildTools: [], infraFiles: [] },
    layers,
    metrics: {
      totalLines,
      fanIn,
      fanInTotal,
      fanOut,
      highFanInFiles,
    },
    importEdges: edges,
    pathAliases: aliasInfo,
    routes: {
      server: (routes.server || []).slice(0, 120),
      client: (routes.client || []).slice(0, 120),
      warnings: (routes.warnings || []).slice(0, 40),
      hasApiRoutes: Boolean(hasApiRoutes),
    },
    connections,
    deps: {
      dependencies: deps.dependencies || {},
      devDependencies: deps.devDependencies || {},
      scripts: deps.scripts || {},
    },
    envKeys: (env.keys || []).slice(0, 60),
    knowledge: {
      entrypoints,
      frontendComponents,
      backendFiles,
      backendRoutes: (routes.server || []).slice(0, 120),
      dbSchemas: [...dbSchemas].sort(),
      migrations,
      dbTables,
      configs,
      tests,
    },
    dbSignals: dbSignalsObj,
    truncation,
    completeness,
    traits: {
      hasPackageJson: files.includes('package.json'),
      hasDockerfile: files.some((f) => /Dockerfile$/i.test(f)),
      hasTests: tests.length > 0,
      hasDatabase: dbSchemas.size > 0 || dbTables.length > 0
        || files.some((f) => /(?:^|\/)(?:db|database)\.(?:[cm]?[jt]s|py|go|rs|rb|php)$/i.test(f) || JSON_DATASTORE_RE.test(f)),
      hasTypeScript: files.some((f) => /\.tsx?$/i.test(f)) || files.includes('tsconfig.json'),
      likelySpaOnly: !hasApiRoutes && files.some((f) => HTML_LIKE_RE.test(f)),
    },
  };
}

function resolveCachePath(abs, opts = {}) {
  if (opts?.cacheDir) return path.join(path.resolve(String(opts.cacheDir)), MODEL_FILE);
  if (opts?.persistInSource === true) return path.join(abs, 'metadata', MODEL_FILE);
  return null;
}

async function writeCacheIfConfigured(cachePath, model) {
  if (!cachePath) return;
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(model, null, 2), 'utf8');
  } catch { /* non-fatal */ }
}

/**
 * Build or load ProjectModel v2 for a source directory.
 * @param {string} sourceDir
 * @param {{ force?: boolean, cacheDir?: string, persistInSource?: boolean, maxFiles?: number, maxGraphNodes?: number, maxEdges?: number, maxFileBytes?: number, maxDepth?: number }} opts
 */
export async function buildProjectModel(sourceDir, opts = {}) {
  const abs = path.resolve(sourceDir);
  const maxFiles = Math.max(1, Number(opts.maxFiles || DEFAULT_MAX_FILES));
  const maxGraphNodes = Math.max(1, Number(opts.maxGraphNodes || DEFAULT_MAX_GRAPH_NODES));
  const maxEdges = Math.max(1, Number(opts.maxEdges || DEFAULT_MAX_EDGES));
  const maxFileBytes = Math.max(1024, Number(opts.maxFileBytes || DEFAULT_MAX_FILE_BYTES));
  const maxDepth = Math.max(1, Number(opts.maxDepth || DEFAULT_MAX_DEPTH));
  const cachePath = resolveCachePath(abs, opts);

  const { discovered, skippedDepthDirs, scanCapped } = await walkAllCandidates(abs, { maxDepth });
  const selected = discovered.slice(0, maxFiles);
  const omitted = discovered.slice(maxFiles);

  const inventory = [];
  const textByFile = new Map();
  const skippedLargeFiles = [];

  for (const rel of selected) {
    const res = await readFileEntry(abs, rel, maxFileBytes);
    if (!res) continue;
    inventory.push(res.entry);
    if (res.entry.skippedLarge) {
      skippedLargeFiles.push({ path: rel, size: res.entry.size });
    } else if (res.text != null) {
      textByFile.set(rel, res.text);
    }
  }

  const sourceHash = computeSourceHash(inventory);

  if (!opts.force && cachePath) {
    try {
      const cached = JSON.parse(await fs.readFile(cachePath, 'utf8'));
      if (cached?.version === MODEL_VERSION
        && cached?.intelligenceVersion === INTELLIGENCE_VERSION
        && cached?.sourceHash === sourceHash) {
        return { ...cached, fromCache: true };
      }
    } catch { /* rebuild */ }
  }

  const fileSet = new Set(inventory.map((i) => i.path));
  const aliasInfo = await loadTsPathAliases(abs);
  const ecosystem = detectEcosystem(inventory, textByFile);
  const ecoCtx = { goModule: ecosystem.goModule, goModuleDir: ecosystem.goModuleDir || '', goDirFiles: buildGoDirIndex(fileSet) };
  const rawEdges = [];
  const dbSignalsByFile = new Map();
  const extraRoutes = [];

  for (const rel of inventory.slice(0, maxGraphNodes).map((i) => i.path)) {
    const text = textByFile.get(rel);
    if (text == null) continue;
    if (GRAPH_EXT_RE.test(rel)) {
      rawEdges.push(...extractEdgesFromText(text, rel, fileSet, aliasInfo, ecoCtx));
    }
    if (DB_SCHEMA_EXT_RE.test(rel) || DB_CODE_EXT_RE.test(rel) || JSON_DATASTORE_RE.test(rel)) {
      const sig = extractDbSignals(rel, text);
      if (sig.isSchemaFile || sig.defined.length || sig.referenced.length || sig.written?.length) {
        dbSignalsByFile.set(rel, sig);
      }
    }
    if (PY_LIKE_RE.test(rel) || GO_LIKE_RE.test(rel) || RS_LIKE_RE.test(rel) || RB_LIKE_RE.test(rel) || PHP_LIKE_RE.test(rel)) {
      extraRoutes.push(...extractUniversalRoutes(rel, text));
    }
  }

  // Always scan remaining schema/sql/json-datastore files beyond maxGraphNodes so DB knowledge isn't dropped
  for (const item of inventory.slice(maxGraphNodes)) {
    if (!DB_SCHEMA_EXT_RE.test(item.path) && !JSON_DATASTORE_RE.test(item.path)) continue;
    const text = textByFile.get(item.path);
    if (text != null) {
      const sig = extractDbSignals(item.path, text);
      if (sig.isSchemaFile || sig.defined.length || sig.referenced.length) {
        dbSignalsByFile.set(item.path, sig);
      }
    }
  }

  const edgesTruncated = rawEdges.length > maxEdges;
  const edges = edgesTruncated ? rawEdges.slice(0, maxEdges) : rawEdges;
  const intel = await readIntelModules(abs);
  const routes = mergeRoutes(intel.routes, extraRoutes);
  const { deps, env, intelHash, pkg } = intel;

  const truncation = {
    filesTruncated: omitted.length > 0 || scanCapped,
    omittedFilesCount: omitted.length,
    omittedSample: omitted.slice(0, 20),
    graphTruncated: inventory.length > maxGraphNodes,
    edgesTruncated,
    skippedLargeFiles: skippedLargeFiles.slice(0, 30),
    skippedDepthDirs: skippedDepthDirs.slice(0, 20),
    limits: { maxFiles, maxGraphNodes, maxEdges, maxFileBytes, maxDepth },
  };

  const model = assembleModel({
    abs,
    sourceHash,
    intelHash,
    inventory,
    edges,
    dbSignalsByFile,
    routes,
    deps,
    env,
    pkg,
    aliasInfo,
    truncation,
    totalDiscovered: discovered.length,
    ecosystem,
  });

  let pythonIntel = null;
  try {
    const pyGraph = await pyAnalyzeGraphAndTrace(abs, { cacheDir: opts.cacheDir, maxFiles: Math.min(maxFiles, 400), timeoutMs: 5_000 });
    if (pyGraph?.ok && pyGraph.data) {
      pythonIntel = {
        engine: 'python',
        schemaVersion: pyGraph.schemaVersion,
        sourceHash: pyGraph.data.sourceHash,
        incremental: pyGraph.data.incremental,
        nodeCount: pyGraph.data.graph?.nodeCount || 0,
        edgeCount: pyGraph.data.graph?.edgeCount || 0,
        brokenImportsCount: (pyGraph.data.graph?.brokenImports || []).length,
        evidenceLevel: pyGraph.evidenceLevel || 'INFERRED',
      };
    }
  } catch { /* non-fatal: Node.js ProjectModel remains complete */ }

  await writeCacheIfConfigured(cachePath, model);
  return { ...model, fromCache: false, ...(pythonIntel ? { pythonIntel } : {}) };
}

/**
 * Check whether an existing ProjectModel is stale against the live filesystem.
 */
export async function isProjectModelStale(sourceDir, model, opts = {}) {
  if (!model || typeof model !== 'object'
    || model.version !== MODEL_VERSION
    || model.intelligenceVersion !== INTELLIGENCE_VERSION) {
    return { stale: true, reason: 'missing_or_outdated_version', added: [], modified: [], removed: [] };
  }
  const abs = path.resolve(sourceDir);
  const maxFiles = Number(opts.maxFiles || model.truncation?.limits?.maxFiles || DEFAULT_MAX_FILES);
  const maxFileBytes = Number(opts.maxFileBytes || model.truncation?.limits?.maxFileBytes || DEFAULT_MAX_FILE_BYTES);
  const maxDepth = Number(opts.maxDepth || model.truncation?.limits?.maxDepth || DEFAULT_MAX_DEPTH);

  const { discovered } = await walkAllCandidates(abs, { maxDepth });
  const selected = new Set(discovered.slice(0, maxFiles));
  const prevByPath = new Map((model.inventory || []).map((i) => [i.path, i]));

  const added = [];
  const modified = [];
  const removed = [];

  for (const rel of selected) {
    if (!prevByPath.has(rel)) {
      added.push(rel);
      continue;
    }
    const prev = prevByPath.get(rel);
    const cur = await readFileEntry(abs, rel, maxFileBytes);
    if (!cur || cur.entry.hash !== prev.hash || cur.entry.size !== prev.size) {
      modified.push(rel);
    }
  }
  for (const rel of prevByPath.keys()) {
    if (!selected.has(rel)) removed.push(rel);
  }

  const stale = added.length > 0 || modified.length > 0 || removed.length > 0;
  return {
    stale,
    reason: stale ? 'files_changed' : 'fresh',
    added,
    modified,
    removed,
  };
}

/**
 * Incrementally refresh an existing ProjectModel; falls back to full rebuild when
 * config/aliases changed, previous model was truncated, or >40% of files changed.
 */
export async function refreshProjectModel(sourceDir, prevModel, opts = {}) {
  if (!prevModel
    || prevModel.version !== MODEL_VERSION
    || prevModel.intelligenceVersion !== INTELLIGENCE_VERSION
    || opts.force
    || prevModel.truncation?.filesTruncated) {
    const built = await buildProjectModel(sourceDir, { ...opts, force: true });
    return { ...built, refreshed: true, incremental: false, rebuildReason: 'full_required' };
  }

  const diff = await isProjectModelStale(sourceDir, prevModel, opts);
  if (!diff.stale) {
    return {
      ...prevModel,
      fromCache: true,
      refreshed: false,
      incremental: true,
      delta: { added: [], modified: [], removed: [] },
    };
  }

  const touched = [...diff.added, ...diff.modified, ...diff.removed];
  const configChanged = touched.some((f) => /^(?:package\.json|tsconfig\.json|jsconfig\.json|go\.mod|Cargo\.toml|pyproject\.toml)$/i.test(f));
  const changeRatio = touched.length / Math.max(1, prevModel.fileCount || 1);
  if (configChanged || changeRatio > 0.4) {
    const built = await buildProjectModel(sourceDir, { ...opts, force: true });
    return {
      ...built,
      refreshed: true,
      incremental: false,
      rebuildReason: configChanged ? 'config_changed' : 'high_churn',
      delta: { added: diff.added, modified: diff.modified, removed: diff.removed },
    };
  }

  const abs = path.resolve(sourceDir);
  const limits = prevModel.truncation?.limits || {
    maxFiles: DEFAULT_MAX_FILES,
    maxGraphNodes: DEFAULT_MAX_GRAPH_NODES,
    maxEdges: DEFAULT_MAX_EDGES,
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    maxDepth: DEFAULT_MAX_DEPTH,
  };

  const invMap = new Map((prevModel.inventory || []).map((i) => [i.path, i]));
  for (const r of diff.removed) invMap.delete(r);

  const textByFile = new Map();
  for (const rel of [...diff.added, ...diff.modified]) {
    const res = await readFileEntry(abs, rel, limits.maxFileBytes);
    if (res) {
      invMap.set(rel, res.entry);
      if (res.text != null) textByFile.set(rel, res.text);
    }
  }

  const inventory = [...invMap.values()].sort((a, b) => {
    const pa = filePriority(a.path);
    const pb = filePriority(b.path);
    return pa !== pb ? pa - pb : a.path.localeCompare(b.path);
  });
  const fileSet = new Set(inventory.map((i) => i.path));
  const aliasInfo = prevModel.pathAliases || await loadTsPathAliases(abs);

  const invalidated = new Set(touched);
  const retainedEdges = (prevModel.importEdges || []).filter((e) => !invalidated.has(e.from));
  // If a file was added/removed, re-resolve unresolved/stale edges pointing to it
  if (diff.added.length || diff.removed.length) {
    const removedSet = new Set(diff.removed);
    for (const e of retainedEdges) {
      if ((e.resolved && removedSet.has(e.resolved)) || (!e.resolved && e.kind !== 'package')) {
        const res = resolveSpecifier(e.from, e.to, fileSet, aliasInfo, { isWebAsset: e.kind === 'asset' });
        e.resolved = res.resolved || null;
      }
    }
  }
  const nextEdges = [...retainedEdges];
  const dbSignalsByFile = new Map(Object.entries(prevModel.dbSignals || {}));
  for (const r of invalidated) dbSignalsByFile.delete(r);

  const ecoCtx = { goModule: prevModel.ecosystem?.goModule || null, goModuleDir: prevModel.ecosystem?.goModuleDir || '', goDirFiles: buildGoDirIndex(fileSet) };
  for (const rel of [...diff.added, ...diff.modified]) {
    const text = textByFile.get(rel);
    if (text == null) continue;
    if (GRAPH_EXT_RE.test(rel)) {
      nextEdges.push(...extractEdgesFromText(text, rel, fileSet, aliasInfo, ecoCtx));
    }
    if (DB_SCHEMA_EXT_RE.test(rel) || DB_CODE_EXT_RE.test(rel) || JSON_DATASTORE_RE.test(rel)) {
      const sig = extractDbSignals(rel, text);
      if (sig.isSchemaFile || sig.defined.length || sig.referenced.length || sig.written?.length) {
        dbSignalsByFile.set(rel, sig);
      }
    }
  }

  const edgesTruncated = nextEdges.length > limits.maxEdges;
  const edges = edgesTruncated ? nextEdges.slice(0, limits.maxEdges) : nextEdges;
  const { routes, deps, env, intelHash, pkg } = await readIntelModules(abs);
  const sourceHash = computeSourceHash(inventory);
  const skippedLargeFiles = inventory.filter((i) => i.skippedLarge).map((i) => ({ path: i.path, size: i.size }));

  const model = assembleModel({
    abs,
    sourceHash,
    intelHash,
    inventory,
    edges,
    dbSignalsByFile,
    routes,
    deps,
    env,
    pkg,
    aliasInfo,
    truncation: {
      ...prevModel.truncation,
      edgesTruncated,
      graphTruncated: inventory.length > limits.maxGraphNodes,
      skippedLargeFiles: skippedLargeFiles.slice(0, 30),
    },
    totalDiscovered: inventory.length,
    ecosystem: prevModel.ecosystem || detectEcosystem(inventory, textByFile),
  });

  await writeCacheIfConfigured(resolveCachePath(abs, opts), model);
  return {
    ...model,
    fromCache: false,
    refreshed: true,
    incremental: true,
    delta: { added: diff.added, modified: diff.modified, removed: diff.removed },
  };
}

/**
 * Transitive impact analysis & Dependency/Impact Reasoning for changed files.
 */
export function analyzeImpact(model, changedFiles = [], { maxDepth = 4, protectedFiles = [] } = {}) {
  const directlyChanged = [...new Set((changedFiles || []).map(normRel).filter(Boolean))];
  const protectedSet = new Set((Array.isArray(protectedFiles) ? protectedFiles : []).map(normRel).filter(Boolean));
  if (!model || !directlyChanged.length) {
    return {
      directlyChanged,
      impactedFiles: [],
      impactedRoutes: [],
      impactedTables: [],
      userJourneys: [],
      suggestedTests: [],
      riskLevel: 'low',
      riskReasons: [],
      blastRadius: 0,
      forwardDeps: [],
      reverseDeps: [],
      layersImpacted: [],
      mustModify: [],
      likelyModify: [],
      mustInspect: [],
      mustVerify: [],
      mustProtect: [...protectedSet].sort(),
      touchedProtected: [],
    };
  }

  const reverseDepsMap = new Map();
  const forwardDepsMap = new Map();
  const edgeConfidence = new Map();
  const fileSet = new Set(model.files || []);
  const layerMap = model.layers || {};

  for (const e of (model.importEdges || [])) {
    const target = e.resolved || resolveEdgeFallback(e, fileSet);
    if (!target) continue;
    if (!forwardDepsMap.has(e.from)) forwardDepsMap.set(e.from, new Set());
    forwardDepsMap.get(e.from).add(target);
    if (!reverseDepsMap.has(target)) reverseDepsMap.set(target, new Set());
    reverseDepsMap.get(target).add(e.from);
    edgeConfidence.set(`${e.from}->${target}`, e.confidence || 'confirmed');
  }

  const visited = new Map(); // path -> { relation, distance, confidence }
  const directSet = new Set(directlyChanged);
  const queue = [];

  for (const f of directlyChanged) {
    visited.set(f, { relation: 'direct', distance: 0, confidence: 'confirmed' });
    queue.push({ file: f, distance: 0 });
  }

  // BFS reverse importers (who breaks when changed file changes)
  while (queue.length) {
    const { file, distance } = queue.shift();
    if (distance >= maxDepth) continue;
    for (const importer of (reverseDepsMap.get(file) || [])) {
      if (visited.has(importer)) continue;
      const conf = edgeConfidence.get(`${importer}->${file}`) || 'confirmed';
      visited.set(importer, {
        relation: distance === 0 ? 'direct_importer' : 'transitive_importer',
        distance: distance + 1,
        confidence: distance === 0 ? conf : 'inferred',
      });
      queue.push({ file: importer, distance: distance + 1 });
    }
  }

  // 1-hop forward dependencies of directly changed files
  const forwardList = new Set();
  const reverseList = new Set();
  for (const f of directlyChanged) {
    for (const dep of (forwardDepsMap.get(f) || [])) {
      if (!directSet.has(dep)) forwardList.add(dep);
      if (visited.has(dep)) continue;
      visited.set(dep, {
        relation: 'direct_dependency',
        distance: 1,
        confidence: edgeConfidence.get(`${f}->${dep}`) || 'confirmed',
      });
    }
    for (const imp of (reverseDepsMap.get(f) || [])) {
      if (!directSet.has(imp)) reverseList.add(imp);
    }
  }

  // Cross-layer frontend <-> API <-> DB links
  const impactedRoutes = new Set();
  const impactedTables = new Set();
  const snapshotSet = new Set(visited.keys());

  for (const sr of (model.routes?.server || [])) {
    const sf = routeFileOf(sr);
    if (sf && snapshotSet.has(sf)) {
      impactedRoutes.add(`${routeMethodOf(sr)} ${routePathOf(sr)}`.trim());
    }
  }
  for (const conn of (model.connections || [])) {
    const hitBackend = conn.backendFile && snapshotSet.has(conn.backendFile);
    const hitFrontend = conn.frontendFile && snapshotSet.has(conn.frontendFile);
    if (hitBackend || hitFrontend) {
      impactedRoutes.add(`${conn.method} ${conn.apiPath}`.trim());
      for (const t of (conn.dbTables || [])) impactedTables.add(t);
      if (hitBackend && conn.frontendFile && !visited.has(conn.frontendFile)) {
        visited.set(conn.frontendFile, { relation: 'api_consumer', distance: 2, confidence: conn.confidence || 'inferred' });
      }
      if (hitFrontend && conn.backendFile && !visited.has(conn.backendFile)) {
        visited.set(conn.backendFile, { relation: 'api_provider', distance: 2, confidence: conn.confidence || 'inferred' });
      }
    }
  }
  for (const tbl of (model.knowledge?.dbTables || [])) {
    const defHit = (tbl.definedIn || []).some((f) => snapshotSet.has(f));
    const refDirectHit = (tbl.referencedBy || []).some((f) => directSet.has(f));
    if (defHit || refDirectHit) {
      impactedTables.add(tbl.name);
      // Link sibling consumers of the same table so shared-state regressions are surfaced
      for (const consumer of [...(tbl.referencedBy || []), ...(tbl.writtenBy || [])]) {
        if (!visited.has(consumer)) {
          visited.set(consumer, { relation: 'shared_table_consumer', distance: 2, confidence: 'inferred' });
        }
      }
    }
  }

  const impactedFiles = [...visited.entries()]
    .filter(([p]) => !directSet.has(p))
    .map(([p, info]) => {
      const kind = classifyFileKind(p);
      const layer = layerMap[p] || classifyLayer(p, kind);
      return { path: p, layer, kind, ...info };
    })
    .sort((a, b) => a.distance - b.distance || a.path.localeCompare(b.path));

  // Suggest tests importing impacted files or matching base stems
  const allTests = model.knowledge?.tests || (model.files || []).filter((f) => classifyFileKind(f) === 'test');
  const stems = new Set([...directSet, ...impactedFiles.slice(0, 12).map((i) => i.path)]
    .map((p) => path.posix.basename(p).replace(/\.[^.]+$/, '').toLowerCase())
    .filter((s) => s.length >= 3 && s !== 'index' && s !== 'app'));
  const suggestedTests = new Set();
  for (const t of allTests) {
    if (visited.has(t)) {
      suggestedTests.add(t);
      continue;
    }
    const lower = t.toLowerCase();
    for (const s of stems) {
      if (lower.includes(s)) { suggestedTests.add(t); break; }
    }
  }

  // Derive coarse user journeys affected (including generic route_group:<seg>)
  const userJourneys = new Set();
  const layersImpacted = new Set();
  for (const f of directlyChanged) {
    const kind = classifyFileKind(f);
    layersImpacted.add(layerMap[f] || classifyLayer(f, kind));
  }
  for (const imp of impactedFiles) {
    layersImpacted.add(imp.layer);
  }
  const kinds = new Set(directlyChanged.map((f) => classifyFileKind(f)));
  if (kinds.has('frontend') || impactedFiles.some((i) => i.kind === 'frontend')) userJourneys.add('ui_render_and_interaction');
  if (impactedRoutes.size > 0 || kinds.has('route') || kinds.has('entrypoint')) userJourneys.add('api_request_flow');
  if (impactedTables.size > 0 || kinds.has('db_schema') || kinds.has('migration')) userJourneys.add('data_persistence_and_reload');
  if (directlyChanged.some((f) => /auth|login|session|admin|rbac/i.test(f))) userJourneys.add('authentication_and_access_control');
  for (const r of impactedRoutes) {
    const routePath = r.split(/\s+/).slice(1).join(' ');
    const segMatch = routePath.match(/\/(?:api\/)?([a-z][a-z0-9_-]{2,})/i);
    if (segMatch) userJourneys.add(`route_group:${segMatch[1].toLowerCase()}`);
  }

  // High fan-in / entrypoints / explicit protectedFiles
  const autoProtected = new Set(protectedSet);
  for (const ep of (model.entrypoints || [])) {
    if (!directSet.has(ep) && !MANIFEST_NAME_RE.test(path.posix.basename(ep))) autoProtected.add(ep);
  }
  for (const hfi of (model.metrics?.highFanInFiles || [])) {
    if (hfi.fanIn >= 3 && !directSet.has(hfi.path)) autoProtected.add(hfi.path);
  }
  const touchedProtected = [...directSet].filter((f) => protectedSet.has(f));
  const mustProtect = [...autoProtected].filter((f) => !directSet.has(f)).sort().slice(0, 30);

  const mustModify = [...directSet];
  const likelyModify = impactedFiles
    .filter((i) => i.distance === 1 && (i.relation === 'direct_importer' || i.relation === 'api_provider' || i.relation === 'api_consumer'))
    .map((i) => i.path)
    .slice(0, 20);
  const mustInspect = impactedFiles
    .filter((i) => i.distance <= 2)
    .map((i) => i.path)
    .slice(0, 24);
  const mustVerify = [...new Set([...mustModify, ...suggestedTests, ...impactedFiles.slice(0, 10).map((i) => i.path)])].slice(0, 30);

  const riskReasons = [];
  let riskLevel = 'low';
  if (directlyChanged.some((f) => /package\.json|go\.mod|Cargo\.toml|pyproject\.toml|schema|migration|auth|security|server\.[cm]?js$/i.test(f))) {
    riskLevel = 'high';
    riskReasons.push('touches_core_config_schema_or_auth');
  }
  if (impactedTables.size > 0) {
    riskLevel = 'high';
    riskReasons.push(`impacts_tables:${impactedTables.size}`);
  }
  if (impactedFiles.length >= 8) {
    riskLevel = 'high';
    riskReasons.push(`wide_blast_radius:${impactedFiles.length}`);
  }
  if (touchedProtected.length > 0) {
    riskLevel = 'high';
    riskReasons.push(`touches_protected:${touchedProtected.length}`);
  }
  if (riskLevel === 'low' && (impactedRoutes.size > 0 || impactedFiles.length >= 3 || directlyChanged.length >= 3)) {
    riskLevel = 'medium';
    if (impactedRoutes.size > 0) riskReasons.push(`impacts_routes:${impactedRoutes.size}`);
    if (impactedFiles.length >= 3) riskReasons.push(`moderate_blast_radius:${impactedFiles.length}`);
  }

  return {
    directlyChanged,
    impactedFiles,
    impactedRoutes: [...impactedRoutes].sort(),
    impactedTables: [...impactedTables].sort(),
    userJourneys: [...userJourneys],
    suggestedTests: [...suggestedTests].sort(),
    riskLevel,
    riskReasons,
    blastRadius: directlyChanged.length + impactedFiles.length,
    forwardDeps: [...forwardList].sort(),
    reverseDeps: [...reverseList].sort(),
    layersImpacted: [...layersImpacted].sort(),
    mustModify,
    likelyModify,
    mustInspect,
    mustVerify,
    mustProtect,
    touchedProtected,
  };
}

function resolveEdgeFallback(e, fileSet) {
  if (!e?.to || e.kind === 'package') return null;
  const spec = String(e.to).trim();
  if (spec.startsWith('node:') || /^(?:https?:|data:)/i.test(spec)) return null;
  if (spec.startsWith('.') && e.from) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(normRel(e.from)), spec));
    if (fileSet && fileSet.size) return resolveCandidate(joined, fileSet) || normRel(joined);
    return normRel(joined);
  }
  return normRel(spec);
}

/**
 * Understanding Gate — deterministic coverage check before writes.
 * Expands 1-hop forward AND reverse importers (when includeReverseImporters is true),
 * and surfaces any unread protected files under report.protectedUnread.
 * @returns {{ ok: boolean, coverage: number, unreadAffected: string[], report: object }}
 */
export function understandingGate(model, {
  affectedFiles = [],
  alreadyRead = [],
  minCoverage = 0.95,
  impact = null,
  includeReverseImporters = true,
  protectedFiles = [],
} = {}) {
  const affected = new Set((affectedFiles || []).map(normRel).filter(Boolean));
  const fileSet = new Set(Array.isArray(model?.files) ? model.files.map(normRel) : []);
  const protSet = new Set([
    ...(Array.isArray(protectedFiles) ? protectedFiles : []),
    ...(Array.isArray(impact?.mustProtect) ? impact.mustProtect : []),
  ].map(normRel).filter(Boolean));

  if (Array.isArray(model?.importEdges)) {
    const initialSet = new Set([...affected]);
    for (const e of model.importEdges) {
      if (!e || e.kind === 'package') continue;
      const from = normRel(e.from);
      const target = e.resolved ? normRel(e.resolved) : resolveEdgeFallback(e, fileSet);
      if (initialSet.has(from) && target) affected.add(target);
      if (includeReverseImporters && target && initialSet.has(target) && from) affected.add(from);
    }
  }
  if (impact && Array.isArray(impact.mustInspect)) {
    for (const p of impact.mustInspect.slice(0, 12)) {
      const n = normRel(p);
      if (n && (fileSet.size === 0 || fileSet.has(n))) affected.add(n);
    }
  }

  const readSet = new Set((alreadyRead || []).map(normRel));
  const unread = [...affected].filter((f) => !readSet.has(f) && (fileSet.size === 0 || fileSet.has(f)));
  const protectedUnread = unread.filter((f) => protSet.has(f));
  const total = Math.max(1, affected.size);
  const coverage = (total - unread.length) / total;
  const ok = coverage >= minCoverage && unread.length === 0;
  return {
    ok,
    coverage,
    unreadAffected: unread.slice(0, 40),
    report: {
      affectedCount: affected.size,
      readCount: total - unread.length,
      minCoverage,
      protectedUnread: protectedUnread.slice(0, 20),
      traits: model?.traits || {},
      hasApiRoutes: Boolean(model?.routes?.hasApiRoutes),
      complete: model?.completeness?.complete ?? true,
    },
  };
}

/**
 * Unicode- & Vietnamese-safe query tokenizer (folds đ/Đ and combining diacritics).
 */
export function tokenizeQuery(text = '') {
  const folded = String(text || '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const parts = folded.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'has', 'have', 'not', 'but', 'cua', 'cho', 'voi', 'trong', 'cac', 'nhung', 'nay', 'khi', 'hay', 'va', 'la', 'de', 'duoc', 'mot', 'tai', 'den']);
  return [...new Set(parts.filter((t) => !stop.has(t)))].slice(0, 32);
}

/**
 * Rank the most relevant files for a natural-language request using Project Intelligence signals.
 */
export function rankRelevantFiles(model, query = '', { limit = 16 } = {}) {
  if (!model || !Array.isArray(model.files) || !model.files.length) return [];
  const tokens = tokenizeQuery(query);
  const fanIn = model.metrics?.fanIn || {};
  const entrySet = new Set(model.entrypoints || []);
  const tableFiles = new Set();
  const routeFiles = new Set();
  const routeTextByFile = new Map();

  for (const sr of (model.routes?.server || [])) {
    const sf = routeFileOf(sr);
    if (sf) {
      routeFiles.add(sf);
      routeTextByFile.set(sf, `${routeTextByFile.get(sf) || ''} ${routePathOf(sr)}`.toLowerCase());
    }
  }
  for (const tbl of (model.knowledge?.dbTables || [])) {
    const hit = tokens.some((t) => tbl.name.includes(t));
    if (hit) {
      for (const f of [...(tbl.definedIn || []), ...(tbl.referencedBy || [])]) tableFiles.add(f);
    }
  }

  const invByPath = new Map((model.inventory || []).map((i) => [i.path, i]));
  const scored = [];
  for (const f of model.files) {
    const lowerPath = f.toLowerCase();
    const foldedPath = lowerPath.replace(/đ/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const inv = invByPath.get(f);
    const layer = model.layers?.[f] || inv?.layer || classifyLayer(f, inv?.kind);
    let score = 0;
    const reasons = [];

    for (const t of tokens) {
      if (foldedPath.includes(t)) {
        score += 4;
        reasons.push(`path:${t}`);
      }
      const rt = routeTextByFile.get(f);
      if (rt && rt.includes(t)) {
        score += 5;
        reasons.push(`route:${t}`);
      }
    }
    if (tableFiles.has(f)) {
      score += 5;
      reasons.push('db_table_match');
    }
    if (entrySet.has(f)) {
      score += 2;
      reasons.push('entrypoint');
    }
    if (routeFiles.has(f) && tokens.some((t) => /api|route|endpoint|server|backend|post|get|put|delete/.test(t))) {
      score += 2;
      reasons.push('route_layer');
    }
    if (layer === 'ui' && tokens.some((t) => /ui|css|style|theme|dark|light|button|form|modal|page|layout|menu|giao|dien|mau|nut|trang/.test(t))) {
      score += 3;
      reasons.push('ui_intent');
    }
    if (layer === 'database' && tokens.some((t) => /db|sql|table|schema|data|migration|seed|luu|du|lieu|bang/.test(t))) {
      score += 3;
      reasons.push('db_intent');
    }
    const fi = Number(fanIn[f] || 0);
    if (fi > 0) score += Math.min(2, fi * 0.4);
    if (score > 0) {
      scored.push({
        path: f,
        score: Math.round(score * 10) / 10,
        layer,
        kind: inv?.kind || classifyFileKind(f),
        lineCount: inv?.lineCount || 0,
        reasons: [...new Set(reasons)].slice(0, 5),
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, Math.max(1, Number(limit || 16)));
}

/**
 * Compact Project Intelligence brief injected into planner/action-loop prompts (capped).
 */
export function buildProjectIntelligenceBrief(model, {
  query = '',
  impact = null,
  relevantMemory = null,
  maxChars = 1600,
} = {}) {
  if (!model || typeof model !== 'object') return '';
  const eco = model.ecosystem || {};
  const lines = [
    '### PROJECT INTELLIGENCE BRIEF',
    `stack: ${eco.primary || 'unknown'}${eco.frameworks?.length ? ` (${eco.frameworks.join(', ')})` : ''} | files: ${model.fileCount || 0} | lines: ${model.metrics?.totalLines || 0}`,
  ];
  if (model.entrypoints?.length) lines.push(`entrypoints: ${model.entrypoints.slice(0, 6).join(', ')}`);
  if (eco.manifests?.length) lines.push(`manifests: ${eco.manifests.slice(0, 6).join(', ')}`);
  if (model.routes?.server?.length) {
    lines.push(`routes(${model.routes.server.length}): ${model.routes.server.slice(0, 8).map((r) => `${routeMethodOf(r)} ${routePathOf(r)}`).join(', ')}`);
  }
  if (model.knowledge?.dbTables?.length) {
    lines.push(`tables: ${model.knowledge.dbTables.slice(0, 10).map((t) => t.name).join(', ')}`);
  }
  if (query) {
    const ranked = rankRelevantFiles(model, query, { limit: 6 });
    if (ranked.length) lines.push(`ranked: ${ranked.map((r) => `${r.path}(${r.layer})`).join(', ')}`);
  }
  if (impact && typeof impact === 'object') {
    lines.push(`impact: risk=${impact.riskLevel || 'low'} blast=${impact.blastRadius ?? 0} layers=[${(impact.layersImpacted || []).join(',')}]`);
    if (impact.mustInspect?.length) lines.push(`mustInspect: ${impact.mustInspect.slice(0, 8).join(', ')}`);
    if (impact.mustProtect?.length) lines.push(`mustProtect: ${impact.mustProtect.slice(0, 6).join(', ')}`);
  }
  const lessons = Array.isArray(relevantMemory?.lessons) ? relevantMemory.lessons : [];
  if (lessons.length) {
    lines.push(`verifiedLessons: ${lessons.slice(0, 4).map((l) => `${l.kind}:${String(l.summary || '').slice(0, 80)}`).join(' | ')}`);
  }
  return lines.join('\n').slice(0, Math.max(300, Number(maxChars || 1600)));
}

/**
 * Blueprint drift check against ProjectModel.
 */
export function detectBlueprintDrift(blueprint, model) {
  if (!blueprint || !model) return { drifted: false, checked: false };
  const rawApi = Array.isArray(blueprint.api) ? blueprint.api
    : (Array.isArray(blueprint.routes) ? blueprint.routes
      : (Array.isArray(blueprint.routes?.server) ? blueprint.routes.server : []));
  const expected = rawApi.map((r) => ({
    method: String(r?.method || r?.verb || 'ANY').toUpperCase(),
    path: normalizeApiPath(routePathOf(r)),
  })).filter((r) => r.path && (/^\/api(?:\/|$)/i.test(r.path)));
  const actual = (Array.isArray(model.routes?.server) ? model.routes.server : []).map((r) => ({
    method: routeMethodOf(r),
    path: normalizeApiPath(routePathOf(r)),
  })).filter((r) => r.path && /^\/api(?:\/|$)/i.test(r.path));
  const modelHasApi = Boolean(model.routes?.hasApiRoutes || actual.length);
  const blueprintDeclaresApi = expected.length > 0
    || (Array.isArray(blueprint.entities) && blueprint.entities.length > 0)
    || /\/api\//i.test(JSON.stringify(blueprint.routes || blueprint.api || {}));
  const goalLooksGeneric = /fix\s*lỗi|fix\s*error|debug|repair|improve/i.test(String(blueprint.appName || blueprint.idea || ''));
  if (blueprintDeclaresApi && !modelHasApi) {
    return {
      drifted: true, checked: true,
      reason: 'Blueprint expects API routes but ProjectModel found no server API routes.',
      recommendation: 'Prefer live source analysis; do not force stale API or CRUD assumptions.',
      expectedRoutes: expected.slice(0, 24), actualRoutes: [], goalLooksGeneric,
    };
  }
  if (expected.length && actual.length) {
    const matches = (e) => actual.some((a) => a.path === e.path && (a.method === 'ANY' || e.method === 'ANY' || a.method === e.method || a.method === 'ALL'));
    const missing = expected.filter((e) => !matches(e));
    const overlap = expected.length - missing.length;
    // Only declare route-set drift when the mismatch is decisive. This avoids
    // treating partial route scanners or intentionally omitted health routes as a rewrite.
    const decisive = missing.length > 0 && (overlap === 0 || missing.length / expected.length >= 0.6);
    if (decisive) {
      const expectedPaths = [...new Set(expected.map((r) => `${r.method} ${r.path}`))];
      const actualPaths = [...new Set(actual.map((r) => `${r.method} ${r.path}`))];
      return {
        drifted: true, checked: true,
        reason: 'Blueprint API routes materially disagree with routes detected in the live source.',
        recommendation: 'Treat source-derived routes as authoritative for planning and verification; do not use stale blueprint endpoints.',
        missingRoutes: expectedPaths.slice(0, 24), actualRoutes: actualPaths.slice(0, 24),
        goalLooksGeneric,
      };
    }
  }
  return { drifted: false, checked: true };
}

export default {
  MODEL_VERSION,
  INTELLIGENCE_VERSION,
  detectLanguage,
  classifyFileKind,
  classifyLayer,
  loadTsPathAliases,
  buildProjectModel,
  isProjectModelStale,
  refreshProjectModel,
  analyzeImpact,
  understandingGate,
  tokenizeQuery,
  rankRelevantFiles,
  buildProjectIntelligenceBrief,
  detectBlueprintDrift,
};
