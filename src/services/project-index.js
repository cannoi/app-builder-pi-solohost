/**
 * Project Index Service (P1)
 * Authoritative full-project inventory, stats, stack & served-asset resolution,
 * full sourceHash over all non-generated files, and hash-keyed caching.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../utils/hash.js';
import { classifyContextFile, outlineOf } from './project-context-resolver.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  'attachments',
  'snapshots',
  '__pycache__',
  '.venv',
  'venv',
  'artifacts',
  'logs',
  '.cache',
]);

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.pdf',
  '.mp3', '.mp4', '.webm', '.wav', '.ogg', '.mov',
  '.sqlite', '.sqlite3', '.db', '.exe', '.dll', '.so', '.dylib', '.wasm',
]);

const TEXT_READ_MAX_BYTES = 1024 * 1024; // 1MB per text file for line counting / caching
const WALK_CONCURRENCY = 16;
const MAX_CACHE_PROJECTS = 24;

// Cache keyed by resolved sourceDir -> { sourceHash, index, builtAt }
const projectCache = new Map();

/**
 * Segment-safe relative path check: allows valid filenames like `a..b.js`,
 * rejects `..` path segments, absolute paths, and null bytes.
 */
export function isSafeRelPathSegments(rel) {
  if (!rel || typeof rel !== 'string') return false;
  if (rel.includes('\0')) return false;
  if (path.isAbsolute(rel)) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  const segments = norm.split('/');
  if (segments.some((seg) => seg === '..')) return false;
  return true;
}

export function isSensitivePath(rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (/(^|\/)\.env(\.(?!example$|sample$|template$).*)?$/i.test(norm) && !/\.env\.(example|sample|template)$/i.test(norm)) {
    return true;
  }
  if (/\.pem$|\.key$|id_rsa|private[_-]?key|credentials\.json$|\.git\/config$/i.test(norm)) {
    return true;
  }
  return false;
}

export function truncateList(items, limit) {
  const arr = Array.isArray(items) ? items : [];
  const total = arr.length;
  const max = Math.max(0, Number(limit) || arr.length);
  if (total <= max) {
    return { items: arr, total, truncated: false, omitted: 0 };
  }
  return {
    items: arr.slice(0, max),
    total,
    truncated: true,
    omitted: total - max,
  };
}

async function runPool(items, concurrency, worker) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let idx = 0;
  async function next() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await worker(items[i], i);
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

async function walkStatEntries(sourceDir) {
  const raw = [];
  async function walk(relPrefix) {
    const absDir = relPrefix ? path.join(sourceDir, relPrefix) : sourceDir;
    let dirents;
    try {
      dirents = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name) || SKIP_DIRS.has(d.name.toLowerCase())) continue;
        subdirs.push(relPrefix ? `${relPrefix}/${d.name}` : d.name);
      } else if (d.isFile()) {
        const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        raw.push(rel.replace(/\\/g, '/'));
      }
    }
    if (subdirs.length) {
      await runPool(subdirs, WALK_CONCURRENCY, (sub) => walk(sub));
    }
  }
  await walk('');
  raw.sort((a, b) => a.localeCompare(b));

  const statted = await runPool(raw, WALK_CONCURRENCY, async (rel) => {
    try {
      const st = await fs.stat(path.join(sourceDir, rel));
      const ext = path.extname(rel).toLowerCase();
      return {
        path: rel,
        ext,
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        class: classifyContextFile(rel),
        isBinary: BINARY_EXT.has(ext),
      };
    } catch {
      return null;
    }
  });
  return statted.filter(Boolean);
}

export function computeInventoryHash(entries) {
  const relevant = (entries || []).filter((e) => e.class !== 'generated');
  const basis = relevant.length ? relevant : (entries || []);
  if (!basis.length) return sha256('empty').slice(0, 16);
  const payload = basis
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((e) => `${e.path}:${e.size}:${e.mtimeMs}`)
    .join('\n');
  return sha256(payload).slice(0, 16);
}

