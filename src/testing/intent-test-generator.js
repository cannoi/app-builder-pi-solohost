/**
 * Intent-Driven Minimal Verification Helper.
 *
 * Reused directly by Coordinator (`planner.js`, `evaluator.js`), `verify-mode.js`,
 * `qa/orchestrator.js`, and `jobs/pipeline.js` (no duplicate agent or pipeline):
 *  - deriveIntentBehaviorContract(): Coordinator pre-acceptance contract capturing
 *    exact requested behavior, functional test focus, and verification strategy.
 *  - isDataContentOrSimpleEditIntent(): distinguish simple content/data/UI tweaks
 *    from schema/auth/CRUD/publish changes so unrelated heavy suites are skipped.
 *  - runMinimalSyntaxAndImportCheck(): hash-cached deterministic acorn syntax +
 *    local relative import resolution check (0 AI calls, ms runtime).
 *  - classifyVerificationFailure(): strictly separate IN_SCOPE vs PRE_EXISTING
 *    vs ENVIRONMENT vs OUT_OF_SCOPE failures.
 *  - validateGeneratedFunctionalTest(): anti-fake-PASS / anti-weakening guard
 *    for AI-generated node:test scripts.
 *  - generateAndRunIntentTest(): hash-cached, flow-grounded single-call AI test
 *    generator executed in an isolated OS temp dir (never mutates user repo/tests).
 */
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const MAX_CACHE_ENTRIES = 64;
const DEFAULT_INTENT_TEST_CACHE = new Map();
const DEFAULT_SYNTAX_CACHE = new Map();

const EXPLICIT_HEAVY_INTENT_RE = /(?<![\p{L}\p{N}_])(crud|post\s+api|create\s+endpoint|new\s+endpoint|schema|migration|migrate|alter\s+table|auth|login|logout|register|signup|password|jwt|oauth|session|permission|rbac|payment|stripe|checkout|billing|security|vulnerability|xss|sql\s*injection|csrf|dockerfile|docker-compose|deploy|publish|release|full\s+audit|full\s+regression|e2e|end-to-end|restart\s+persistence|kiểm\s+tra\s+toàn\s+bộ|bảo\s+mật|đăng\s+nhập|xác\s+thực|thanh\s+toán|phân\s+quyền|tạo\s+bảng|di\s+trú|triển\s+khai|xuất\s+bản|biểu\s+mẫu\s+thêm|chức\s+năng\s+tạo|thêm\s+sửa\s+xóa|lưu\s+trữ\s+mới)(?![\p{L}\p{N}_])/iu;

const SIMPLE_DATA_OR_UI_INTENT_RE = /(?<![\p{L}\p{N}_])(thêm\s+(?:các\s+)?(?:kênh|món|bài|sản\s+phẩm|mục|thẻ|từ|nhạc|phim|tin|dữ\s+liệu|nội\s+dung|danh\s+sách|ngôn\s+ngữ|ví\s+dụ|mẫu)|add\s+(?:more\s+)?(?:channels?|items?|products?|songs?|movies?|cards?|entries|rows?|data|content|list|seed|samples?|translations?|presets?|stations?)|bổ\s+sung\s+(?:kênh|món|dữ\s+liệu|nội\s+dung|danh\s+sách)|cập\s+nhật\s+(?:kênh|danh\s+sách|văn\s+bản|chữ|nhãn|tiêu\s+đề|màu|giao\s+diện|copy|label|text)|đổi\s+(?:màu|chữ|tiêu\s+đề|nhãn|font|tên|giao\s+diện|theme)|sửa\s+(?:lỗi\s+chính\s+tả|typo|chữ|nhãn|màu|căn\s+lề|css|layout)|update\s+(?:text|copy|label|title|color|theme|style|css|list|seed|channels?)|change\s+(?:color|theme|font|label|title|text)|fix\s+(?:typo|label|color|css|spacing|alignment)|seed|typo|copy|reword|rename\s+label)(?![\p{L}\p{N}_])/iu;

const TOGGLE_ROUTE_NAME_RE = /^(?:favorites?|favourites?|bookmarks?|likes?|votes?|upvotes?|downvotes?|reactions?|follows?|wishlist|toggle|views?|history|recent)$/i;

