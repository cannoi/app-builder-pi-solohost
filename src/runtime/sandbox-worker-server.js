/**
 * Ephemeral sandbox worker HTTP service.
 * Runs inside a dedicated, non-root worker container. It never mounts Builder
 * source, persistent Builder data, provider keys, or the Docker socket.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const PROTOCOL = 'pi-solohost-sandbox-worker/v1';
const HARD_FILES = 20000;
const HARD_BYTES = 128 * 1024 * 1024;
const DENIED = /(^|\/)(?:\.env(?:\..*)?|\.git|node_modules|\.ssh|\.aws|\.npmrc|\.pypirc|\.netrc|\.builder-sandboxes|secrets?(?:\..*)?|credentials?(?:\..*)?)(?:\/|$)|\.(?:pem|key|p12|pfx|sqlite|sqlite3|db)$/i;

const DENIED_ENV = /(?:^|_)(?:API_KEY|KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|PRIVATE)(?:_|$)|^(?:DATABASE_URL|DB_URL|REDIS_URL|MONGO_URL|MYSQL_URL|POSTGRES_URL|SQLITE_PATH|AWS_|AZURE_|GCP_|GOOGLE_|GITHUB_|GH_|OPENAI_|GEMINI_|DEEPSEEK_|ANTHROPIC_|BUILDER_|SANDBOX_|PLAYWRIGHT_|NPM_CONFIG_)/i;
const RESERVED_ENV = new Set(['PORT', 'HOST', 'BIND', 'NODE_ENV', 'HOME', 'DATA_DIR', 'UPLOAD_DIR', 'WORKSPACE_DIR', 'PROJECTS_DIR', 'PREVIEW_ONLINE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']);

function safeJobEnv(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return {};
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(values).slice(0, 100)) {
    const key = String(rawKey).trim();
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/i.test(key) || DENIED_ENV.test(key) || RESERVED_ENV.has(key.toUpperCase())) continue;
    if (!['string', 'number', 'boolean'].includes(typeof rawValue)) continue;
    const value = String(rawValue);
    if (value.length > 4096 || value.includes('\0')) continue;
    out[key] = value;
  }
  return out;
}

function safeRelative(value) {
  const rel = String(value || '').replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || /^[a-z]:/i.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..') || DENIED.test(rel)) return null;
  return rel;
}

function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store' });
  res.end(data);
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('Request exceeds worker payload limit.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  let raw = Buffer.concat(chunks);
  if (String(req.headers['content-encoding'] || '').toLowerCase() === 'gzip') {
    try {
      raw = gunzipSync(raw, { maxOutputLength: maxBytes });
    } catch {
      throw Object.assign(new Error('Invalid or oversized gzip request body.'), { statusCode: 400 });
    }
  }
  try { return JSON.parse(raw.toString('utf8')); }
  catch { throw Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 }); }
}

async function ensureToken(tokenFile) {
  await fs.mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  const secureTokenFile = async () => {
    // Windows Docker bind mounts enforce host ACLs and may reject POSIX chown/chmod.
    // The launcher keeps this directory private on the host; skip POSIX ownership
    // changes only for that explicitly selected development mount.
    if (process.env.SANDBOX_WORKER_HOST_MOUNT === 'true') return;
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const gid = Math.max(0, Number(process.env.SANDBOX_WORKER_TOKEN_GID || 1000));
      // The Builder mounts this volume read-only as uid/gid 1000. The parent
      // must be group-traversable or the token file remains unreadable even
      // when its own mode is 0640.
      await fs.chown(path.dirname(tokenFile), 0, gid);
      await fs.chmod(path.dirname(tokenFile), 0o750);
      await fs.chown(tokenFile, 0, gid);
      await fs.chmod(tokenFile, 0o640);
    }
  };
  try {
    const existing = (await fs.readFile(tokenFile, 'utf8')).trim();
    if (existing.length >= 32) { await secureTokenFile(); return existing; }
  } catch { /* create below */ }
  const token = randomBytes(48).toString('base64url');
  try {
    const handle = await fs.open(tokenFile, 'wx', 0o600);
    await handle.writeFile(token, 'utf8');
    await handle.close();
    await secureTokenFile();
    return token;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = (await fs.readFile(tokenFile, 'utf8')).trim();
    if (existing.length < 32) throw new Error('Worker token file is invalid.');
    await secureTokenFile();
    return existing;
  }
}

