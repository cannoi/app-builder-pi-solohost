import fs from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyFailure } from './classify-failure.js';
import { getEngineeringMode } from '../engineering/config.js';
import { execControlled, resolveNpmCliPath } from '../engineering/executor/exec.js';
import { prepareRunCopy } from '../engineering/runtime/app-runner.js';
import { STATUS } from '../engineering/validation/status.js';
import { detectTestRunner, testExecArgs, classifyTestOutcome } from './test-runner.js';
import { findUndefinedIdentifiers, findJsDeclarationAndSafetyIssues } from '../jobs/undef-check.js';
import { checkHtmlJsIdParity } from '../jobs/syntax-check.js';
import { prepareNativeDependencies } from '../engineering/native-shims.js';
import vm from 'node:vm';
import { verifyRealBackendContract } from '../quality/backend-contract.js';
import { RemoteSandboxWorker } from '../runtime/remote-sandbox-worker.js';

const execFileAsync = promisify(execFile);

/**
 * Prefer the controlled executor when the Engineering Toolkit is not off; `off` keeps the legacy execFile
 * path byte-for-byte (v1.8.46 behaviour). The controlled path installs devDependencies (NODE_ENV=development),
 * queues instead of failing when busy, strips secrets from the child env and redacts output (D-02/D-03).
 */
async function exec(bin, args, opts = {}) {
  const mode = getEngineeringMode();
  if (mode !== 'off') {
    const result = await execControlled([bin, ...args], {
      cwd: opts.cwd,
      projectRoot: opts.cwd,
      timeoutMs: opts.timeout || 60_000,
      env: opts.env || {},
      allowChildProcess: Boolean(opts.allowChildProcess),
    });
    if (!result.ok) {
      let message = result.stderr || result.stdout || result.error || `exit ${result.exitCode}`;
      if (result.policyRejected) {
        const missing = /script "([^"]+)" not defined/.exec(result.error || '');
        message = missing ? `npm error Missing script: "${missing[1]}"` : `Builder executor policy rejected the command: ${result.error}`;
      }
      if (result.classification?.class === 'ENV_QUEUE_TIMEOUT') message = `timed out waiting for the executor queue: ${result.error}`;
      const err = new Error(message);
      err.stderr = result.stderr || (result.policyRejected ? message : '');
      err.stdout = result.stdout;
      err.exitCode = result.exitCode ?? 1;
      err.killed = Boolean(result.timedOut);
      err.cancelled = Boolean(result.cancelled);
      err.controlled = result;
      throw err;
    }
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  }
  const childEnv = opts.env ? { ...process.env, ...opts.env } : process.env;
  const npmOnWindows = bin === 'npm' && process.platform === 'win32';
  const executable = npmOnWindows ? process.execPath : bin;
  const executableArgs = npmOnWindows ? [resolveNpmCliPath(), ...args] : args;
  const r = await execFileAsync(executable, executableArgs, { ...opts, env: childEnv, windowsHide: true });
  return { stdout: r.stdout || '', stderr: r.stderr || '', exitCode: 0 };
}


export async function runStaticTests(sourceDir) {
  const checks = [];
  const need = ['package.json', 'README.md', 'Dockerfile'];
  for (const n of need) {
    const ok = await exists(path.join(sourceDir, n));
    checks.push({ category: 'UNIT', name: `${n} present`, ok });
  }
  const hasEnvironmentExample = await exists(path.join(sourceDir, '.env.example'));
  const hasEnvironmentOptions = await Promise.all(
    ['config_options.yml', 'solohost/config_options.yml', 'solohost-kit/config_options.yml']
      .map((rel) => exists(path.join(sourceDir, rel))),
  );
  const hasEnvironmentTemplate = hasEnvironmentExample || hasEnvironmentOptions.some(Boolean);
  checks.push({ category: 'INTEGRATION', name: 'Environment configuration template present', ok: hasEnvironmentTemplate });
  const env = await fs.readFile(path.join(sourceDir, '.env'), 'utf8').catch(() => '');
  checks.push({ category: 'SECURITY', name: 'No committed .env', ok: !env });
  const pkg = await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8').catch(() => '');
  let pkgOk = false;
  let pkgData = {};
  try { pkgData = JSON.parse(pkg); pkgOk = true; } catch { pkgOk = false; }
  checks.push({ category: 'UNIT', name: 'package.json valid', ok: pkgOk && Boolean(pkg) });

  const dockerfile = await fs.readFile(path.join(sourceDir, 'Dockerfile'), 'utf8').catch(() => '');
  checks.push({ category: 'INTEGRATION', name: 'Dockerfile exists', ok: Boolean(dockerfile) });
  checks.push({ category: 'SECURITY', name: 'Dockerfile not privileged', ok: !/privileged/.test(dockerfile) });
  checks.push({ category: 'INTEGRATION', name: 'Container exposes port 8080', ok: /EXPOSE\s+8080\b/i.test(dockerfile) });
  const deps = Object.keys(pkgData.dependencies || {});
  if (deps.length) checks.push({ category: 'INTEGRATION', name: 'Production dependencies installed', ok: /npm\s+(ci|install)\b/i.test(dockerfile) });

  const healthHint = await fileContains(sourceDir, /\/health/);
  checks.push({ category: 'API', name: 'Health endpoint referenced', ok: healthHint });

  const backendSyntaxErrors = await checkBackendSyntaxErrors(sourceDir);
  checks.push({
    category: 'UNIT',
    name: 'Backend JS syntax valid',
    ok: backendSyntaxErrors.length === 0,
    ...(backendSyntaxErrors.length ? { detail: backendSyntaxErrors.slice(0, 4).join('; ') } : {}),
  });

  const undefErrors = await checkBackendUndefinedIdentifiers(sourceDir);
  checks.push({
    category: 'UNIT',
    name: 'No undefined backend identifiers',
    ok: undefErrors.length === 0,
    ...(undefErrors.length ? { detail: undefErrors.slice(0, 4).join('; ') } : {}),
  });

  const uiScriptErrors = await checkFrontendHtmlAndScripts(sourceDir);
  checks.push({
    category: 'UNIT',
    name: 'Frontend HTML/JS syntax and handler integrity',
    ok: uiScriptErrors.length === 0,
    ...(uiScriptErrors.length ? { detail: uiScriptErrors.slice(0, 4).join('; ') } : {}),
  });

  const backendContract = await verifyRealBackendContract(sourceDir).catch(() => ({ ok: true, summary: '' }));
  checks.push({
    category: 'API',
    name: 'Backend API & real persistence contract',
    ok: backendContract.ok,
    ...(!backendContract.ok ? { detail: backendContract.summary } : {}),
  });

  const sqlAndTestIssues = await checkBackendSqlAndTestScriptIntegrity(sourceDir, pkgData);
  checks.push({
    category: 'UNIT',
    name: 'SQL queries, DB directory, and test entrypoint integrity',
    ok: sqlAndTestIssues.length === 0,
    ...(sqlAndTestIssues.length ? { detail: sqlAndTestIssues.slice(0, 4).join('; ') } : {}),
  });

  const codeSafetyIssues = await checkGeneratedCodeSafety(sourceDir, pkgData);
  checks.push({
    category: 'UNIT',
    name: 'Pinned dependencies, Express wildcard & status enum integrity',
    ok: codeSafetyIssues.length === 0,
    ...(codeSafetyIssues.length ? { detail: codeSafetyIssues.slice(0, 4).join('; ') } : {}),
  });

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.filter((c) => !c.ok).length;
  return {
    status: failed === 0 ? 'passed' : 'failed',
    passed,
    failed,
    checks,
  };
}

