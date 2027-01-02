/**
 * Zero-token Uniqueness & Security Gate + Fresh Product Rules (Phase 3).
 * Guarantees every generated app—whether bootstrapped from a template or built from scratch—
 * delivers a freshly authored UI/domain layer and avoids common security mistakes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PRODUCT_UI_FILES = Object.freeze([
  'public/index.html',
  'public/styles.css',
  'public/app.js',
]);

async function readIfExists(filePath) {
  try { return await fs.readFile(filePath, 'utf8'); } catch { return null; }
}

function normalizeTokens(text = '') {
  const words = String(text || '')
    .toLowerCase()
    .replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, ' ')
    .replace(/\s+/g, ' ')
    .match(/[a-z0-9_-]{3,}/g) || [];
  return new Set(words);
}

/**
 * Computes token Jaccard similarity between two files (0 = completely distinct, 1 = identical).
 */
export function computeSimilarity(a = '', b = '') {
  const sa = normalizeTokens(a);
  const sb = normalizeTokens(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const tok of sa) if (sb.has(tok)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union > 0 ? Number((inter / union).toFixed(3)) : 0;
}

const SECURITY_PATTERNS = [
  {
    id: 'hardcoded-weak-secret',
    severity: 'high',
    re: /\b(?:JWT_SECRET|SESSION_SECRET|API_SECRET|APP_SECRET|SECRET_KEY|PASSWORD)\s*[:=]\s*['"`](?:secret|changeme|password|123456|admin|dev-secret|your-secret|test-secret)['"`]/i,
    message: 'Hardcoded weak secret/password detected — use process.env with a generated random secret.',
  },
  {
    id: 'dynamic-code-exec',
    severity: 'high',
    re: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    message: 'Unsafe dynamic code execution (eval / new Function) detected.',
  },
  {
    id: 'sql-string-interpolation',
    severity: 'high',
    re: /\b(?:SELECT\s+[\w*,\s.`"]{1,80}?\s+FROM|INSERT\s+INTO|UPDATE\s+[\w.`"]+\s+SET|DELETE\s+FROM)\b[\s\S]{0,80}(?:\$\{\s*[^}]+\s*\}|['"]\s*\+\s*(?:req\.|body\.|params\.|query\.))/i,
    message: 'Possible SQL injection via string interpolation/concatenation — use parameterized queries.',
  },
  {
    id: 'permissive-cors-credentials',
    severity: 'high',
    re: /origin\s*:\s*['"`]\*['"`][\s\S]{0,120}credentials\s*:\s*true|credentials\s*:\s*true[\s\S]{0,120}origin\s*:\s*['"`]\*['"`]/i,
    message: 'CORS allows wildcard origin "*" together with credentials: true.',
  },
  {
    id: 'raw-innerhtml-user-data',
    severity: 'medium',
    re: /\.innerHTML\s*=\s*`[^`]*\$\{(?!\s*(?:esc|escapeHtml|sanitize))[^}]+\}/i,
    message: 'Dynamic template literal assigned to innerHTML without obvious HTML escaping.',
  },
];

async function listScanFiles(dir, maxFiles = 40) {
  const out = [];
  async function walk(cur, rel = '') {
    if (out.length >= maxFiles) return;
    let ents = [];
    try { ents = await fs.readdir(cur, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= maxFiles) return;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'vendor' || e.name === 'dist') continue;
      const full = path.join(cur, e.name);
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(full, child);
      else if (/\.(?:js|mjs|cjs|html|css|json)$/i.test(e.name) && e.name !== 'package-lock.json') {
        out.push({ rel: child, full });
      }
    }
  }
  await walk(dir);
  return out;
}

/**
 * Runs zero-token uniqueness (vs template) and static security checks on a generated app.
 */
