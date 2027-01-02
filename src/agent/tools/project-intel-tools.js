/**
 * Read-only Project Intel, Browser & Database native tool adapters.
 * Reuses existing engineering/runtime modules directly — zero duplicated implementations.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectRoutes } from '../../engineering/intel/routes.js';
import { inspectEnv } from '../../engineering/intel/env.js';
import { inspectDeps } from '../../engineering/intel/deps.js';
import { syntaxCheckProject } from '../../engineering/diagnostics/syntax.js';
import { detectPackageManager, findMissingNodeModules } from '../../projects/deps-fix.js';
import { detectChromium, runBrowserAgent } from '../../engineering/browser/agent.js';
import {
  BROWSER_TOOL_NAMES as SESSION_BROWSER_TOOLS,
  runBrowserTool as runInteractiveBrowserTool,
  browserConsole,
  browserNetwork,
  validateBrowserUrl,
} from '../../qa/browser/session.js';
import {
  verifySqlite,
  verifyPostgres,
  verifyMysql,
  verifyMongo,
  verifyRedis,
} from '../../runtime/database-adapters.js';
import { STATUS } from '../../engineering/validation/status.js';
import { buildProjectContextSnapshot } from '../project-context.js';
import { validateBaseUrl } from '../../ai/hub/url-guard.js';
import { normalizeSelectedElement } from '../../shared/selected-element.js';
import {
  getProjectIndex,
  buildFileOutline,
  isSafeRelPathSegments,
  isSensitivePath,
} from '../../services/project-index.js';
import { redactDeep, redactText } from '../../engineering/redact.js';

export const INTEL_TOOL_NAMES = Object.freeze([
  'start_preview',
  'inspect_project',
  'inspect_routes',
  'inspect_env',
  'inspect_deps',
  'syntax_check',
  'semantic_search',
  'inspect_import_graph',
  'preview_status',
  'preview_logs',
  'preview_request',
  'inspect_selected_element',
]);

export const BROWSER_TOOL_NAMES = Object.freeze([
  'browser_check',
  ...SESSION_BROWSER_TOOLS,
  'browser_console_network',
]);

export const DB_TOOL_NAMES = Object.freeze([
  'db_probe',
  'inspect_database',
  'execute_readonly_query',
]);

const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);
const SKIP_WALK = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'snapshots', '.cache', 'tmp']);
const SENSITIVE_COL_RE = /(password|passwd|pass|secret|token|api[_-]?key|private[_-]?key|hash)/i;

function isLocalPreviewUrl(rawUrl) {
  const checked = validateBaseUrl(rawUrl, { allowPrivateLan: false, isLocalProvider: false });
  if (!checked.ok) return { ok: false, error: checked.message };
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopback = h === '127.0.0.1' || h === 'localhost' || h === '::1';
    if (!isLoopback) {
      return { ok: false, error: 'Browser tools only permit local loopback preview URLs (127.0.0.1 / localhost).' };
    }
    return { ok: true, url: u.toString() };
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }
}

function tokenizeSemanticQuery(raw = '') {
  const base = String(raw || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9\p{L}_-]+/iu)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'have', 'has', 'how', 'what', 'where', 'when']);
  const deduped = [...new Set(base.filter((t) => !stop.has(t)))];
  return deduped.slice(0, 14);
}

async function runSemanticSearch(action = {}, { sourceDir }) {
  const tool = 'semantic_search';
  const query = String(action.query || '').trim().slice(0, 300);
  if (!query) return { tool, ok: false, status: STATUS.FAIL, error: 'semantic_search requires query' };
  const tokens = tokenizeSemanticQuery(query);
  if (!tokens.length) return { tool, ok: false, status: STATUS.FAIL, error: 'semantic_search query yielded no searchable tokens' };

  const prefix = String(action.pathPrefix || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const limit = Math.min(Math.max(Number(action.limit) || 8, 1), 20);
  const index = await getProjectIndex(sourceDir);
  const servedSet = new Set(index?.served?.servedAssets || []);
  const scored = [];

  for (const entry of index.files || []) {
    if (entry.isBinary || entry.size > 300 * 1024) continue;
    if (isSensitivePath(entry.path)) continue;
    if (prefix && !entry.path.startsWith(prefix)) continue;

    const abs = path.join(sourceDir, entry.path);
    const text = await fs.readFile(abs, 'utf8').catch(() => '');
    if (!text) continue;

    const pathLower = entry.path.toLowerCase();
    const outline = buildFileOutline(entry.path, text);
    const outlineLower = outline.join('\n').toLowerCase();
    const lines = text.split(/\r?\n/);

    let score = 0;
    const matchedTokens = new Set();
    for (const tok of tokens) {
      if (pathLower.includes(tok)) {
        score += 6;
        matchedTokens.add(tok);
      }
      if (outlineLower.includes(tok)) {
        score += 4;
        matchedTokens.add(tok);
      }
    }

    const snippets = [];
    for (let i = 0; i < lines.length; i += 1) {
      const lowerLine = lines[i].toLowerCase();
      let lineHits = 0;
      for (const tok of tokens) {
        if (lowerLine.includes(tok)) {
          lineHits += 1;
          matchedTokens.add(tok);
        }
      }
      if (lineHits > 0) {
        score += lineHits * 1.5;
        if (snippets.length < 3) {
          snippets.push({ line: i + 1, hits: lineHits, text: lines[i].trim().slice(0, 220) });
        }
      }
    }

    if (matchedTokens.size > 1) score += matchedTokens.size * 3;
    if (servedSet.has(entry.path)) score += 1.5;
    if (score > 0) {
      scored.push({
        path: entry.path,
        score: Number(score.toFixed(1)),
        matchedTokens: [...matchedTokens],
        class: entry.class,
        outline: outline.slice(0, 12),
        snippets,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return {
    tool,
    ok: true,
    status: STATUS.PASS,
    query,
    tokens,
    totalIndexed: index.fileCount,
    results: scored.slice(0, limit),
  };
}

function extractImportSpecifiers(code = '') {
  const specs = [];
  const patterns = [
    /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(code)) !== null) {
      if (m[1]) specs.push(m[1]);
    }
  }
  return [...new Set(specs)];
}

function resolveLocalSpecifier(fromFile, spec, fileSet) {
  const dir = path.posix.dirname(fromFile);
  const raw = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, spec));
  const candidates = [
    raw,
    `${raw}.js`,
    `${raw}.mjs`,
    `${raw}.cjs`,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.jsx`,
    `${raw}.json`,
    `${raw}/index.js`,
    `${raw}/index.mjs`,
    `${raw}/index.ts`,
    `${raw}/index.tsx`,
  ];
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

async function runInspectImportGraph(action = {}, { sourceDir }) {
  const tool = 'inspect_import_graph';
  const index = await getProjectIndex(sourceDir);
  const fileSet = new Set((index.files || []).map((f) => f.path));
  const codeFiles = (index.files || []).filter((f) => CODE_EXT.has(f.ext) && f.size <= 350 * 1024).slice(0, 250);
  const focusPath = action?.path ? String(action.path).replace(/\\/g, '/').replace(/^\.\//, '') : '';

  const edges = [];
  const externalPackages = new Set();
  const brokenLocalImports = [];

  for (const entry of codeFiles) {
    const code = await fs.readFile(path.join(sourceDir, entry.path), 'utf8').catch(() => '');
    if (!code) continue;
    const specs = extractImportSpecifiers(code);
    for (const spec of specs) {
      if (spec.startsWith('.')) {
        const resolved = resolveLocalSpecifier(entry.path, spec, fileSet);
        const edge = { from: entry.path, specifier: spec, to: resolved, missingTarget: !resolved };
        edges.push(edge);
        if (!resolved) brokenLocalImports.push(edge);
      } else if (!spec.startsWith('node:') && !spec.startsWith('/') && !spec.startsWith('#')) {
        const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        externalPackages.add(pkg);
      }
    }
  }

  const filteredEdges = focusPath
    ? edges.filter((e) => e.from === focusPath || e.to === focusPath)
    : edges;

  return {
    tool,
    ok: true,
    status: brokenLocalImports.length ? STATUS.WARNING : STATUS.PASS,
    entryPoint: index.served?.entryPoint || null,
    nodeCount: codeFiles.length,
    edgeCount: filteredEdges.length,
    edges: filteredEdges.slice(0, 160),
    externalPackages: [...externalPackages].sort().slice(0, 80),
    brokenLocalImports: brokenLocalImports.slice(0, 30),
  };
}


async function runStartPreview(action = {}, { project = null, projects = null, sourceDir = null } = {}) {
  const tool = 'start_preview';
  if (!project || !projects) {
    return { tool, ok: false, status: STATUS.NOT_AVAILABLE, code: 'NO_PROJECT', error: 'start_preview requires an active project context.' };
  }
  try {
    if (typeof projects.ensurePreview === 'function') {
      const r = await projects.ensurePreview(project, { sourceDir, restart: Boolean(action?.restart) });
      const port = Number(r?.port || r?.hostPort || 0) || null;
      const failed = r?.ok === false || r?.status === 'failed' || !port;
      if (failed) {
        const logsTail = redactText(String(r?.logs || r?.stderr || r?.stdout || '')).slice(-1500);
        return {
          tool,
          ok: false,
          status: STATUS.FAIL,
          code: 'PREVIEW_START_FAILED',
          port,
          url: r?.url || null,
          error: redactText(String(r?.error || 'Preview server failed to start')).slice(0, 400),
          ...(logsTail ? { logsTail } : {}),
        };
      }
      return {
        tool,
        ok: true,
        status: STATUS.PASS,
        port,
        url: r?.url || `http://127.0.0.1:${port}/`,
        reused: Boolean(r?.reused),
        detail: r?.reused ? 'preview reused (healthy, source unchanged)' : 'preview started',
      };
    }
    if (typeof projects.startPreview === 'function') {
      const r = await projects.startPreview(project);
      return { tool, ok: true, status: STATUS.PASS, port: r?.port || r?.hostPort || null, url: r?.url || null, detail: 'startPreview ok' };
    }
    const runtime = typeof projects.readMetadata === 'function'
      ? await projects.readMetadata(project, 'runtime.json', null).catch(() => null)
      : null;
    const port = Number(runtime?.hostPort || runtime?.port || 0);
    if (port > 0) {
      return { tool, ok: true, status: STATUS.PASS, port, url: `http://127.0.0.1:${port}/`, reused: true, detail: 'preview already running' };
    }
    return {
      tool,
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      code: 'PREVIEW_START_UNAVAILABLE',
      error: 'Host has no ensurePreview/startPreview API in this context. Use the Builder Preview button or run_command to start the app, then preview_status.',
    };
  } catch (err) {
    return { tool, ok: false, status: STATUS.FAIL, code: 'PREVIEW_START_FAILED', error: redactText(String(err?.message || err)).slice(0, 300) };
  }
}

async function runPreviewStatus(action = {}, { project = null, projects = null } = {}) {
  const tool = 'preview_status';
  const [live, runtime] = await Promise.all([
    project && projects && typeof projects.getLivePreviewState === 'function'
      ? projects.getLivePreviewState(project).catch(() => null)
      : null,
    project && projects && typeof projects.readMetadata === 'function'
      ? projects.readMetadata(project, 'runtime.json', null).catch(() => null)
      : null,
  ]);
  if (!live && !runtime) {
    return {
      tool,
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      error: 'No runtime telemetry recorded for this project yet. Call start_preview first.',
    };
  }
  const port = Number(live?.port || runtime?.hostPort || runtime?.port || 0);
  const running = Boolean(live?.running || runtime?.status === 'passed');
  let liveReachable = null;
  if (action?.checkHttp && port > 0 && port < 65536) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2500) });
      liveReachable = { ok: res.ok, httpStatus: res.status };
    } catch (err) {
      liveReachable = { ok: false, error: String(err?.message || err).slice(0, 160) };
    }
  }
  const runtimeStatus = live?.running
    ? 'running'
    : (live?.status && live.status !== 'unknown' ? live.status : (runtime?.status || 'stopped'));
  return {
    tool,
    ok: true,
    status: (running || runtime?.status === 'passed') ? STATUS.PASS : STATUS.WARNING,
    running,
    runtimeStatus,
    health: Boolean(runtime?.health || liveReachable?.ok || live?.running),
    port: port || null,
    url: live?.url || runtime?.url || (port > 0 ? `http://127.0.0.1:${port}/` : null),
    previewPath: live?.previewPath || runtime?.previewPath || null,
    updatedAt: live?.updatedAt || runtime?.updatedAt || runtime?.lastSeenAt || null,
    error: (live?.error || runtime?.error) ? redactText(String(live?.error || runtime?.error)).slice(0, 400) : null,
    browserVerification: runtime?.browserVerification || null,
    ...(liveReachable ? { liveReachable } : {}),
  };
}

async function runPreviewLogs(action = {}, { project = null, projects = null } = {}) {
  const tool = 'preview_logs';
  const [live, runtime] = await Promise.all([
    project && projects && typeof projects.getLivePreviewLogs === 'function'
      ? projects.getLivePreviewLogs(project).catch(() => null)
      : null,
    project && projects && typeof projects.readMetadata === 'function'
      ? projects.readMetadata(project, 'runtime.json', null).catch(() => null)
      : null,
  ]);
  if (!live && !runtime) {
    return {
      tool,
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      error: 'No preview logs recorded yet. Call start_preview first.',
    };
  }
  const liveCombined = [live?.logs, live?.stdout, live?.stderr].filter(Boolean).join('\n');
  const rawLogs = liveCombined || String(runtime?.logs || '');
  const maxChars = Math.min(Math.max(Number(action?.maxChars) || 4000, 300), 10_000);
  const errMsg = live?.error || runtime?.error || '';
  return {
    tool,
    ok: true,
    status: STATUS.PASS,
    running: Boolean(live?.running),
    runtimeStatus: live?.running ? 'running' : (live?.status && live.status !== 'unknown' ? live.status : (runtime?.status || 'unknown')),
    port: Number(live?.port || runtime?.hostPort || runtime?.port || 0) || null,
    error: errMsg ? redactText(String(errMsg)).slice(0, 600) : null,
    logs: redactText(rawLogs.slice(-maxChars)),
    browserConsoleErrors: redactDeep(runtime?.browserVerification?.consoleErrors || []).slice(0, 20),
    browserPageErrors: redactDeep(runtime?.browserVerification?.pageErrors || []).slice(0, 20),
  };
}

function getSetCookieHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie().filter(Boolean);
  }
  const single = headers.get?.('set-cookie');
  return single ? [single] : [];
}

function parseSetCookiePair(rawHeader = '') {
  const first = String(rawHeader || '').split(';')[0] || '';
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name || /[\r\n;=]/.test(name)) return null;
  const maxAgeMatch = /;\s*max-age\s*=\s*(-?\d+)/i.exec(rawHeader);
  const expired = maxAgeMatch && Number(maxAgeMatch[1]) <= 0;
  return { name, value, expired: Boolean(expired || !value) };
}

function sanitizeMultipartToken(raw = '', fallback = 'value', maxLen = 128) {
  const cleaned = String(raw || '').replace(/[\r\n"\\]+/g, '').trim().slice(0, maxLen);
  return cleaned || fallback;
}

async function runPreviewRequest(action = {}, { project = null, projects = null, previewCookies = null } = {}) {
  const tool = 'preview_request';
  if (action?.url != null && String(action.url).trim()) {
    try {
      const parsed = new URL(String(action.url).trim());
      const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (!['127.0.0.1', 'localhost', '::1'].includes(h)) {
        return { tool, ok: false, status: STATUS.FAIL, code: 'OFF_LOOPBACK_BLOCKED', error: 'preview_request only permits local preview requests; pass relative "path" (e.g. "/api/items").' };
      }
    } catch {
      return { tool, ok: false, status: STATUS.FAIL, code: 'INVALID_URL', error: 'preview_request received invalid url; pass a relative path like "/health".' };
    }
  }
  const [live, runtime] = await Promise.all([
    project && projects && typeof projects.getLivePreviewState === 'function'
      ? projects.getLivePreviewState(project).catch(() => null)
      : null,
    project && projects && typeof projects.readMetadata === 'function'
      ? projects.readMetadata(project, 'runtime.json', null).catch(() => null)
      : null,
  ]);
  const port = Number(live?.port || runtime?.hostPort || runtime?.port || 0);
  const builderPort = Number(process.env.PORT || 0);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
    return {
      tool,
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      code: 'PREVIEW_NOT_RUNNING',
      error: 'Preview is not currently running on a local port. Call start_preview before calling preview_request.',
    };
  }
  if (builderPort > 0 && port === builderPort) {
    return {
      tool,
      ok: false,
      status: STATUS.FAIL,
      code: 'BUILDER_PORT_BLOCKED',
      error: `Refusing preview_request targeting Builder host port ${builderPort}. Restart project preview first.`,
    };
  }
  if (action?.port != null && Number(action.port) !== port) {
    return {
      tool,
      ok: false,
      status: STATUS.FAIL,
      code: 'PORT_MISMATCH',
      error: `Refusing preview_request to port ${action.port}; active project preview is on port ${port}.`,
    };
  }
  const reqPath = String(action?.path || '/health').trim();
  if (!reqPath.startsWith('/') || reqPath.startsWith('//') || reqPath.includes('..') || /[\r\n]/.test(reqPath)) {
    return { tool, ok: false, status: STATUS.FAIL, code: 'INVALID_PATH', error: 'preview_request path must start with "/" and stay on the local preview server.' };
  }
  const method = String(action?.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return { tool, ok: false, status: STATUS.FAIL, code: 'UNSUPPORTED_METHOD', error: `Unsupported HTTP method: ${method}` };
  }
  const url = `http://127.0.0.1:${port}${reqPath}`;
  const timeoutMs = Math.min(15000, Math.max(1000, Number(action?.timeoutMs) || 8000));
  const headers = {};
  const blockedHeaderRe = /^(host|content-length|connection|transfer-encoding|upgrade|keep-alive|proxy-connection|te)$/i;
  if (action?.headers && typeof action.headers === 'object') {
    for (const [k, v] of Object.entries(action.headers)) {
      if (v == null) continue;
      const key = String(k).slice(0, 64);
      if (!/^[a-zA-Z0-9\-]+$/.test(key) || blockedHeaderRe.test(key)) continue;
      const cleanVal = String(v).replace(/[\r\n]+/g, ' ').slice(0, 2000);
      if (key.toLowerCase() === 'cookie') {
        headers.Cookie = cleanVal;
      } else {
        headers[key] = cleanVal;
      }
    }
  }
  const portJar = previewCookies instanceof Map
    ? (previewCookies.get(port) || new Map())
    : null;
  if (portJar && previewCookies instanceof Map && !previewCookies.has(port)) {
    previewCookies.set(port, portJar);
  }
  const mergedCookies = new Map(portJar ? portJar.entries() : []);
  if (action?.cookies && typeof action.cookies === 'object') {
    for (const [k, v] of Object.entries(action.cookies)) {
      if (v == null) continue;
      const ckName = sanitizeMultipartToken(k, '', 64);
      if (ckName) mergedCookies.set(ckName, String(v).replace(/[\r\n;]+/g, '').slice(0, 500));
    }
  }
  if (!headers.Cookie && mergedCookies.size > 0) {
    headers.Cookie = [...mergedCookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  let body;
  const mp = action?.multipart;
  if (mp && typeof mp === 'object' && mp.contentBase64 && !['GET', 'HEAD'].includes(method)) {
    const rawB64 = String(mp.contentBase64).trim();
    if (!/^[A-Za-z0-9+/=\r\n\s]+$/.test(rawB64)) {
      return { tool, ok: false, status: STATUS.FAIL, code: 'INVALID_MULTIPART', error: 'multipart.contentBase64 contains invalid base64 characters.' };
    }
    const boundary = `----builderPreview${Date.now().toString(36)}`;
    const fieldName = sanitizeMultipartToken(mp.fieldName, 'file', 64);
    const fileName = sanitizeMultipartToken(mp.fileName, 'upload.bin', 128);
    const contentType = sanitizeMultipartToken(mp.contentType, 'application/octet-stream', 128);
    let fileBuf;
    try {
      fileBuf = Buffer.from(rawB64, 'base64');
    } catch {
      return { tool, ok: false, status: STATUS.FAIL, code: 'INVALID_MULTIPART', error: 'multipart.contentBase64 is not valid base64.' };
    }
    if (fileBuf.length > 2_000_000) {
      return { tool, ok: false, status: STATUS.FAIL, code: 'MULTIPART_TOO_LARGE', error: 'Multipart file exceeds 2MB limit for preview_request.' };
    }
    const chunks = [];
    if (mp.fields && typeof mp.fields === 'object') {
      for (const [fk, fv] of Object.entries(mp.fields)) {
        const cleanField = sanitizeMultipartToken(fk, '', 64);
        if (!cleanField) continue;
        chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="${cleanField}"\r\n\r\n${String(fv).slice(0, 4000)}\r\n`);
      }
    }
    chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${contentType}\r\n\r\n`);
    const head = Buffer.from(chunks.join(''), 'utf8');
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    body = Buffer.concat([head, fileBuf, tail]);
    headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
  } else if (action?.body !== undefined && !['GET', 'HEAD'].includes(method)) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    body = typeof action.body === 'string' ? action.body : JSON.stringify(action.body);
  }
  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    if (portJar) {
      for (const rawSetCookie of getSetCookieHeaders(res.headers)) {
        const pair = parseSetCookiePair(rawSetCookie);
        if (!pair) continue;
        if (pair.expired) portJar.delete(pair.name);
        else portJar.set(pair.name, pair.value);
      }
    }
    const text = method === 'HEAD' ? '' : await res.text().catch(() => '');
    return {
      tool,
      ok: res.status >= 200 && res.status < 400,
      status: res.status >= 200 && res.status < 400 ? STATUS.PASS : STATUS.FAIL,
      httpStatus: res.status,
      contentType: res.headers.get('content-type') || '',
      location: res.headers.get('location') || undefined,
      url,
      ...(portJar && portJar.size ? { sessionCookies: [...portJar.keys()] } : {}),
      bodySnippet: redactText(text.slice(0, 2000)),
    };
  } catch (err) {
    const msg = String(err?.message || err);
    const noResponse = /aborted|timeout|TimeoutError|ECONNREFUSED|ECONNRESET|fetch failed|network/i.test(msg);
    return {
      tool,
      ok: false,
      status: STATUS.FAIL,
      code: noResponse ? 'NO_RESPONSE' : 'REQUEST_FAILED',
      url,
      error: noResponse
        ? `Preview did not respond within ${timeoutMs}ms (${msg.slice(0, 160)}). This is a structured failure — check the route handler returns a response.`
        : msg.slice(0, 260),
    };
  }
}

async function runInspectSelectedElement(action = {}, { sourceDir, selectedElement = null } = {}) {
  const tool = 'inspect_selected_element';
  const merged = (action?.selector || action?.text || action?.tag || action?.id || action?.attributes)
    ? { ...(selectedElement || {}), ...action }
    : selectedElement;
  const el = normalizeSelectedElement(merged);
  if (!el) {
    return {
      tool,
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      error: 'No UI element selection metadata is attached to this turn.',
    };
  }
  const needles = [];
  if (el.id) needles.push({ term: String(el.id).trim(), weight: 8, kind: 'id' });
  if (el.attributes && typeof el.attributes === 'object') {
    for (const [k, v] of Object.entries(el.attributes)) {
      if (['data-testid', 'data-id', 'aria-label', 'name', 'placeholder'].includes(k) && String(v).trim().length >= 2) {
        needles.push({ term: String(v).trim().slice(0, 80), weight: k === 'data-testid' || k === 'data-id' ? 9 : 6, kind: `attr:${k}` });
      }
    }
  }
  const clsList = String(el.classes || '').split(/\s+/).map((c) => c.trim()).filter((c) => c.length >= 3).slice(0, 6);
  for (const c of clsList) needles.push({ term: c, weight: 4, kind: 'class' });
  if (el.text) {
    const cleanText = String(el.text).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (cleanText.length >= 3) needles.push({ term: cleanText, weight: 6, kind: 'text' });
  }
  if (el.parentSelector) {
    const parentIds = String(el.parentSelector).match(/#[A-Za-z0-9_-]{2,}/g) || [];
    for (const pid of parentIds.slice(0, 2)) {
      needles.push({ term: pid.slice(1), weight: 3, kind: 'parent-id' });
    }
  }
  if (el.selector && !needles.length) {
    needles.push({ term: String(el.selector).slice(0, 60), weight: 3, kind: 'selector' });
  }

  const index = await getProjectIndex(sourceDir);
  const candidates = (index.files || []).filter((f) => /\.(html?|jsx?|tsx?|vue|svelte|css)$/i.test(f.ext) && f.size <= 250 * 1024);
  const matches = [];
  for (const entry of candidates) {
    const text = await fs.readFile(path.join(sourceDir, entry.path), 'utf8').catch(() => '');
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    let fileScore = 0;
    const lineHits = [];
    for (let i = 0; i < lines.length; i += 1) {
      const lower = lines[i].toLowerCase();
      for (const n of needles) {
        if (lower.includes(n.term.toLowerCase())) {
          fileScore += n.weight;
          if (lineHits.length < 6) {
            lineHits.push({ line: i + 1, match: `${n.kind}:${n.term}`, snippet: lines[i].trim().slice(0, 200) });
          }
        }
      }
    }
    if (fileScore > 0) {
      matches.push({ path: entry.path, score: fileScore, hits: lineHits });
    }
  }
  matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return {
    tool,
    ok: true,
    status: STATUS.PASS,
    selectedElement: el,
    sourceMatches: matches.slice(0, 8),
  };
}

async function findSqliteFiles(sourceDir) {
  const found = [];
  async function walk(relPrefix, depth) {
    if (depth > 4 || found.length >= 12) return;
    const abs = relPrefix ? path.join(sourceDir, relPrefix) : sourceDir;
    const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (SKIP_WALK.has(d.name)) continue;
        await walk(relPrefix ? `${relPrefix}/${d.name}` : d.name, depth + 1);
      } else if (d.isFile() && /\.(sqlite|sqlite3|db)$/i.test(d.name)) {
        found.push((relPrefix ? `${relPrefix}/${d.name}` : d.name).replace(/\\/g, '/'));
      }
    }
  }
  await walk('', 0);
  return found;
}

async function resolveSqliteDbFile(sourceDir, requestedPath = '') {
  if (requestedPath) {
    const rel = String(requestedPath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!isSafeRelPathSegments(rel)) throw new Error(`Unsafe dbPath: ${rel}`);
    const root = await fs.realpath(sourceDir);
    const abs = await fs.realpath(path.join(root, rel));
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('dbPath escaped project root');
    const st = await fs.stat(abs);
    if (!st.isFile()) throw new Error(`dbPath is not a file: ${rel}`);
    return { rel, abs };
  }
  const files = await findSqliteFiles(sourceDir);
  if (!files.length) return null;
  const rel = files[0];
  return { rel, abs: path.join(sourceDir, rel) };
}

async function openSqliteReadOnly(absPath) {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite?.DatabaseSync) {
    throw Object.assign(new Error('node:sqlite DatabaseSync unavailable in this Node runtime'), { code: 'SQLITE_RUNTIME_UNAVAILABLE' });
  }
  return new sqlite.DatabaseSync(absPath, { readOnly: true });
}

async function runInspectDatabase(action = {}, { sourceDir, allowDbProbe = false } = {}) {
  const tool = 'inspect_database';
  if (!allowDbProbe) {
    return { tool, ok: false, status: STATUS.NOT_AVAILABLE, error: 'Database inspection is disabled in this agent scope.' };
  }
  const sqliteFiles = await findSqliteFiles(sourceDir);
  const databases = [];
  const targets = action?.dbPath ? [action.dbPath] : sqliteFiles.slice(0, 3);
  for (const rel of targets) {
    let db = null;
    try {
      const resolved = await resolveSqliteDbFile(sourceDir, rel);
      db = await openSqliteReadOnly(resolved.abs);
      const objects = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','view','index') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
      const tables = [];
      for (const obj of objects.filter((o) => o.type === 'table').slice(0, 30)) {
        const quotedName = `"${String(obj.name).replace(/"/g, '""')}"`;
        const cols = db.prepare(`PRAGMA table_info(${quotedName})`).all().map((c) => ({
          name: c.name,
          type: c.type,
          notnull: Boolean(c.notnull),
          pk: Boolean(c.pk),
        }));
        tables.push({ name: obj.name, columns: cols });
      }
      databases.push({
        path: resolved.rel,
        tables,
        views: objects.filter((o) => o.type === 'view').map((o) => o.name),
        indexes: objects.filter((o) => o.type === 'index').map((o) => o.name),
      });
    } catch (err) {
      databases.push({ path: rel, error: String(err?.message || err).slice(0, 260) });
    } finally {
      try { db?.close?.(); } catch { /* ignore */ }
    }
  }
  const sqliteProbe = await verifySqlite({ sourceDir }).catch(() => null);
  return {
    tool,
    ok: true,
    status: databases.length ? STATUS.PASS : STATUS.WARNING,
    sqliteFiles,
    databases,
    sqliteRuntime: sqliteProbe,
  };
}

