import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256 } from '../utils/hash.js';
import { listFiles } from '../utils/fsx.js';
import { fingerprintError } from '../dare/fingerprint.js';
import { classifyFailure } from '../testing/classify-failure.js';
import { runNativeAgentSession } from '../agent/execute-bridge.js';
import { buildProjectContextSnapshot, formatContextHintsBlock } from '../agent/project-context.js';

const IMPORTANT = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Dockerfile|docker-compose\.ya?ml|compose\.ya?ml|vite\.config\..*|next\.config\..*|server\..*|index\..*|app\..*|routes?\..*|README.*|\.env\.example)$/i;
const SOURCE = /\.(js|mjs|cjs|ts|tsx|jsx|html|css|py|json|ya?ml)$/i;

function extractRuntimeLine(logText = '') {
  const lines = String(logText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^reasonCode=/i.test(l) && /[A-Za-z0-9\p{L}]/u.test(l) && !/^[{}[\],;:]+$/.test(l));
  if (!lines.length) return '';
  const hit = lines.find((l) => /(?:SyntaxError|ReferenceError|TypeError|Error:|ERR_|EADDRINUSE|EACCES|ENOENT|PROCESS_EXITED|STARTUP_TIMEOUT|MISSING_START_SCRIPT|INVALID_PACKAGE_JSON|PORT_CONFLICT|BROWSER_FAILED|Cannot find module|Uncaught JS error|Console error)/i.test(l));
  return (hit || lines[lines.length - 1]).slice(0, 220);
}