export async function runUniquenessAndSecurityGate({ sourceDir, templateDir = null, similarityThreshold = 0.72 } = {}) {
  const duplicateUiFiles = [];
  const fileSimilarities = {};
  const securityIssues = [];

  if (!sourceDir) {
    return { ok: false, unique: false, secure: false, uniquenessScore: 0, duplicateUiFiles, fileSimilarities, securityIssues, summary: 'missing sourceDir' };
  }

  // 1. Uniqueness check against source template when templateDir is supplied
  if (templateDir) {
    for (const rel of PRODUCT_UI_FILES) {
      const genText = await readIfExists(path.join(sourceDir, rel));
      const tplText = await readIfExists(path.join(templateDir, rel));
      if (!genText || !tplText) continue;
      const sim = computeSimilarity(genText, tplText);
      fileSimilarities[rel] = sim;
      if (sim >= similarityThreshold) duplicateUiFiles.push({ file: rel, similarity: sim });
    }
  }

  const simValues = Object.values(fileSimilarities);
  const avgSim = simValues.length ? simValues.reduce((a, b) => a + b, 0) / simValues.length : 0;
  const uniquenessScore = Math.max(0, Math.min(100, Math.round((1 - avgSim) * 100)));

  // 2. Wildcard dependency check in package.json
  const pkgText = await readIfExists(path.join(sourceDir, 'package.json'));
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      for (const field of ['dependencies', 'devDependencies']) {
        for (const [dep, ver] of Object.entries(pkg[field] || {})) {
          const v = String(ver || '').trim();
          if (v === '*' || v === 'latest' || v === 'x' || v === 'next' || !v) {
            securityIssues.push({ id: 'unpinned-dependency', severity: 'medium', file: 'package.json', message: `Unpinned dependency "${dep}": "${v}".` });
          }
        }
      }
    } catch {
      securityIssues.push({ id: 'invalid-package-json', severity: 'medium', file: 'package.json', message: 'package.json is not valid JSON.' });
    }
  }

  // 3. Static security pattern scan across app files
  const scanFiles = await listScanFiles(sourceDir);
  for (const f of scanFiles) {
    const content = await readIfExists(f.full);
    if (!content) continue;
    for (const rule of SECURITY_PATTERNS) {
      if (rule.re.test(content)) {
        securityIssues.push({ id: rule.id, severity: rule.severity, file: f.rel, message: rule.message });
      }
    }
  }

  const highCount = securityIssues.filter((x) => x.severity === 'high').length;
  const unique = duplicateUiFiles.length === 0;
  const secure = highCount === 0;
  const parts = [];
  if (templateDir) parts.push(`Uniqueness ${uniquenessScore}/100${duplicateUiFiles.length ? ` (${duplicateUiFiles.length} file too close to template)` : ''}`);
  parts.push(`Security: ${highCount} high, ${securityIssues.length - highCount} medium`);
  return {
    ok: unique && secure,
    unique,
    secure,
    uniquenessScore,
    duplicateUiFiles,
    fileSimilarities,
    securityIssues,
    summary: parts.join(' · '),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Generates unique cryptographic app secrets in .env (only if .env does not already exist)
 * whenever server code references SESSION_SECRET / JWT_SECRET / APP_SECRET.
 */
export async function ensureUniqueAppEnv(sourceDir) {
  if (!sourceDir) return { created: false, keys: [] };
  const envPath = path.join(sourceDir, '.env');
  const already = await readIfExists(envPath);
  if (already !== null) return { created: false, keys: [], reason: 'env_exists' };

  const serverText = (await readIfExists(path.join(sourceDir, 'server.js')))
    || (await readIfExists(path.join(sourceDir, 'src/server.js')))
    || '';
  const exampleText = (await readIfExists(path.join(sourceDir, '.env.example'))) || '';
  const combined = `${serverText}\n${exampleText}`;
  const needed = [];
  for (const key of ['SESSION_SECRET', 'JWT_SECRET', 'APP_SECRET']) {
    if (new RegExp(`\\b${key}\\b`).test(combined)) needed.push(key);
  }
  if (!needed.length) return { created: false, keys: [] };

  const lines = ['# Auto-generated unique secrets for this app instance'];
  for (const key of needed) lines.push(`${key}=${crypto.randomBytes(32).toString('hex')}`);
  await fs.writeFile(envPath, `${lines.join('\n')}\n`, 'utf8');
  return { created: true, keys: needed };
}

/**
 * High-signal rules injected during generation/customization so every app has a
 * freshly authored product layer & strong security posture even when using a template skeleton.
 */
export function mandatoryFreshProductRulesBlock({ idea = '', templateId = null, language = 'English' } = {}) {
  const cleanIdea = String(idea || '').trim().slice(0, 320);
  return [
    'MANDATORY ORIGINALITY & SECURITY RULES:',
    `- Author a 100% FRESH, domain-specific UI in public/index.html, public/styles.css, and public/app.js tailored specifically to: "${cleanIdea}".${templateId ? ` Do NOT copy template "${templateId}" layout, colors, CSS classes, or placeholder copy.` : ''}`,
    `- Write all visible UI text, sample data, labels, empty states, and errors naturally in ${language}.`,
    '- Use a cohesive, original color palette and clean responsive typography with CSS custom properties (:root).',
    '- Security baseline: pin exact/caret dependency versions (never "*"), never hardcode secrets/passwords (use process.env), use parameterized SQL queries only, never use eval/new Function, escape user data before injecting into HTML (prefer textContent), and never combine CORS "*" with credentials: true.',
  ].join('\n');
}

/**
 * Deterministically fixes strictly safe high-severity findings (currently wildcard CORS with
 * credentials: true -> credentials: false) without altering app logic or weakening checks.
 */
export async function autoFixSafeSecurityIssues({ sourceDir, issues = [] } = {}) {
  const fixed = [];
  if (!sourceDir) return { fixed };
  for (const issue of (Array.isArray(issues) ? issues : [])) {
    if (issue?.id !== 'permissive-cors-credentials' || !issue?.file) continue;
    const full = path.join(sourceDir, issue.file);
    const content = await readIfExists(full);
    if (!content) continue;
    const next = content.replace(/(origin\s*:\s*['"`]\*['"`][\s\S]{0,120})credentials\s*:\s*true/gi, '$1credentials: false')
      .replace(/(credentials\s*:\s*)true([\s\S]{0,120}origin\s*:\s*['"`]\*['"`])/gi, '$1false$2');
    if (next !== content) {
      await fs.writeFile(full, next, 'utf8');
      fixed.push({ id: issue.id, file: issue.file, action: 'set credentials: false on wildcard CORS origin' });
    }
  }
  return { fixed };
}

