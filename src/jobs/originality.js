/**
 * Originality & Security Contract (v1.43.1).
 *
 * Templates make creation fast, but the delivered product must be UNIQUE and SECURE:
 *   1. personalizeApp()      — deterministic, zero-token rewrites that are ALWAYS applied:
 *        secrets (.env), hard-coded secret fallbacks, SQLite file name, package identity, brand palette.
 *   2. evaluateOriginality() — checks what is left (UI similarity vs template, unchanged template copy,
 *        placeholder secrets, generic DB name, unchanged palette, security findings).
 *   3. originalityRewriteInstruction() — the mandatory rewrite list handed to the AI for what code cannot do.
 *
 * No network, no AI call in 1 and 2. Idempotent: running twice never rotates secrets or colours twice.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PRODUCT_UI_FILES, computeSimilarity, runUniquenessAndSecurityGate, autoFixSafeSecurityIssues } from './uniqueness-security-gate.js';

const GENERIC_PKG_NAMES = new Set(['app', 'my-app', 'myapp', 'template', 'starter', 'solohost-app', 'builder-app', 'hello-ai-app', 'core', '_core', 'app-template', 'node-app', 'project']);
const EXTERNAL_KEY_RE = /(OPENAI|GEMINI|ANTHROPIC|DEEPSEEK|STRIPE|TWILIO|SENDGRID|SMTP|MAIL|GOOGLE|GITHUB|AWS|AZURE|TELEGRAM|FIREBASE|SUPABASE|CLOUDFLARE|PAYPAL|DISCORD|SLACK)/i;
// Internal secrets the app owns (safe to generate). External provider keys are the user's and are NEVER invented.
const INTERNAL_SECRET_RE = /^(?:(?:SESSION|COOKIE|JWT|CSRF|SIGNING|ENCRYPTION|HMAC|AUTH|APP|SECRET)[A-Z0-9_]*(?:SECRET|KEY|SALT|TOKEN)|SECRET(?:_KEY)?|APP_KEY|[A-Z0-9_]*_SECRET|[A-Z0-9_]*_SALT|ADMIN_PASSWORD|ADMIN_PASS|ADMIN_TOKEN)$/;
const PLACEHOLDER_RE = /^$|^(?:changeme|change-me|change_me|secret|password|pass|admin|admin123|123456|12345678|replace[\w -]*|your[\w -]*|xxx+|todo|example|default|test|dev|development|sample|insert[\w -]*)$/i;
const SCAN_SKIP = new Set(['node_modules', '.git', 'artifacts', 'tests', 'test', '__tests__', 'vendor', 'dist', 'build']);

export function identitySeed(project = {}) {
  return crypto.createHash('sha256').update(`paf:${project.id || ''}:${project.slug || project.name || 'app'}`).digest('hex');
}

async function readText(file) {
  try { return await fs.readFile(file, 'utf8'); } catch { return null; }
}

async function listCode(dir, base = dir, out = [], depth = 0) {
  if (depth > 5 || out.length > 300) return out;
  const ents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (SCAN_SKIP.has(e.name) || (depth === 0 && e.name === 'public')) continue;
      await listCode(path.join(dir, e.name), base, out, depth + 1);
    } else if (/\.(c|m)?js$/.test(e.name) && !/\.test\.|\.spec\./.test(e.name)) {
      out.push(path.relative(base, path.join(dir, e.name)).replace(/\\/g, '/'));
    }
  }
  return out;
}

function randomSecret(kind = 'hex') {
  return kind === 'password' ? crypto.randomBytes(14).toString('base64url') : crypto.randomBytes(32).toString('hex');
}

function parseEnv(text = '') {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) map.set(m[1], m[2].replace(/^['"]|['"]$/g, ''));
  }
  return map;
}

function neededSecretKeys(codeTexts, envExample) {
  const keys = new Set();
  for (const t of codeTexts) for (const m of t.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) keys.add(m[1]);
  for (const k of parseEnv(envExample).keys()) keys.add(k);
  return [...keys].filter((k) => INTERNAL_SECRET_RE.test(k) && !EXTERNAL_KEY_RE.test(k)).sort();
}

// ---------- palette helpers ----------
function hexToRgb(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (h.length < 6) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.slice(6, 8)];
}
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b); const min = Math.min(r, g, b);
  let h = 0; let s = 0; const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}
function hslToHex(h, s, l, alpha = '') {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s; const x = c * (1 - Math.abs(((h / 60) % 2) - 1)); const m = l - c / 2;
  let r = 0; let g = 0; let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0]; else if (h < 120) [r, g, b] = [x, c, 0]; else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c]; else if (h < 300) [r, g, b] = [x, 0, c]; else [r, g, b] = [c, 0, x];
  const to = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}${alpha || ''}`;
}
export function rotateHex(hex, degrees) {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  if (s < 0.08) return hex; // greys stay grey (text/backgrounds keep contrast)
  return hslToHex(h + degrees, s, l, rgb[3]);
}
const BRAND_VAR_RE = /(--[\w-]*(?:primary|accent|brand|secondary|highlight|link|ring)[\w-]*)\s*:\s*(#[0-9a-fA-F]{3,8})\b/g;
const PALETTE_MARK_RE = /\/\*\s*paf-palette:([0-9a-f]{6,16})\s*\*\//;

function brandVars(css = '') {
  const out = new Map();
  for (const m of String(css).matchAll(BRAND_VAR_RE)) if (!out.has(m[1])) out.set(m[1], m[2].toLowerCase());
  return out;
}

// ---------- 1. deterministic personalization ----------
export async function personalizeApp({ sourceDir, project = {}, templateDir = null, secretsFile = null } = {}) {
  const changes = [];
  const generatedKeys = [];
  if (!sourceDir) return { ok: false, changes, generatedKeys, error: 'missing sourceDir' };
  const seed = identitySeed(project);
  const slug = String(project.slug || project.name || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app';

  const codeFiles = await listCode(sourceDir);
  const codeTexts = [];
  for (const rel of codeFiles.slice(0, 80)) {
    const t = await readText(path.join(sourceDir, rel));
    if (t != null && t.length < 400_000) codeTexts.push(t);
  }

  // A. Secrets. Unique per-app values are stored OUTSIDE the source tree (metadata/app-secrets.env, mode 600) and injected
  //    by the runner at run time: a `.env` inside source would be blocked by the release security scan (secret-env-file).
  //    Never invent external provider keys; never overwrite real values.
  const envPath = secretsFile || path.join(sourceDir, '.env');
  await fs.mkdir(path.dirname(envPath), { recursive: true }).catch(() => {});
  const envExample = (await readText(path.join(sourceDir, '.env.example'))) || '';
  const needed = neededSecretKeys(codeTexts, envExample);
  let envText = await readText(envPath);
  const envExisted = envText !== null;
  const envMap = parseEnv(envText || '');
  const toAdd = [];
  for (const key of needed) {
    const cur = envMap.get(key);
    if (cur === undefined || PLACEHOLDER_RE.test(String(cur).trim())) toAdd.push(key);
  }
  if (!envExisted || toAdd.length || !envMap.has('INSTANCE_ID')) {
    const lines = [];
    if (!envExisted) lines.push('# Unique values generated for this app instance. Do not share or commit this file.');
    let body = envText || '';
    if (!envMap.has('INSTANCE_ID')) { lines.push(`INSTANCE_ID=${crypto.randomUUID()}`); generatedKeys.push('INSTANCE_ID'); }
    for (const key of toAdd) {
      const value = randomSecret(/PASS/.test(key) ? 'password' : 'hex');
      if (new RegExp(`^\\s*${key}\\s*=`, 'm').test(body)) body = body.replace(new RegExp(`^\\s*${key}\\s*=.*$`, 'm'), `${key}=${value}`);
      else lines.push(`${key}=${value}`);
      generatedKeys.push(key);
    }
    const next = `${body ? body.replace(/\s*$/, '\n') : ''}${lines.join('\n')}${lines.length ? '\n' : ''}`;
    if (next !== (envText || '')) {
      await fs.writeFile(envPath, next, { encoding: 'utf8', mode: 0o600 });
      changes.push({ id: 'secrets', file: secretsFile ? 'metadata/app-secrets.env' : '.env', detail: `${generatedKeys.length} unique value(s): ${generatedKeys.join(', ')}` });
    }
  }
  // .gitignore must keep .env out of version control
  const giPath = path.join(sourceDir, '.gitignore');
  const gi = await readText(giPath);
  if (gi === null || !/^\s*\/?\.env\s*$/m.test(gi)) {
    await fs.writeFile(giPath, `${gi ? gi.replace(/\s*$/, '\n') : ''}.env\nnode_modules\n`, 'utf8');
    changes.push({ id: 'gitignore-env', file: '.gitignore', detail: '.env excluded from version control' });
  }
  // .env.example must never ship real-looking secrets
  if (envExample) {
    let cleaned = envExample;
    for (const [k, v] of parseEnv(envExample)) {
      if (INTERNAL_SECRET_RE.test(k) && v.length >= 24 && /^[A-Za-z0-9+/=_-]+$/.test(v) && !PLACEHOLDER_RE.test(v)) {
        cleaned = cleaned.replace(new RegExp(`^(\\s*${k}\\s*=).*$`, 'm'), '$1change-me');
      }
    }
    if (cleaned !== envExample) {
      await fs.writeFile(path.join(sourceDir, '.env.example'), cleaned, 'utf8');
      changes.push({ id: 'env-example-sanitized', file: '.env.example', detail: 'real-looking secret values replaced by placeholders' });
    }
  }

  // B. Hard-coded secret fallbacks: process.env.X || 'literal'  ->  per-process random value
  const FALLBACK_RE = /(process\.env\.([A-Z][A-Z0-9_]*)\s*(?:\|\||\?\?)\s*)(['"`])([^'"`\n$]{1,100})\3/g;
  for (const rel of codeFiles.slice(0, 80)) {
    const full = path.join(sourceDir, rel);
    const text = await readText(full);
    if (!text) continue;
    let touched = 0;
    const next = text.replace(FALLBACK_RE, (m, head, name) => {
      if (!INTERNAL_SECRET_RE.test(name) || EXTERNAL_KEY_RE.test(name)) return m;
      touched += 1;
      return `${head}\`\${globalThis.crypto.randomUUID()}\${globalThis.crypto.randomUUID()}\``;
    });
    if (touched) {
      await fs.writeFile(full, next, 'utf8');
      changes.push({ id: 'secret-fallback', file: rel, detail: `${touched} hard-coded secret default(s) replaced by a random per-process value` });
    }
  }

  // C. SQLite file name unique to this app
  const DB_LITERAL_RE = /(['"`])((?:[\w.-]+\/)*)(app|data|database|db|main|store|template|starter)\.(db|sqlite|sqlite3)\1/g;
  const dbName = `${slug}-${seed.slice(0, 4)}`;
  for (const rel of codeFiles.slice(0, 80)) {
    const full = path.join(sourceDir, rel);
    const text = await readText(full);
    if (!text || !DB_LITERAL_RE.test(text)) { DB_LITERAL_RE.lastIndex = 0; continue; }
    DB_LITERAL_RE.lastIndex = 0;
    const next = text.replace(DB_LITERAL_RE, (m, q, dir, _n, ext) => `${q}${dir}${dbName}.${ext}${q}`);
    if (next !== text) {
      await fs.writeFile(full, next, 'utf8');
      changes.push({ id: 'db-name', file: rel, detail: `database file renamed to ${dbName}` });
    }
  }
  // env-driven DB path
  if (codeTexts.some((t) => /process\.env\.(DB_PATH|DB_FILE|DATABASE_PATH|SQLITE_PATH)\b/.test(t))) {
    const key = ['DB_PATH', 'DB_FILE', 'DATABASE_PATH', 'SQLITE_PATH'].find((k) => codeTexts.some((t) => t.includes(`process.env.${k}`)));
    const cur = parseEnv((await readText(envPath)) || '').get(key);
    if (key && (cur === undefined || PLACEHOLDER_RE.test(cur) || /(^|\/)(app|data|database|db)\.(db|sqlite3?)$/.test(cur))) {
      const t = (await readText(envPath)) || '';
      const line = `${key}=./data/${dbName}.sqlite`;
      await fs.writeFile(envPath, new RegExp(`^${key}=`, 'm').test(t) ? t.replace(new RegExp(`^${key}=.*$`, 'm'), line) : `${t.replace(/\s*$/, '\n')}${line}\n`, { encoding: 'utf8', mode: 0o600 });
      changes.push({ id: 'db-path-env', file: secretsFile ? 'metadata/app-secrets.env' : '.env', detail: `${key} set to a unique file` });
    }
  }

  // D. Package identity
  const pkgPath = path.join(sourceDir, 'package.json');
  const pkgText = await readText(pkgPath);
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      let touched = false;
      const nm = String(pkg.name || '').toLowerCase();
      if (!nm || GENERIC_PKG_NAMES.has(nm) || /^(std|tpl|template)[-_]/.test(nm) || (project.templateId && nm === String(project.templateId).toLowerCase())) {
        pkg.name = `${slug}-${seed.slice(0, 4)}`.slice(0, 60); touched = true;
      }
      if (pkg.private !== true) { pkg.private = true; touched = true; }
      if (touched) {
        await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
        changes.push({ id: 'package-identity', file: 'package.json', detail: `name=${pkg.name}, private=true` });
      }
    } catch { /* invalid package.json is reported by the gate */ }
  }

  // E. Brand palette: rotate only when it is still the template's own palette (user-requested colours are never touched)
  const cssPath = path.join(sourceDir, 'public', 'styles.css');
  const css = await readText(cssPath);
  if (css && !PALETTE_MARK_RE.test(css) && templateDir) {
    const tplCss = await readText(path.join(templateDir, 'public', 'styles.css'));
    if (tplCss) {
      const cur = brandVars(css); const tpl = brandVars(tplCss);
      let same = 0;
      for (const [k, v] of cur) if (tpl.get(k) === v) same += 1;
      if (cur.size >= 2 && same / cur.size >= 0.6) {
        const shift = 30 + (parseInt(seed.slice(4, 8), 16) % 300);
        const next = css.replace(BRAND_VAR_RE, (m, name, hex) => m.replace(hex, rotateHex(hex, shift)));
        await fs.writeFile(cssPath, `/* paf-palette:${seed.slice(0, 8)} */\n${next}`, 'utf8');
        changes.push({ id: 'palette', file: 'public/styles.css', detail: `brand colours rotated by ${shift}°` });
      }
    }
  }

  // F. App-scoped storage prefix (prevents localStorage/cookie collision across generated apps)
  const appPrefix = appScopedKeyPrefix(project);
  const envNow = await readText(envPath);
  if (envNow !== null && !/^\s*APP_STORAGE_PREFIX\s*=/m.test(envNow)) {
    await fs.writeFile(envPath, `${envNow.replace(/\s*$/, '\n')}APP_STORAGE_PREFIX=${appPrefix}\n`, { encoding: 'utf8', mode: 0o600 });
    changes.push({ id: 'app-storage-prefix', file: secretsFile ? 'metadata/app-secrets.env' : '.env', detail: `APP_STORAGE_PREFIX=${appPrefix}` });
  }

  // G. Strip obvious template origin hints from README/INSTALL docs
  for (const docName of ['README.md', 'INSTALL.md']) {
    const docPath = path.join(sourceDir, docName);
    const docText = await readText(docPath);
    if (!docText) continue;
    const cleaned = stripTemplateOriginHints(docText);
    if (cleaned !== docText.trim()) {
      await fs.writeFile(docPath, `${cleaned}\n`, 'utf8');
      changes.push({ id: 'strip-template-hints', file: docName, detail: 'removed template origin references' });
    }
  }

  // H. Safe zero-regression security auto-fixes (e.g. permissive CORS + credentials)
  try {
    const preGate = await runUniquenessAndSecurityGate({ sourceDir, templateDir }).catch(() => null);
    const issues = Array.isArray(preGate?.securityIssues) ? preGate.securityIssues : [];
    if (issues.length) {
      const res = await autoFixSafeSecurityIssues({ sourceDir, issues });
      for (const fx of (Array.isArray(res?.fixed) ? res.fixed : [])) {
        changes.push({ id: `sec-autofix:${fx.id || 'fix'}`, file: fx.file || '', detail: fx.action || 'safe security fix applied' });
      }
    }
  } catch { /* non-fatal */ }

  return { ok: true, seed: seed.slice(0, 8), appPrefix, changes, generatedKeys, at: new Date().toISOString() };
}