const ENV_ERROR_RE = /(?:browserType\.launch|executable doesn't exist|chromium.*(?:not found|missing)|playwright.*(?:not installed|unavailable)|GEMINI_API_KEY|HTTP\s*401|HTTP\s*429|quota\s+exceeded|rate\s+limit|ERR_CERT_|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ENOSPC|ECONNRESET|ETIMEDOUT|timeout\s+waiting\s+for\s+provider|AI_UNAVAILABLE|PROVIDER_BLOCKED)/i;

/**
 * True when the user's goal is a focused data/seed/channel-list/copy/style tweak
 * that does NOT ask for new CRUD/schema/auth/payment/security/publish work.
 */
export function isDataContentOrSimpleEditIntent(goal = '', acceptancePlan = null) {
  const g = String(goal || '').trim();
  if (!g) return false;
  if (acceptancePlan?.scopeMode === 'theme_only') return true;
  if (EXPLICIT_HEAVY_INTENT_RE.test(g)) return false;
  if (SIMPLE_DATA_OR_UI_INTENT_RE.test(g)) return true;
  return false;
}

/**
 * Goal 1 — Coordinator's structured Intent & Behavior Contract built BEFORE acceptance criteria.
 * Captures the requested behavior, primary functional test focus, and default checks to skip when unrelated.
 */
export function deriveIntentBehaviorContract({
  goal = '',
  displayGoal = '',
  targets = [],
  changeSpec = null,
  acceptancePlan = null,
  kind = 'code',
} = {}) {
  const requested = String(displayGoal || goal || '').trim();
  const isVerify = String(kind || '').toLowerCase() === 'verify';
  const minimal = !isVerify && isDataContentOrSimpleEditIntent(`${requested} ${goal}`, acceptancePlan);
  const targetPaths = (Array.isArray(targets) ? targets : [])
    .map((t) => String(typeof t === 'string' ? t : (t?.path || '')).replace(/\\/g, '/').trim())
    .filter(Boolean);

  let functionalTestFocus = 'Verify requested behavior works end-to-end against live code/routes/UI.';
  const gLower = `${requested} ${goal}`.toLowerCase();
  if (/(?:kênh|channels?|tv|stations?|streams?)/i.test(gLower)) {
    functionalTestFocus = 'Verify requested TV channels are returned by the channels endpoint/data source and usable without testing unrelated routes like /api/favorites.';
  } else if (/(?:màu|color|theme|dark|light|font|css|style|layout|giao diện)/i.test(gLower) && !/(?:api|database|crud|sql)/i.test(gLower)) {
    functionalTestFocus = 'Verify requested UI styling/theme behavior renders cleanly with zero client runtime errors.';
  } else if (/(?:seed|danh sách|items?|menu|món|thẻ|flashcard|sản phẩm|products?)/i.test(gLower) && minimal) {
    functionalTestFocus = 'Verify newly added items/entries are served and rendered accurately without unrelated mutations.';
  } else if (changeSpec?.subject) {
    functionalTestFocus = `Verify ${String(changeSpec.subject).slice(0, 120)} works end-to-end via real runtime/API/module assertions.`;
  }

  return {
    requestedBehavior: requested.slice(0, 400),
    verificationStrategy: minimal ? 'minimal_intent' : 'full_verify',
    primaryAcceptanceCriterion: 'ai_intent_functional_test',
    targetPaths: [...new Set(targetPaths)].slice(0, 16),
    functionalTestFocus,
    skipByDefault: minimal
      ? ['full_test_suite', 'api_roundtrip', 'security_scan', 'migration', 'full_app_e2e']
      : [],
  };
}

function isJsFile(relPath) {
  return /\.(?:js|mjs|cjs)$/i.test(String(relPath || ''));
}

function normalizeRel(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

async function resolveRelativeImport(fromAbs, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return { ok: true, skipped: true };
  const cleanSpec = specifier.split(/[?#]/)[0];
  const base = path.resolve(path.dirname(fromAbs), cleanSpec);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.json`,
    path.join(base, 'index.js'),
    path.join(base, 'index.mjs'),
    path.join(base, 'index.cjs'),
  ];
  for (const c of candidates) {
    try {
      const stat = await fs.stat(c);
      if (stat.isFile()) return { ok: true, resolved: c };
    } catch { /* try next */ }
  }
  return { ok: false, specifier, expectedBase: base };
}

function parseJsWithFallback(text, relPath) {
  const lower = relPath.toLowerCase();
  const primary = lower.endsWith('.cjs') ? 'script' : 'module';
  try {
    return {
      ast: acorn.parse(text, { ecmaVersion: 'latest', sourceType: primary, allowHashBang: true }),
      sourceType: primary,
    };
  } catch (primaryErr) {
    if (lower.endsWith('.js')) {
      try {
        return {
          ast: acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }),
          sourceType: 'script',
        };
      } catch {
        throw primaryErr;
      }
    }
    throw primaryErr;
  }
}

function hashPairs(pairs) {
  const h = crypto.createHash('sha256');
  for (const [k, v] of pairs) {
    h.update(String(k));
    h.update('\0');
    h.update(String(v));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 24);
}

/**
 * Deterministic minimal check: acorn syntax parse + local relative import resolution
 * restricted to changed JS files (0 AI calls, milliseconds runtime, hash-cached).
 */
export async function runMinimalSyntaxAndImportCheck(sourceDir, changedFiles = [], { cache = DEFAULT_SYNTAX_CACHE } = {}) {
  const started = Date.now();
  const files = [...new Set((Array.isArray(changedFiles) ? changedFiles : []).map(normalizeRel).filter(Boolean))];
  const jsFiles = files.filter(isJsFile);
  const fileTexts = [];
  for (const rel of jsFiles) {
    try {
      const text = await fs.readFile(path.join(sourceDir, rel), 'utf8');
      fileTexts.push([rel, text]);
    } catch { /* deleted or missing file on disk */ }
  }

  const cacheKey = hashPairs([['dir', sourceDir], ...fileTexts]);
  if (cache && typeof cache.get === 'function' && cache.has(cacheKey)) {
    const cached = cache.get(cacheKey);
    return { ...cached, reused: true, elapsedMs: Date.now() - started };
  }

  const checkedFiles = [];
  const failures = [];

  for (const [rel, text] of fileTexts) {
    const abs = path.join(sourceDir, rel);
    checkedFiles.push(rel);
    let ast;
    try {
      ({ ast } = parseJsWithFallback(text, rel));
    } catch (err) {
      failures.push({
        kind: 'syntax',
        file: rel,
        line: err?.loc?.line ?? null,
        column: err?.loc?.column ?? null,
        message: `Syntax error in ${rel}: ${err?.message || String(err)}`,
      });
      continue;
    }

    const specifiers = new Set();
    try {
      walk.simple(ast, {
        ImportDeclaration(node) {
          if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
            specifiers.add(node.source.value);
          }
        },
        ExportNamedDeclaration(node) {
          if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
            specifiers.add(node.source.value);
          }
        },
        ExportAllDeclaration(node) {
          if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
            specifiers.add(node.source.value);
          }
        },
        ImportExpression(node) {
          if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
            specifiers.add(node.source.value);
          }
        },
        CallExpression(node) {
          if (
            node.callee?.type === 'Identifier'
            && node.callee.name === 'require'
            && node.arguments?.length === 1
            && node.arguments[0]?.type === 'Literal'
            && typeof node.arguments[0].value === 'string'
          ) {
            specifiers.add(node.arguments[0].value);
          }
        },
      });
    } catch { /* non-fatal AST walk issue */ }

    for (const spec of specifiers) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const res = await resolveRelativeImport(abs, spec);
      if (!res.ok) {
        failures.push({
          kind: 'missing_import',
          file: rel,
          specifier: spec,
          message: `Unresolved relative import "${spec}" in ${rel}`,
        });
      }
    }
  }

  const out = {
    ok: failures.length === 0,
    checkedFiles,
    failures,
    reused: false,
    elapsedMs: Date.now() - started,
    summary: failures.length === 0
      ? (checkedFiles.length ? `Syntax & local imports OK (${checkedFiles.length} file(s)).` : 'No changed JS files to syntax-check.')
      : failures.map((f) => f.message).join(' | ').slice(0, 400),
  };
  if (out.ok) setBoundedCache(cache, cacheKey, out);
  return out;
}

function goalMentionsConcept(goal, concept) {
  const g = String(goal || '').toLowerCase();
  const c = String(concept || '').toLowerCase();
  if (/favorites?|favourites?/.test(c)) return /(?:favorite|favourite|yêu\s+thích|lưu\s+kênh|thích)/i.test(g);
  if (/bookmarks?/.test(c)) return /(?:bookmark|đánh\s+dấu)/i.test(g);
  if (/likes?|votes?|reactions?/.test(c)) return /(?:like|vote|reaction|bình\s+chọn|thả\s+tim)/i.test(g);
  if (/follows?|wishlist/.test(c)) return /(?:follow|theo\s+dõi|wishlist)/i.test(g);
  if (/auth|login/.test(c)) return /(?:auth|login|đăng\s+nhập|mật\s+khẩu|tài\s+khoản)/i.test(g);
  return g.includes(c.replace(/s$/, ''));
}

/**
 * Strictly classify a verification failure so unrelated/baseline/environment issues
 * never cause a good patch to be rejected or rolled back.
 */
export function classifyVerificationFailure({
  error = '',
  code = '',
  route = '',
  status = '',
  goal = '',
  changedFiles = [],
  preExistingErrors = [],
} = {}) {
  const msg = String(error || '');
  const errCode = String(code || '').toUpperCase();
  const errStatus = String(status || '').toUpperCase();
  const combined = `${errCode} ${errStatus} ${route} ${msg}`.trim();

  if (errStatus === 'SKIPPED_OUT_OF_SCOPE') {
    return { classification: 'OUT_OF_SCOPE', reason: 'Check explicitly skipped as out-of-scope for user goal.' };
  }

  // 1. Environment / tooling / third-party network failures
  if (ENV_ERROR_RE.test(combined)) {
    return { classification: 'ENVIRONMENT', reason: `Environment/provider/third-party issue: ${msg.slice(0, 140)}` };
  }

  // 2. Pre-existing baseline failures
  if (Array.isArray(preExistingErrors) && preExistingErrors.length > 0) {
    const normMsg = msg.toLowerCase().replace(/\s+/g, ' ').trim();
    const normRoute = String(route || '').toLowerCase().trim();
    for (const prev of preExistingErrors) {
      const prevStr = String(typeof prev === 'string' ? prev : (prev?.message || prev?.detail || '')).toLowerCase().replace(/\s+/g, ' ').trim();
      const prevCode = String(prev?.code || '').toUpperCase();
      const prevRoute = String(prev?.route || '').toLowerCase().trim();
      if (normRoute && prevRoute && normRoute === prevRoute && (!errCode || !prevCode || errCode === prevCode)) {
        return { classification: 'PRE_EXISTING', reason: `Matches baseline failure on ${normRoute}.` };
      }
      if (normMsg && prevStr && (normMsg === prevStr || (normMsg.length > 20 && prevStr.includes(normMsg.slice(0, 60))))) {
        return { classification: 'PRE_EXISTING', reason: 'Matches recorded pre-existing baseline error.' };
      }
    }
  }

  // 3. Out-of-scope route check (e.g. POST /api/favorites during "Thêm các kênh truyền hình việt nam")
  const inferredRoute = route || (msg.match(/\/api\/([A-Za-z0-9_-]+)/)?.[0] || '');
  const routeName = inferredRoute.match(/^\/api\/([A-Za-z0-9_-]+)/)?.[1] || '';
  if (errCode === 'API_ROUNDTRIP_FAILED' && routeName && TOGGLE_ROUTE_NAME_RE.test(routeName) && !goalMentionsConcept(goal, routeName)) {
    return {
      classification: 'OUT_OF_SCOPE',
      reason: `Unrelated toggle/action endpoint /api/${routeName} failed synthetic POST round-trip during unrelated goal.`,
    };
  }

  if (
    isDataContentOrSimpleEditIntent(goal)
    && /(?:SECURITY_CRITICAL|MIGRATION_|RESTART_PERSISTENCE|BACKEND_CONTRACT_VIOLATION)/i.test(errCode)
    && !(Array.isArray(changedFiles) && changedFiles.some((f) => /(?:auth|security|package\.json|Dockerfile|migration)/i.test(String(f))))
  ) {
    return {
      classification: 'OUT_OF_SCOPE',
      reason: `Heavy check (${errCode}) is outside scope of simple data/content/UI edit.`,
    };
  }

  if (
    /STATIC_FAILED/i.test(errCode)
    && !(Array.isArray(changedFiles) && changedFiles.some((f) => /(?:^|\/)(?:Dockerfile|docker-compose.*\.ya?ml|config_options\.ya?ml|README\.md|\.env\.example|package\.json)$/i.test(String(f))))
    && /(?:README\.md\s+(?:present|exists)|Dockerfile\s+(?:present|exists)|Container exposes port 8080|Environment configuration template present|Production dependencies installed)/i.test(msg)
    && !/(?:syntax|import|require|module not found|package\.json)/i.test(msg)
  ) {
    return {
      classification: 'OUT_OF_SCOPE',
      reason: `Boilerplate packaging static check (${errCode}) is outside scope of non-packaging edit.`,
    };
  }

  if (
    /PREVIEW_FAILED/i.test(errCode)
    && /no clickable buttons, inputs, or canvas controls rendered/i.test(msg)
    && Array.isArray(changedFiles) && changedFiles.length > 0
    && changedFiles.every((f) => !/\.(?:html?|css|jsx|tsx)$/i.test(String(f)) && !/(?:^|\/)public\//i.test(String(f)))
  ) {
    return {
      classification: 'OUT_OF_SCOPE',
      reason: 'Interactive UI control check is outside scope of a backend-only edit.',
    };
  }

  return {
    classification: 'IN_SCOPE',
    reason: 'Failure directly affects syntax, imports, or requested behavior.',
  };
}

function stripCodeFences(raw = '') {
  const s = String(raw || '').trim();
  const m = s.match(/^```(?:js|mjs|javascript|node)?\s*\n([\s\S]*?)\n```$/i);
  if (m) return m[1].trim();
  const inner = s.match(/```(?:js|mjs|javascript|node)?\s*\n([\s\S]*?)\n```/i);
  return inner ? inner[1].trim() : s;
}

/**
 * Anti-fake-PASS & anti-weakening validator for AI-generated functional tests.
 * Ensures the script genuinely exercises behavior (HTTP/module/function) and
 * makes non-trivial assertions — never accepts `assert.ok(true)` or existence-only stubs.
 */
export function validateGeneratedFunctionalTest(rawCode = '') {
  const code = stripCodeFences(rawCode);
  const reasons = [];

  if (!code || code.length < 40) {
    return { ok: false, code, reasons: ['Generated test is empty or too short.'] };
  }
  if (/verified\/path|path\/to\/|<your[-_]|TODO_TEST/i.test(code)) {
    reasons.push('Generated test contains placeholder path or TODO.');
  }
  if (/(?:rmSync|rmdirSync|unlinkSync|unlink)\s*\([^)]*(?:tests\/|src\/|data\/|projects\/)/i.test(code)) {
    reasons.push('Generated test attempts destructive filesystem operation on project directories.');
  }
  if (/process\.exit\(\s*0\s*\)/.test(code)) {
    reasons.push('Generated test bypasses test runner via process.exit(0).');
  }
  if (!/\b(?:test|it)\s*\(/.test(code)) {
    reasons.push('Generated test must declare at least one node:test test()/it() case.');
  }
  if (!/\b(?:assert\.[A-Za-z_]+|expect\s*\()/.test(code)) {
    reasons.push('Generated test contains no real assertion (assert.*).');
  }

  const hasBehavioralProbe = /\b(?:fetch\s*\(|http\.request\s*\(|https\.request\s*\(|http\.get\s*\(|spawn\s*\()/i.test(code)
    || /\bawait\s+import\s*\(/.test(code);
  if (!hasBehavioralProbe) {
    reasons.push('Generated test lacks a real behavioral probe (fetch/http.request/spawn/module call).');
  }

  const assertCalls = code.match(/\bassert\.[A-Za-z_]+\s*\([^;\n)]*\)/g) || [];
  const trivialRe = /^assert\.(?:ok\s*\(\s*true\s*\)|strictEqual\s*\(\s*(\w+|\d+)\s*,\s*\1\s*\)|equal\s*\(\s*(\w+|\d+|true|false)\s*,\s*\2\s*\)|doesNotThrow\s*\(\s*\(\)\s*=>\s*\{\s*\}\s*\))$/i;
  if (assertCalls.length > 0 && assertCalls.every((c) => trivialRe.test(c.trim()))) {
    reasons.push('Generated test only contains trivial/tautological assertions (e.g. assert.ok(true)).');
  }

  const onlyExists = /\bexistsSync\b|\bfs\.access\b/.test(code) && !/\b(?:fetch|http\.request|http\.get|https\.request)\s*\(/.test(code);
  if (onlyExists && !/\bawait\s+import\s*\(/.test(code)) {
    reasons.push('Generated test only checks file existence without exercising runtime behavior.');
  }

  try {
    acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  } catch (err) {
    reasons.push(`Generated test has invalid JavaScript syntax: ${err?.message || String(err)}`);
  }

  return { ok: reasons.length === 0, code, reasons };
}

function setBoundedCache(cache, key, value) {
  if (!cache || typeof cache.set !== 'function') return;
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

async function readChangedExcerpts(sourceDir, changedFiles = []) {
  const entries = [];
  const candidates = (Array.isArray(changedFiles) ? changedFiles : []).slice(0, 5);
  for (const rawRel of candidates) {
    const rel = normalizeRel(rawRel);
    if (!rel) continue;
    try {
      const content = await fs.readFile(path.join(sourceDir, rel), 'utf8');
      entries.push([rel, content]);
    } catch { /* skip missing */ }
  }
  return entries;
}

function summarizeExecutionFlow(fileContents = []) {
  const routes = new Set();
  const exportsList = new Set();
  const entrypoints = [];
  for (const [rel, content] of fileContents) {
    if (/(?:^|\/)(?:server|app|index)\.(?:js|mjs|cjs)$/i.test(rel)) entrypoints.push(rel);
    for (const m of content.matchAll(/(?:app\.(get|post|put|delete|patch)\(\s*|['"`])(\/api\/[A-Za-z0-9_/:.-]+)['"`]/gi)) {
      const meth = m[1] ? m[1].toUpperCase() : 'ROUTE';
      routes.add(`${meth} ${m[2]}`);
    }
    for (const m of content.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|export\s+const\s+([A-Za-z_$][\w$]*)/g)) {
      const sym = m[1] || m[2];
      if (sym) exportsList.add(`${rel}:${sym}`);
    }
  }
  const parts = [];
  if (entrypoints.length) parts.push(`Entrypoints: ${entrypoints.join(', ')}`);
  if (routes.size) parts.push(`Routes: ${[...routes].slice(0, 12).join(', ')}`);
  if (exportsList.size) parts.push(`Exports: ${[...exportsList].slice(0, 10).join(', ')}`);
  return parts.join('\n');
}