export async function diagnoseProject({ project, projects, db = null, ai = null, logs = '' } = {}) {
  const sourceDir = projects.sourceDir(project.slug);
  const manifest = await manifestOf(sourceDir);
  const files = manifest.map((x) => x.path);
  const important = files.filter((f) => IMPORTANT.test(f)).slice(0, 60);
  const reads = await readImportant(sourceDir, important);
  const stack = detectStack(files, reads);
  const runtime = detectRuntime(reads);
  const logText = String(logs || '');
  const fingerprint = fingerprintError(logText) || 'NONE';
  const failureCls = logText.trim() ? classifyFailure(logText) : null;
  const runtimeLine = extractRuntimeLine(logText);
  const evidence = [];
  if (fingerprint !== 'NONE' && fingerprint !== 'UNKNOWN') evidence.push({ type: 'runtime-log', finding: fingerprint, detail: logText.slice(-2500) });
  else if (runtimeLine) evidence.push({ type: 'runtime-log', finding: failureCls?.class || 'RUNTIME_ERROR', detail: logText.slice(-2500) });
  if (runtime.writePaths.length) evidence.push({ type: 'filesystem', finding: 'runtime-write-paths', detail: runtime.writePaths.slice(0, 20) });
  if (runtime.localhostBinds.length) evidence.push({ type: 'network', finding: 'container-localhost-bind', detail: runtime.localhostBinds });
  if (runtime.portHints.length) evidence.push({ type: 'port', finding: 'port-hints', detail: runtime.portHints });
  if (stack.entryPoints.length) evidence.push({ type: 'entrypoint', finding: 'entry-points', detail: stack.entryPoints });
  const history = await projects.readMetadata(project, 'upgrade-repair-history.json', []);
  const diagnosisHistory = await projects.readMetadata(project, 'diagnosis-history.json', []);
  const recentJobs = db ? db.all('SELECT id,type,status,stage,error,created_at,updated_at FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 20', project.id) : [];
  const recentEvents = db ? db.all('SELECT job_id,stage,status,message,created_at FROM job_events WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 10) ORDER BY id DESC LIMIT 80', project.id) : [];
  const prior = [...(Array.isArray(history) ? history : []), ...(Array.isArray(diagnosisHistory) ? diagnosisHistory : []), ...recentJobs.map((j) => ({ fingerprint: fingerprintError(j.error || ''), error: j.error, type: j.type, status: j.status }))].slice(-60);
  const repeated = detectRepeatedFailures(prior, fingerprint);
  const pkg = parsePackage(reads);
  const declaredDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  let invalidated = [];
  if (fingerprint.startsWith('NODE_MODULE_MISSING:')) {
    const name = fingerprint.slice('NODE_MODULE_MISSING:'.length);
    if (declaredDeps[name]) {
      invalidated.push({ old: fingerprint, status: 'INVALIDATED', reason: `${name} is already declared in package.json.` });
    }
  }
  if (/node-gyp|gyp ERR|bindings file/i.test(logText) && /sqlite|better-sqlite3|bcrypt|sharp/i.test(logText)) {
    invalidated.push({ old: 'NODE_MODULE_MISSING', status: 'INVALIDATED', reason: 'Native compilation failed; the package is present.' });
  }
  let rootCause = 'No deterministic root cause is proven yet.';
  let confidence = 'low';
  const problems = [];
  if (invalidated.length) {
    rootCause = 'NATIVE_DEPENDENCY_BUILD_FAILURE';
    confidence = 'high';
    problems.push({ id: 'NATIVE_DEPENDENCY_BUILD_FAILURE', severity: 'high', evidence: invalidated, recommendation: 'Do not add the package again. Inspect Node version, Alpine toolchain, and the native module version.' });
  } else if (fingerprint.startsWith('RUNTIME_FILESYSTEM_PERMISSION')) {
    rootCause = `The runtime process cannot write ${fingerprint.split(':').slice(1).join(':') || 'the required application data path'}.`;
    confidence = 'high';
    problems.push({ id: 'RUNTIME_FILESYSTEM_PERMISSION', severity: 'high', evidence: fingerprint, recommendation: 'Inspect the runtime user and make only the application-owned runtime path writable.' });
  } else if (runtime.localhostBinds.length) {
    rootCause = 'The HTTP server appears to bind only to localhost inside the container.';
    confidence = 'high';
    problems.push({ id: 'CONTAINER_LOCALHOST_BIND', severity: 'high', evidence: runtime.localhostBinds, recommendation: 'Bind the exposed HTTP server to 0.0.0.0 only when this server is the container entry point.' });
  } else if (!invalidated.length && fingerprint.startsWith('NODE_MODULE_MISSING:')) {
    const mod = fingerprint.slice('NODE_MODULE_MISSING:'.length);
    rootCause = `Missing dependency "${mod}" prevented the app from starting.`;
    confidence = 'high';
    problems.push({ id: 'NODE_MODULE_MISSING', severity: 'high', evidence: mod, recommendation: `Add "${mod}" to package.json dependencies and run npm install.` });
  } else if (fingerprint === 'NODE_SYNTAX_ERROR' || failureCls?.class === 'CODE_SYNTAX') {
    rootCause = `Syntax error prevented startup: ${runtimeLine || failureCls?.userEn || 'invalid JS syntax'}`;
    confidence = 'high';
    problems.push({ id: 'NODE_SYNTAX_ERROR', severity: 'high', evidence: runtimeLine, recommendation: 'Fix the syntax error at the reported file and line, then run again.' });
  } else if (fingerprint === 'NODE_ESM_CJS_MISMATCH') {
    rootCause = `Module system mismatch (ESM vs CommonJS): ${runtimeLine || 'require/import mismatch'}`;
    confidence = 'high';
    problems.push({ id: 'NODE_ESM_CJS_MISMATCH', severity: 'high', evidence: runtimeLine, recommendation: 'Match package.json "type" ("module" vs "commonjs") with your import/require syntax.' });
  } else if (/MISSING_START_SCRIPT/i.test(logText) || fingerprint === 'NPM_SCRIPT_MISSING:start') {
    rootCause = 'No valid start script or runnable entry point was found.';
    confidence = 'high';
    problems.push({ id: 'MISSING_START_SCRIPT', severity: 'high', evidence: runtimeLine || 'scripts.start missing', recommendation: 'Define scripts.start in package.json or provide server.js / index.js / index.html.' });
  } else if (/INVALID_PACKAGE_JSON/i.test(logText)) {
    rootCause = 'package.json is invalid or could not be parsed.';
    confidence = 'high';
    problems.push({ id: 'INVALID_PACKAGE_JSON', severity: 'high', evidence: runtimeLine, recommendation: 'Fix package.json JSON syntax and retry.' });
  } else if (/PORT_CONFLICT|eaddrinuse|address already in use/i.test(logText)) {
    rootCause = `Port conflict or listening failure: ${runtimeLine || 'address already in use'}`;
    confidence = 'high';
    problems.push({ id: 'PORT_CONFLICT', severity: 'high', evidence: runtimeLine, recommendation: 'Read Number(process.env.PORT) dynamically rather than binding a hardcoded port.' });
  } else if (/SQLITE_DIRECTORY_MISSING|SQLITE_WRITE_PERMISSION/i.test(fingerprint)) {
    rootCause = `SQLite database path is missing or read-only: ${runtimeLine || fingerprint}`;
    confidence = 'high';
    problems.push({ id: fingerprint, severity: 'high', evidence: runtimeLine, recommendation: 'Ensure the SQLite parent directory exists and points to a writable data directory.' });
  } else if (/BROWSER_FAILED|Uncaught JS error in browser|Console error in browser/i.test(logText)) {
    rootCause = `Browser runtime check failed: ${runtimeLine}`;
    confidence = 'high';
    problems.push({ id: 'BROWSER_FAILED', severity: 'high', evidence: runtimeLine, recommendation: 'Fix the uncaught browser/console/network error and re-run verification.' });
  } else if (/STARTUP_TIMEOUT/i.test(logText) || failureCls?.class === 'ENV_TIMEOUT') {
    rootCause = `Startup or health probe timed out: ${runtimeLine || 'server did not listen on PORT in time'}`;
    confidence = 'medium';
    problems.push({ id: 'STARTUP_TIMEOUT', severity: 'high', evidence: runtimeLine, recommendation: 'Ensure the server listens on Number(process.env.PORT) and responds 200 on / or /health.' });
  } else if (!stack.entryPoints.length && stack.hasPackage && !/Static Web/i.test(stack.framework)) {
    rootCause = 'No clear application entry point was identified from the project manifest.';
    confidence = 'medium';
    problems.push({ id: 'ENTRYPOINT_UNCLEAR', severity: 'medium', evidence: 'No server/index/app entry point detected', recommendation: 'Inspect package scripts and framework configuration before changing files.' });
  } else if (runtimeLine) {
    rootCause = `Application failed at runtime: ${runtimeLine}`;
    confidence = 'medium';
    problems.push({ id: failureCls?.class || 'RUNTIME_FAILURE', severity: 'high', evidence: runtimeLine, recommendation: 'Fix the reported startup error and inspect Logs before running again.' });
  }
  if (repeated.length) {
    problems.push({ id: 'REPEATED_INEFFECTIVE_REPAIR', severity: 'high', evidence: repeated, recommendation: 'Stop repeating the previous repair and perform deeper diagnosis.' });
    if (confidence === 'low') confidence = 'medium';
  }
  const report = {
    incidentId: `DIAG-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`,
    projectId: project.id, currentStatus: project.status, stack, runtime, fingerprint,
    problems, rootCause, confidence, evidence: evidence.slice(0, 30), affectedFiles: important,
    runtimeLine: runtimeLine || null,
    previousFailedAttempts: repeated,
    recentActivity: { jobs: recentJobs.map((j) => ({ id: j.id, type: j.type, status: j.status, stage: j.stage, error: String(j.error || '').slice(0, 1200), createdAt: j.created_at, updatedAt: j.updated_at })), events: recentEvents.map((e) => ({ stage: e.stage, status: e.status, message: String(e.message || '').slice(0, 1200), createdAt: e.created_at })) },
    recommendation: problems[0]?.recommendation || 'Collect a runtime/build/preview failure signal before changing code.',
    evidenceLedger: {
      problem: rootCause,
      evidenceFor: evidence.map((e) => e.finding),
      evidenceAgainst: invalidated.map((i) => i.reason),
      previousAttempts: repeated,
      conclusion: invalidated.length
        ? 'Previous missing-dependency hypothesis is invalid.'
        : (repeated.length
          ? 'Do not repeat the last repair without new evidence.'
          : (runtimeLine ? `Observed failure signal: ${runtimeLine}` : 'Need verification at the failing stage.')),
    },
    invalidatedHypotheses: invalidated,
    result: confidence === 'high' ? 'FAILED' : 'NEEDS_EVIDENCE',
    verificationPlan: ['Inspect affected files', 'Apply the smallest evidence-backed change only if safe', 'Build', 'Start exact runtime', 'Health/HTTP check', 'Functional/preview check', 'Compare before/after'],
    generatedAt: new Date().toISOString(),
  };
  if (ai) {
    try {
      if (typeof ai.complete === 'function') {
        const ctxSnap = await buildProjectContextSnapshot(sourceDir, { prompt: `${rootCause} ${fingerprint}` }).catch(() => null);
        const hints = ctxSnap ? formatContextHintsBlock(ctxSnap) : '';
        const session = await runNativeAgentSession({
          ai,
          sourceDir,
          system: 'You are a deterministic-first project diagnostician. Use read-only tools (read_file, search_text, inspect_routes, inspect_deps, inspect_env, preview_logs, inspect_database) to verify the exact root cause before answering. Never invent facts and never propose unrelated edits.',
          task: 'AGENT_EXPLORER',
          projectId: project.id,
          project,
          projects,
          allowWrite: false,
          allowExec: false,
          includeIntel: true,
          allowDbProbe: true,
          allowWeb: false,
          planOnly: true,
          strictTools: true,
          prompt: `${hints ? `${hints}\n\n` : ''}PROJECT DIAGNOSIS (READ-ONLY TOOL MODE).\nVerify the deterministic findings below against actual files and logs, then call finish with your diagnosis (you may summarize as plain text or JSON with root_cause, confidence, recommendation, verification).\n\nREPORT SUMMARY:\n${JSON.stringify({ incidentId: report.incidentId, rootCause: report.rootCause, confidence: report.confidence, fingerprint: report.fingerprint, problems: report.problems, runtimeLine: report.runtimeLine, affectedFiles: report.affectedFiles })}`,
          limits: { maxIterations: 6, maxToolCalls: 18, maxCallsPerTurn: 5 },
        });
        const text = String(session.summary || session.finalText || '').trim();
        let parsedJson = null;
        if (text) {
          const clean = text.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
          if (clean.startsWith('{')) { try { parsedJson = JSON.parse(clean); } catch { parsedJson = null; } }
        }
        report.ai = parsedJson && typeof parsedJson === 'object'
          ? {
            ...parsedJson,
            agent: { protocol: session.protocol, provider: session.provider, model: session.model, toolCalls: session.toolCalls, iterations: session.iterations },
          }
          : {
            root_cause: text || report.rootCause,
            confidence: report.confidence,
            recommendation: report.recommendation,
            summary: text,
            agent: { protocol: session.protocol, provider: session.provider, model: session.model, toolCalls: session.toolCalls, iterations: session.iterations },
          };
      } else if (typeof ai.completeJson === 'function') {
        const prompt = `PROJECT DIAGNOSER. Diagnose only from evidence. Do not invent facts. Preserve the app and never propose a patch without a proven root cause.\nREPORT:\n${JSON.stringify(report)}\nFILES:\n${reads.slice(0, 80000)}\nReturn JSON with root_cause, confidence, problems, recommendation, files, verification, stop_repeating.`;
        const result = await ai.completeJson({ task: 'PROJECT_DIAGNOSIS', system: 'You are a deterministic-first project diagnostician.', prompt, projectId: project.id });
        report.ai = result.json || null;
      }
    } catch (err) {
      report.ai = { unavailable: true, reason: String(err.message || err).slice(0, 500) };
    }
  }
  await projects.saveMetadata(project, 'project-diagnosis.json', report);
  await appendHistory(projects, project, report);
  if (db) db.setSetting(`diagnosis:${project.id}`, { incidentId: report.incidentId, fingerprint: report.fingerprint, generatedAt: report.generatedAt });
  return report;
}

