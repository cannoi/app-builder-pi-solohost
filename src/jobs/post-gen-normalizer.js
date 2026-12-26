/**
 * Deterministic post-generation normalizer & draft recovery helpers (post v1.41.4 / v1.41.6).
 * Keeps generated apps runnable on Pi SoloHost and ensures source/ is never left empty
 * when valid draft files exist.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const PINNED_DEFAULTS = Object.freeze({
  express: '^4.21.2',
  cors: '^2.8.5',
  dotenv: '^16.4.7',
  helmet: '^8.0.0',
  morgan: '^1.10.0',
  zod: '^3.24.2',
  bcryptjs: '^2.4.3',
  uuid: '^11.0.5',
  compression: '^1.7.5',
  sqlite3: '^5.1.7',
  'better-sqlite3': '^11.6.0',
  lucide: '^0.460.0',
  nanoid: '^5.0.9',
  validator: '^13.12.0',
  'cookie-parser': '^1.4.7',
  multer: '^1.4.5-lts.1',
  ws: '^8.18.0',
  ejs: '^3.1.10',
  marked: '^14.1.3',
  'node-fetch': '^3.3.2',
});

const UI_KIT_ROOT_BLOCK = `/* Baseline UI-kit tokens (injected deterministically if missing) */
:root {
  --bg: #f6f8fb;
  --surface: #ffffff;
  --text: #111827;
  --muted: #64748b;
  --primary: #2563eb;
  --primary-hover: #1d4ed8;
  --border: #e2e8f0;
  --radius: 12px;
  --shadow: 0 4px 14px rgba(15, 23, 42, 0.08);
}
`;

const MOBILE_BREAKPOINT_BLOCK = `
@media (max-width: 640px) {
  body { overflow-x: hidden; }
  main, .container, .grid { max-width: 100%; padding: 12px; grid-template-columns: 1fr; }
}
`;

const FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>App</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main id="app" style="max-width:960px;margin:2rem auto;padding:1rem;font-family:system-ui,sans-serif;">
    <h1>App</h1>
    <p>Loading…</p>
  </main>
  <script type="module" src="/app.js"></script>
</body>
</html>
`;

const SKIP_COPY = new Set(['_draft_manifest.json', '.snapshot-files.json', 'node_modules', '.git']);

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