function runTempNodeTest(testFile, { cwd, timeoutMs = 15000, signal = null, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', testFile], {
      cwd,
      env: { ...env, APP_SOURCE_DIR: cwd, NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* gone */ }
    }, Math.max(1000, Number(timeoutMs) || 15000));
    const onAbort = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.stdout.on('data', (c) => { stdout = (stdout + c).slice(-4000); });
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ ok: false, exitCode: null, timedOut, stdout, stderr: String(err?.message || err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ ok: !timedOut && code === 0, exitCode: code, timedOut, stdout, stderr });
    });
  });
}

function checkCssBraceBalance(text, rel) {
  let depth = 0;
  let inStr = null;
  let inComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inComment) {
      if (ch === '*' && next === '/') { inComment = false; i += 1; }
      continue;
    }
    if (inStr) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && next === '*') { inComment = true; i += 1; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return { kind: 'css_brace', file: rel, message: `Unmatched closing "}" in ${rel}` };
    }
  }
  if (depth !== 0) return { kind: 'css_brace', file: rel, message: `Unbalanced CSS braces (${depth} unclosed) in ${rel}` };
  return null;
}

/**
 * Zero-AI deterministic intent check (Node.js):
 *  - JS syntax & relative imports
 *  - HTML structure, local script/link asset existence, and language switcher presence (if requested)
 *  - i18n JSON locale validity & missing key coverage
 *  - CSS brace balance
 * Runs in milliseconds with 0 AI calls so simple UI/copy/i18n/data edits don't waste LLM tokens.
 */