export async function buildAdvisorReport({ project = null, projects, db = null, scope = '30d' } = {}) {
  const list = typeof projects.list === 'function' ? projects.list() : (project ? [project] : []);
  const cutoff = scope === '7d' ? Date.now() - 7 * 86400000 : scope === 'all' ? 0 : Date.now() - 30 * 86400000;
  const appImprovements = [];
  const builderInsights = [];
  const patterns = [];
  let failedJobs = 0;
  let nativeFails = 0;
  let previewPassBuildFail = 0;
  for (const item of list) {
    const repairs = await projects.readMetadata(item, 'upgrade-repair-history.json', []).catch(() => []);
    const diagnosis = await projects.readMetadata(item, 'project-diagnosis.json', null).catch(() => null);
    const runtime = await projects.readMetadata(item, 'runtime.json', {}).catch(() => ({}));
    const pending = await projects.readMetadata(item, 'release-pending.json', null).catch(() => null);
    const jobs = db ? db.all('SELECT type,status,error,created_at FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 40', item.id) : [];
    const recent = jobs.filter((j) => !cutoff || Date.parse(j.created_at || '') >= cutoff);
    failedJobs += recent.filter((j) => j.status === 'failed').length;
    if (String(diagnosis?.rootCause || '').includes('NATIVE') || recent.some((j) => /node-gyp|better-sqlite3|gyp ERR/i.test(j.error || ''))) {
      nativeFails += 1;
      appImprovements.push({ app: item.slug || item.id, what: 'Native dependency build risk', recommendation: 'Verify compile compatibility before Publish.', confidence: 'high' });
    }
    if (runtime.status === 'passed' && pending && ['workflow_failed', 'waiting_image'].includes(pending.status)) {
      previewPassBuildFail += 1;
      appImprovements.push({ app: item.slug || item.id, what: 'Preview passed but production image is not ready', recommendation: 'Treat GHCR/Actions as a separate stage from Preview.', confidence: 'high' });
    }
    if ((repairs || []).length > 2) {
      builderInsights.push({ what: 'Repeated repairs on one app', why: `${item.slug || item.id} has ${repairs.length} repair records`, recommendation: 'Stop repeating an ineffective patch without new evidence.', confidence: 'medium' });
    }
  }
  if (nativeFails >= 2) patterns.push({ what: 'Recurring native dependency build failures', why: `${nativeFails} apps`, recommendation: 'Add a pre-publish native compatibility check. Advisor will not change Builder itself.', confidence: 'high' });
  if (previewPassBuildFail >= 1) patterns.push({ what: 'Preview success used as production success', why: `${previewPassBuildFail} apps`, recommendation: 'Keep Preview, GitHub, GHCR, and SoloHost as separate gates.', confidence: 'high' });
  const report = {
    generatedAt: new Date().toISOString(),
    scope,
    overview: { appsAnalyzed: list.length, failedJobs, recurringNativeFailures: nativeFails, previewVsProductionGaps: previewPassBuildFail },
    patterns,
    appImprovements: appImprovements.slice(0, 12),
    builderInsights: builderInsights.slice(0, 8),
    findings: [...patterns, ...builderInsights, ...appImprovements].slice(0, 20).map((row) => ({
      problem: row.what,
      evidence: row.why || row.app || '',
      recommendation: row.recommendation,
      impact: row.what,
    })),
    expectedImprovement: 'Fewer repeated repairs and clearer Preview vs production gates.',
    mutatesCode: false,
  };
  if (project?.id) await projects.saveMetadata(project, 'builder-advisor.json', report);
  if (db) db.setSetting('advisor:last', { generatedAt: report.generatedAt, scope, apps: list.length });
  return report;
}

