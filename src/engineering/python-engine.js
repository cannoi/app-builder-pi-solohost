/**
 * Node.js Bridge for Python Engineering Intelligence Engine (v1.53.0).
 *
 * Design principles:
 *   - Single controlled CLI/worker bridge (spawn with argv array, shell: false, non-root).
 *   - Versioned JSON contract (`schemaVersion: '1.0.0'`), timeout, AbortSignal cancellation,
 *     stdout byte cap, structured error codes, and automatic Node.js fallback on failure.
 *   - External cacheDir only (`os.tmpdir()/paf-py-intel` or caller override) — NEVER writes
 *     cache files inside a user's app source directory.
 *   - Python is strictly read-only/analytical: Node.js retains exclusive file write, commit,
 *     and rollback ownership.
 *   - Env control: PYTHON_ENGINE=auto|on|off (default: auto), PYTHON_BIN=python3
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PYTHON_SCHEMA_VERSION = '1.0.0';
export const PYTHON_ENGINE_VERSION = '1.53.0';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_MEM_CACHE = 48;

const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), 'paf-py-intel');

const ALLOWED_COMMANDS = new Set([
  'health',
  'project_map',
  'graph_trace',
  'static_diagnostics',
  'root_cause',
  'security_scan',
  'backend_contract',
  'validate_patch',
]);

let cachedBin = undefined; // undefined = not probed yet, null = unavailable
const memCache = new Map();
const WORKER_IDLE_MS = 60_000;
let workerState = null; // { proc, bin, buf, seq, pending, idleTimer }
const stats = {
  calls: 0,
  ok: 0,
  cacheHits: 0,
  workerCalls: 0,
  fallbacks: 0,
  lastCommand: null,
  lastDurationMs: 0,
  lastPeakRssKb: 0,
  lastErrorCode: null,
};

function setWorkerIoRef(st, active) {
  if (!st?.proc) return;
  try {
    if (active) {
      st.proc.ref?.();
      st.proc.stdin?.ref?.();
      st.proc.stdout?.ref?.();
    } else {
      st.proc.unref?.();
      st.proc.stdin?.unref?.();
      st.proc.stdout?.unref?.();
    }
  } catch { /* ignore */ }
}

export function shutdownPythonWorker() {
  if (!workerState) return;
  const st = workerState;
  workerState = null;
  if (st.idleTimer) clearTimeout(st.idleTimer);
  setWorkerIoRef(st, false);
  for (const [, entry] of st.pending.entries()) {
    clearTimeout(entry.timer);
    entry.resolve(null);
  }
  st.pending.clear();
  try { st.proc.kill('SIGTERM'); } catch { /* ignore */ }
}

let exitHookRegistered = false;
function registerWorkerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('beforeExit', () => { shutdownPythonWorker(); });
  process.once('exit', () => {
    try { workerState?.proc?.kill('SIGTERM'); } catch { /* ignore */ }
  });
}

function bumpWorkerIdle(st) {
  if (st.idleTimer) clearTimeout(st.idleTimer);
  st.idleTimer = setTimeout(() => {
    if (workerState === st && st.pending.size === 0) shutdownPythonWorker();
  }, WORKER_IDLE_MS);
  st.idleTimer.unref?.();
}

function ensureWorker(bin) {
  if (process.env.PYTHON_WORKER === '0') return null;
  if (workerState && workerState.bin === bin && !workerState.proc.killed && workerState.proc.exitCode === null) {
    return workerState;
  }
  shutdownPythonWorker();
  registerWorkerExitHook();
  let proc;
  try {
    proc = spawn(bin, ['-u', '-m', 'engineering_engine', '--worker'], {
      cwd: REPO_ROOT,
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
  } catch {
    return null;
  }
  const st = { proc, bin, buf: '', seq: 0, pending: new Map(), idleTimer: null };
  workerState = st;
  setWorkerIoRef(st, false);
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    st.buf += chunk;
    if (st.buf.length > MAX_STDOUT_BYTES) {
      shutdownPythonWorker();
      return;
    }
    let nl;
    while ((nl = st.buf.indexOf('\n')) >= 0) {
      const line = st.buf.slice(0, nl).trim();
      st.buf = st.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const entry = st.pending.get(msg?.id);
      if (!entry) continue;
      st.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      if (st.pending.size === 0) {
        setWorkerIoRef(st, false);
        bumpWorkerIdle(st);
      }
    }
  });
  const onDead = () => { if (workerState === st) shutdownPythonWorker(); };
  proc.on('error', onDead);
  proc.on('close', onDead);
  bumpWorkerIdle(st);
  return st;
}

