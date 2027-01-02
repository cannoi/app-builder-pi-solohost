/**
 * Persistent, bounded, secret-redacted Preview Evidence Ledger (v1.16.0 P1.1 & P1.2).
 * - Ring buffer <= 300 stdout/stderr lines per epoch
 * - Persists atomically into metadata/preview-evidence.json (capped <= 256 KB)
 * - Keeps 1 previous epoch across preview restarts
 * - Fingerprints errors via DARE fingerprintError + extracts project file:line locations
 * - Stores last 5 structured Browser Check reports in metadata/browser-checks.json
 */
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { fingerprintError } from '../dare/fingerprint.js';
import { redactText, redactDeep } from '../panel/redact.js';
import { fenceUntrusted } from '../panel/prompts.js';

export const MAX_EVIDENCE_LINES = 300;
export const MAX_TOP_ERRORS = 5;
export const MAX_EVIDENCE_BYTES = 256 * 1024;
export const MAX_BROWSER_CHECKS = 5;
export const MAX_EVIDENCE_TOKENS = 2500;
export const VERDICTS = new Set(['VERIFIED_UI', 'VERIFIED_HTTP', 'NOT_VERIFIED', 'FAILED']);

function emptyEvidence(slug = '') {
  return {
    version: 1,
    projectSlug: String(slug || ''),
    updatedAt: new Date().toISOString(),
    epoch: null,
    previousEpoch: null,
  };
}

export function classifyLogLevel(line = '', source = 'stdout') {
  const s = String(line || '');
  if (
    source === 'stderr'
    || /\b(TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|Uncaught|FATAL|EADDRINUSE|EACCES|ENOENT|ECONNREFUSED|UnhandledPromiseRejection)\b/i.test(s)
    || /(?:^|\s)(?:ERROR|ERR!|Exception)\b/i.test(s)
  ) {
    if (/(?:\bwarn(?:ing)?\b|ExperimentalWarning|DeprecationWarning|--trace-warnings)/i.test(s) && !/\b(error|exception|uncaught|fatal|eaddrinuse)\b/i.test(s)) {
      return 'warn';
    }
    return 'error';
  }
  if (/\b(warn|warning|deprecated|ExperimentalWarning)\b/i.test(s)) return 'warn';
  return 'info';
}