function authorized(req, token) {
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function writeSource(root, files) {
  if (!Array.isArray(files) || files.length > HARD_FILES) throw new Error('Worker source file count exceeds the hard limit.');
  const seen = new Set();
  let bytes = 0;
  for (const item of files) {
    const rel = safeRelative(item?.path);
    if (!rel || seen.has(rel) || typeof item?.contentBase64 !== 'string') throw new Error('Worker source contains an unsafe, duplicate, or malformed file.');
    seen.add(rel);
    const data = Buffer.from(item.contentBase64, 'base64');
    if (data.toString('base64') !== item.contentBase64.replace(/\s/g, '')) throw new Error(`Invalid base64 source file: ${rel}`);
    bytes += data.length;
    if (bytes > HARD_BYTES) throw new Error('Worker source exceeds the hard byte limit.');
    const parts = path.dirname(rel) === '.' ? [] : path.dirname(rel).split('/');
    let parent = root;
    await fs.chmod(root, 0o777);
    for (const part of parts) { parent = path.join(parent, part); await fs.mkdir(parent, { recursive: true, mode: 0o777 }); await fs.chmod(parent, 0o777); }
    const target = path.join(root, rel);
    const requestedMode = Number.isInteger(item.mode) ? (item.mode & 0o777) : 0o644;
    const fileMode = (requestedMode & 0o111 ? 0o777 : 0o666);
    const handle = await fs.open(target, 'wx', fileMode);
    await handle.writeFile(data);
    await handle.close();
    await fs.chmod(target, fileMode);
  }
  return { count: seen.size, bytes };
}

async function createChromiumWrapper(jobRoot) {
  const wrapperPath = path.join(jobRoot, 'chromium-wrapper.sh');
  const script = `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*) profile="${'${arg#*=}'}"; [ -d "$profile" ] && chmod 0777 "$profile" 2>/dev/null || true ;;
  esac
done
exec su-exec 10001:10001 /usr/bin/chromium "$@"
`;
  await fs.writeFile(wrapperPath, script, { mode: 0o755 });
  await fs.chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function inventory(root) {
  const map = new Map();
  let totalBytes = 0;
  async function walk(dir, prefix = '') {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (['node_modules', '.git', '.builder-sandboxes', '.venv', '.cache', '.next', '.nuxt', '.turbo', 'coverage', 'playwright-report', 'test-results', 'artifacts', 'uploads', 'dist', 'build', 'out', 'tmp'].includes(entry.name.toLowerCase()) || entry.name.startsWith('.env')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!safeRelative(rel) || entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(abs, rel); continue; }
      if (!entry.isFile() || /\.(?:sqlite|sqlite3|db)$/i.test(entry.name)) continue;
      const data = await fs.readFile(abs);
      totalBytes += data.length;
      if (totalBytes > HARD_BYTES) throw new Error('Worker output exceeds the hard byte limit.');
      const stat = await fs.stat(abs);
      map.set(rel, { digest: createHash('sha256').update(data).digest('hex'), data, mode: stat.mode & 0o777 });
      if (map.size > HARD_FILES) throw new Error('Worker output file count exceeds the hard limit.');
    }
  }
  await walk(root);
  return map;
}

function safeText(value, max = 240) {
  return String(value || '').replace(/\/tmp\/pi-solohost-sandbox-worker\/job-[^\s:'"]+/g, '<worker-job>').replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]').replace(/\b(api[_-]?key|token|secret|password|credential)\b\s*[:=]\s*[^,\s;]+/gi, '$1=[redacted]').replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[redacted]@').slice(0, max);
}

function safeRuntimeProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const pick = (key) => profile[key] == null ? '' : safeText(profile[key], 100);
  return { framework: pick('framework'), runtime: pick('runtime'), language: pick('language'), entrypoint: profile.entrypoint ? path.basename(String(profile.entrypoint)).slice(0, 100) : '' };
}

function safeResult(result, evidence, passed) {
  const browser = result?.browser || result?.e2e || {};
  const database = result?.databaseResult;
  const backend = result?.backendQa;
  return {
    ok: passed,
    status: safeText(result?.status || (passed ? 'passed' : 'failed'), 40),
    gateStatus: safeText(result?.gateStatus || result?.gate?.status, 80),
    verificationStatus: safeText(result?.verificationStatus, 80),
    runtime: 'remote-sandbox-worker',
    runtimeProfile: safeRuntimeProfile(result?.runtimeProfile),
    health: result?.health === true,
    rootStatus: Number(result?.rootStatus) || null,
    browser: { status: safeText(browser?.status || 'not_run', 40), evidence: { browserAvailable: browser?.evidence?.browserAvailable === true, loaded: browser?.evidence?.loaded === true } },
    e2e: { status: safeText(browser?.status || 'not_run', 40) },
    evidence,
    evidenceLevel: safeText(result?.evidenceLevel || 'http', 20),
    databaseResult: database ? { ok: database.ok === true, failedAdapters: Array.isArray(database.failedAdapters) ? database.failedAdapters.slice(0, 10).map((v) => safeText(v, 80)) : [] } : null,
    backendQa: backend ? { ok: backend.ok === true, status: safeText(backend.status, 40), score: Number(backend.score) || 0 } : null,
    hybrid_gate: result?.hybrid_gate ? { status: safeText(result.hybrid_gate.status, 80), mandatory_failures: Array.isArray(result.hybrid_gate.mandatory_failures) ? result.hybrid_gate.mandatory_failures.slice(0, 20).map((v) => safeText(typeof v === 'string' ? v : JSON.stringify(v), 160)) : [] } : null,
    gate: result?.gate ? { status: safeText(result.gate.status, 80), reasons: Array.isArray(result.gate.reasons) ? result.gate.reasons.slice(0, 10).map((v) => safeText(v, 240)) : [] } : null,
    durationMs: Math.max(0, Number(result?.durationMs) || 0),
    warnings: Array.isArray(result?.warnings) ? result.warnings.slice(0, 10).map((v) => safeText(v, 240)) : [],
    reasonCode: result?.reasonCode ? safeText(result.reasonCode, 80) : undefined,
    error: result?.error ? safeText(result.error, 800) : undefined,
  };
}

function safeEvidence(result) {
  const gate = result?.hybrid_gate || result?.gate?.hybrid_gate || {};
  const browser = result?.browser || result?.e2e || {};
  const database = result?.databaseResult || {};
  return {
    health: result?.health === true,
    verificationStatus: String(result?.verificationStatus || '').slice(0, 80),
    gateStatus: String(result?.gateStatus || result?.gate?.status || '').slice(0, 80),
    browserStatus: String(browser?.status || 'not_run').slice(0, 40),
    browserAvailable: browser?.evidence?.browserAvailable === true,
    databaseStatus: database?.ok === true ? 'passed' : (database?.ok === false ? 'failed' : 'not_required_or_unavailable'),
    securityCritical: Number(result?.gate?.securityResult?.critical ?? gate?.securityCritical ?? 0) || 0,
    runtime: String(result?.runtime || '').slice(0, 60),
    durationMs: Math.max(0, Number(result?.durationMs) || 0),
  };
}

export function createSandboxWorkerServer({
  tokenFile = process.env.SANDBOX_WORKER_TOKEN_FILE || '/app/workspace/sandbox-auth/worker-token',
  workspaceRoot = process.env.SANDBOX_WORKER_WORKSPACE || '/tmp/pi-solohost-sandbox-worker',
  maxBodyBytes = Number(process.env.SANDBOX_WORKER_MAX_BODY_BYTES || 180 * 1024 * 1024),
  previewFactory = null,
  log = console,
} = {}) {
  let tokenPromise = null;
  let active = false;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true, service: 'pi-solohost-sandbox-worker', protocol: PROTOCOL, busy: active });
    if (req.method !== 'POST' || req.url !== '/v1/execute') return json(res, 404, { error: 'not_found' });
    try {
      tokenPromise ||= ensureToken(tokenFile);
      const token = await tokenPromise;
      if (!authorized(req, token)) return json(res, 401, { error: 'unauthorized' });
      if (active) { req.resume(); res.setHeader('retry-after', '1'); return json(res, 429, { error: 'worker_busy', retryable: true }); }
      active = true;
      let jobRoot = null;
      let preview = null;
      const abortController = new AbortController();
      const onResponseClose = () => { if (!res.writableEnded) abortController.abort(); };
      res.once('close', onResponseClose);
      try {
        const payload = await readBody(req, Math.min(192 * 1024 * 1024, Math.max(1024 * 1024, Number(maxBodyBytes) || 180 * 1024 * 1024)));
        if (payload?.protocol !== PROTOCOL || !payload.job || !Array.isArray(payload.files)) return json(res, 400, { error: 'invalid_protocol_envelope' });
        const timeoutSec = Math.max(10, Math.min(Number(payload.job.timeoutSec) || 180, 900));
        const jobId = randomUUID();
        await fs.mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
        jobRoot = await fs.mkdtemp(path.join(workspaceRoot, 'job-'));
        const sourcePath = path.join(jobRoot, 'source');
        const metadataDir = path.join(jobRoot, 'metadata');
        const artifactsDir = path.join(jobRoot, 'artifacts');
        const dataDir = path.join(jobRoot, 'data');
        const workDir = path.join(jobRoot, 'workspace');
        const projectsDir = path.join(jobRoot, 'projects');
        await fs.mkdir(sourcePath, { recursive: true, mode: 0o777 });
        await fs.chmod(jobRoot, 0o755);
        await fs.chmod(workspaceRoot, 0o711);
        await fs.mkdir(metadataDir, { recursive: true, mode: 0o700 });
        await fs.mkdir(artifactsDir, { recursive: true, mode: 0o700 });
        await fs.mkdir(dataDir, { recursive: true, mode: 0o777 });
        await fs.mkdir(workDir, { recursive: true, mode: 0o777 });
        await fs.mkdir(projectsDir, { recursive: true, mode: 0o777 });
        for (const writableDir of [dataDir, workDir, projectsDir]) await fs.chmod(writableDir, 0o777);
        const sourceStats = await writeSource(sourcePath, payload.files);
        const before = await inventory(sourcePath);
        const executionUid = Number(process.env.BUILDER_SANDBOX_EXEC_UID || 10001);
        const executionGid = Number(process.env.BUILDER_SANDBOX_EXEC_GID || 10001);
        if (previewFactory) preview = await previewFactory({
          cfg: { limits: { sandboxTimeoutSec: timeoutSec }, preview: { requireBrowserTest: true, runBackendQa: true } },
          log,
        });
        else {
          const { NativePreview } = await import('./native-preview.js');
          preview = new NativePreview({ cfg: { limits: { sandboxTimeoutSec: timeoutSec }, preview: { requireBrowserTest: true, runBackendQa: true } }, log });
        }
        const previousChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
        if (process.env.SANDBOX_WORKER_CHROMIUM_AS_SANDBOX !== 'false') process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = await createChromiumWrapper(jobRoot);
        let result;
        try { result = await preview.run({
          sourcePath,
          projectSlug: `worker-${jobId}`,
          timeout: timeoutSec,
          keepRunning: false,
          acceptancePlan: payload.acceptancePlan && typeof payload.acceptancePlan === 'object' ? payload.acceptancePlan : null,
          captureImages: Boolean(payload.job.captureImages),
          skipInternetProbe: true,
          metadataDir,
          artifactsDir,
          signal: abortController.signal,
          envOverrides: {
            DATA_DIR: dataDir,
            UPLOAD_DIR: path.join(dataDir, 'uploads'),
            WORKSPACE_DIR: workDir,
            PROJECTS_DIR: projectsDir,
            ...safeJobEnv(payload.env),
            PREVIEW_ONLINE: 'true',
            HOME: '/tmp',
          },
        }); } finally {
          if (previousChromium === undefined) delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
          else process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = previousChromium;
        }
        await Promise.resolve(preview?.stopAll?.()).catch(() => {});
        const after = await inventory(sourcePath);
        const passed = result?.status === 'passed' && result?.health === true;
        const patch = [];
        const deletedPaths = [];
        let patchBytes = 0;
        if (passed) {
          for (const [rel, item] of after) {
            if (before.get(rel)?.digest === item.digest) continue;
            patchBytes += item.data.length;
            if (patchBytes > HARD_BYTES) throw new Error('Worker patch exceeds the hard byte limit.');
            patch.push({ path: rel, mode: item.mode, contentBase64: item.data.toString('base64') });
          }
          for (const rel of before.keys()) if (!after.has(rel)) deletedPaths.push(rel);
        }
        const evidence = safeEvidence(result);
        if (!passed) {
          return json(res, 200, { protocol: PROTOCOL, status: 'failed', workerId: process.env.SANDBOX_WORKER_ID || os.hostname(), result: safeResult(result, evidence, false), evidence });
        }
        return json(res, 200, {
          protocol: PROTOCOL,
          status: 'completed',
          workerId: process.env.SANDBOX_WORKER_ID || os.hostname(),
          result: { ...safeResult(result, evidence, true), sourceFiles: sourceStats.count, sourceBytes: sourceStats.bytes },
          evidence,
          patch,
          deletedPaths,
        });
      } finally {
        await Promise.resolve(preview?.stopAll?.()).catch(() => {});
        res.removeListener('close', onResponseClose);
        if (jobRoot) await fs.rm(jobRoot, { recursive: true, force: true }).catch((error) => log?.error?.('[sandbox-worker] workspace cleanup failed', { error: String(error?.message || error) }));
        active = false;
      }
    } catch (error) {
      active = false;
      log?.error?.('[sandbox-worker] request failed', { error: String(error?.message || error) });
      return json(res, Number(error?.statusCode) || 400, { error: String(error?.message || error).slice(0, 500) });
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Math.max(1024, Math.min(Number(process.env.PORT || 8091), 65535));
  const server = createSandboxWorkerServer();
  await ensureToken(process.env.SANDBOX_WORKER_TOKEN_FILE || '/app/workspace/sandbox-auth/worker-token');
  server.listen(port, '0.0.0.0', () => console.log(`[sandbox-worker] listening on 0.0.0.0:${port}`));
  const shutdown = async () => { server.close(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