function callWorker(bin, command, reqObj, { timeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  const st = ensureWorker(bin);
  if (!st) return Promise.resolve(null);
  const id = ++st.seq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      st.pending.delete(id);
      if (st.pending.size === 0) setWorkerIoRef(st, false);
      resolve(null);
      if (workerState === st) shutdownPythonWorker();
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      st.pending.delete(id);
      clearTimeout(timer);
      if (st.pending.size === 0) setWorkerIoRef(st, false);
      resolve(null);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    st.pending.set(id, {
      timer,
      resolve: (val) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
    });
    if (st.idleTimer) clearTimeout(st.idleTimer);
    setWorkerIoRef(st, true);
    try {
      st.proc.stdin.write(`${JSON.stringify({ id, cmd: command, payload: reqObj })}\n`);
    } catch {
      st.pending.delete(id);
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      shutdownPythonWorker();
      resolve(null);
    }
  });
}

function engineMode() {
  const raw = String(process.env.PYTHON_ENGINE || 'auto').trim().toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'disabled') return 'off';
  if (raw === 'on' || raw === '1' || raw === 'true' || raw === 'required') return 'on';
  return 'auto';
}

function defaultPythonCandidates() {
  const custom = String(process.env.PYTHON_BIN || '').trim();
  return custom ? [custom] : ['python3', 'python'];
}

function runRawSpawn(bin, args, inputStr, { timeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, code: 'PYTHON_CANCELLED', error: 'Cancelled before spawn', stdout: '', stderr: '' });
      return;
    }

    let child;
    try {
      child = spawn(bin, args, {
        cwd: REPO_ROOT,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH || '',
          HOME: process.env.HOME || os.tmpdir(),
          TMPDIR: process.env.TMPDIR || os.tmpdir(),
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONIOENCODING: 'utf-8',
          PYTHONNOUSERSITE: '1',
        },
      });
    } catch (err) {
      resolve({ ok: false, code: err?.code === 'ENOENT' ? 'PYTHON_UNAVAILABLE' : 'PYTHON_SPAWN_ERROR', error: String(err?.message || err), stdout: '', stderr: '' });
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let settled = false;
    let timer = null;
    let killTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const forceStop = (code, message) => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 250);
      if (killTimer.unref) killTimer.unref();
      finish({ ok: false, code, error: message, stdout: '', stderr: stderr.slice(0, 400) });
    };

    const onAbort = () => forceStop('PYTHON_CANCELLED', 'Aborted by caller signal');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      forceStop('PYTHON_TIMEOUT', `Python engine timed out after ${timeoutMs}ms`);
    }, Math.max(200, Math.min(timeoutMs, 30_000)));
    if (timer.unref) timer.unref();

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        forceStop('PYTHON_OUTPUT_TOO_LARGE', `Python stdout exceeded ${MAX_STDOUT_BYTES} bytes`);
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({
        ok: false,
        code: err?.code === 'ENOENT' ? 'PYTHON_UNAVAILABLE' : 'PYTHON_SPAWN_ERROR',
        error: String(err?.message || err),
        stdout: '',
        stderr,
      });
    });
    child.on('close', (exitCode) => {
      finish({ ok: exitCode === 0, exitCode, stdout, stderr });
    });

    try {
      child.stdin.write(inputStr);
      child.stdin.end();
    } catch { /* process may have exited */ }
  });
}