function validateReadOnlySql(rawSql = '') {
  const cleaned = String(rawSql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim()
    .replace(/;\s*$/, '')
    .trim();
  if (!cleaned) return { ok: false, error: 'SQL query is required.' };
  // Strip single-quoted string literals before checking keywords & semicolons
  const withoutStrings = cleaned.replace(/'(?:''|[^'])*'/g, "''");
  if (withoutStrings.includes(';')) {
    return { ok: false, error: 'Multiple SQL statements are not allowed.' };
  }
  const headMatch = withoutStrings.match(/^([a-zA-Z]+)/);
  const head = headMatch ? headMatch[1].toUpperCase() : '';
  if (!['SELECT', 'WITH', 'EXPLAIN', 'PRAGMA'].includes(head)) {
    return { ok: false, error: `Only read-only SELECT/WITH/EXPLAIN/PRAGMA queries are allowed (got ${head || 'unknown'}).` };
  }
  if (head === 'PRAGMA') {
    if (/=/.test(withoutStrings) || !/^PRAGMA\s+(table_info|table_list|index_list|index_info|foreign_key_list|database_list|schema_version)\b/i.test(withoutStrings)) {
      return { ok: false, error: 'Only read-only metadata PRAGMAs without assignment are allowed.' };
    }
  }
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|TRIGGER)\b/i.test(withoutStrings)) {
    return { ok: false, error: 'Write or schema-modifying SQL keywords are strictly forbidden in execute_readonly_query.' };
  }
  return { ok: true, sql: cleaned };
}