function escapeAttr(val) {
  return String(val || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();
}

function injectFormAriaLabels(html) {
  if (!/<form\b/i.test(html) || /<label\b/i.test(html) || /aria-label=/i.test(html)) {
    return { html, updated: false };
  }
  let updated = false;
  const out = html.replace(/<(input|textarea|select)(\b[^>]*?)>/gi, (full, tag, attrs) => {
    if (/\baria-label\s*=/i.test(attrs) || /\baria-labelledby\s*=/i.test(attrs)) return full;
    if (/type\s*=\s*["']?(?:hidden|submit|button|reset|image)["']?/i.test(attrs)) return full;
    const ph = attrs.match(/\bplaceholder\s*=\s*(["'])([\s\S]*?)\1/i)?.[2];
    const title = attrs.match(/\btitle\s*=\s*(["'])([\s\S]*?)\1/i)?.[2];
    const name = attrs.match(/\bname\s*=\s*(["'])([\s\S]*?)\1/i)?.[2];
    const id = attrs.match(/\bid\s*=\s*(["'])([\s\S]*?)\1/i)?.[2];
    const label = escapeAttr(ph || title || name || id || tag) || 'Input';
    updated = true;
    const selfClose = attrs.endsWith('/');
    const cleanAttrs = selfClose ? attrs.slice(0, -1).trimEnd() : attrs;
    return `<${tag}${cleanAttrs} aria-label="${label}"${selfClose ? ' /' : ''}>`;
  });
  return { html: out, updated };
}

export async function normalizeGeneratedApp(sourceDir) {
  const changes = [];
  const warnings = [];
  if (!sourceDir || !(await exists(sourceDir))) return { ok: false, changes, warnings };

  // Pre-read server entry candidate for ESM & Express checks
  let entryRel = '';
  let entryCode = '';
  for (const rel of ['src/server.js', 'server.js', 'index.js', 'app.js', 'src/app.js']) {
    const p = path.join(sourceDir, rel);
    if (await exists(p)) {
      try {
        entryCode = await fs.readFile(p, 'utf8');
        entryRel = rel;
        break;
      } catch { /* ignore */ }
    }
  }

  // 1. Pin package.json wildcard dependencies, align Express 4 wildcard usage & ESM "type": "module"
  const pkgPath = path.join(sourceDir, 'package.json');
  if (await exists(pkgPath)) {
    try {
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
      let touched = false;
      for (const field of ['dependencies', 'devDependencies']) {
        const deps = pkg[field];
        if (!deps || typeof deps !== 'object') continue;
        for (const [name, ver] of Object.entries(deps)) {
          const v = String(ver || '').trim();
          if (v === '*' || v === 'latest' || v === 'x' || v === 'next' || !v) {
            const pinned = PINNED_DEFAULTS[name.toLowerCase()] || '^1.0.0';
            deps[name] = pinned;
            changes.push(`pinned:${field}.${name}=${pinned}`);
            touched = true;
          } else if (name.toLowerCase() === 'express' && /^(?:\^|~|>=)?\s*5\./.test(v) && /\bapp\.(?:get|all|use)\(\s*['"]\*['"]/.test(entryCode)) {
            deps[name] = '^4.21.2';
            changes.push(`pinned:${field}.express=^4.21.2`);
            touched = true;
          }
        }
      }
      if (!pkg.type && entryCode && /^\s*(?:import\s+[\s\S]*?\s+from\s+['"]|export\s+(?:default|const|function|async\s+function)\b)/m.test(entryCode) && !/\b(?:require|module\.exports)\s*(?:\(|=)/.test(entryCode)) {
        pkg.type = 'module';
        changes.push('set:type=module');
        touched = true;
      }
      if (touched) {
        await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
      }
    } catch {
      warnings.push('invalid-package-json');
    }
  }

  // 2. Ensure non-empty public/index.html, viewport meta, and accessible form aria-labels
  const publicDir = path.join(sourceDir, 'public');
  const indexHtmlPath = path.join(publicDir, 'index.html');
  const rootHtmlPath = path.join(sourceDir, 'index.html');
  if (await exists(publicDir)) {
    let html = '';
    try { html = (await fs.readFile(indexHtmlPath, 'utf8')).trim(); } catch { html = ''; }
    if (!html || html.length < 40) {
      await fs.writeFile(indexHtmlPath, FALLBACK_HTML, 'utf8');
      changes.push('ensured:public/index.html');
    }
  }

  const targetHtmlPath = (await exists(indexHtmlPath)) ? indexHtmlPath : ((await exists(rootHtmlPath)) ? rootHtmlPath : '');
  let htmlContent = '';
  if (targetHtmlPath) {
    try {
      htmlContent = await fs.readFile(targetHtmlPath, 'utf8');
      let htmlTouched = false;
      if (!/<meta[^>]+name=["']viewport["']/i.test(htmlContent)) {
        const metaTag = '<meta name="viewport" content="width=device-width, initial-scale=1">';
        if (/<head\b[^>]*>/i.test(htmlContent)) {
          htmlContent = htmlContent.replace(/<head\b[^>]*>/i, (m) => `${m}\n  ${metaTag}`);
        } else {
          htmlContent = `${metaTag}\n${htmlContent}`;
        }
        changes.push('injected:viewport-meta');
        htmlTouched = true;
      }
      const labeled = injectFormAriaLabels(htmlContent);
      if (labeled.updated) {
        htmlContent = labeled.html;
        changes.push('injected:accessible-form-labels');
        htmlTouched = true;
      }
      if (htmlTouched) {
        await fs.writeFile(targetHtmlPath, htmlContent, 'utf8');
      }
    } catch { /* non-fatal */ }
  }

  // 3. Inject baseline UI-kit CSS variables & responsive breakpoint if missing
  const stylesPath = path.join(publicDir, 'styles.css');
  if (await exists(stylesPath)) {
    try {
      let css = await fs.readFile(stylesPath, 'utf8');
      let cssTouched = false;
      if (!/--primary\s*:/.test(css) && !/:root\s*\{/.test(css)) {
        css = `${UI_KIT_ROOT_BLOCK}\n${css}`;
        changes.push('injected:ui-kit-tokens');
        cssTouched = true;
      }
      const hasTailwindResponsive = /\b(?:sm|md|lg|xl|2xl):[a-z0-9-]+/i.test(htmlContent);
      if (!hasTailwindResponsive && !/@media\s*\(|grid-template-columns\s*:\s*repeat\(\s*auto-(?:fit|fill)|clamp\(/i.test(css)) {
        css = `${css.trimEnd()}\n${MOBILE_BREAKPOINT_BLOCK}`;
        changes.push('injected:mobile-breakpoint');
        cssTouched = true;
      }
      if (cssTouched) {
        await fs.writeFile(stylesPath, css, 'utf8');
      }
    } catch { /* non-fatal */ }
  }

  // 4. Ensure data/ directory and mkdirSync guard when SQLite is opened under data/|db/|storage/
  const sqliteCandidates = ['src/server.js', 'server.js', 'src/db.js', 'db.js', 'src/database.js', 'database.js', 'src/storage/db.js', 'src/storage.js'];
  for (const rel of sqliteCandidates) {
    const p = path.join(sourceDir, rel);
    if (!(await exists(p))) continue;
    try {
      const code = await fs.readFile(p, 'utf8');
      if (/\b(?:new\s+DatabaseSync|new\s+Database|sqlite3\s*\.\s*Database)\s*\(/i.test(code)
        && /(?:['"`]\.?\/?(?:data|db|storage)\/|['"`](?:data|db|storage)['"`])/.test(code)) {
        await fs.mkdir(path.join(sourceDir, 'data'), { recursive: true });
        if (!/\bmkdirSync\b/.test(code)) {
          const isEsm = /^\s*import\s+/m.test(code);
          const guardLine = isEsm
            ? "\nimport { mkdirSync as __pafMkdirSync } from 'node:fs';\nimport __pafPath from 'node:path';\n__pafMkdirSync(__pafPath.join(process.cwd(), 'data'), { recursive: true });\n"
            : "\nrequire('node:fs').mkdirSync(require('node:path').join(process.cwd(), 'data'), { recursive: true });\n";
          const importMatches = [...code.matchAll(/^(?:import\s+[^\n;]+;?[^\n]*\n)+/gm)];
          const updatedCode = importMatches.length > 0
            ? `${code.slice(0, importMatches[0][0].length)}${guardLine}${code.slice(importMatches[0][0].length)}`
            : `${guardLine}${code}`;
          await fs.writeFile(p, updatedCode, 'utf8');
          changes.push(`injected:sqlite-mkdir(${rel})`);
        } else {
          changes.push('ensured:sqlite-data-dir');
        }
      }
    } catch { /* non-fatal */ }
  }

  // 5. Warn if no /api/health or /health route is detectable in entry server files
  let hasHealth = false;
  for (const rel of ['server.js', 'src/server.js', 'index.js', 'app.js', 'src/app.js']) {
    const p = path.join(sourceDir, rel);
    if (!(await exists(p))) continue;
    try {
      const code = await fs.readFile(p, 'utf8');
      if (/['"`]\/(?:api\/)?health['"`]/.test(code)) {
        hasHealth = true;
        break;
      }
    } catch { /* ignore */ }
  }
  if (!hasHealth) warnings.push('missing-health-route');

  return { ok: true, changes, warnings };
}

/**
 * If sourceDir is empty (0 real files), restore valid files from the newest draft folder
 * under metadata/drafts/. Never overwrites a non-empty sourceDir and skips infra-heavy gitea dumps.
 */
export async function recoverDraftFilesIfEmpty(sourceDir, draftsDir) {
  if (!sourceDir || !draftsDir) return { recovered: false, count: 0, draftId: null };
  await fs.mkdir(sourceDir, { recursive: true });
  const existing = (await fs.readdir(sourceDir).catch(() => []))
    .filter((n) => !n.startsWith('.') && n !== 'node_modules');
  if (existing.length > 0) return { recovered: false, count: 0, draftId: null, reason: 'source_not_empty' };

  let draftNames = [];
  try { draftNames = await fs.readdir(draftsDir); } catch { return { recovered: false, count: 0, draftId: null }; }
  const ranked = [];
  for (const name of draftNames) {
    const full = path.join(draftsDir, name);
    try {
      const st = await fs.stat(full);
      if (!st.isDirectory()) continue;
      const entries = await fs.readdir(full);
      // Skip poisoned infra dumps (e.g. accidental Gitea clone)
      if (entries.includes('.gitea') || entries.includes('.air.toml')) continue;
      const realEntries = entries.filter((e) => !SKIP_COPY.has(e));
      if (realEntries.length === 0) continue;
      ranked.push({ name, full, mtime: st.mtimeMs, count: realEntries.length });
    } catch { /* ignore */ }
  }
  if (!ranked.length) return { recovered: false, count: 0, draftId: null };
  ranked.sort((a, b) => b.mtime - a.mtime);
  const chosen = ranked[0];

  let copied = 0;
  async function copyRec(from, to) {
    const items = await fs.readdir(from, { withFileTypes: true });
    for (const it of items) {
      if (SKIP_COPY.has(it.name)) continue;
      const srcPath = path.join(from, it.name);
      const dstPath = path.join(to, it.name);
      if (it.isDirectory()) {
        await fs.mkdir(dstPath, { recursive: true });
        await copyRec(srcPath, dstPath);
      } else if (it.isFile()) {
        await fs.mkdir(path.dirname(dstPath), { recursive: true });
        await fs.copyFile(srcPath, dstPath);
        copied += 1;
      }
    }
  }
  await copyRec(chosen.full, sourceDir);
  return { recovered: copied > 0, count: copied, draftId: chosen.name };
}