async function resolvePythonBin({ forceProbe = false } = {}) {
  if (engineMode() === 'off') return null;
  if (!forceProbe && cachedBin !== undefined) return cachedBin;
  // Ensure engineering_engine package exists
  try {
    await fs.access(path.join(REPO_ROOT, 'engineering_engine', '__main__.py'));
  } catch {
    cachedBin = null;
    return null;
  }
  for (const bin of defaultPythonCandidates()) {
    const res = await runRawSpawn(bin, ['-m', 'engineering_engine', '--cmd', 'health'], '{}', { timeoutMs: 3000 });
    if (res.ok && res.stdout) {
      try {
        const parsed = JSON.parse(res.stdout);
        if (parsed?.ok && parsed?.schemaVersion === PYTHON_SCHEMA_VERSION) {
          cachedBin = bin;
          return cachedBin;
        }
      } catch { /* try next candidate */ }
    }
  }
  cachedBin = null;
  return null;
}

export async function isPythonEngineAvailable({ forceProbe = false } = {}) {
  return Boolean(await resolvePythonBin({ forceProbe }));
}

export function getPythonEngineStats() {
  return { ...stats, mode: engineMode(), bin: cachedBin || null, memCacheSize: memCache.size };
}

export function resetPythonEngineCache() {
  memCache.clear();
  cachedBin = undefined;
}

function setMemCache(key, value) {
  if (memCache.size >= MAX_MEM_CACHE) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
  memCache.set(key, value);
}

/**
 * Low-level versioned JSON RPC call to Python CLI engine.
 * Always resolves (never throws) with structured `{ ok, schemaVersion, engine, data, error }`.
 */