export function extractSourceLocations(line = '', sourceDir = '') {
  const text = String(line || '');
  const normSource = sourceDir ? path.resolve(sourceDir).replace(/\\/g, '/') : '';
  const hits = [];
  const seen = new Set();
  const re = /(?:file:\/\/)?([A-Za-z0-9_./\\-]+\.(?:[cm]?js|ts|tsx|jsx|html|css|py|json|php|go)):(\d+)(?::(\d+))?/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    let rawFile = m[1].replace(/\\/g, '/');
    const lineNum = Number(m[2] || 0);
    if (!rawFile || !Number.isFinite(lineNum) || lineNum <= 0) continue;
    if (/node_modules|^node:|node:internal/i.test(rawFile)) continue;
    if (normSource && rawFile.startsWith(`${normSource}/`)) {
      rawFile = rawFile.slice(normSource.length + 1);
    } else if (path.isAbsolute(rawFile) && normSource) {
      const rel = path.relative(normSource, rawFile).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        rawFile = rel;
      } else {
        continue;
      }
    }
    rawFile = rawFile.replace(/^\/+/, '');
    if (!rawFile || rawFile.startsWith('..')) continue;
    const key = `${rawFile}:${lineNum}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ file: rawFile, line: lineNum, ...(m[3] ? { column: Number(m[3]) } : {}) });
    if (hits.length >= 4) break;
  }
  return hits;
}

function updateTopErrors(topErrors = [], lineEntry, sourceDir = '') {
  if (!lineEntry || lineEntry.level !== 'error') return topErrors;
  const text = String(lineEntry.text || '').trim();
  if (!text || text.length < 3) return topErrors;
  // Ignore harmless Node experimental SQLite warning lines
  if (/ExperimentalWarning: SQLite/i.test(text) || /--trace-warnings/i.test(text)) return topErrors;

  let fp = fingerprintError(text);
  if (!fp || fp === 'NONE' || fp === 'UNKNOWN') {
    const core = text.replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '').replace(/\d+/g, '#').trim().slice(0, 80);
    fp = `RUNTIME_ERROR:${core || 'unknown'}`;
  }

  const locs = extractSourceLocations(text, sourceDir);
  const existingIdx = topErrors.findIndex((e) => e.fingerprint === fp);
  const list = [...topErrors];
  if (existingIdx >= 0) {
    const cur = { ...list[existingIdx] };
    cur.count = Number(cur.count || 1) + 1;
    cur.lastSeen = lineEntry.ts;
    if (locs.length && (!cur.locations || !cur.locations.length)) {
      cur.locations = locs;
      cur.location = `${locs[0].file}:${locs[0].line}`;
    }
    if (text.length > (cur.message?.length || 0) && cur.message.length < 160) {
      cur.message = text.slice(0, 320);
    }
    list[existingIdx] = cur;
  } else {
    list.push({
      fingerprint: fp,
      message: text.slice(0, 320),
      firstSeen: lineEntry.ts,
      lastSeen: lineEntry.ts,
      count: 1,
      location: locs[0] ? `${locs[0].file}:${locs[0].line}` : null,
      locations: locs,
    });
  }
  list.sort((a, b) => (b.count - a.count) || String(b.lastSeen).localeCompare(String(a.lastSeen)));
  return list.slice(0, MAX_TOP_ERRORS);
}

async function atomicWriteJsonCapped(filePath, data, maxBytes = MAX_EVIDENCE_BYTES) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const copy = JSON.parse(JSON.stringify(data));
  let json = JSON.stringify(copy, null, 2);

  if (Buffer.byteLength(json, 'utf8') > maxBytes) {
    // Trim previous epoch first, then oldest lines in active epoch
    if (copy.previousEpoch?.lines?.length > 40) {
      copy.previousEpoch.lines = copy.previousEpoch.lines.slice(-40);
      json = JSON.stringify(copy, null, 2);
    }
    if (Buffer.byteLength(json, 'utf8') > maxBytes && copy.previousEpoch) {
      copy.previousEpoch = {
        ...copy.previousEpoch,
        lines: (copy.previousEpoch.lines || []).slice(-10),
        trimmed: true,
      };
      json = JSON.stringify(copy, null, 2);
    }
    while (Buffer.byteLength(json, 'utf8') > maxBytes && copy.epoch?.lines?.length > 20) {
      copy.epoch.lines = copy.epoch.lines.slice(Math.floor(copy.epoch.lines.length * 0.25));
      json = JSON.stringify(copy, null, 2);
    }
    if (Buffer.byteLength(json, 'utf8') > maxBytes && Array.isArray(copy.checks) && copy.checks.length > 1) {
      while (Buffer.byteLength(json, 'utf8') > maxBytes && copy.checks.length > 1) {
        copy.checks.shift();
        json = JSON.stringify(copy, null, 2);
      }
    }
  }

  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, json, 'utf8');
  await fs.rename(tmp, filePath);
}

function scrubPreviewSecrets(raw) {
  let s = String(raw || '');
  s = s.replace(/\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s,;]+/gi, '$1[REDACTED]');
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
  return String(redactText(s) || '');
}

export async function readPreviewEvidence(metadataDir) {
  if (!metadataDir) return emptyEvidence();
  const file = path.join(metadataDir, 'preview-evidence.json');
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : emptyEvidence();
  } catch {
    return emptyEvidence();
  }
}

export function createPreviewEvidenceRecorder({ metadataDir = null, sourceDir = '', projectSlug = '' } = {}) {
  let state = emptyEvidence(projectSlug);
  let loaded = false;
  let dirty = false;
  let flushTimer = null;
  let writeChain = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (metadataDir) {
      const existing = await readPreviewEvidence(metadataDir);
      if (existing?.epoch || existing?.previousEpoch) {
        state = { ...emptyEvidence(projectSlug), ...existing, projectSlug: projectSlug || existing.projectSlug };
      }
    }
  }

  function scheduleFlush() {
    dirty = true;
    if (!metadataDir || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch(() => {});
    }, 200);
    flushTimer.unref?.();
  }

  async function beginEpoch({ port = null, runtimeId = '' } = {}) {
    await ensureLoaded();
    if (state.epoch) {
      const archived = {
        ...state.epoch,
        endedAt: state.epoch.endedAt || new Date().toISOString(),
        lines: (state.epoch.lines || []).slice(-MAX_EVIDENCE_LINES),
      };
      state.previousEpoch = archived;
    }
    const prevNum = Number(state.previousEpoch?.epochNumber || 0);
    state.epoch = {
      id: `ep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      epochNumber: prevNum + 1,
      startedAt: new Date().toISOString(),
      endedAt: null,
      port: port || null,
      runtimeId: String(runtimeId || ''),
      exitCode: null,
      lines: [],
      topErrors: [],
    };
    state.updatedAt = new Date().toISOString();
    dirty = true;
    await flush();
    return state.epoch;
  }

  function recordLine(rawText, source = 'stdout', ts = new Date().toISOString()) {
    const redacted = scrubPreviewSecrets(rawText).replace(/\r/g, '').trimEnd();
    if (!redacted) return null;
    if (!state.epoch) {
      state.epoch = {
        id: `ep_${Date.now().toString(36)}`,
        epochNumber: Number(state.previousEpoch?.epochNumber || 0) + 1,
        startedAt: ts,
        endedAt: null,
        port: null,
        runtimeId: '',
        exitCode: null,
        lines: [],
        topErrors: [],
      };
    }
    const level = classifyLogLevel(redacted, source);
    const entry = {
      ts,
      level,
      source: ['stdout', 'stderr', 'system'].includes(source) ? source : 'stdout',
      text: redacted.slice(0, 1000),
    };
    const buf = state.epoch.lines;
    buf.push(entry);
    if (buf.length > MAX_EVIDENCE_LINES) {
      buf.splice(0, buf.length - MAX_EVIDENCE_LINES);
    }
    if (level === 'error') {
      state.epoch.topErrors = updateTopErrors(state.epoch.topErrors, entry, sourceDir);
    }
    state.updatedAt = ts;
    scheduleFlush();
    return entry;
  }

  function recordChunk(source, chunk) {
    const str = String(chunk || '');
    if (!str) return;
    const ts = new Date().toISOString();
    const parts = str.split(/\r?\n/);
    for (const part of parts) {
      if (part.trim()) recordLine(part, source, ts);
    }
  }

  function setPort(port) {
    if (state.epoch && port) {
      state.epoch.port = port;
      scheduleFlush();
    }
  }

  async function endEpoch({ exitCode = null } = {}) {
    if (state.epoch) {
      state.epoch.endedAt = new Date().toISOString();
      if (exitCode !== null && exitCode !== undefined) state.epoch.exitCode = exitCode;
      dirty = true;
    }
    await flush();
  }

  async function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!metadataDir || !dirty) return state;
    dirty = false;
    const snapshot = JSON.parse(JSON.stringify(state));
    const file = path.join(metadataDir, 'preview-evidence.json');
    writeChain = writeChain.then(() => atomicWriteJsonCapped(file, snapshot, MAX_EVIDENCE_BYTES)).catch(() => {});
    await writeChain;
    return state;
  }

  function snapshot() {
    return JSON.parse(JSON.stringify(state));
  }

  return {
    beginEpoch,
    recordLine,
    recordChunk,
    setPort,
    endEpoch,
    flush,
    snapshot,
  };
}