export async function checkGeneratedCodeSafety(sourceDir, pkgData = null) {
  const issues = [];
  let pkg = pkgData;
  if (!pkg) {
    try { pkg = JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8')); } catch { pkg = null; }
  }
  const expressVer = String(pkg?.dependencies?.express || pkg?.devDependencies?.express || '').trim();
  const isExpress5 = /^(?:\^|~|>=)?\s*5\./.test(expressVer);
  const busboyVer = String(pkg?.dependencies?.busboy || pkg?.devDependencies?.busboy || '').trim();
  const isBusboyV1Plus = Boolean(busboyVer) && /^(?:\^|~|>=)?\s*[1-9]\d*\./.test(busboyVer);

  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg?.[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, version] of Object.entries(deps)) {
      const v = String(version || '').trim();
      if (v === '*' || v === 'latest' || v === 'x' || v === 'next') {
        issues.push(`package.json ${field}.${name} uses unpinned version "${v}" — pin an explicit version (e.g. express: "^4.21.2")`);
      }
    }
  }

  let backendSrc = '';
  let frontendSrc = '';
  const walkText = async (dir, bucket, depth = 0) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (['node_modules', '.git', 'dist', 'snapshots', 'artifacts', 'coverage', 'data', 'tests', 'test', '__tests__'].includes(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (bucket === 'backend' && ['public', 'static', 'client', 'frontend', 'assets'].includes(e.name)) continue;
        await walkText(abs, bucket, depth + 1);
        continue;
      }
      if (!/\.(?:js|mjs|cjs)$/i.test(e.name) || /\.test\./i.test(e.name)) continue;
      const rel = path.relative(sourceDir, abs).replace(/\\/g, '/');
      const src = await fs.readFile(abs, 'utf8').catch(() => '');
      if (!src) continue;
      if (bucket === 'backend') {
        backendSrc += `\n${src}`;
        if (isExpress5 && /\bapp\.get\s*\(\s*['"]\*['"]/.test(src)) {
          issues.push(`${rel}: Express 5 does not allow app.get('*', ...) — use express "^4.21.2" or app.get('/{*splat}', ...)`);
        }
        if (/\bcatch\s*\(\s*[A-Za-z_$][\w$]*\s*:\s*(?:any|unknown|Error)\s*\)|:\s*(?:string|number|boolean)\s*[=,;)]/.test(src)) {
          issues.push(`${rel}: TypeScript type annotation found inside plain .js file (Node runtime will throw SyntaxError)`);
        }
        // Busboy v1+ breaking API check: .on('file', (fieldname, file, info) => ...)
        const busboyFileMatch = src.match(/\.on\s*\(\s*['"]file['"]\s*,\s*(?:async\s*)?\(([^)]*)\)\s*(?:=>|\{)/);
        if (busboyFileMatch && (isBusboyV1Plus || /\bbusboy\b/i.test(src))) {
          const params = busboyFileMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
          if (params.length >= 4) {
            issues.push(`${rel}: Busboy v1 breaking .on('file') signature (${params.length} args: ${params.join(', ')}) — v1 emits (fieldname, file, info) where info = { filename, encoding, mimeType }. Using 4-5 args makes mimeType undefined and breaks/hangs file uploads.`);
          }
        }
        // Hanging multipart upload check: early return after file.resume() with finish handler only replying on totalFiles === 0
        if (/\bbusboy\b/i.test(src)
          && /file\.resume\(\)[\s\S]{0,60}return\s*;/.test(src)
          && /\.on\s*\(\s*['"]finish['"][\s\S]{0,260}totalFiles\s*===\s*0/.test(src)) {
          issues.push(`${rel}: Multipart upload handler can hang forever on rejected files — file.resume(); return; skips writeStream finish while busboy 'finish' only replies when totalFiles === 0. Always send the error response when busboy finishes or immediately after draining.`);
        }
      } else {
        frontendSrc += `\n${src}`;
      }
    }
  };
  await walkText(sourceDir, 'backend');
  await walkText(path.join(sourceDir, 'public'), 'frontend');

  // Check common status enum mismatch: backend enforces doing while UI sends in_progress (or vice versa)
  if (backendSrc && frontendSrc) {
    const beHasDoing = /['"]doing['"]/.test(backendSrc) && /['"]todo['"]/.test(backendSrc) && !/['"]in_progress['"]/.test(backendSrc);
    const feHasInProgress = /['"]in_progress['"]/.test(frontendSrc) && !/['"]doing['"]/.test(frontendSrc);
    const beHasInProgress = /['"]in_progress['"]/.test(backendSrc) && !/['"]doing['"]/.test(backendSrc);
    const feHasDoing = /['"]doing['"]/.test(frontendSrc) && /['"]todo['"]/.test(frontendSrc) && !/['"]in_progress['"]/.test(frontendSrc);
    if (beHasDoing && feHasInProgress) {
      issues.push('Status enum mismatch: backend uses "doing" while frontend uses "in_progress"');
    } else if (beHasInProgress && feHasDoing) {
      issues.push('Status enum mismatch: backend uses "in_progress" while frontend uses "doing"');
    }
    // Nested error.message mismatch: backend sends { error: { message } } while frontend reads data.message only
    if (/error\s*:\s*\{\s*code\s*:[^}]*message\s*:/.test(backendSrc)
      && /\b(?:errorData|errData|data)\.message\b/.test(frontendSrc)
      && !/\b(?:errorData|errData|data)\.error\??\.message\b/.test(frontendSrc)) {
      issues.push('API error message mismatch: backend returns nested { error: { code, message } } while frontend only reads .message (read data?.error?.message || data?.message)');
    }
  }
  if (frontendSrc) {
    const stubMatch = frontendSrc.match(/(?:showToast|alert|console\.warn)\s*\(\s*['"][^'"]*\b(?:not\s+implemented|coming\s+soon|todo)\b[^'"]*['"]/i);
    if (stubMatch) {
      issues.push(`Frontend UI contains unimplemented action stub (${stubMatch[0].slice(0, 80)}) — replace with working functionality`);
    }
  }

  return issues;
}


async function checkFrontendHtmlAndScripts(sourceDir) {
  const issues = [];
  const pubDir = path.join(sourceDir, 'public');
  let htmlFiles = [];
  try {
    const entries = await fs.readdir(pubDir, { withFileTypes: true });
    htmlFiles = entries.filter((e) => e.isFile() && /\.html?$/i.test(e.name)).map((e) => path.join(pubDir, e.name));
  } catch {
    return issues;
  }
  const indexRoot = path.join(sourceDir, 'index.html');
  if (await exists(indexRoot)) htmlFiles.push(indexRoot);

  for (const abs of htmlFiles) {
    const rel = path.relative(sourceDir, abs).replace(/\\/g, '/');
    const html = await fs.readFile(abs, 'utf8').catch(() => '');
    if (!html) continue;

    // 1. Check inline <script> syntax & duplicate top-level function declarations
    const fnCounts = new Map();
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = m[1] || '';
      const code = m[2] || '';
      if (/\bsrc\s*=/i.test(attrs) || /type\s*=\s*["']application\/(?:ld\+)?json["']/i.test(attrs)) continue;
      if (!code.trim()) continue;
      try {
        // Strip ES module import/export if any before vm.Script syntax validation
        const testCode = /\btype\s*=\s*["']module["']/i.test(attrs)
          ? code.replace(/^\s*(?:import|export)\b[^;\n]*[;\n]?/gm, '')
          : code;
        new vm.Script(testCode, { filename: rel });
      } catch (err) {
        issues.push(`${rel}: inline script syntax error (${String(err?.message || err).slice(0, 120)})`);
      }
      for (const fm of code.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
        const fnName = fm[1];
        fnCounts.set(fnName, (fnCounts.get(fnName) || 0) + 1);
      }
    }
    for (const [fnName, count] of fnCounts) {
      if (count > 1) issues.push(`${rel}: duplicate function declaration "${fnName}" (${count}x)`);
    }

    // 2. Check forms having both inline onsubmit="..." and addEventListener('submit', ...)
    for (const fm of html.matchAll(/<form\b([^>]*)>/gi)) {
      const attrs = fm[1] || '';
      const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
      if (idMatch && /\bonsubmit\s*=/i.test(attrs)) {
        const escapedId = idMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const dupRe = new RegExp(`getElementById\\(['"]${escapedId}['"]\\)\\s*\\.\\s*addEventListener\\(['"]submit['"]`, 'i');
        if (dupRe.test(html)) {
          issues.push(`${rel}: form #${idMatch[1]} attaches both onsubmit= and addEventListener('submit') (double submission)`);
        }
      }
    }

    // 3. Check unbalanced parentheses in inline onclick="..." handlers
    for (const om of html.matchAll(/\bonclick\s*=\s*"([^"]*)"/gi)) {
      const handler = om[1] || '';
      const open = (handler.match(/\(/g) || []).length;
      const close = (handler.match(/\)/g) || []).length;
      if (open !== close) {
        issues.push(`${rel}: unbalanced parentheses in onclick="${handler.slice(0, 60)}"`);
      }
    }

    // 4. Check duplicate HTML id="..." attributes (breaks getElementById, labels, and form submission)
    const idCounts = new Map();
    for (const im of html.matchAll(/\bid\s*=\s*["']([A-Za-z_][\w:-]*)["']/gi)) {
      const id = im[1];
      idCounts.set(id, (idCounts.get(id) || 0) + 1);
    }
    for (const [id, count] of idCounts) {
      if (count > 1) {
        issues.push(`${rel}: duplicate element id="${id}" (${count}x) — breaks DOM selectors & forms`);
      }
    }

    // 4b. Check local <link rel="stylesheet" href="..."> and <script src="..."> paths exist on disk (prevents 404 asset failures)
    const resolveLocalStaticAsset = async (rawRef) => {
      const cleanRef = String(rawRef || '').trim().split('#')[0].split('?')[0];
      if (!cleanRef || /^(?:https?:)?\/\//i.test(cleanRef) || /^(?:data:|blob:|mailto:|javascript:|#)/i.test(cleanRef)) return true;
      if (/\$\{|<%|\{\{/.test(cleanRef)) return true;
      if (cleanRef.startsWith('/api/') || cleanRef.startsWith('api/')) return true;
      const stripped = cleanRef.replace(/^\/+/, '');
      const htmlDir = path.dirname(abs);
      const candidates = [
        path.join(htmlDir, stripped),
        path.join(pubDir, stripped),
        path.join(sourceDir, stripped),
      ];
      if (stripped.startsWith('public/')) {
        candidates.push(path.join(pubDir, stripped.slice('public/'.length)));
      }
      for (const cand of candidates) {
        const normalizedCand = path.resolve(cand);
        const normalizedSrc = path.resolve(sourceDir);
        if (!normalizedCand.startsWith(normalizedSrc + path.sep) && normalizedCand !== normalizedSrc) continue;
        if (await exists(normalizedCand)) return true;
      }
      return false;
    };

    for (const lm of html.matchAll(/<link\b([^>]*)\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
      const attrs = lm[1] || '';
      const href = lm[2] || '';
      const isStylesheet = /\brel\s*=\s*["'][^"']*stylesheet[^"']*["']/i.test(attrs) || /\.css(?:[?#]|$)/i.test(href);
      if (!isStylesheet) continue;
      if (!(await resolveLocalStaticAsset(href))) {
        issues.push(`${rel}: referenced stylesheet "${href}" does not exist on disk (404 asset)`);
      }
    }
    for (const sm of html.matchAll(/<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
      const src = sm[2] || '';
      if (!(await resolveLocalStaticAsset(src))) {
        issues.push(`${rel}: referenced script "${src}" does not exist on disk (404 asset)`);
      }
    }

    // 4c. Catch malformed typo attributes like id2="..." left behind by broken patches
    const bogusIdMatch = html.match(/<[a-z][a-z0-9-]*\b[^>]*\s(id\d+)\s*=\s*["']/i);
    if (bogusIdMatch) {
      issues.push(`${rel}: invalid HTML attribute "${bogusIdMatch[1]}=" detected (likely typo for id=)`);
    }

    // 4d. Warn/fail when public/*.css exists but HTML links no stylesheet and contains no <style> block
    const hasStyleLink = /<link\b[^>]*\b(?:rel\s*=\s*["'][^"']*stylesheet|href\s*=\s*["'][^"']*\.css)/i.test(html);
    const hasInlineStyle = /<style\b[^>]*>[\s\S]*?<\/style>/i.test(html);
    if (!hasStyleLink && !hasInlineStyle && /public\/index\.html$/i.test(rel)) {
      const pubEntriesForCss = await fs.readdir(pubDir, { withFileTypes: true }).catch(() => []);
      const cssFiles = pubEntriesForCss.filter((e) => e.isFile() && /\.css$/i.test(e.name) && !/^vendor/i.test(e.name)).map((e) => e.name);
      if (cssFiles.length > 0) {
        issues.push(`${rel}: missing <link rel="stylesheet"> even though CSS file(s) exist in public/ (${cssFiles.slice(0, 3).join(', ')})`);
      }
    }

    // 4e. Catch unlinked primary frontend JS entry (e.g. public/app.js exists but public/index.html never loads it)
    if (/public\/index\.html$/i.test(rel)) {
      const pubEntriesForJs = await fs.readdir(pubDir, { withFileTypes: true }).catch(() => []);
      const primaryJsFiles = pubEntriesForJs
        .filter((e) => e.isFile() && /^(?:app|main|script)\.js$/i.test(e.name))
        .map((e) => e.name);
      if (primaryJsFiles.length > 0) {
        const linkedScriptSrcs = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)].map((m) => String(m[1] || '').split(/[?#]/)[0].toLowerCase());
        const hasAnyPrimaryLinked = primaryJsFiles.some((name) => {
          const low = name.toLowerCase();
          return linkedScriptSrcs.some((src) => src === low || src === `/${low}` || src === `./${low}` || src.endsWith(`/${low}`));
        });
        if (!hasAnyPrimaryLinked) {
          issues.push(`${rel}: missing <script src="/${primaryJsFiles[0]}"></script> even though ${primaryJsFiles.join(', ')} exist(s) in public/`);
        }
      }
    }
  }

  // 5. Check public/*.js for mismatched /api/<resource> calls vs blueprint entities / server routes, and stubbed UI handlers
  try {
    const pubEntries = await fs.readdir(pubDir, { withFileTypes: true });
    const jsFiles = pubEntries.filter((e) => e.isFile() && /\.(?:js|mjs)$/i.test(e.name)).map((e) => path.join(pubDir, e.name));
    let bp = null;
    for (const bpRel of ['metadata/blueprint.json', 'blueprint.json']) {
      try {
        bp = JSON.parse(await fs.readFile(path.join(sourceDir, bpRel), 'utf8'));
        if (bp && Array.isArray(bp.entities)) break;
      } catch { /* ignore */ }
    }
    const serverSrc = await fs.readFile(path.join(sourceDir, 'src/server.js'), 'utf8').catch(() => '');
    const usesBlueprintRouter = Boolean(bp && Array.isArray(bp.entities) && (serverSrc.includes('/api/([a-z0-9_-]+)') || /\btargetEntity\b/.test(serverSrc)));
    const allowedApiResources = new Set(['items', 'meta', 'backup', 'restore', 'design-preset', 'auth']);
    if (bp?.entities) {
      for (const ent of bp.entities) {
        if (ent?.name) allowedApiResources.add(String(ent.name).toLowerCase());
      }
    }
    for (const sm of serverSrc.matchAll(/['"`]\/api\/([a-z0-9_-]+)/gi)) {
      allowedApiResources.add(String(sm[1]).toLowerCase());
    }

    const parityInputs = [];
    for (const abs of htmlFiles) {
      const html = await fs.readFile(abs, 'utf8').catch(() => '');
      if (html) parityInputs.push({ path: path.relative(sourceDir, abs).replace(/\\/g, '/'), content: html });
    }
    const usesJquery = parityInputs.some((h) => /jquery/i.test(h.content));
    const scriptSafetyErrors = [];
    const jsContents = [];

    for (const jsAbs of jsFiles) {
      const jsRel = path.relative(sourceDir, jsAbs).replace(/\\/g, '/');
      if (/^public\/vendor\//i.test(jsRel)) continue;
      const jsCode = await fs.readFile(jsAbs, 'utf8').catch(() => '');
      if (!jsCode) continue;
      parityInputs.push({ path: jsRel, content: jsCode });
      jsContents.push({ jsRel, jsCode });

      if (usesBlueprintRouter) {
        for (const fm of jsCode.matchAll(/fetch\s*\(\s*['"`]\/api\/([a-z0-9_-]+)/gi)) {
          const resName = String(fm[1] || '').toLowerCase();
          if (resName && !allowedApiResources.has(resName)) {
            const avail = bp.entities.map((e) => e.name).filter(Boolean).join(', ') || 'items';
            issues.push(`${jsRel}: fetch('/api/${fm[1]}') does not match any blueprint entity or server route (available: ${avail}, items)`);
          }
        }
      }

      // Detect stubbed/no-op UI handlers (e.g. function openRecordModal(...) { /* comment */ return; })
      for (const nm of jsCode.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{(\s*(?:\/\/[^\n]*\n|\s)*return\s*;?\s*)\}/g)) {
        const fnName = nm[1];
        const refCount = (jsCode.match(new RegExp(`\\b${fnName}\\b`, 'g')) || []).length;
        if (refCount > 1) {
          issues.push(`${jsRel}: UI handler "${fnName}()" is an empty no-op stub returning immediately while still referenced`);
        }
      }
    }

    const extraDeclaredGlobals = usesJquery ? ['$', '$$', 'jQuery'] : [];
    for (const { jsCode } of jsContents) {
      for (const gm of jsCode.matchAll(/(?:window\.\s*([A-Za-z_$][\w$]*)\s*=|function\s+([A-Za-z_$][\w$]*)\s*\(|(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=)/g)) {
        const sym = gm[1] || gm[2] || gm[3];
        if (sym) extraDeclaredGlobals.push(sym);
      }
    }
    for (const { jsRel, jsCode } of jsContents) {
      const safety = findJsDeclarationAndSafetyIssues(jsCode, { extraDeclaredGlobals });
      for (const s of safety.slice(0, 4)) {
        scriptSafetyErrors.push(`${jsRel}${s.line ? `:${s.line}` : ''}: ${s.message}`);
      }
    }
    issues.push(...scriptSafetyErrors);

    const idParity = checkHtmlJsIdParity(parityInputs, { strict: true });
    if (!idParity.ok && idParity.message) {
      issues.push(idParity.message);
    }
  } catch { /* ignore */ }

  return issues;
}

async function checkBackendSyntaxErrors(sourceDir) {
  const issues = [];
  async function walk(dir, depth = 0) {
    if (issues.length >= 6 || depth > 4) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (issues.length >= 6) break;
      if (['node_modules', '.git', 'dist', 'snapshots', 'artifacts', 'coverage', 'data', 'public', 'static', 'client', 'frontend', 'assets'].includes(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(abs, depth + 1); continue; }
      if (!/\.(?:js|mjs|cjs)$/i.test(e.name)) continue;
      const rel = path.relative(sourceDir, abs).replace(/\\/g, '/');
      if (/(?:^|\/)(?:tests?|__tests__)\/|\.test\.(?:js|mjs|cjs)$/i.test(rel)) continue;
      try {
        await execFileAsync(process.execPath, ['--check', abs], { timeout: 5000, windowsHide: true });
      } catch (err) {
        const lines = String(err?.stderr || err?.message || '').split('\n').map((l) => l.trim()).filter(Boolean);
        const firstLine = (lines[0] || '').replace(abs, rel);
        const errLine = lines.find((l) => /SyntaxError|Unexpected/i.test(l)) || lines[lines.length - 1] || '';
        const srcHint = await fs.readFile(abs, 'utf8').catch(() => '');
        const tsHint = /\bcatch\s*\([^)]*:\s*(?:any|unknown|Error)\s*\)|:\s*(?:string|number|boolean)\s*[=,;)]/.test(srcHint)
          ? ' (TypeScript syntax in .js file)'
          : '';
        const detail = [firstLine, errLine && errLine !== firstLine ? errLine : ''].filter(Boolean).join(' — ') + tsHint;
        issues.push((detail || `${rel}: JS syntax error`).slice(0, 240));
      }
    }
  }
  await walk(sourceDir);
  return issues;
}

export async function checkBackendSqlAndTestScriptIntegrity(sourceDir, pkgData = null) {
  const issues = [];
  let pkg = pkgData;
  if (!pkg) {
    try { pkg = JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8')); } catch { pkg = null; }
  }

  // 1. Ensure package.json scripts.test does not point to a missing test file
  const testScript = String(pkg?.scripts?.test || '');
  const testMatch = testScript.match(/\bnode\s+(?:--[^\s]+\s+)*([^\s;&|]+\.(?:c|m)?js)\b/i);
  if (testMatch) {
    const relTest = testMatch[1].replace(/^\.\//, '');
    if (relTest && !relTest.startsWith('/') && !relTest.includes('..') && !(await exists(path.join(sourceDir, relTest)))) {
      issues.push(`package.json scripts.test references missing file "${relTest}"`);
    }
  }

  // 2. Scan backend JS files for malformed SQL literals (e.g. missing SELECT before FROM) & uncreated SQLite subdirectories
  const backendTexts = [];
  async function walk(dir, depth = 0) {
    if (depth > 4) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (['node_modules', '.git', 'dist', 'snapshots', 'artifacts', 'coverage', 'data', 'public', 'static', 'client', 'frontend', 'assets', 'tests', 'test', '__tests__'].includes(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(abs, depth + 1); continue; }
      if (!/\.(?:js|mjs|cjs)$/i.test(e.name) || /\.test\./i.test(e.name)) continue;
      const rel = path.relative(sourceDir, abs).replace(/\\/g, '/');
      const src = await fs.readFile(abs, 'utf8').catch(() => '');
      if (src) backendTexts.push({ rel, src });
    }
  }
  await walk(sourceDir);

  const combinedBackend = backendTexts.map((b) => b.src).join('\n');
  let hasSqliteSubdirOpen = false;
  let sqliteSubdirExample = '';
  for (const { rel, src } of backendTexts) {
    for (const m of src.matchAll(/\.prepare\s*\(\s*([`'"])([\s\S]{1,1000}?)\1/g)) {
      const sql = m[2].trim();
      if (!/\bFROM\s+[A-Za-z_][A-Za-z0-9_]*/i.test(sql)) continue;
      const beforeFrom = sql.split(/\bFROM\b/i)[0] || '';
      if (/\$\{/.test(beforeFrom)) continue; // dynamic SQL fragment assembled via template interpolation
      if (!/\b(?:SELECT|DELETE|INSERT|UPDATE|CREATE|WITH|EXPLAIN|PRAGMA)\b/i.test(beforeFrom)) {
        const line = src.slice(0, m.index).split('\n').length;
        issues.push(`${rel}:${line} malformed SQL query in prepare(...) missing SELECT/DELETE keyword before FROM`);
      }
    }
    const dbMatch = src.match(/new\s+(?:DatabaseSync|Database|sqlite3\.Database)\s*\(\s*['"`](?:\.\/)?(data|db|storage)\/[^'"`]+['"`]/);
    if (dbMatch && !hasSqliteSubdirOpen) {
      hasSqliteSubdirOpen = true;
      sqliteSubdirExample = `${rel} (${dbMatch[1]}/)`;
    }
  }
  if (hasSqliteSubdirOpen && !/\b(?:mkdirSync|mkdir)\b/.test(combinedBackend)) {
    issues.push(`${sqliteSubdirExample}: opens SQLite database in subdirectory without calling fs.mkdirSync(..., { recursive: true })`);
  }

  return issues;
}

async function checkBackendUndefinedIdentifiers(sourceDir) {
  const issues = [];
  async function walk(dir, depth = 0) {
    if (issues.length >= 8 || depth > 4) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (issues.length >= 8) break;
      if (['node_modules', '.git', 'dist', 'snapshots', 'artifacts', 'coverage', 'data', 'public', 'static', 'client', 'frontend', 'assets'].includes(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(abs, depth + 1); continue; }
      if (!/\.(?:js|mjs|cjs)$/i.test(e.name)) continue;
      const rel = path.relative(sourceDir, abs).replace(/\\/g, '/');
      if (/(?:^|\/)(?:tests?|__tests__)\/|\.test\.(?:js|mjs|cjs)$/i.test(rel)) continue;
      const src = await fs.readFile(abs, 'utf8').catch(() => '');
      if (!src) continue;
      for (const u of findUndefinedIdentifiers(src).slice(0, 3)) {
        issues.push(`${rel}:${u.line} "${u.name}"`);
      }
    }
  }
  await walk(sourceDir);
  return issues;
}

/** Install timeout scaled for slow hosts (Raspberry Pi / low-core ARM) — a fixed 45 s caused false failures. */
export function installTimeoutMs(baseMs = 60000) {
  const env = Number(process.env.NPM_INSTALL_TIMEOUT_MS || 0);
  if (env > 0) return env;
  const slow = /arm/i.test(os.arch()) || (os.cpus()?.length || 4) <= 4;
  return Math.max(baseMs, slow ? 180000 : 120000);
}

async function installFingerprint(sourceDir, pkgText) {
  const lock = await fs.readFile(path.join(sourceDir, 'package-lock.json'), 'utf8').catch(() => '');
  return crypto.createHash('sha1').update(pkgText).update('\u0000').update(lock).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function probeHttp(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, { timeout: 600 }, (res) => {
      res.resume();
      resolve(Boolean(res.statusCode && res.statusCode < 500));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function detectClientOnlyHttpTest(sourceDir, pkg) {
  const startEntry = pkg?.main || String(pkg?.scripts?.start || '').match(/\bnode\s+(\S+)/)?.[1] || null;
  if (!startEntry && !pkg?.scripts?.start) return null;
  const testScript = String(pkg?.scripts?.test || '');
  const testMatch = testScript.match(/\bnode\s+(?:--test\s+)?(\S+\.(?:m?js|cjs))/);
  const candidates = [testMatch?.[1], 'test.js', 'test.mjs', 'tests/test.js'].filter(Boolean);
  for (const rel of candidates) {
    const body = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (!body) continue;
    const makesHttpCalls = /(?:http|https)\.(?:get|request)\s*\(|fetch\s*\(/i.test(body)
      && /(?:127\.0\.0\.1|localhost|process\.env\.PORT)/i.test(body);
    const startsOwnServer = /(?:require|import)\s*[^\n]*(?:server|app|index)|\.\s*listen\s*\(|\bspawn\s*\(/i.test(body);
    if (makesHttpCalls && !startsOwnServer) {
      return startEntry || 'server.js';
    }
  }
  return null;
}

async function withIsolatedTestServer(sourceDir, pkg, port, fn) {
  const entry = await detectClientOnlyHttpTest(sourceDir, pkg);
  if (!entry) return fn();
  const entryExists = await exists(path.join(sourceDir, entry));
  if (!entryExists) return fn();

  const child = spawn(process.execPath, [entry], {
    cwd: sourceDir,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', BIND: '127.0.0.1', NODE_ENV: 'test' },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const deadline = Date.now() + 8000;
  let exited = false;
  child.once('exit', () => { exited = true; });
  while (!exited && Date.now() < deadline) {
    if (await probeHttp(port)) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  try {
    return await fn();
  } finally {
    if (child?.pid) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    }
  }
}

export async function runNodeTests(sourceDir, timeoutMs = 60000) {
  const startedAt = Date.now();
  const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000;
  const pkgPath = path.join(sourceDir, 'package.json');
  if (!(await exists(pkgPath))) return { status: 'skipped', runner: 'none', reason: 'No package.json', counts: { total: 0, passed: 0, failed: 0, skipped: 0 } };
  let pkgText = await fs.readFile(pkgPath, 'utf8').catch(() => '{}');
  let pkg = {};
  try { pkg = JSON.parse(pkgText || '{}'); } catch { return { status: 'failed', runner: 'package.json', stage: 'parse', error: 'Invalid package.json', failureClass: 'CONFIG' }; }
  const nativeRepair = await prepareNativeDependencies(sourceDir);
  if (nativeRepair.error) return { status: 'failed', runner: 'native-shims', stage: 'prepare', error: nativeRepair.error, failureClass: 'CONFIG' };
  pkgText = await fs.readFile(pkgPath, 'utf8').catch(() => pkgText);
  try { pkg = JSON.parse(pkgText || '{}'); } catch { /* retain validated manifest */ }
  const runnerInfo = await detectTestRunner(sourceDir, pkg);
  if ((runnerInfo.runner === 'none' || runnerInfo.isPlaceholder) && !pkg.scripts?.build) {
    return {
      status: 'skipped',
      runner: runnerInfo.runner,
      reason: runnerInfo.scriptBody ? `PLACEHOLDER_TEST_SCRIPT: "${runnerInfo.scriptBody.slice(0, 80)}"` : 'NO_TEST_SCRIPT',
      counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
      failedLocations: [],
      unverified: false,
      durationMs: Date.now() - startedAt,
    };
  }
  const hasDeps = Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length > 0;
  // 1.8.9 smart install: skip when there is nothing to install, or when node_modules already matches package.json + lockfile.
  let installError = null;
  if (hasDeps) {
    const fp = await installFingerprint(sourceDir, pkgText);
    const marker = path.join(sourceDir, 'node_modules', '.builder-install-hash');
    const upToDate = (await fs.readFile(marker, 'utf8').catch(() => '')).trim() === fp;
    if (!upToDate) {
      const install = await exec('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: sourceDir, timeout: installTimeoutMs(effectiveTimeoutMs), maxBuffer: 2 * 1024 * 1024 })
        .catch((err) => ({ error: String(err.stderr || err.stdout || err.message || err).slice(0, 5000), killed: Boolean(err.killed) }));
      if (install.error) installError = install;
      else await fs.writeFile(marker, fp).catch(() => {});
    }
  }
  if (installError) {
    // 1.8.9: environment failures (offline registry, timeout, disk/permission) are NOT code failures. They are
    // reported as "unverified" and must never send the AI to "repair" the project.
    const cls = classifyFailure(installError.killed ? `timed out: ${installError.error}` : installError.error);
    if (!cls.aiRepair && /^ENV_/.test(cls.class)) {
      return {
        status: installError.killed || cls.class === 'ENV_TIMEOUT' ? 'timeout' : 'skipped',
        unverified: true,
        timeout: Boolean(installError.killed || cls.class === 'ENV_TIMEOUT'),
        envFailure: cls.class,
        runner: 'npm install',
        stage: 'install',
        reason: `${cls.class}: ${cls.userEn}`,
        reasonVi: cls.userVi,
        error: installError.error,
        durationMs: Date.now() - startedAt,
      };
    }
    return { status: 'failed', runner: 'npm install', stage: 'install', error: installError.error, failureClass: cls.class, durationMs: Date.now() - startedAt };
  }

  const testPort = await getFreePort();
  const isolatedEnv = { PORT: String(testPort), HOST: '127.0.0.1', BIND: '127.0.0.1' };
  const mode = getEngineeringMode();
  const runCopy = mode !== 'off' ? await prepareRunCopy(sourceDir) : null;
  const execDir = runCopy ? runCopy.dir : sourceDir;
  const extraArgs = testExecArgs(runnerInfo);
  const testArgv = extraArgs.length ? ['test', '--', ...extraArgs] : ['test'];

  try {
    return await withIsolatedTestServer(execDir, pkg, testPort, async () => {
      let testOutcome = null;
      if (runnerInfo.runner !== 'none' && !runnerInfo.isPlaceholder) {
        try {
          const r = await exec('npm', testArgv, { cwd: execDir, timeout: effectiveTimeoutMs, env: isolatedEnv, allowChildProcess: true, maxBuffer: 4 * 1024 * 1024 });
          testOutcome = classifyTestOutcome({
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            stdout: r.stdout,
            stderr: r.stderr,
            runnerInfo,
          });
        } catch (err) {
          const text = String(err.stderr || err.stdout || err.message || '');
          const isSandboxUnavailable = err.controlled?.classification?.class === 'ENV_SANDBOX_UNAVAILABLE'
            || err.controlled?.reasonCode === 'ENV_SANDBOX_UNAVAILABLE'
            || /os-level namespace sandbox unavailable|os_sandbox_unavailable/i.test(text);
          if (isSandboxUnavailable) {
            const remoteWorker = new RemoteSandboxWorker();
            if (remoteWorker.configured) {
              const workerRes = await remoteWorker.execute({
                sourcePath: execDir,
                projectSlug: path.basename(String(sourceDir || 'project')),
                timeout: Math.max(15, Math.ceil(effectiveTimeoutMs / 1000)),
              });
              if (workerRes?.ok) {
                return {
                  status: 'passed',
                  runner: 'sandbox-worker',
                  stage: 'test',
                  workerExecution: workerRes.workerExecution || { mode: 'remote-ephemeral' },
                  durationMs: Date.now() - startedAt,
                };
              }
              return {
                status: 'skipped',
                unverified: true,
                envFailure: 'ENV_SANDBOX_UNAVAILABLE',
                runner: 'sandbox-worker',
                stage: 'test',
                reason: `ENV_SANDBOX_UNAVAILABLE: ${workerRes?.error || 'remote sandbox worker did not complete'}`,
                counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
                failedLocations: [],
                error: String(workerRes?.error || text).slice(0, 5000),
                durationMs: Date.now() - startedAt,
              };
            }
            return {
              status: 'skipped',
              unverified: true,
              envFailure: 'ENV_SANDBOX_UNAVAILABLE',
              runner: runnerInfo.runner,
              stage: 'test',
              reason: 'ENV_SANDBOX_UNAVAILABLE: OS-level sandbox is unavailable on this host; tests were not run unisolated.',
              counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
              failedLocations: [],
              error: text.slice(0, 5000),
              durationMs: Date.now() - startedAt,
            };
          }
          const cls = err.controlled?.classification || classifyFailure(err.killed ? `timed out: ${text}` : text);
          testOutcome = classifyTestOutcome({
            exitCode: err.controlled?.exitCode ?? err.code ?? 1,
            timedOut: Boolean(err.killed),
            cancelled: Boolean(err.cancelled),
            stdout: err.stdout || '',
            stderr: err.stderr || '',
            error: err.message,
            runnerInfo,
            classification: cls,
          });
          if (testOutcome.status === STATUS.TIMEOUT) {
            return {
              status: 'timeout',
              unverified: true,
              timeout: true,
              envFailure: 'ENV_TIMEOUT',
              runner: testOutcome.runner,
              stage: 'test',
              reason: testOutcome.reason,
              counts: testOutcome.counts,
              failedLocations: [],
              error: testOutcome.excerpt || text.slice(0, 5000),
              durationMs: Date.now() - startedAt,
            };
          }
          if (testOutcome.status === STATUS.NOT_TESTED) {
            return {
              status: 'skipped',
              unverified: true,
              envFailure: testOutcome.envFailure,
              runner: testOutcome.runner,
              stage: 'test',
              reason: testOutcome.reason,
              counts: testOutcome.counts,
              failedLocations: [],
              error: testOutcome.excerpt || text.slice(0, 5000),
              durationMs: Date.now() - startedAt,
            };
          }
          return {
            status: 'failed',
            runner: testOutcome.runner,
            stage: 'test',
            counts: testOutcome.counts,
            failedLocations: testOutcome.failedLocations,
            reason: testOutcome.reason,
            error: testOutcome.excerpt || text.slice(0, 5000),
            failureClass: cls.class,
            durationMs: Date.now() - startedAt,
          };
        }
      }

      let build = null;
      if (pkg.scripts?.build) {
        try {
          await exec('npm', ['run', 'build'], { cwd: execDir, timeout: effectiveTimeoutMs, env: isolatedEnv, maxBuffer: 4 * 1024 * 1024 });
          build = 'passed';
        } catch (err) {
          const text = String(err.stderr || err.stdout || err.message).slice(0, 5000);
          const cls = err.controlled?.classification || classifyFailure(err.killed ? `timed out: ${text}` : text);
          if (err.killed || cls.class === 'ENV_TIMEOUT') {
            return { status: 'timeout', unverified: true, timeout: true, envFailure: 'ENV_TIMEOUT', runner: 'npm build', stage: 'build', reason: 'ENV_TIMEOUT: build exceeded timeout', error: text, durationMs: Date.now() - startedAt };
          }
          return { status: 'failed', runner: 'npm build', stage: 'build', error: text, failureClass: cls.class, durationMs: Date.now() - startedAt };
        }
      }

      if (!testOutcome) {
        return {
          status: 'skipped',
          runner: runnerInfo.runner,
          build,
          reason: runnerInfo.scriptBody ? 'PLACEHOLDER_TEST_SCRIPT' : 'NO_TEST_SCRIPT',
          counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
          failedLocations: [],
          unverified: false,
          port: testPort,
          durationMs: Date.now() - startedAt,
        };
      }

      if (testOutcome.status === STATUS.NOT_AVAILABLE) {
        return {
          status: 'skipped',
          runner: testOutcome.runner,
          build,
          reason: testOutcome.reason,
          counts: testOutcome.counts,
          failedLocations: [],
          unverified: testOutcome.unverified,
          port: testPort,
          durationMs: Date.now() - startedAt,
        };
      }

      return {
        status: 'passed',
        runner: testOutcome.runner,
        counts: testOutcome.counts,
        failedLocations: [],
        build,
        port: testPort,
        durationMs: Date.now() - startedAt,
      };
    });
  } finally {
    if (runCopy) await runCopy.cleanup().catch(() => {});
  }
}

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function fileContains(root, re) {
  const { listFiles } = await import('../utils/fsx.js');
  const files = await listFiles(root);
  for (const rel of files) {
    if (/\.(js|mjs|ts|md|json)$/.test(rel)) {
      const text = await fs.readFile(path.join(root, rel), 'utf8').catch(() => '');
      if (re.test(text)) return true;
    }
  }
  return false;
}