export async function runDeterministicIntentCheck({
  sourceDir,
  goal = '',
  changedFiles = [],
  acceptanceCriteria = [],
} = {}) {
  const started = Date.now();
  const files = [...new Set((Array.isArray(changedFiles) ? changedFiles : []).map(normalizeRel).filter(Boolean))];
  const failures = [];
  const checksRun = [];
  const gLower = String(goal || '').toLowerCase();

  // 1. Minimal JS syntax + relative import check
  const syntax = await runMinimalSyntaxAndImportCheck(sourceDir, files);
  checksRun.push('js_syntax_imports');
  if (!syntax.ok) failures.push(...syntax.failures);

  // 2. HTML, CSS, and JSON/i18n checks on changed files
  const htmlFiles = files.filter((f) => /\.html?$/i.test(f));
  const cssFiles = files.filter((f) => /\.css$/i.test(f));
  const jsonFiles = files.filter((f) => /\.json$/i.test(f));
  const localeMap = new Map();
  let foundLangSwitcher = false;
  let langOptionCount = 0;

  for (const rel of htmlFiles) {
    checksRun.push(`html:${rel}`);
    const html = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null);
    if (html == null) continue;
    // Check local script/stylesheet references exist
    for (const m of html.matchAll(/<(?:script[^>]+src|link[^>]+href)=["']([^"'#?]+)["']/gi)) {
      const ref = m[1].trim();
      if (!ref || /^(?:https?:|data:|\/\/|mailto:|tel:)/i.test(ref)) continue;
      const baseDir = path.dirname(path.join(sourceDir, rel));
      const candidateA = path.resolve(baseDir, ref.replace(/^\//, ''));
      const candidateB = path.resolve(sourceDir, ref.replace(/^\//, ''));
      const candidateC = path.resolve(sourceDir, 'public', ref.replace(/^\//, ''));
      let exists = false;
      for (const c of [candidateA, candidateB, candidateC]) {
        try {
          if ((await fs.stat(c)).isFile()) { exists = true; break; }
        } catch { /* try next */ }
      }
      if (!exists) {
        failures.push({ kind: 'missing_asset', file: rel, ref, message: `Missing local asset "${ref}" referenced in ${rel}` });
      }
    }
    // Check language switcher control if present
    const selectMatch = html.match(/<select[^>]+(?:id|name|class|aria-label)=["'][^"']*(?:lang|locale)[^"']*["'][^>]*>([\s\S]*?)<\/select>/i);
    if (selectMatch) {
      foundLangSwitcher = true;
      const opts = (selectMatch[1].match(/<option\b/gi) || []).length;
      langOptionCount = Math.max(langOptionCount, opts);
    } else if (/data-lang=|data-locale=/i.test(html)) {
      foundLangSwitcher = true;
      const btns = (html.match(/data-(?:lang|locale)=/gi) || []).length;
      langOptionCount = Math.max(langOptionCount, btns);
    }
  }

  for (const rel of cssFiles) {
    checksRun.push(`css:${rel}`);
    const css = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null);
    if (css == null) continue;
    const err = checkCssBraceBalance(css, rel);
    if (err) failures.push(err);
  }

  for (const rel of jsonFiles) {
    checksRun.push(`json:${rel}`);
    const raw = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null);
    if (raw == null) continue;
    try {
      const parsed = JSON.parse(raw);
      if (/(?:^|\/)locales\/([^/]+)\.json$/i.test(rel) && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        localeMap.set(rel, Object.keys(parsed));
      }
    } catch (err) {
      failures.push({ kind: 'invalid_json', file: rel, message: `Invalid JSON in ${rel}: ${err?.message || String(err)}` });
    }
  }

  // If locales were touched, verify basic key parity against the largest locale file
  if (localeMap.size >= 2) {
    checksRun.push('i18n_locale_parity');
    const sorted = [...localeMap.entries()].sort((a, b) => b[1].length - a[1].length);
    const baseKeys = new Set(sorted[0][1]);
    for (const [rel, keys] of sorted.slice(1)) {
      const missing = [...baseKeys].filter((k) => !keys.includes(k));
      if (missing.length > 0 && missing.length > baseKeys.size * 0.5) {
        failures.push({ kind: 'i18n_coverage', file: rel, message: `Locale ${rel} is missing ${missing.length}/${baseKeys.size} translation keys.` });
      }
    }
  }

  // If user specifically requested a multi-language switcher and HTML was edited, check presence
  const expectsLangSwitcher = /(?:ngôn\s+ngữ|multi-?lang|language\s+switch|i18n)/i.test(gLower)
    || (Array.isArray(acceptanceCriteria) && acceptanceCriteria.some((c) => c?.type === 'i18n_switcher' || c?.id === 'i18n_switcher_works'));
  if (expectsLangSwitcher && htmlFiles.length > 0 && !foundLangSwitcher) {
    failures.push({ kind: 'missing_lang_switcher', message: 'Expected a language switcher control (<select> or [data-lang]) in updated HTML.' });
  } else if (expectsLangSwitcher && foundLangSwitcher && langOptionCount === 1) {
    failures.push({ kind: 'lang_switcher_options', message: 'Language switcher has only 1 option; expected at least 2 languages.' });
  }

  const staticOnlyFiles = files.length > 0 && files.every((f) => /\.(?:css|html?|json|md|txt|svg)$/i.test(f));
  return {
    ok: failures.length === 0,
    deterministic: true,
    aiCallsUsed: 0,
    staticOnlyFiles,
    checksRun,
    failures,
    langSwitcher: { found: foundLangSwitcher, optionCount: langOptionCount },
    elapsedMs: Date.now() - started,
    summary: failures.length === 0
      ? `Deterministic intent checks OK (${checksRun.length} check(s), 0 AI calls).`
      : failures.map((f) => f.message).join(' | ').slice(0, 400),
  };
}

/**
 * Decide whether an expensive AI-generated functional test is actually needed
 * after deterministic checks pass. Skips LLM calls for static/UI/copy/i18n/data-only
 * tweaks while keeping AI tests for backend logic, APIs, auth, and stateful workflows.
 */
export function shouldUseAiIntentTest({ goal = '', changedFiles = [], deterministicResult = null } = {}) {
  if (deterministicResult && !deterministicResult.ok) return false; // fix deterministic failures first
  const files = (Array.isArray(changedFiles) ? changedFiles : []).map(normalizeRel).filter(Boolean);
  if (!files.length) return false;
  // Pure CSS/locale/JSON/HTML/markdown changes are already verified deterministically
  if (files.every((f) => /\.(?:css|json|md|txt|svg)$/i.test(f))) return false;
  // Simple copy/UI/data/seed tweaks with no backend/auth/CRUD intent don't need an LLM test call
  if (isDataContentOrSimpleEditIntent(goal) && !files.some((f) => /(?:^|\/)(?:auth|db|migration|payment|checkout)/i.test(f))) {
    return false;
  }
  return true;
}

/**
 * Generate (via existing aiComplete callback) and run a targeted functional
 * node:test proving the requested feature actually works, with hash caching,
 * execution-flow grounding, and strict temp-dir isolation.
 */
export async function generateAndRunIntentTest({
  sourceDir,
  goal = '',
  changedFiles = [],
  acceptanceCriteria = [],
  executionFlow = '',
  aiComplete = null,
  cache = DEFAULT_INTENT_TEST_CACHE,
  timeoutMs = 15000,
  signal = null,
  env = process.env,
} = {}) {
  const started = Date.now();
  const fileContents = await readChangedExcerpts(sourceDir, changedFiles);
  const cacheKey = hashPairs([['goal', String(goal || '').trim().toLowerCase()], ...fileContents]);

  if (cache && typeof cache.get === 'function' && cache.has(cacheKey)) {
    const hit = cache.get(cacheKey);
    return { ...hit, reused: true, elapsedMs: Date.now() - started };
  }

  if (typeof aiComplete !== 'function') {
    return {
      applicable: false,
      ok: true,
      priority: 'primary',
      status: 'NOT_TESTED',
      classification: 'ENVIRONMENT',
      reused: false,
      testFileHash: cacheKey,
      code: '',
      summary: 'Intent functional test generator skipped: no AI completion callback provided.',
      elapsedMs: Date.now() - started,
    };
  }

  const intentContract = deriveIntentBehaviorContract({ goal, targets: changedFiles });
  const autoFlow = summarizeExecutionFlow(fileContents);
  const flowBlock = [autoFlow, String(executionFlow || '').trim()].filter(Boolean).join('\n');
  const criteriaBlock = (Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [])
    .slice(0, 6)
    .map((c) => `- ${typeof c === 'string' ? c : (c?.label || c?.description || c?.id || '')}`)
    .filter((s) => s.length > 2)
    .join('\n');

  // Compact excerpt cap (1200 chars/file, 3600 total) to prevent token bloat while keeping flow context
  const excerptBlock = fileContents
    .map(([rel, content]) => `--- ${rel} ---\n${content.slice(0, 1200)}`)
    .join('\n\n')
    .slice(0, 3600);

  const system = [
    'You write ONE minimal, runnable ES-module Node.js test file using `node:test` and `node:assert/strict`.',
    'Output ONLY valid JavaScript code (no prose).',
    'Test ONLY the exact behavior requested by the user goal using real HTTP fetch/spawn or module import calls.',
    'Do NOT write file-existence-only tests, trivial `assert.ok(true)` stubs, placeholder paths, or unrelated CRUD tests.',
    'Read `process.env.APP_SOURCE_DIR` as the product workspace root and always clean up any spawned server in `finally`.',
  ].join(' ');

  const prompt = [
    `USER GOAL: ${String(goal || '').trim()}`,
    `REQUESTED BEHAVIOR FOCUS: ${intentContract.functionalTestFocus}`,
    criteriaBlock ? `ACCEPTANCE CRITERIA:\n${criteriaBlock}` : '',
    flowBlock ? `EXECUTION FLOW:\n${flowBlock}` : '',
    `CHANGED FILES: ${fileContents.map(([rel]) => rel).join(', ') || '(none)'}`,
    excerptBlock ? `FILE EXCERPTS:\n${excerptBlock}` : '',
    'Write ONE focused `node:test` script proving the requested behavior works end-to-end.',
  ].filter(Boolean).join('\n\n');

  let raw;
  try {
    const resp = await aiComplete({ system, prompt, maxTokens: 1200, signal });
    raw = typeof resp === 'string' ? resp : (resp?.text ?? resp?.content ?? '');
  } catch (err) {
    return {
      applicable: true,
      ok: false,
      priority: 'primary',
      status: 'NOT_TESTED',
      classification: classifyVerificationFailure({ error: String(err?.message || err), goal }).classification,
      reused: false,
      testFileHash: cacheKey,
      code: '',
      summary: `Intent test generation failed: ${String(err?.message || err).slice(0, 220)}`,
      elapsedMs: Date.now() - started,
    };
  }

  const validation = validateGeneratedFunctionalTest(raw);
  if (!validation.ok) {
    return {
      applicable: true,
      ok: false,
      priority: 'primary',
      status: 'INVALID_GENERATED_TEST',
      classification: 'ENVIRONMENT',
      reused: false,
      testFileHash: cacheKey,
      code: validation.code,
      reasons: validation.reasons,
      summary: `Generated intent test rejected by quality guard: ${validation.reasons.join(' ')}`.slice(0, 320),
      elapsedMs: Date.now() - started,
    };
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'solohost-intent-test-'));
  const tmpFile = path.join(tmpDir, 'intent.test.mjs');
  try {
    await fs.writeFile(tmpFile, validation.code, 'utf8');
    const run = await runTempNodeTest(tmpFile, { cwd: sourceDir, timeoutMs, signal, env });
    const result = {
      applicable: true,
      ok: run.ok,
      priority: 'primary',
      status: run.ok ? 'PASSED' : (run.timedOut ? 'TIMEOUT' : 'FAILED'),
      classification: run.ok ? null : 'IN_SCOPE',
      reused: false,
      testFileHash: cacheKey,
      code: validation.code,
      stdout: run.stdout,
      stderr: run.stderr,
      summary: run.ok
        ? 'AI-generated intent functional test passed.'
        : `Intent functional test failed: ${(run.stderr || run.stdout || (run.timedOut ? 'timeout' : 'exit ' + run.exitCode)).trim().slice(0, 260)}`,
      elapsedMs: Date.now() - started,
    };
    if (run.ok) setBoundedCache(cache, cacheKey, result);
    return result;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export default {
  isDataContentOrSimpleEditIntent,
  deriveIntentBehaviorContract,
  runMinimalSyntaxAndImportCheck,
  runDeterministicIntentCheck,
  shouldUseAiIntentTest,
  classifyVerificationFailure,
  validateGeneratedFunctionalTest,
  generateAndRunIntentTest,
};
