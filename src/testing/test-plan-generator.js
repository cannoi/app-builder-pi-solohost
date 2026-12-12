import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { listFiles } from '../utils/fsx.js';
import { inspectRoutes } from '../engineering/intel/routes.js';
import { isPlaceholderTestScript } from '../engineering/executor/policy.js';
import { findTestFiles } from './test-runner.js';
import { QUALITY_THRESHOLDS, QUALITY_AXES } from '../quality/contract.js';

const execFileAsync = promisify(execFile);

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function readJsonSafe(p) {
  try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return null; }
}

function detectNodeEntrypoint(files, pkg) {
  const startCmd = String(pkg?.scripts?.start || '').trim();
  const matchStart = startCmd.match(/\bnode\s+(?:--[^\s]+\s+)*([^\s;&|]+\.(?:m?js|cjs))/i);
  if (matchStart && files.includes(matchStart[1])) return matchStart[1];
  for (const cand of ['src/server.js', 'server.js', 'index.js', 'src/index.js', 'app.js', 'src/app.js']) {
    if (files.includes(cand)) return cand;
  }
  if (pkg?.main && files.includes(pkg.main)) return pkg.main;
  return null;
}

export async function analyzeProjectForTesting(sourceDir, { project = null, analysis = null, plan = null, acceptancePlan = null } = {}) {
  const pkg = await readJsonSafe(path.join(sourceDir, 'package.json'));
  const files = await listFiles(sourceDir).catch(() => []);
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const routeReport = await inspectRoutes(sourceDir).catch(() => null);
  const routeData = routeReport?.data || {};
  const existingTests = await findTestFiles(sourceDir);
  const htmlFiles = files.filter((f) => /\.html?$/i.test(f));

  let hasCanvas = false;
  let hasKeyboardControls = false;
  let hasSqlite = Boolean(deps.sqlite3 || deps['better-sqlite3'] || deps.sqlite);
  let hasServerRoutes = Array.isArray(routeData.serverRoutes) && routeData.serverRoutes.length > 0;

  for (const rel of files.slice(0, 60)) {
    if (!/\.(?:html|js|mjs|cjs|ts|tsx|jsx)$/i.test(rel)) continue;
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (/<canvas\b|getContext\s*\(\s*['"]2d['"]/i.test(text)) hasCanvas = true;
    if (/keydown|keypress|keyup|requestAnimationFrame/i.test(text)) hasKeyboardControls = true;
    if (/node:sqlite|better-sqlite3|sqlite3|CREATE TABLE\s+IF NOT EXISTS/i.test(text)) hasSqlite = true;
  }

  const hasVite = Boolean(deps.vite);
  const hasReactOrVue = Boolean(deps.react || deps.vue || deps.svelte);
  const hasExpressOrServerDep = Boolean(deps.express || deps.fastify || deps.koa || deps.hono);
  const entrypoint = pkg ? detectNodeEntrypoint(files, pkg) : null;
  const hasStaticHtmlOnly = !pkg && htmlFiles.length > 0;

  let stack = 'unknown';
  let testType = 'static';
  if (hasStaticHtmlOnly || (htmlFiles.length > 0 && !entrypoint && !hasVite)) {
    stack = hasCanvas ? 'canvas-game' : 'static-web';
    testType = 'browser-and-static';
  } else if (hasVite && !entrypoint) {
    stack = hasReactOrVue ? 'vite-react' : 'vite-frontend';
    testType = (deps.vitest || deps.jest) ? 'unit-and-browser' : 'build-and-browser';
  } else if (pkg && (entrypoint || hasExpressOrServerDep || hasServerRoutes)) {
    stack = hasVite ? 'fullstack-vite-node' : (hasSqlite ? 'nodejs-sqlite' : 'nodejs');
    testType = 'node:test-and-http';
  } else if (pkg) {
    stack = hasReactOrVue ? 'frontend-node' : 'nodejs-lib';
    testType = 'node:test';
  }

  const getRoutes = (routeData.serverRoutes || [])
    .filter((r) => ['GET', 'ANY'].includes(String(r.method || 'GET').toUpperCase()) && r.path && !r.path.includes(':') && !r.path.includes('*'))
    .map((r) => r.path)
    .slice(0, 12);

  const hasHealthRoute = getRoutes.some((p) => p === '/health' || p === '/healthz');

  return {
    sourceDir,
    pkg,
    files,
    deps,
    stack,
    testType,
    entrypoint,
    isEsm: pkg?.type === 'module' || (entrypoint ? /\.mjs$/i.test(entrypoint) : false),
    existingTests,
    htmlFiles,
    hasCanvasGame: hasCanvas || (hasKeyboardControls && /game|snake|tetris|pong|score/i.test(`${project?.idea || ''} ${files.join(' ')}`)),
    hasSqlite,
    hasVite,
    hasHealthRoute,
    serverRoutes: routeData.serverRoutes || [],
    getRoutes: [...new Set(getRoutes)],
    clientCalls: routeData.clientCalls || [],
    acceptanceCriteria: acceptancePlan?.criteria || plan?.acceptance_checks || analysis?.acceptance_checks || [],
  };
}

function extractReferencedTestRel(testScript) {
  const m = String(testScript || '').match(/\bnode\s+(?:--[^\s]+\s+)*([^\s;&|]+\.(?:c|m)?js)\b/i);
  if (!m) return null;
  const rel = m[1].replace(/^\.\//, '');
  if (!rel || rel.startsWith('/') || rel.includes('..')) return null;
  return rel;
}

function buildGeneratedNodeTestSource(ctx, targetRel = 'tests/builder-generated.test.mjs') {
  const entry = JSON.stringify(ctx.entrypoint);
  const getRoutes = JSON.stringify((ctx.getRoutes || []).slice(0, 5));
  const checkRoot = JSON.stringify(ctx.htmlFiles.length > 0 || ctx.getRoutes.includes('/'));
  const checkHealth = JSON.stringify(ctx.hasHealthRoute);
  const depthParts = targetRel.replace(/\\/g, '/').split('/').slice(0, -1).map(() => '..');
  const relToRoot = depthParts.length ? depthParts.join('/') : '.';
  const isMjs = /\.mjs$/i.test(targetRel);
  const isCjs = /\.cjs$/i.test(targetRel);
  const useEsm = isMjs || (!isCjs && ctx.isEsm);

  const importsBlock = useEsm
    ? `import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, ${JSON.stringify(relToRoot)});`
    : `const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, ${JSON.stringify(relToRoot)});`;

  return `// Generated by App Builder Intelligent Test Engine — tests real server startup and routes.
${importsBlock}
const ENTRY = ${entry};
const CHECK_ROOT = ${checkRoot};
const CHECK_HEALTH = ${checkHealth};
const GET_ROUTES = ${getRoutes};

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function httpRequest(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get(\`http://127.0.0.1:\${port}\${reqPath}\`, { timeout: 2500 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error(\`Request timeout on \${reqPath}\`)));
    req.on('error', reject);
  });
}

let tmpDataDir = null;
let serverChild = null;
let serverPort = null;
let serverLogs = '';
let serverExited = null;

async function ensureServerRunning() {
  if (serverChild && !serverExited) return serverPort;
  tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'app-test-data-'));
  serverPort = await getFreePort();
  const dbPath = path.join(tmpDataDir, 'test.sqlite');
  serverChild = spawn(process.execPath, [ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(serverPort),
      HOST: '127.0.0.1',
      BIND: '127.0.0.1',
      NODE_ENV: 'test',
      DATA_DIR: tmpDataDir,
      DB_PATH: dbPath,
      SQLITE_PATH: dbPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverChild.stdout?.on('data', (b) => { serverLogs += String(b); });
  serverChild.stderr?.on('data', (b) => { serverLogs += String(b); });
  serverChild.once('exit', (code, sig) => { serverExited = { code, sig }; });

  const probePath = CHECK_HEALTH ? '/health' : (GET_ROUTES[0] || '/');
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (serverExited) {
      throw new Error(\`Server \${ENTRY} exited early (\${serverExited.code}): \${serverLogs.slice(-500)}\`);
    }
    try {
      const res = await httpRequest(serverPort, probePath);
      if (res.status > 0) return serverPort;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw new Error(\`Server \${ENTRY} did not respond on port \${serverPort} within 7s. Logs: \${serverLogs.slice(-500)}\`);
}

after(async () => {
  if (serverChild && !serverExited) {
    serverChild.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => serverChild.once('exit', r)),
      new Promise((r) => setTimeout(r, 1000)),
    ]);
    if (!serverExited) {
      try { serverChild.kill('SIGKILL'); } catch {}
    }
  }
  if (tmpDataDir) await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
});

test('server starts cleanly and accepts HTTP requests', async () => {
  const port = await ensureServerRunning();
  const target = CHECK_HEALTH ? '/health' : (CHECK_ROOT ? '/' : (GET_ROUTES[0] || '/'));
  const res = await httpRequest(port, target);
  assert.ok(res.status >= 200 && res.status < 500, \`Expected 2xx-4xx from \${target}, got \${res.status}\`);
});

${ctx.hasHealthRoute ? `test('GET /health responds without server error', async () => {
  const port = await ensureServerRunning();
  const res = await httpRequest(port, '/health');
  assert.ok(res.status >= 200 && res.status < 400, \`Expected healthy status, got \${res.status}\`);
});` : ''}

${ctx.getRoutes.filter((r) => r !== '/health' && r !== '/healthz').slice(0, 3).map((r) => `test('declared route GET ${r} does not return 5xx', async () => {
  const port = await ensureServerRunning();
  const res = await httpRequest(port, ${JSON.stringify(r)});
  assert.ok(res.status > 0 && res.status < 500, \`Route GET ${r} failed with \${res.status}\`);
  if (/application\\/json/i.test(String(res.headers['content-type'] || ''))) {
    assert.doesNotThrow(() => JSON.parse(res.body));
  }
});`).join('\n\n')}
`;
}

export async function generateProjectTestPlan(sourceDir, opts = {}) {
  const {
    project = null,
    analysis = null,
    plan = null,
    acceptancePlan = null,
    generateFiles = false,
    persist = false,
  } = opts;

  const ctx = await analyzeProjectForTesting(sourceDir, { project, analysis, plan, acceptancePlan });
  const checks = [];
  const generatedFiles = [];
  const skippedReasons = [];

  if (ctx.pkg) {
    checks.push({ id: 'package.json', category: 'static', target: 'package.json', required: true });
    if (ctx.pkg.scripts?.build) {
      checks.push({ id: 'build', category: 'build', target: 'npm run build', required: true });
    }
  }
  if (ctx.htmlFiles.length) {
    checks.push({ id: 'html.structure', category: 'static', targets: ctx.htmlFiles.slice(0, 5), required: true });
  }
  if (ctx.entrypoint) {
    checks.push({ id: 'runtime.boot', category: 'runtime', target: ctx.entrypoint, required: true });
  }
  if (ctx.hasHealthRoute) {
    checks.push({ id: 'http.health', category: 'api', target: '/health', required: true });
  }
  for (const r of ctx.getRoutes.slice(0, 6)) {
    checks.push({ id: `route:${r}`, category: 'api', target: r, required: false });
  }
  if (ctx.hasSqlite) {
    checks.push({ id: 'sqlite.persistence', category: 'database', target: 'sqlite', required: true });
    checks.push({ id: 'backend.persistence_restart', category: 'database', target: 'sqlite+restart', required: true });
  }
  if (ctx.htmlFiles.length || ctx.hasVite) {
    checks.push({ id: 'browser.ui', category: 'browser', target: '/', required: false });
  }
  if (ctx.hasCanvasGame) {
    checks.push({ id: 'browser.game', category: 'game', targets: ['canvas', 'keyboard', 'restart'], required: false });
  }

  // Only generate project tests when requested, no existing tests exist (or scripts.test references a missing file), and this is a runnable Node project.
  const isNodeRunnable = Boolean(ctx.pkg && ctx.entrypoint && !ctx.hasVite);
  const hasRealTestScript = Boolean(ctx.pkg?.scripts?.test && !isPlaceholderTestScript(ctx.pkg.scripts.test));
  const referencedTestRel = extractReferencedTestRel(ctx.pkg?.scripts?.test);
  const referencedTestExists = referencedTestRel ? await exists(path.join(sourceDir, referencedTestRel)) : false;
  const needsMissingReferencedTest = Boolean(referencedTestRel && !referencedTestExists && ctx.existingTests.length === 0);

  if (!needsMissingReferencedTest && (ctx.existingTests.length > 0 || hasRealTestScript)) {
    skippedReasons.push(
      ctx.existingTests.length > 0
        ? `existing tests preserved (${ctx.existingTests.length} file(s))`
        : `existing scripts.test preserved (${ctx.pkg.scripts.test})`,
    );
  } else if (generateFiles && !ctx.pkg && ctx.htmlFiles.length > 0) {
    skippedReasons.push('static web app: no fake package.json/npm install generated; using static + Browser Agent checks');
  } else if (generateFiles && isNodeRunnable) {
    const testRel = needsMissingReferencedTest ? referencedTestRel : 'tests/builder-generated.test.mjs';
    const testAbs = path.join(sourceDir, testRel);
    const sourceText = buildGeneratedNodeTestSource(ctx, testRel);
    await fs.mkdir(path.dirname(testAbs), { recursive: true });
    await fs.writeFile(testAbs, sourceText, 'utf8');
    // Verify syntax right away so broken generated tests are never kept
    try {
      await execFileAsync(process.execPath, ['--check', testAbs], { timeout: 10000 });
      generatedFiles.push(testRel);
      checks.unshift({ id: 'test.unit', category: 'unit', target: testRel, required: true });
      const pkgPath = path.join(sourceDir, 'package.json');
      if (ctx.pkg && isPlaceholderTestScript(ctx.pkg.scripts?.test)) {
        const nextPkg = {
          ...ctx.pkg,
          scripts: { ...(ctx.pkg.scripts || {}), test: `node --test ${testRel}` },
        };
        await fs.writeFile(pkgPath, `${JSON.stringify(nextPkg, null, 2)}\n`, 'utf8');
        generatedFiles.push('package.json (scripts.test)');
      }
    } catch (err) {
      await fs.rm(testAbs, { force: true }).catch(() => {});
      skippedReasons.push(`generated test failed syntax check: ${String(err.message || err).slice(0, 120)}`);
    }
  } else if (generateFiles && ctx.pkg && !isNodeRunnable) {
    if (ctx.hasVite) skippedReasons.push('Vite/frontend app without server entrypoint: verified via build + Browser Agent');
    else skippedReasons.push('No runnable server entrypoint detected for generated HTTP unit tests');
  }

  const testPlan = {
    version: 1,
    generatedAt: new Date().toISOString(),
    qualityContract: {
      thresholds: QUALITY_THRESHOLDS,
      axes: Object.keys(QUALITY_AXES),
    },
    stack: ctx.stack,
    testType: ctx.testType,
    entrypoint: ctx.entrypoint,
    routes: ctx.getRoutes,
    hasSqlite: ctx.hasSqlite,
    hasCanvasGame: ctx.hasCanvasGame,
    existingTests: ctx.existingTests,
    generatedFiles,
    skippedReasons,
    checks,
    acceptanceMapping: (ctx.acceptanceCriteria || []).slice(0, 12).map((c) => (typeof c === 'string' ? c : c?.text || c?.title || String(c))),
  };

  if (persist) {
    try {
      await fs.mkdir(path.join(sourceDir, '.builder'), { recursive: true });
      await fs.writeFile(path.join(sourceDir, '.builder', 'test-plan.json'), `${JSON.stringify(testPlan, null, 2)}\n`, 'utf8');
    } catch { /* non-fatal */ }
  }

  return testPlan;
}