async function readImportant(sourceDir, files) {
  const chunks = [];
  for (const rel of files) {
    const text = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (text) chunks.push(`FILE ${rel}\n${text.slice(0, 10000)}`);
  }
  return chunks.join('\n\n');
}
function detectStack(files, reads) {
  const pkg = parsePackage(reads); const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  return { framework: deps.next ? 'Next.js' : deps.vite ? 'Vite' : deps.react ? 'React' : deps.vue ? 'Vue' : deps.express ? 'Express' : files.some((f) => f.endsWith('.html')) ? 'Static Web' : 'Unknown', runtime: files.includes('package.json') ? 'Node.js' : files.some((f) => /\.py$/.test(f)) ? 'Python' : 'Unknown', hasPackage: files.includes('package.json'), packageManager: files.includes('package-lock.json') ? 'npm' : files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn' : null, entryPoints: files.filter((f) => /(^|\/)(server|index|app)\.(js|mjs|cjs|ts|tsx)$/.test(f)).slice(0, 12), docker: files.filter((f) => /(^|\/)(Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)$/.test(f)).slice(0, 12), dependencies: Object.keys(deps).slice(0, 100) };
}
function detectRuntime(reads) {
  const writePaths = new Set(), localhostBinds = [], portHints = new Set();
  for (const block of reads.split(/\n\n(?=FILE )/)) { const m = block.match(/^FILE (.+)\n([\s\S]*)$/); if (!m) continue; const file = m[1], text = m[2]; for (const p of text.matchAll(/(?:mkdir(?:Sync)?|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream)\s*\([^\n]*?['"](\/[A-Za-z0-9_./-]+)['"]/g)) writePaths.add(p[1]); for (const p of text.matchAll(/(?:process\.env\.(?:DATA_DIR|DATABASE_PATH|UPLOAD_DIR|STORAGE_DIR)|['"](?:\/app\/(?:data|uploads|storage|db|cache)|\/data|\/storage)['"])/g)) writePaths.add(p[0]); if (/\.listen\s*\([^\n]*['"](?:127\.0\.0\.1|localhost)['"]/i.test(text)) localhostBinds.push(file); for (const p of text.matchAll(/(?:PORT|EXPOSE|port)\D{0,20}(\d{2,5})/gi)) portHints.add(Number(p[1])); }
  return { writePaths: [...writePaths].slice(0, 30), localhostBinds, portHints: [...portHints].filter((n) => n > 0 && n < 65536) };
}
function parsePackage(reads) { const m = reads.match(/FILE package\.json\n([\s\S]*?)(?=\n\nFILE |$)/); if (!m) return {}; try { return JSON.parse(m[1]); } catch { return {}; } }
function detectRepeatedFailures(history, fingerprint) { if (!fingerprint || fingerprint === 'NONE' || fingerprint === 'UNKNOWN') return []; return history.filter((h) => String(h?.fingerprint || h?.rootCause || '').includes(fingerprint) || String(h?.error || '').includes(fingerprint)).slice(-8); }
function countRepeated(values) { const map = new Map(); for (const value of values) { const key = String(value).replace(/\s+/g, ' ').slice(0, 240); map.set(key, (map.get(key) || 0) + 1); } return [...map.entries()].filter(([, count]) => count > 1).map(([value, count]) => ({ value, count })).slice(0, 10); }
async function manifestOf(dir) { const files = await listFiles(dir), out = []; for (const rel of files) { if (!SOURCE.test(rel) && !IMPORTANT.test(rel)) continue; const data = await fs.readFile(path.join(dir, rel)).catch(() => null); if (!data) continue; out.push({ path: rel.replace(/\\/g, '/'), sha256: sha256(data), size: data.length }); } return out; }
async function appendHistory(projects, project, report) { const old = await projects.readMetadata(project, 'diagnosis-history.json', []); const rows = Array.isArray(old) ? old : []; rows.push({ incidentId: report.incidentId, fingerprint: report.fingerprint, rootCause: report.rootCause, confidence: report.confidence, recommendation: report.recommendation, generatedAt: report.generatedAt }); await projects.saveMetadata(project, 'diagnosis-history.json', rows.slice(-50)); }
