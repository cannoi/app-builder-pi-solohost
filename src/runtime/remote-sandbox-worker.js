import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const DENIED = /(^|\/)(?:\.env(?:\..*)?|\.git|node_modules|\.ssh|\.aws|\.npmrc|\.pypirc|\.netrc|\.builder-sandboxes|secrets?(?:\..*)?|credentials?(?:\..*)?)(?:\/|$)|\.(?:pem|key|p12|pfx|sqlite|sqlite3|db)$/i;
const MAX_FILES_HARD = 50000;
const MAX_BYTES_HARD = 512 * 1024 * 1024;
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
  if (!rel || rel.length > 512 || rel.startsWith('/') || /^[a-z]:/i.test(rel) || rel.split('/').some((part) => !part || part.length > 255 || part === '.' || part === '..') || DENIED.test(rel)) return null;
  return rel;
}

async function collectSource(root, { maxFiles, maxBytes }) {
  const files = [];
  let totalBytes = 0;
  async function walk(dir, prefix = '') {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (['node_modules', '.git', '.builder-sandboxes', '.venv', '.cache', '.next', '.nuxt', '.turbo', 'coverage', 'playwright-report', 'test-results', 'artifacts', 'uploads', 'dist', 'build', 'out', 'tmp'].includes(entry.name.toLowerCase()) || entry.name.startsWith('.env') || ['.npmrc', '.pypirc', '.netrc', '.aws', '.ssh'].includes(entry.name.toLowerCase())) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const safe = safeRelative(rel);
      if (!safe || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full, safe); continue; }
      if (!entry.isFile()) continue;
      const data = await fs.readFile(full);
      totalBytes += data.length;
      if (files.length >= maxFiles || totalBytes > maxBytes) throw new Error('REMOTE_WORKER_SOURCE_LIMIT: staged project exceeds configured worker upload limits.');
      const stat = await fs.stat(full);
      files.push({ path: safe, mode: stat.mode & 0o777, contentBase64: data.toString('base64') });
    }
  }
  await walk(root);
  return { files, totalBytes };
}

async function applyPatch(root, patch, deletedPaths, maxBytes, maxFiles) {
  if (!Array.isArray(patch) || !Array.isArray(deletedPaths) || patch.length + deletedPaths.length > maxFiles) throw new Error('REMOTE_WORKER_PROTOCOL: patch and deletedPaths must be bounded arrays.');
  const seen = new Set();
  let bytes = 0;
  for (const item of patch) {
    const rel = safeRelative(item?.path);
    if (!rel || typeof item?.contentBase64 !== 'string' || seen.has(rel)) throw new Error('REMOTE_WORKER_PROTOCOL: worker returned an unsafe, duplicate, or malformed patch entry.');
    seen.add(rel);
    const data = Buffer.from(item.contentBase64, 'base64');
    if (data.toString('base64') !== item.contentBase64.replace(/\s/g, '')) throw new Error(`REMOTE_WORKER_PROTOCOL: invalid base64 for ${rel}.`);
    bytes += data.length;
    if (bytes > maxBytes) throw new Error('REMOTE_WORKER_PATCH_LIMIT: worker patch exceeds configured limits.');
    let cursor = root;
    for (const part of rel.split('/')) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor).catch(() => null);
      if (stat?.isSymbolicLink()) throw new Error(`REMOTE_WORKER_PROTOCOL: refusing symlink patch target ${rel}.`);
    }
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    const target = path.join(root, rel);
    const temp = `${target}.worker-${process.pid}.tmp`;
    await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 }).catch(async (err) => { await fs.rm(temp, { force: true }); throw err; });
    let mode = Number.isInteger(item.mode) ? (item.mode & 0o777) : 0o644;
    if (!(mode & 0o444)) mode |= 0o644;
    if (!(mode & 0o200)) mode |= 0o200;
    await fs.chmod(temp, mode);
    await fs.rename(temp, target);
  }
  for (const value of deletedPaths) {
    const rel = safeRelative(value);
    if (!rel || seen.has(rel)) throw new Error('REMOTE_WORKER_PROTOCOL: worker returned an unsafe or duplicate deletion path.');
    seen.add(rel);
    const target = path.join(root, rel);
    let cursor = root;
    for (const part of rel.split('/')) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor).catch(() => null);
      if (stat?.isSymbolicLink()) throw new Error(`REMOTE_WORKER_PROTOCOL: refusing symlink deletion target ${rel}.`);
    }
    await fs.rm(target, { force: true });
  }
}