function sanitizeRowValues(row = {}) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (SENSITIVE_COL_RE.test(k)) {
      out[k] = v == null ? null : '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = redactText(v).slice(0, 400);
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function runExecuteReadonlyQuery(action = {}, { sourceDir, allowDbProbe = false } = {}) {
  const tool = 'execute_readonly_query';
  if (!allowDbProbe) {
    return { tool, ok: false, status: STATUS.NOT_AVAILABLE, error: 'Database query execution is disabled in this agent scope.' };
  }
  const sqlCheck = validateReadOnlySql(action?.sql);
  if (!sqlCheck.ok) {
    return { tool, ok: false, status: STATUS.FAIL, error: sqlCheck.error };
  }
  let target;
  try {
    target = await resolveSqliteDbFile(sourceDir, action?.dbPath || '');
  } catch (err) {
    return { tool, ok: false, status: STATUS.FAIL, error: String(err?.message || err).slice(0, 300) };
  }
  if (!target) {
    return { tool, ok: false, status: STATUS.NOT_AVAILABLE, error: 'No SQLite database file (.db/.sqlite/.sqlite3) found in project workspace.' };
  }
  const limit = Math.min(Math.max(Number(action?.limit) || 25, 1), 50);
  let db = null;
  try {
    db = await openSqliteReadOnly(target.abs);
    const stmt = db.prepare(sqlCheck.sql);
    const allRows = stmt.all();
    const sliced = Array.isArray(allRows) ? allRows.slice(0, limit).map(sanitizeRowValues) : [];
    const columns = sliced.length ? Object.keys(sliced[0]) : [];
    return {
      tool,
      ok: true,
      status: STATUS.PASS,
      dbPath: target.rel,
      columns,
      rows: sliced,
      rowCount: Array.isArray(allRows) ? allRows.length : 0,
      truncated: Array.isArray(allRows) && allRows.length > limit,
    };
  } catch (err) {
    return {
      tool,
      ok: false,
      status: err?.code === 'SQLITE_RUNTIME_UNAVAILABLE' ? STATUS.NOT_AVAILABLE : STATUS.FAIL,
      dbPath: target.rel,
      error: redactText(String(err?.message || err)).slice(0, 400),
    };
  } finally {
    try { db?.close?.(); } catch { /* ignore */ }
  }
}

export async function runIntelTool(action = {}, opts = {}) {
  const { sourceDir } = opts;
  const tool = String(action?.tool || '').trim();
  if (!sourceDir) return { tool, ok: false, status: STATUS.FAIL, error: 'sourceDir required' };

  if (tool === 'inspect_project') {
    const snapshot = await buildProjectContextSnapshot(sourceDir, { prompt: String(action.query || '') });
    return { tool, ok: true, status: STATUS.PASS, ...snapshot };
  }
  if (tool === 'inspect_routes') {
    const r = await inspectRoutes(sourceDir);
    return { tool, ...r, ...(r.data || {}) };
  }
  if (tool === 'inspect_env') {
    const r = await inspectEnv(sourceDir);
    return { tool, ...r, ...(r.data || {}) };
  }
  if (tool === 'inspect_deps') {
    const [deps, packageManager, missingInfo] = await Promise.all([
      inspectDeps(sourceDir),
      detectPackageManager(sourceDir).catch(() => 'npm'),
      findMissingNodeModules(sourceDir).catch(() => ({ missing: [], used: [] })),
    ]);
    return {
      tool,
      ok: Boolean(deps.ok),
      status: deps.status || STATUS.PASS,
      packageManager,
      lockfile: deps.data?.lockfile || 'none',
      dependencies: deps.data?.dependencies || [],
      devDependencies: deps.data?.devDependencies || [],
      scripts: deps.data?.scripts || [],
      missing: missingInfo.missing || [],
      ...(deps.error ? { error: deps.error } : {}),
    };
  }
  if (tool === 'syntax_check') {
    const r = await syntaxCheckProject(sourceDir);
    return { tool, ...r, ...(r.data || {}) };
  }
  if (tool === 'semantic_search') return runSemanticSearch(action, opts);
  if (tool === 'inspect_import_graph') return runInspectImportGraph(action, opts);
  if (tool === 'start_preview') return runStartPreview(action, opts);
  if (tool === 'preview_status') return runPreviewStatus(action, opts);
  if (tool === 'preview_logs') return runPreviewLogs(action, opts);
  if (tool === 'preview_request') return runPreviewRequest(action, opts);
  if (tool === 'inspect_selected_element') return runInspectSelectedElement(action, opts);
  return { tool, ok: false, status: STATUS.FAIL, error: `Unknown intel tool: ${tool}` };
}

export async function runBrowserTool(action = {}, {
  allowBrowser = false,
  signal = null,
  project = null,
  projects = null,
  trackSession = null,
} = {}) {
  const tool = String(action?.tool || 'browser_check').trim();
  if (!allowBrowser) {
    return { tool, ok: false, status: STATUS.NOT_AVAILABLE, error: 'Browser tools are disabled in this agent scope.' };
  }

  if (tool === 'browser_check') {
    const urlCheck = isLocalPreviewUrl(action?.baseUrl);
    if (!urlCheck.ok) {
      return { tool, ok: false, status: STATUS.FAIL, error: urlCheck.error };
    }
    const chromium = await detectChromium();
    if (!chromium) {
      return {
        tool,
        ok: false,
        status: STATUS.NOT_AVAILABLE,
        error: 'Chromium is not installed in this environment — browser check skipped (no fake PASS).',
      };
    }
    const r = await runBrowserAgent({
      baseUrl: urlCheck.url,
      mobile: Boolean(action?.mobile),
      interactions: true,
      timeoutMs: 45_000,
      signal,
    });
    return { tool, ...r };
  }

  if (tool === 'browser_console_network') {
    const [con, net] = await Promise.all([
      browserConsole({ sessionId: action?.sessionId, includeInfo: Boolean(action?.includeInfo) }),
      browserNetwork({ sessionId: action?.sessionId, failedOnly: Boolean(action?.failedOnly), apiOnly: Boolean(action?.apiOnly) }),
    ]);
    if (!con.ok) return { tool, status: STATUS.FAIL, ...con };
    return {
      tool,
      ok: true,
      status: STATUS.PASS,
      sessionId: action?.sessionId,
      consoleErrors: con.consoleErrors || [],
      consoleWarnings: con.consoleWarnings || [],
      pageErrors: con.pageErrors || [],
      failedRequests: net.failedRequests || [],
      criticalRequests: net.criticalRequests || [],
      thirdPartyFailures: net.thirdPartyFailures || [],
      requests: (net.requests || []).slice(-40),
    };
  }

  if (SESSION_BROWSER_TOOLS.includes(tool)) {
    let defaultUrl = '';
    if ((tool === 'browser_start' || tool === 'browser_navigate') && !action?.url && project && projects) {
      const rt = await projects.readMetadata(project, 'runtime.json', null).catch(() => null);
      if (rt?.port) defaultUrl = `http://127.0.0.1:${rt.port}/`;
    }
    if (action?.url) {
      const v = validateBrowserUrl(action.url, { allowExternal: false });
      if (!v.ok) {
        return { tool, ok: false, status: STATUS.FAIL, code: v.code, error: v.reason };
      }
    }
    const evidenceDir = path.join(os.tmpdir(), 'paf-agent-browser-evidence', String(project?.slug || project?.id || 'session'));
    const r = await runInteractiveBrowserTool(
      tool,
      { ...action, ...(defaultUrl && !action?.url ? { url: defaultUrl } : {}) },
      { projectId: project?.id || null, defaultUrl: defaultUrl || undefined, evidenceDir, allowExternal: false },
    );
    if (tool === 'browser_start' && r?.sessionId && typeof trackSession === 'function') {
      trackSession(r.sessionId);
    }
    const status = r?.verdict === 'NOT_TESTED' || r?.code === 'CHROMIUM_UNAVAILABLE'
      ? STATUS.NOT_AVAILABLE
      : (r?.ok === false ? STATUS.FAIL : STATUS.PASS);
    return { tool, status, ...r };
  }

  return { tool, ok: false, status: STATUS.FAIL, error: `Unknown browser tool: ${tool}` };
}

export async function runDbProbeTool(action = {}, { sourceDir, allowDbProbe = false } = {}) {
  const tool = String(action?.tool || 'db_probe').trim();
  if (!allowDbProbe) {
    return { tool, ok: false, status: STATUS.NOT_AVAILABLE, error: 'Database probe tool is disabled in this agent scope.' };
  }
  if (tool === 'inspect_database') {
    return runInspectDatabase(action, { sourceDir, allowDbProbe });
  }
  if (tool === 'execute_readonly_query') {
    return runExecuteReadonlyQuery(action, { sourceDir, allowDbProbe });
  }
  const adapter = String(action?.adapter || '').toLowerCase();
  switch (adapter) {
    case 'sqlite': return { tool, ...(await verifySqlite({ sourceDir })) };
    case 'postgresql': return { tool, ...(await verifyPostgres({ sourceDir })) };
    case 'mysql': return { tool, ...(await verifyMysql({ sourceDir })) };
    case 'mongodb': return { tool, ...(await verifyMongo({ sourceDir })) };
    case 'redis': return { tool, ...(await verifyRedis()) };
    default:
      return { tool, ok: false, status: STATUS.FAIL, error: `Unsupported database adapter: ${adapter}` };
  }
}