export function filterPreviewLogs(evidence, { tail = 80, level = null, since = null, includePrevious = false } = {}) {
  const active = evidence?.epoch || null;
  const prev = evidence?.previousEpoch || null;
  const rawLines = [
    ...(includePrevious && prev?.lines ? prev.lines : []),
    ...(active?.lines || (!includePrevious && !active && prev?.lines ? prev.lines : [])),
  ];
  const wantLevel = level ? String(level).toLowerCase().trim() : null;
  const sinceMs = since ? Date.parse(String(since)) : NaN;
  const filtered = rawLines.filter((entry) => {
    if (!entry) return false;
    if (wantLevel && String(entry.level || '').toLowerCase() !== wantLevel) return false;
    if (Number.isFinite(sinceMs)) {
      const t = Date.parse(entry.ts || '');
      if (Number.isFinite(t) && t < sinceMs) return false;
    }
    return true;
  });
  const capTail = Math.max(1, Math.min(MAX_EVIDENCE_LINES, Number(tail) || 80));
  const lines = filtered.slice(-capTail);
  const activeRanClean = Boolean(active && ((active.lines && active.lines.length > 0) || active.exitCode === 0));
  const topErrors = (
    active?.topErrors?.length
      ? active.topErrors
      : (includePrevious || !activeRanClean ? (prev?.topErrors || []) : [])
  ).slice(0, MAX_TOP_ERRORS);
  return {
    epochId: active?.id || prev?.id || null,
    epochNumber: active?.epochNumber || prev?.epochNumber || 0,
    startedAt: active?.startedAt || prev?.startedAt || null,
    endedAt: active?.endedAt || prev?.endedAt || null,
    port: active?.port || prev?.port || null,
    totalBuffered: rawLines.length,
    matchedCount: filtered.length,
    lines,
    topErrors,
  };
}

