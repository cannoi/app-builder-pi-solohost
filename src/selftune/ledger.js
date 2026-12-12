/**
 * M1: Structured Log Ledger ({dataDir}/self-tuning/ledger-YYYYMMDD.jsonl).
 * Stage-based fingerprinting, bounded daily file size (5 MB), 7-day retention,
 * and fast reverse reading with redactDeep protection.
 */
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { redactDeep, redactText } from '../panel/redact.js';
import { getSelfTuningMode, selfTuneDir } from './mode.js';

const MAX_LEDGER_BYTES = 5 * 1024 * 1024;
const RETENTION_DAYS = 7;

export function formatDayKey(ts = new Date()) {
  const d = ts instanceof Date ? ts : new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/**
 * Compute a stage-based fingerprint using stage + code + normalized signature
 * (e.g. METHOD /route STATUS or boot:<kind>) — never full error prose.
 */
export function computeStageFingerprint({ stage = 'unknown', code = 'UNKNOWN', message = '', signature = '' } = {}) {
  let sig = String(signature || '').trim();
  if (!sig) {
    const msg = String(message || '');
    const httpM = msg.match(/\b(GET|POST|PUT|DELETE|PATCH)\s+(\/[^\s:;?)]+)(?:\?[^\s:;)]*)?[^]*?\b(?:HTTP\s+|returned\s+)?(\d{3})\b/i);
    if (httpM) {
      sig = `${httpM[1].toUpperCase()} ${httpM[2].replace(/\/\d+\b/g, '/:id')} ${httpM[3]}`;
    } else if (/port is not open|EADDRINUSE|ECONNREFUSED|exit code/i.test(msg)) {
      const bootKind = msg.match(/port is not open|EADDRINUSE|ECONNREFUSED|exit code \d+/i)?.[0]?.toLowerCase() || 'boot_fail';
      sig = `boot:${bootKind}`;
    } else {
      sig = String(code || 'unknown').toLowerCase();
    }
  }
  const base = `${String(stage).toLowerCase()}|${String(code).toUpperCase()}|${sig}`;
  return createHash('sha256').update(base).digest('hex').slice(0, 16);
}

export function normalizeAuditEvent(raw = {}) {
  const ts = raw.ts || new Date().toISOString();
  const source = String(raw.source || 'panel').slice(0, 48);
  const stage = String(raw.stage || 'unknown').slice(0, 48);
  const code = String(raw.code || 'INFO').slice(0, 64);
  const message = redactText(String(raw.message || '').slice(0, 600));
  const fingerprint = raw.fingerprint || computeStageFingerprint({
    stage,
    code,
    message,
    signature: raw.signature,
  });
  return redactDeep({
    ts,
    source,
    stage,
    code,
    fingerprint,
    missionId: raw.missionId || null,
    taskId: raw.taskId || null,
    jobId: raw.jobId || null,
    projectId: raw.projectId || null,
    sourceHash: raw.sourceHash || null,
    evidenceRefs: Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs.slice(0, 12) : [],
    ...(message ? { message } : {}),
    ...(raw.meta && typeof raw.meta === 'object' ? { meta: raw.meta } : {}),
  });
}

async function pruneOldLedgers(dir, maxDays = RETENTION_DAYS) {
  try {
    const entries = await fsPromises.readdir(dir);
    const ledgerFiles = entries.filter((f) => /^ledger-\d{8}(?:\.\d+)?\.jsonl$/.test(f)).sort();
    const cutoff = Date.now() - maxDays * 86400 * 1000;
    for (const f of ledgerFiles) {
      const m = f.match(/^ledger-(\d{4})(\d{2})(\d{2})/);
      if (!m) continue;
      const fileDate = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (fileDate < cutoff) {
        await fsPromises.rm(path.join(dir, f), { force: true }).catch(() => {});
      }
    }
  } catch { /* non-fatal */ }
}

export async function appendAuditEvent(rawEvent, { dataDir = null, maxBytes = MAX_LEDGER_BYTES } = {}) {
  if (getSelfTuningMode() === 'off') return null;
  const dir = selfTuneDir(dataDir);
  await fsPromises.mkdir(dir, { recursive: true });
  const event = normalizeAuditEvent(rawEvent);
  const dayKey = formatDayKey(event.ts);
  const filePath = path.join(dir, `ledger-${dayKey}.jsonl`);
  try {
    const st = await fsPromises.stat(filePath).catch(() => null);
    if (st && st.size >= maxBytes) {
      const rotated = path.join(dir, `ledger-${dayKey}.${Date.now()}.jsonl`);
      await fsPromises.rename(filePath, rotated).catch(() => {});
    }
  } catch { /* ignore */ }
  await fsPromises.appendFile(filePath, JSON.stringify(event) + '\n', 'utf8');
  pruneOldLedgers(dir).catch(() => {});
  return event;
}

export async function readRecentAuditEvents({ dataDir = null, limit = 100, jobId = null, missionId = null } = {}) {
  const dir = selfTuneDir(dataDir);
  let files = [];
  try {
    files = (await fsPromises.readdir(dir))
      .filter((f) => /^ledger-\d{8}(?:\.\d+)?\.jsonl$/.test(f))
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    if (out.length >= limit) break;
    const raw = await fsPromises.readFile(path.join(dir, f), 'utf8').catch(() => '');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (jobId && parsed.jobId !== jobId) continue;
        if (missionId && parsed.missionId !== missionId) continue;
        out.push(parsed);
        if (out.length >= limit) break;
      } catch {
        // Gracefully skip corrupt JSONL lines
      }
    }
  }
  return out;
}

export default {
  formatDayKey,
  computeStageFingerprint,
  normalizeAuditEvent,
  appendAuditEvent,
  readRecentAuditEvents,
};