export async function runPythonEngine(command, payload = {}, opts = {}) {
  stats.calls += 1;
  stats.lastCommand = command;
  if (!ALLOWED_COMMANDS.has(command)) {
    stats.fallbacks += 1;
    stats.lastErrorCode = 'UNKNOWN_COMMAND';
    return { ok: false, engine: 'python', schemaVersion: PYTHON_SCHEMA_VERSION, command, data: null, error: { code: 'UNKNOWN_COMMAND', message: `Unsupported command: ${command}` } };
  }
  if (engineMode() === 'off') {
    stats.fallbacks += 1;
    stats.lastErrorCode = 'PYTHON_DISABLED';
    return { ok: false, engine: 'python', schemaVersion: PYTHON_SCHEMA_VERSION, command, data: null, error: { code: 'PYTHON_DISABLED', message: 'PYTHON_ENGINE=off' } };
  }

  const bin = await resolvePythonBin();
  if (!bin) {
    stats.fallbacks += 1;
    stats.lastErrorCode = 'PYTHON_UNAVAILABLE';
    return { ok: false, engine: 'python', schemaVersion: PYTHON_SCHEMA_VERSION, command, data: null, error: { code: 'PYTHON_UNAVAILABLE', message: 'Python 3 engineering engine unavailable' } };
  }

  const cacheDir = opts.cacheDir !== undefined ? opts.cacheDir : DEFAULT_CACHE_DIR;
  const reqObj = {
    schemaVersion: PYTHON_SCHEMA_VERSION,
    ...payload,
    ...(cacheDir ? { cacheDir } : {}),
  };
  const cacheKey = opts.cacheKey ? `${command}:${opts.cacheKey}` : null;
  if (cacheKey && !opts.bypassCache && memCache.has(cacheKey)) {
    stats.cacheHits += 1;
    return memCache.get(cacheKey);
  }

  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const workerResp = await callWorker(bin, command, reqObj, { timeoutMs, signal: opts.signal || null });
  if (workerResp && typeof workerResp === 'object' && workerResp.schemaVersion === PYTHON_SCHEMA_VERSION) {
    stats.workerCalls += 1;
    stats.lastDurationMs = Number(workerResp.durationMs || 0);
    stats.lastPeakRssKb = Number(workerResp.pythonPeakRssKb || 0);
    if (workerResp.ok) {
      stats.ok += 1;
      stats.lastErrorCode = null;
      const out = {
        ok: true,
        engine: 'python',
        engineVersion: workerResp.engineVersion || PYTHON_ENGINE_VERSION,
        schemaVersion: PYTHON_SCHEMA_VERSION,
        command,
        durationMs: stats.lastDurationMs,
        pythonPeakRssKb: stats.lastPeakRssKb,
        evidenceLevel: workerResp.evidenceLevel || 'UNKNOWN',
        data: workerResp.data,
        error: null,
      };
      if (cacheKey) setMemCache(cacheKey, out);
      return out;
    }
    stats.fallbacks += 1;
    stats.lastErrorCode = workerResp.error?.code || 'PYTHON_ERROR';
    return {
      ok: false,
      engine: 'python',
      engineVersion: workerResp.engineVersion || PYTHON_ENGINE_VERSION,
      schemaVersion: PYTHON_SCHEMA_VERSION,
      command,
      durationMs: stats.lastDurationMs,
      pythonPeakRssKb: stats.lastPeakRssKb,
      data: null,
      error: workerResp.error || { code: 'PYTHON_ERROR', message: 'Worker error' },
    };
  }
  const raw = await runRawSpawn(bin, ['-m', 'engineering_engine', '--cmd', command], JSON.stringify(reqObj), {
    timeoutMs,
    signal: opts.signal || null,
  });

  if (!raw.stdout) {
    stats.fallbacks += 1;
    stats.lastErrorCode = raw.code || 'PYTHON_ERROR';
    return {
      ok: false,
      engine: 'python',
      schemaVersion: PYTHON_SCHEMA_VERSION,
      command,
      data: null,
      error: { code: raw.code || 'PYTHON_ERROR', message: raw.error || raw.stderr || 'Empty Python response' },
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch (err) {
    stats.fallbacks += 1;
    stats.lastErrorCode = 'PYTHON_INVALID_OUTPUT';
    return {
      ok: false,
      engine: 'python',
      schemaVersion: PYTHON_SCHEMA_VERSION,
      command,
      data: null,
      error: { code: 'PYTHON_INVALID_OUTPUT', message: String(err?.message || err).slice(0, 200) },
    };
  }

  if (parsed?.schemaVersion !== PYTHON_SCHEMA_VERSION) {
    stats.fallbacks += 1;
    stats.lastErrorCode = 'SCHEMA_VERSION_MISMATCH';
    return {
      ok: false,
      engine: 'python',
      schemaVersion: PYTHON_SCHEMA_VERSION,
      command,
      data: null,
      error: { code: 'SCHEMA_VERSION_MISMATCH', message: `Expected ${PYTHON_SCHEMA_VERSION}, got ${parsed?.schemaVersion}` },
    };
  }

  stats.lastDurationMs = Number(parsed.durationMs || 0);
  stats.lastPeakRssKb = Number(parsed.pythonPeakRssKb || 0);

  const result = {
    ok: Boolean(parsed.ok),
    engine: 'python',
    engineVersion: parsed.engineVersion || PYTHON_ENGINE_VERSION,
    schemaVersion: parsed.schemaVersion,
    command,
    durationMs: stats.lastDurationMs,
    pythonPeakRssKb: stats.lastPeakRssKb,
    evidenceLevel: parsed.evidenceLevel || 'UNKNOWN',
    data: parsed.data || null,
    error: parsed.error || null,
  };

  if (result.ok) {
    stats.ok += 1;
    if (cacheKey) setMemCache(cacheKey, result);
  } else {
    stats.fallbacks += 1;
    stats.lastErrorCode = result.error?.code || 'ENGINE_ERROR';
  }
  return result;
}

// Convenience typed wrappers for B1–B7
export const pyHealth = (opts = {}) => runPythonEngine('health', {}, opts);
export const pyBuildProjectMap = (sourceDir, opts = {}) =>
  runPythonEngine('project_map', {
    sourceDir,
    maxFiles: opts.maxFiles || 400,
    changedFiles: opts.changedFiles || undefined,
    includeFilesDetail: Boolean(opts.includeFilesDetail),
  }, opts);

export const pyAnalyzeGraphAndTrace = (sourceDir, opts = {}) =>
  runPythonEngine('graph_trace', {
    sourceDir,
    symbol: opts.symbol || undefined,
    entry: opts.entry || undefined,
    changedFiles: opts.changedFiles || undefined,
    maxFiles: opts.maxFiles || 400,
  }, opts);

export const pyRunStaticDiagnostics = (sourceDir, opts = {}) =>
  runPythonEngine('static_diagnostics', {
    sourceDir,
    checks: opts.checks || ['syntax', 'imports', 'json', 'sql', 'html'],
    files: opts.files || undefined,
    maxFiles: opts.maxFiles || 350,
  }, opts);

export const pyAnalyzeRootCause = (sourceDir, opts = {}) =>
  runPythonEngine('root_cause', {
    sourceDir,
    userRequirement: opts.userRequirement || '',
    logs: String(opts.logs || '').slice(-12_000),
    httpFailures: Array.isArray(opts.httpFailures) ? opts.httpFailures.slice(0, 8) : undefined,
    maxFiles: opts.maxFiles || 350,
  }, opts);

export const pyScanSecurity = (sourceDir, opts = {}) =>
  runPythonEngine('security_scan', { sourceDir, maxFiles: opts.maxFiles || 500 }, opts);

export const pyVerifyBackendContract = (sourceDir, opts = {}) =>
  runPythonEngine('backend_contract', {
    sourceDir,
    baseUrl: opts.baseUrl || undefined,
    maxFiles: opts.maxFiles || 350,
  }, opts);

export const pyValidatePatch = (sourceDir, edits = [], opts = {}) =>
  runPythonEngine('validate_patch', {
    sourceDir,
    edits,
    forbidPaths: opts.forbidPaths || [],
  }, { ...opts, cacheDir: null });

/**
 * Compact AI context formatter: sends ONLY focused evidence & relevant scope,
 * NEVER the full Project Map.
 */
export function buildFocusedAiContext(analysis, maxChars = 1400) {
  if (!analysis || !analysis.ok || !analysis.data) return '';
  const d = analysis.data;
  const lines = [`[Python Engineering Intelligence v${analysis.engineVersion || PYTHON_ENGINE_VERSION} · ${analysis.command} · ${analysis.evidenceLevel || 'UNKNOWN'}]`];
  if (d.rootCauseRef) {
    lines.push(`ROOT_CAUSE_REF: ${d.rootCauseRef} (layer=${d.layer}, evidence=${d.evidenceLevel})`);
  } else if (d.evidenceInsufficient) {
    lines.push('ROOT_CAUSE_REF: UNVERIFIED (insufficient evidence — inspect before patching)');
  }
  if (Array.isArray(d.hypotheses) && d.hypotheses.length) {
    for (const h of d.hypotheses.slice(0, 3)) {
      lines.push(`- [${h.evidenceLevel}/${h.layer}] ${h.summary}${h.suggestedFix ? ` | Fix: ${h.suggestedFix}` : ''}`);
    }
  }
  if (Array.isArray(d.recommendedScope) && d.recommendedScope.length) {
    lines.push(`FOCUS_FILES: ${d.recommendedScope.slice(0, 8).join(', ')}`);
  }
  if (Array.isArray(d.errors) && d.errors.length) {
    for (const e of d.errors.slice(0, 5)) {
      lines.push(`- [${e.kind}] ${e.message}`);
    }
  }
  if (Array.isArray(d.missingEndpoints) && d.missingEndpoints.length) {
    lines.push(`MISSING_API_ROUTES: ${d.missingEndpoints.slice(0, 5).map((m) => `${m.method} ${m.path}`).join(', ')}`);
  }
  if (Array.isArray(d.sqliteRowsBugs) && d.sqliteRowsBugs.length) {
    lines.push(`SQLITE_ROWS_BUG: ${d.sqliteRowsBugs.join(', ')} (replace .all().rows with .all())`);
  }
  if (Array.isArray(d.accepted) || Array.isArray(d.rejected)) {
    lines.push(`PATCH_VALIDATION: accepted=${(d.accepted || []).length} rejected=${(d.rejected || []).length}`);
  }
  return lines.join('\n').slice(0, maxChars);
}