export function shouldFallbackToLocalSandbox(mode, result) {
  return String(mode || 'auto').toLowerCase() === 'auto' && result?.ok === false && result?.reasonCode === 'REMOTE_WORKER_UNAVAILABLE';
}

export class RemoteSandboxWorker {
  constructor({ url = process.env.BUILDER_SANDBOX_WORKER_URL, token = process.env.BUILDER_SANDBOX_WORKER_TOKEN, tokenFile = process.env.BUILDER_SANDBOX_WORKER_TOKEN_FILE, timeoutMs = Number(process.env.BUILDER_SANDBOX_WORKER_TIMEOUT_MS || 240000), maxFiles = Number(process.env.BUILDER_SANDBOX_WORKER_MAX_FILES || 20000), maxMb = Number(process.env.BUILDER_SANDBOX_WORKER_MAX_MB || 128), fetchImpl = globalThis.fetch, log = null } = {}) {
    this.url = String(url || '').trim().replace(/\/$/, '');
    this.token = String(token || '').trim();
    this.tokenFile = String(tokenFile || '').trim();
    this.timeoutMs = Math.max(1000, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 240000, 900000));
    this.maxFiles = Math.max(100, Math.min(Number.isFinite(maxFiles) ? maxFiles : 20000, MAX_FILES_HARD));
    this.maxBytes = Math.max(16, Math.min(Number.isFinite(maxMb) ? maxMb : 128, MAX_BYTES_HARD / 1048576)) * 1048576;
    this.fetch = fetchImpl;
    this.log = log;
  }

  get configured() { return Boolean(this.url); }

  async execute({ sourcePath, projectSlug, timeout = 180, acceptancePlan = null, captureImages = false, skipInternetProbe = false, envOverrides = null, metadataDir = null, artifactsDir = null } = {}) {
    if (!this.configured) throw new Error('REMOTE_WORKER_NOT_CONFIGURED');
    let endpoint;
    try { endpoint = new URL(`${this.url}/v1/execute`); } catch { return { ok: false, status: 'failed', error: 'REMOTE_WORKER_URL_INVALID', reasonCode: 'REMOTE_WORKER_FAILED' }; }
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return { ok: false, status: 'failed', error: 'REMOTE_WORKER_URL_INVALID: credentials, query and fragment are not allowed in worker URL.', reasonCode: 'REMOTE_WORKER_FAILED' };
    const trustedInternalHttp = endpoint.protocol === 'http:' && ['sandbox-worker', 'sandbox-egress', 'localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (endpoint.protocol !== 'https:' && !trustedInternalHttp) return { ok: false, status: 'failed', error: 'REMOTE_WORKER_TLS_REQUIRED: remote worker URL must use HTTPS unless it is a private Compose worker/relay service.', reasonCode: 'REMOTE_WORKER_FAILED' };
    let token = this.token;
    if (!token && this.tokenFile) {
      const deadline = Date.now() + Math.min(10000, this.timeoutMs);
      while (!token && Date.now() < deadline) {
        try { token = (await fs.readFile(this.tokenFile, 'utf8')).trim(); } catch { /* wait for worker to create shared token */ }
        if (!token) await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    if (!token || token.length < 32) return { ok: false, status: 'failed', error: 'REMOTE_WORKER_TOKEN_MISSING: worker authentication token is unavailable.', reasonCode: 'REMOTE_WORKER_UNAVAILABLE' };
    if (typeof this.fetch !== 'function') return { ok: false, status: 'failed', error: 'REMOTE_WORKER_FETCH_UNAVAILABLE', reasonCode: 'REMOTE_WORKER_UNAVAILABLE' };
    const controller = new AbortController();
    let stage = 'prepare';
    const timer = setTimeout(() => controller.abort(), Math.min(this.timeoutMs, Math.max(5000, Number(timeout) * 1000 + 30000)));
    try {
      const snapshot = await collectSource(sourcePath, { maxFiles: this.maxFiles, maxBytes: this.maxBytes });
      const requestBody = JSON.stringify({
        protocol: 'pi-solohost-sandbox-worker/v1',
        job: { projectSlug: String(projectSlug || '').slice(0, 120), timeoutSec: Math.max(10, Math.min(Number(timeout) || 180, 900)), captureImages: Boolean(captureImages), skipInternetProbe: Boolean(skipInternetProbe) },
        limits: { maxWallTimeSec: Math.max(10, Math.min(Number(timeout) || 180, 900)), network: 'disabled-by-default', sourceFiles: snapshot.files.length, sourceBytes: snapshot.totalBytes },
        acceptancePlan: acceptancePlan || null,
        env: safeJobEnv(envOverrides),
        metadataDir: metadataDir ? path.basename(metadataDir) : null,
        artifactsDir: artifactsDir ? path.basename(artifactsDir) : null,
        files: snapshot.files,
      });
      const useGzip = Buffer.byteLength(requestBody, 'utf8') >= 1024;
      const wireBody = useGzip ? gzipSync(requestBody) : requestBody;
      const wireHeaders = {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...(useGzip ? { 'content-encoding': 'gzip' } : {}),
      };
      let response;
      // A single worker is intentionally serialized. Queue briefly instead of failing
      // otherwise-valid concurrent tasks just because another job owns the worker.
      while (true) {
        stage = 'request';
        response = await this.fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: wireHeaders,
          body: wireBody,
          signal: controller.signal,
        });
        if (response.status !== 429) break;
        await response.body?.cancel?.().catch(() => {});
        if (controller.signal.aborted) throw Object.assign(new Error('worker queue wait timed out'), { name: 'AbortError' });
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      stage = 'response';
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const error = new Error(`REMOTE_WORKER_HTTP_${response.status}: ${String(payload?.error || payload?.message || response.statusText).slice(0, 400)}`);
        error.statusCode = response.status;
        throw error;
      }
      if (!payload || payload.protocol !== 'pi-solohost-sandbox-worker/v1' || !payload.result || typeof payload.result !== 'object') throw new Error('REMOTE_WORKER_PROTOCOL: invalid worker response envelope.');
      if (payload.status !== 'completed') { const error = new Error(`REMOTE_WORKER_NOT_COMPLETED: ${String(payload.status || 'unknown')}`); error.verificationFailure = true; throw error; }
      const resultStatus = String(payload.result.status || '').toLowerCase();
      const resultPassed = payload.result.ok === true || (payload.result.ok !== false && resultStatus === 'passed');
      if (!resultPassed || ['failed', 'error', 'blocked', 'partial', 'not_verified'].includes(resultStatus) || !payload.evidence || typeof payload.evidence !== 'object' || Array.isArray(payload.evidence) || Object.keys(payload.evidence).length === 0) throw Object.assign(new Error('REMOTE_WORKER_UNVERIFIED: worker must return a passed result and non-empty structured verification evidence.'), { verificationFailure: true });
      // Apply only the explicit patch returned by the worker; TaskSandbox owns final promotion to product source.
      stage = 'patch';
      await applyPatch(sourcePath, payload.patch, payload.deletedPaths, this.maxBytes, this.maxFiles);
      return {
        ...payload.result,
        workerExecution: { mode: 'remote-ephemeral', protocol: 'pi-solohost-sandbox-worker/v1', workerId: String(payload.workerId || '').slice(0, 120), evidence: payload.evidence || null },
      };
    } catch (error) {
      const message = error?.name === 'AbortError' ? 'REMOTE_WORKER_TIMEOUT: worker exceeded the configured execution deadline.' : String(error?.message || error);
      const statusCode = Number(error?.statusCode) || 0;
      const unavailable = error?.name !== 'AbortError' && !error?.verificationFailure && ((stage === 'request' && !statusCode && !message.startsWith('REMOTE_WORKER_')) || (stage === 'response' && [502, 503, 504].includes(statusCode)));
      const reasonCode = error?.name === 'AbortError' ? 'REMOTE_WORKER_TIMEOUT' : (error?.verificationFailure ? 'REMOTE_WORKER_VERIFICATION_FAILED' : (statusCode === 401 || statusCode === 403 ? 'REMOTE_WORKER_AUTH_FAILED' : (unavailable ? 'REMOTE_WORKER_UNAVAILABLE' : 'REMOTE_WORKER_FAILED')));
      this.log?.error?.('[sandbox-worker] remote execution failed', { projectSlug, error: message });
      return { ok: false, status: 'failed', error: message, reasonCode, workerExecution: { mode: 'remote-ephemeral', promoted: false } };
    } finally {
      clearTimeout(timer);
    }
  }
}