export async function saveBrowserCheckReport({ metadataDir, report = {} } = {}) {
  if (!metadataDir || !report || typeof report !== 'object') return null;
  const file = path.join(metadataDir, 'browser-checks.json');
  let cur = { version: 1, checks: [] };
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (parsed && Array.isArray(parsed.checks)) cur = parsed;
  } catch { /* fresh */ }

  const rawVerdict = String(report.verdict || '').toUpperCase();
  const verdict = VERDICTS.has(rawVerdict) ? rawVerdict : 'NOT_VERIFIED';

  const normalized = redactDeep({
    id: report.id || `chk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ts: report.ts || new Date().toISOString(),
    url: String(report.url || '').slice(0, 300),
    verdict,
    reason: redactText(String(report.reason || '').slice(0, 500)),
    viewport: report.viewport || { width: 1280, height: 800 },
    locale: String(report.locale || 'en'),
    durationMs: Number(report.durationMs || 0),
    steps: (Array.isArray(report.steps) ? report.steps : []).slice(0, 12).map((s) => ({
      step: Number(s.step || 0),
      kind: String(s.kind || 'action'),
      selector: String(s.selector || s.target || '').slice(0, 120),
      ok: Boolean(s.ok),
      durationMs: Number(s.durationMs || 0),
      error: s.error ? redactText(String(s.error).slice(0, 240)) : null,
      note: s.note ? redactText(String(s.note).slice(0, 200)) : null,
    })),
    consoleErrors: (Array.isArray(report.consoleErrors) ? report.consoleErrors : []).slice(0, 25).map((e) => redactText(String(e).slice(0, 300))),
    pageErrors: (Array.isArray(report.pageErrors) ? report.pageErrors : []).slice(0, 25).map((e) => redactText(String(e).slice(0, 300))),
    failedRequests: (Array.isArray(report.failedRequests) ? report.failedRequests : []).slice(0, 25).map((r) => ({
      url: redactText(String(r.url || '').slice(0, 200)),
      method: String(r.method || 'GET'),
      status: Number(r.status || 0),
      error: r.error ? redactText(String(r.error).slice(0, 160)) : '',
    })),
    ...(report.domDiagnostics && typeof report.domDiagnostics === 'object' ? { domDiagnostics: report.domDiagnostics } : {}),
    screenshots: (Array.isArray(report.screenshots) ? report.screenshots : []).slice(0, 3).map((p) => String(p).slice(0, 200)),
  });

  cur.checks = [...cur.checks, normalized].slice(-MAX_BROWSER_CHECKS);
  cur.updatedAt = new Date().toISOString();
  await atomicWriteJsonCapped(file, cur, MAX_EVIDENCE_BYTES);
  return normalized;
}

export async function readBrowserChecks({ metadataDir, last = 1 } = {}) {
  if (!metadataDir) return { checks: [], latest: null };
  const file = path.join(metadataDir, 'browser-checks.json');
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    const all = Array.isArray(parsed?.checks) ? parsed.checks : [];
    const n = Math.max(1, Math.min(MAX_BROWSER_CHECKS, Number(last) || 1));
    const checks = all.slice(-n);
    return { checks, latest: all[all.length - 1] || null, totalStored: all.length };
  } catch {
    return { checks: [], latest: null, totalStored: 0 };
  }
}

export function resolveProjectMetadataDir(sourcePath) {
  if (!sourcePath) return null;
  const resolved = path.resolve(sourcePath);
  if (path.basename(resolved) === 'source') {
    const metaDir = path.join(path.dirname(resolved), 'metadata');
    if (fssync.existsSync(metaDir)) return metaDir;
  }
  return null;
}

export function resolveProjectArtifactsDir(sourcePath) {
  if (!sourcePath) return null;
  const resolved = path.resolve(sourcePath);
  if (path.basename(resolved) === 'source') {
    const artDir = path.join(path.dirname(resolved), 'artifacts');
    if (fssync.existsSync(artDir)) return artDir;
  }
  return null;
}

/**
 * Cap an evidence bundle to <= 2,500 tokens (~10,000 chars) and wrap inside <<<UNTRUSTED_DATA>>> fence.
 */
export function buildUntrustedEvidenceBundle(label, payload, maxTokens = MAX_EVIDENCE_TOKENS) {
  const maxChars = Math.max(800, Number(maxTokens || MAX_EVIDENCE_TOKENS) * 4);
  const redacted = redactDeep(payload);
  let text = typeof redacted === 'string' ? redacted : JSON.stringify(redacted, null, 2);
  let truncated = false;
  if (text.length > maxChars - 140) {
    text = `${text.slice(0, maxChars - 160)}\n... [capped at ${maxTokens} tokens / ${maxChars} chars]`;
    truncated = true;
  }
  return {
    fenced: fenceUntrusted(label, text, maxChars),
    truncated,
    approxTokens: Math.ceil(text.length / 4),
  };
}

export default {
  MAX_EVIDENCE_LINES,
  MAX_TOP_ERRORS,
  MAX_EVIDENCE_BYTES,
  MAX_BROWSER_CHECKS,
  MAX_EVIDENCE_TOKENS,
  VERDICTS,
  classifyLogLevel,
  extractSourceLocations,
  readPreviewEvidence,
  createPreviewEvidenceRecorder,
  filterPreviewLogs,
  saveBrowserCheckReport,
  readBrowserChecks,
  resolveProjectMetadataDir,
  resolveProjectArtifactsDir,
  buildUntrustedEvidenceBundle,
};