function countLinesFast(buf) {
  if (!buf || !buf.length) return 0;
  let lines = 1;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) lines++;
  }
  return lines;
}

function looksBinaryBuffer(buf) {
  const sample = Math.min(buf.length, 4096);
  for (let i = 0; i < sample; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function detectCssThemeSignals(cssTexts = []) {
  const combined = cssTexts.join('\n');
  const hasDarkSelector = /(\[data-theme=["']?dark["']?\]|\.dark\b|body\.dark|\.theme-dark|prefers-color-scheme:\s*dark)/i.test(combined);
  const hasCssVars = /--[a-z0-9_-]+\s*:/i.test(combined);
  const hasTailwind = /@tailwind|@import\s+["']tailwindcss["']/i.test(combined);
  return {
    hasDarkSelector,
    hasCssVars,
    hasTailwind,
    strategy: hasTailwind
      ? (hasDarkSelector ? 'tailwind+selector' : 'tailwind')
      : (hasCssVars ? (hasDarkSelector ? 'css-variables+theme-selector' : 'css-variables') : (hasDarkSelector ? 'class-overrides' : 'plain-css')),
  };
}

function detectStack(files, pkgJson) {
  const paths = new Set(files.map((f) => f.path));
  const deps = { ...(pkgJson?.dependencies || {}), ...(pkgJson?.devDependencies || {}) };
  const languages = [];
  if (files.some((f) => /\.(js|mjs|cjs)$/i.test(f.path)) || pkgJson) languages.push('javascript');
  if (files.some((f) => /\.(ts|tsx)$/i.test(f.path))) languages.push('typescript');
  if (files.some((f) => /\.py$/i.test(f.path)) || paths.has('requirements.txt') || paths.has('pyproject.toml')) languages.push('python');
  if (files.some((f) => /\.go$/i.test(f.path)) || paths.has('go.mod')) languages.push('go');
  if (files.some((f) => /\.rs$/i.test(f.path)) || paths.has('Cargo.toml')) languages.push('rust');
  if (files.some((f) => /\.html?$/i.test(f.path))) languages.push('html');
  if (files.some((f) => /\.css$/i.test(f.path))) languages.push('css');

  const frameworks = [];
  if (deps.express) frameworks.push('express');
  if (deps.fastify) frameworks.push('fastify');
  if (deps.next) frameworks.push('nextjs');
  if (deps.react) frameworks.push('react');
  if (deps.vue) frameworks.push('vue');
  if (deps.vite) frameworks.push('vite');
  if (deps.tailwindcss) frameworks.push('tailwindcss');
  if (!frameworks.length && paths.has('package.json') && files.some((f) => /http\.createServer/i.test(f.path))) frameworks.push('node-http');

  const testRunner = pkgJson?.scripts?.test
    ? String(pkgJson.scripts.test)
    : (deps.vitest ? 'vitest' : deps.jest ? 'jest' : deps.playwright ? 'playwright' : null);

  return {
    languages,
    frameworks,
    runtime: pkgJson ? 'node' : (languages.includes('python') ? 'python' : 'static'),
    hasDockerfile: paths.has('Dockerfile'),
    hasCompose: paths.has('docker-compose.yml') || paths.has('docker-compose.yaml'),
    testRunner,
  };
}

function resolveStartScriptTarget(pkgJson, fileSet) {
  const startCmd = String(pkgJson?.scripts?.start || '').trim();
  if (startCmd) {
    const m = startCmd.match(/\b(?:node|nodemon|tsx|ts-node|bun|deno\s+run)\s+(?:-[^\s]+\s+)*([^\s&;|"'`]+)/i);
    if (m) {
      const candidate = m[1].replace(/^\.\//, '');
      if (fileSet.has(candidate)) return candidate;
    }
  }
  const mainField = String(pkgJson?.main || '').replace(/^\.\//, '');
  if (mainField && fileSet.has(mainField)) return mainField;
  for (const fallback of ['src/server.js', 'server.js', 'src/index.js', 'index.js', 'app.js', 'src/app.js', 'app.py', 'main.py']) {
    if (fileSet.has(fallback)) return fallback;
  }
  return null;
}

function normalizeAssetHref(htmlPath, href) {
  if (!href) return null;
  const clean = String(href).split(/[?#]/)[0].trim();
  if (!clean || /^https?:\/\/|^data:|^\/\//i.test(clean)) return null;
  if (clean.startsWith('/')) return clean.slice(1);
  const dir = path.posix.dirname(htmlPath);
  return dir === '.' ? clean.replace(/^\.\//, '') : path.posix.normalize(path.posix.join(dir, clean));
}

function matchServedStaticPath(assetRef, staticDirs, fileSet) {
  if (!assetRef) return null;
  if (fileSet.has(assetRef)) return assetRef;
  for (const dir of staticDirs) {
    const cleanDir = dir.replace(/^\/+|\/+$/g, '');
    const joined = cleanDir ? `${cleanDir}/${assetRef}` : assetRef;
    if (fileSet.has(joined)) return joined;
    // Also check stripping leading mount prefix like /static/foo.css -> web/foo.css
    const parts = assetRef.split('/');
    if (parts.length > 1) {
      const rest = parts.slice(1).join('/');
      const mounted = cleanDir ? `${cleanDir}/${rest}` : rest;
      if (fileSet.has(mounted)) return mounted;
    }
  }
  // Fallback basename + dir match
  for (const cand of fileSet) {
    if (cand.endsWith(`/${assetRef}`) || cand === assetRef) return cand;
  }
  return null;
}

async function resolveServedGraph(sourceDir, entries, pkgJson, textCache) {
  const fileSet = new Set(entries.map((e) => e.path));
  const entryPoint = resolveStartScriptTarget(pkgJson, fileSet);
  const staticDirs = new Set();
  const routes = [];

  const readText = async (rel) => {
    if (!rel || !fileSet.has(rel)) return '';
    if (textCache.has(rel)) return textCache.get(rel);
    const txt = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    textCache.set(rel, txt);
    return txt;
  };

  if (entryPoint) {
    const entrySrc = await readText(entryPoint);
    // Inspect static directory declarations: express.static('public'), path.join(__dirname, 'web'), etc.
    const staticRegex = /(?:express\.static|serveStatic|staticDirs?|ROOT|PUBLIC_DIR|WEB_DIR)\s*(?:\(|=)\s*(?:path\.(?:join|resolve)\([^,)]*,\s*)?['"`]([^'"`]+)['"`]/g;
    let m;
    while ((m = staticRegex.exec(entrySrc)) !== null) {
      const dir = m[1].replace(/^\.\//, '').replace(/^\//, '');
      if (dir) staticDirs.add(dir);
    }
    const mountStaticRegex = /use\(['"`]([^'"`]+)['"`]\s*,\s*(?:express\.)?static\((?:path\.(?:join|resolve)\([^,)]*,\s*)?['"`]([^'"`]+)['"`]/g;
    while ((m = mountStaticRegex.exec(entrySrc)) !== null) {
      const dir = m[2].replace(/^\.\//, '').replace(/^\//, '');
      if (dir) staticDirs.add(dir);
    }
    const sendFileRegex = /sendFile\((?:path\.(?:join|resolve)\([^)]*['"`]([^'"`]+\.html?)['"`]\)|['"`]([^'"`]+\.html?)['"`])/g;
    while ((m = sendFileRegex.exec(entrySrc)) !== null) {
      const target = (m[1] || m[2] || '').replace(/^\.\//, '');
      const matched = matchServedStaticPath(target, [...staticDirs, 'public', 'web', 'client', 'dist'], fileSet);
      if (matched) routes.push({ via: entryPoint, serves: matched });
    }
  }

  for (const fallbackStatic of ['public', 'web', 'client', 'static', 'dist']) {
    if (entries.some((e) => e.path.startsWith(`${fallbackStatic}/`))) {
      staticDirs.add(fallbackStatic);
    }
  }

  const htmlEntries = entries
    .filter((e) => /\.html?$/i.test(e.path))
    .map((e) => e.path)
    .sort((a, b) => {
      const score = (p) => (p === 'public/index.html' ? 0 : p === 'web/index.html' ? 1 : p === 'index.html' ? 2 : 5);
      return score(a) - score(b) || a.localeCompare(b);
    });

  const htmlChains = [];
  const servedAssets = new Set();
  if (entryPoint) servedAssets.add(entryPoint);

  for (const htmlRel of htmlEntries.slice(0, 12)) {
    const html = await readText(htmlRel);
    const linkedCss = [];
    const linkedJs = [];
    const linkRe = /<link[^>]+href=["']([^"']+)["'][^>]*>/gi;
    let lm;
    while ((lm = linkRe.exec(html)) !== null) {
      const tag = lm[0];
      if (!/stylesheet/i.test(tag) && !/\.css(\?|#|$)/i.test(lm[1])) continue;
      const norm = normalizeAssetHref(htmlRel, lm[1]);
      const resolved = matchServedStaticPath(norm, [...staticDirs], fileSet);
      if (resolved) {
        linkedCss.push(resolved);
        servedAssets.add(resolved);
      }
    }
    const scriptRe = /<script[^>]+src=["']([^"']+)["'][^>]*>/gi;
    while ((lm = scriptRe.exec(html)) !== null) {
      const norm = normalizeAssetHref(htmlRel, lm[1]);
      const resolved = matchServedStaticPath(norm, [...staticDirs], fileSet);
      if (resolved) {
        linkedJs.push(resolved);
        servedAssets.add(resolved);
      }
    }
    // Check @import inside linked CSS files
    for (const cssRel of [...linkedCss]) {
      const css = await readText(cssRel);
      const importRe = /@import\s+(?:url\()?["']([^"']+)["']\)?/gi;
      let im;
      while ((im = importRe.exec(css)) !== null) {
        const norm = normalizeAssetHref(cssRel, im[1]);
        const resolved = matchServedStaticPath(norm, [...staticDirs], fileSet);
        if (resolved && !linkedCss.includes(resolved)) {
          linkedCss.push(resolved);
          servedAssets.add(resolved);
        }
      }
    }
    servedAssets.add(htmlRel);
    htmlChains.push({
      html: htmlRel,
      css: linkedCss,
      js: linkedJs,
    });
  }

  return {
    entryPoint,
    startCommand: pkgJson?.scripts?.start || null,
    staticDirs: [...staticDirs],
    routes,
    htmlChains,
    servedAssets: [...servedAssets],
  };
}

/**
 * Build or retrieve the full project index from cache (keyed by full sourceHash over all files).
 */
export async function getProjectIndex(sourceDir, options = {}) {
  if (!sourceDir) {
    return emptyProjectIndex();
  }
  const absRoot = path.resolve(sourceDir);
  const force = Boolean(options.force);
  const entries = await walkStatEntries(absRoot);
  const sourceHash = computeInventoryHash(entries);

  const cached = projectCache.get(absRoot);
  if (!force && cached && cached.sourceHash === sourceHash) {
    return cached.index;
  }

  const prevFilesMap = new Map((cached?.index?.files || []).map((f) => [f.path, f]));
  const textCache = new Map();

  // Read line counts + detect hidden binary files; reuse prior lineCount when size+mtimeMs match!
  await runPool(entries, WALK_CONCURRENCY, async (entry) => {
    const prev = prevFilesMap.get(entry.path);
    if (prev && prev.size === entry.size && prev.mtimeMs === entry.mtimeMs && typeof prev.lineCount === 'number') {
      entry.lineCount = prev.lineCount;
      entry.isBinary = prev.isBinary;
      return;
    }
    if (entry.isBinary || entry.size > TEXT_READ_MAX_BYTES) {
      entry.lineCount = 0;
      return;
    }
    try {
      const buf = await fs.readFile(path.join(absRoot, entry.path));
      if (looksBinaryBuffer(buf)) {
        entry.isBinary = true;
        entry.lineCount = 0;
        return;
      }
      entry.lineCount = countLinesFast(buf);
      if (entry.size <= 250000) {
        textCache.set(entry.path, buf.toString('utf8'));
      }
    } catch {
      entry.lineCount = 0;
    }
  });

  // Parse package.json if present
  let pkgJson = null;
  if (entries.some((e) => e.path === 'package.json')) {
    try {
      const rawPkg = textCache.get('package.json') || await fs.readFile(path.join(absRoot, 'package.json'), 'utf8');
      pkgJson = JSON.parse(rawPkg);
    } catch {
      pkgJson = null;
    }
  }

  const served = await resolveServedGraph(absRoot, entries, pkgJson, textCache);

  // Inspect CSS files (especially served CSS) for theme strategy
  const cssFiles = [...new Set([...served.htmlChains.flatMap((c) => c.css), ...entries.filter((e) => e.ext === '.css').map((e) => e.path)])].slice(0, 12);
  const cssTexts = [];
  for (const rel of cssFiles) {
    const txt = textCache.get(rel) || await fs.readFile(path.join(absRoot, rel), 'utf8').catch(() => '');
    if (txt) cssTexts.push(txt);
  }
  const theme = detectCssThemeSignals(cssTexts);
  const stack = detectStack(entries, pkgJson);

  // Compute aggregated stats
  const byClass = {};
  const byExtension = {};
  const byDir = {};
  let totalBytes = 0;
  let totalLines = 0;
  for (const e of entries) {
    totalBytes += e.size;
    totalLines += e.lineCount || 0;
    byClass[e.class] = (byClass[e.class] || 0) + 1;
    const extKey = e.ext || '(none)';
    byExtension[extKey] = (byExtension[extKey] || 0) + 1;
    const topDir = e.path.includes('/') ? e.path.split('/')[0] : '.';
    if (!byDir[topDir]) byDir[topDir] = { dir: topDir, files: 0, bytes: 0, lines: 0 };
    byDir[topDir].files += 1;
    byDir[topDir].bytes += e.size;
    byDir[topDir].lines += e.lineCount || 0;
  }

  const largestFiles = entries
    .filter((e) => e.class !== 'generated')
    .slice()
    .sort((a, b) => b.size - a.size || a.path.localeCompare(b.path))
    .slice(0, 15)
    .map((e) => ({ path: e.path, size: e.size, lineCount: e.lineCount || 0, class: e.class }));

  const topDirectories = Object.values(byDir)
    .sort((a, b) => b.files - a.files || a.dir.localeCompare(b.dir));

  const index = {
    sourceDir: absRoot,
    sourceHash,
    builtAt: new Date().toISOString(),
    fileCount: entries.length,
    totalBytes,
    totalLines,
    files: entries,
    fileMap: new Map(entries.map((e) => [e.path, e])),
    byClass,
    byExtension,
    topDirectories,
    largestFiles,
    stack,
    theme,
    served,
    packageJson: pkgJson ? { name: pkgJson.name || null, version: pkgJson.version || null, scripts: pkgJson.scripts || {} } : null,
  };

  if (projectCache.size >= MAX_CACHE_PROJECTS) {
    const oldestKey = projectCache.keys().next().value;
    projectCache.delete(oldestKey);
  }
  projectCache.delete(absRoot);
  projectCache.set(absRoot, { sourceHash, index, builtAt: Date.now() });

  return index;
}

export function invalidateProjectIndex(sourceDir) {
  if (!sourceDir) return;
  projectCache.delete(path.resolve(sourceDir));
}

export function emptyProjectIndex() {
  return {
    sourceDir: null,
    sourceHash: sha256('empty').slice(0, 16),
    builtAt: new Date().toISOString(),
    fileCount: 0,
    totalBytes: 0,
    totalLines: 0,
    files: [],
    fileMap: new Map(),
    byClass: {},
    byExtension: {},
    topDirectories: [],
    largestFiles: [],
    stack: { languages: [], frameworks: [], runtime: 'unknown', hasDockerfile: false, hasCompose: false, testRunner: null },
    theme: { hasDarkSelector: false, hasCssVars: false, hasTailwind: false, strategy: 'unknown' },
    served: { entryPoint: null, startCommand: null, staticDirs: [], routes: [], htmlChains: [], servedAssets: [] },
    packageJson: null,
  };
}

/**
 * Determine which entry/HTML/server route serves a given relative file path.
 */
export function whoServesFile(index, targetRel) {
  const norm = String(targetRel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const exists = index?.fileMap?.has(norm) || false;
  const served = index?.served || { entryPoint: null, htmlChains: [], servedAssets: [], staticDirs: [], routes: [] };

  const htmlConsumers = [];
  for (const chain of served.htmlChains || []) {
    if (chain.html === norm || (chain.css || []).includes(norm) || (chain.js || []).includes(norm)) {
      htmlConsumers.push(chain.html);
    }
  }
  const routeConsumers = (served.routes || []).filter((r) => r.serves === norm || htmlConsumers.includes(r.serves));
  const inStaticDir = (served.staticDirs || []).some((d) => norm === d || norm.startsWith(`${d}/`));
  const isEntry = served.entryPoint === norm;
  const isServed = isEntry || htmlConsumers.length > 0 || (served.servedAssets || []).includes(norm) || inStaticDir;

  // Detect similarly named files in case AI suspects the wrong file was edited
  const base = path.posix.basename(norm);
  const siblings = (index?.files || [])
    .filter((f) => f.path !== norm && path.posix.basename(f.path) === base)
    .map((f) => ({
      path: f.path,
      served: (served.servedAssets || []).includes(f.path) || (served.staticDirs || []).some((d) => f.path.startsWith(`${d}/`)),
    }));

  return {
    target: norm,
    exists,
    isServed,
    entryPoint: served.entryPoint,
    staticDirs: served.staticDirs,
    htmlConsumers,
    routeConsumers,
    inStaticDir,
    duplicateBasenameFiles: siblings,
  };
}

/**
 * Compute symbol/rule outline for JS/TS/CSS/HTML files cleanly.
 */
export function buildFileOutline(rel, text) {
  const ext = path.extname(rel || '').toLowerCase();
  const lines = String(text || '').split('\n');
  if (ext === '.css') {
    const rules = [];
    for (let i = 0; i < lines.length && rules.length < 120; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('/*') || line.startsWith('*')) continue;
      if (/^@[a-z-]+/i.test(line) || (/\{$/.test(line) && !/^--/.test(line))) {
        rules.push(`L${i + 1}: ${line.replace(/\{$/, '').trim().slice(0, 110)}`);
      }
    }
    return rules;
  }
  if (ext === '.html' || ext === '.htm') {
    const tags = [];
    for (let i = 0; i < lines.length && tags.length < 100; i++) {
      const line = lines[i].trim();
      if (/<(html|head|body|header|nav|main|section|aside|footer|form|script|link|style)\b/i.test(line) || /\sid=["'][^"']+["']/.test(line)) {
        tags.push(`L${i + 1}: ${line.slice(0, 110)}`);
      }
    }
    return tags;
  }
  return outlineOf(lines);
}

export { SKIP_DIRS, BINARY_EXT };