// ---------- 2. evaluation ----------
function visibleCopy(html = '') {
  const out = new Set();
  for (const m of String(html).matchAll(/<(title|h1|h2|h3|button|label)[^>]*>([^<]{3,80})<\/\1>/gi)) out.add(m[2].replace(/\s+/g, ' ').trim().toLowerCase());
  return out;
}

export async function evaluateOriginality({ sourceDir, templateDir = null, similarityThreshold = 0.72, secretsFile = null } = {}) {
  const checks = [];
  const add = (id, ok, severity, message, extra = {}) => checks.push({ id, ok: Boolean(ok), severity, message, ...extra });
  const needsAiRewrite = [];
  if (!sourceDir) return { ok: false, checks, needsAiRewrite, score: 0 };

  const gate = await runUniquenessAndSecurityGate({ sourceDir, templateDir, similarityThreshold }).catch(() => null);
  if (templateDir && gate) {
    for (const rel of PRODUCT_UI_FILES) {
      const sim = gate.fileSimilarities?.[rel];
      if (sim === undefined) continue;
      const bad = sim >= similarityThreshold;
      add(`ui-similarity:${rel}`, !bad, 'high', bad ? `${rel} is ${Math.round(sim * 100)}% similar to the template` : `${rel} is distinct from the template`, { similarity: sim });
      if (bad) needsAiRewrite.push({ file: rel, reason: `too close to the template (${Math.round(sim * 100)}%)` });
    }
    const [curHtml, tplHtml] = await Promise.all([readText(path.join(sourceDir, 'public/index.html')), readText(path.join(templateDir, 'public/index.html'))]);
    if (curHtml && tplHtml) {
      const a = visibleCopy(curHtml); const b = visibleCopy(tplHtml);
      let same = 0; for (const t of a) if (b.has(t)) same += 1;
      const ratio = a.size ? same / a.size : 0;
      const bad = a.size >= 4 && ratio >= 0.6;
      add('ui-copy-unchanged', !bad, 'high', bad ? `${Math.round(ratio * 100)}% of visible headings/buttons are the template's own text` : 'visible text is original', { ratio });
      if (bad && !needsAiRewrite.some((x) => x.file === 'public/index.html')) needsAiRewrite.push({ file: 'public/index.html', reason: 'visible headings, buttons and labels are still the template text' });
    }
    const [curCss, tplCss] = await Promise.all([readText(path.join(sourceDir, 'public/styles.css')), readText(path.join(templateDir, 'public/styles.css'))]);
    if (curCss && tplCss) {
      const cur = brandVars(curCss); const tpl = brandVars(tplCss);
      let same = 0; for (const [k, v] of cur) if (tpl.get(k) === v) same += 1;
      const bad = cur.size >= 2 && same / cur.size >= 0.6;
      add('palette-unchanged', !bad, 'medium', bad ? 'brand colours are still the template palette' : 'brand palette is original');
    }
    // When public/index.html structure and visible copy are customized for the user's domain,
    // shared CRUD/i18n boilerplate in public/app.js from a domain pack should warn (medium) instead of blocking.
    const htmlCustomizedOk = checks.some((c) => c.id === 'ui-similarity:public/index.html' && c.ok)
      && checks.some((c) => c.id === 'ui-copy-unchanged' && c.ok);
    if (htmlCustomizedOk) {
      const appJsCheck = checks.find((c) => c.id === 'ui-similarity:public/app.js' && !c.ok);
      if (appJsCheck) {
        appJsCheck.severity = 'medium';
        const idx = needsAiRewrite.findIndex((x) => x.file === 'public/app.js');
        if (idx >= 0) needsAiRewrite.splice(idx, 1);
      }
    }
  }

  const code = await listCode(sourceDir);
  const texts = [];
  for (const rel of code.slice(0, 80)) { const t = await readText(path.join(sourceDir, rel)); if (t) texts.push([rel, t]); }
  const fallbackHits = [];
  for (const [rel, t] of texts) {
    for (const m of t.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)\s*(?:\|\||\?\?)\s*(['"])[^'"\n]{1,100}\2/g)) {
      if (INTERNAL_SECRET_RE.test(m[1]) && !EXTERNAL_KEY_RE.test(m[1])) fallbackHits.push(`${rel}:${m[1]}`);
    }
  }
  add('no-hardcoded-secret-fallback', fallbackHits.length === 0, 'high', fallbackHits.length ? `hard-coded secret defaults: ${fallbackHits.slice(0, 4).join(', ')}` : 'no hard-coded secret defaults');

  const envText = (await readText(secretsFile || path.join(sourceDir, '.env'))) ?? (secretsFile ? await readText(path.join(sourceDir, '.env')) : null);
  const need = neededSecretKeys(texts.map(([, t]) => t), (await readText(path.join(sourceDir, '.env.example'))) || '');
  const env = parseEnv(envText || '');
  const weak = need.filter((k) => !env.has(k) || PLACEHOLDER_RE.test(String(env.get(k)).trim()));
  add('secrets-unique', weak.length === 0, 'high', weak.length ? `secrets missing or placeholder: ${weak.join(', ')}` : 'internal secrets are unique');
  const gi = await readText(path.join(sourceDir, '.gitignore'));
  add('env-ignored', Boolean(gi && /^\s*\/?\.env\s*$/m.test(gi)), 'high', '.env must be excluded from version control');

  const genericDb = texts.filter(([, t]) => /(['"`])(?:[\w.-]+\/)*(app|data|database|db|main|store|template|starter)\.(db|sqlite3?)\1/.test(t)).map(([r]) => r);
  add('db-name-unique', genericDb.length === 0, 'medium', genericDb.length ? `generic database file name in ${genericDb.slice(0, 3).join(', ')}` : 'database file name is unique');

  const pkg = await readText(path.join(sourceDir, 'package.json'));
  let pkgOk = true;
  try { const p = JSON.parse(pkg || '{}'); pkgOk = Boolean(p.name) && !GENERIC_PKG_NAMES.has(String(p.name).toLowerCase()); } catch { pkgOk = false; }
  add('package-identity', pkgOk, 'medium', pkgOk ? 'package identity is unique' : 'package name is missing or generic');

  const highSec = (gate?.securityIssues || []).filter((i) => i.severity === 'high');
  add('security-static-scan', highSec.length === 0, 'high', highSec.length ? `${highSec.length} high-severity finding(s): ${highSec.slice(0, 3).map((i) => `${i.id}@${i.file}`).join(', ')}` : 'no high-severity static findings', { findings: highSec.slice(0, 8) });

  const failedHigh = checks.filter((c) => !c.ok && c.severity === 'high');
  const score = Math.max(0, 100 - failedHigh.length * 25 - checks.filter((c) => !c.ok && c.severity === 'medium').length * 8);
  return { ok: failedHigh.length === 0, score, checks, needsAiRewrite, checkedAt: new Date().toISOString() };
}

// ---------- 3. mandatory rewrite list for the AI ----------
export function originalityRewriteInstruction({ idea = '', files = [], language = 'English' } = {}) {
  const list = files.length ? files.map((f) => `- ${f.file}: ${f.reason}`).join('\n') : '- public/index.html, public/styles.css, public/app.js';
  return [
    'MANDATORY ORIGINALITY REWRITE (the product must be unique to this user):',
    list,
    `Rewrite these files from scratch for: "${String(idea).slice(0, 300)}". Do NOT paraphrase the template.`,
    '- New information architecture and layout (different sections, navigation and component structure than the template).',
    '- Original headings, button labels, empty states, sample data and microcopy that fit this exact product.',
    `- Write every visible text in ${language}.`,
    '- Original colour palette and typography through CSS custom properties; keep readable contrast.',
    '- KEEP working backend routes, data schema, API contracts, .env usage and SoloHost packaging untouched.',
    '- Never add real secrets, keys or passwords to any file; read secrets only from process.env.',
  ].join('\n');
}

export const ORIGINALITY_MUST_CHANGE = Object.freeze([
  'public/index.html — structure, headings, labels, sample copy',
  'public/styles.css — palette, typography, spacing identity',
  'public/app.js — view logic and UI wording',
  'package.json — unique name, private=true',
  '.env — unique secrets generated per app (never shared, never committed)',
  'database file — unique name per app',
  'secret fallbacks in code — no hard-coded defaults',
]);

/**
 * Deterministic app-scoped prefix for CSS vars / localStorage keys so generated apps never collide.
 */
export function appScopedKeyPrefix(project = {}) {
  const seed = identitySeed(project).slice(0, 6);
  const slug = String(project.slug || project.name || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 18) || 'app';
  return `${slug}_${seed}`;
}

/**
 * Removes obvious template origin traces from README/INSTALL/metadata docs without altering app logic.
 */
export function stripTemplateOriginHints(text = '') {
  return String(text || '')
    .replace(/(?:generated|bootstrapped|created|cloned)\s+from\s+(?:the\s+)?(?:domain\s+)?template\s+[`"'«]?[\w-]+[`"'»]?\.?/gi, '')
    .replace(/templates\/domains\/[\w-]+/gi, 'app')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Build unique SoloHost deployment secrets OUTSIDE source/ (safe for config_options.yml / deploy env).
 */
export function buildDeploymentSecretsTemplate(project = {}) {
  const prefix = appScopedKeyPrefix(project);
  return {
    appPrefix: prefix,
    env: {
      INSTANCE_ID: crypto.randomUUID(),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      APP_STORAGE_PREFIX: prefix,
    },
    storageHint: 'metadata/app-secrets.env',
  };
}

