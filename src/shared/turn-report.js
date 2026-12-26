import crypto from 'node:crypto';
import { redactText } from '../panel/redact.js';

const SECRET_KEY_RE = /(?:api[_-]?key|token|secret|password|authorization|cookie|credential|bearer|private[_-]?key)/i;
const MAX_TURN_REPORTS = 40;

export function scrubSecretsDeep(value, depth = 0) {
  if (depth > 8) return '[depth-limit]';
  if (value == null) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 80).map((item) => scrubSecretsDeep(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubSecretsDeep(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function buildTurnReport({
  turnId = '',
  spec = null,
  engine = 'hybrid',
  tier = 'L0',
  provider = null,
  model = null,
  aiCalls = 0,
  toolCalls = 0,
  filesRead = [],
  filesWritten = [],
  stopReason = null,
  outcome = 'unknown',
  acceptance = null,
  durationMs = 0,
  repeatCount = 0,
  escalationLevel = 0,
  error = null,
} = {}) {
  return scrubSecretsDeep({
    turnId: turnId || `turn-${crypto.randomBytes(4).toString('hex')}`,
    at: new Date().toISOString(),
    spec: spec ? {
      id: spec.id || null,
      kind: spec.kind || null,
      subject: spec.subject || null,
      rawText: String(spec.rawText || '').slice(0, 300),
      chosen: spec.chosen?.id || null,
      targets: Array.isArray(spec.targets) ? spec.targets.slice(0, 12) : [],
      checks: Array.isArray(spec.checks) ? spec.checks.map((c) => c.id) : [],
      isComplaint: Boolean(spec.isComplaint),
    } : null,
    engine: String(engine || 'hybrid'),
    tier: String(tier || 'L0'),
    provider: provider || null,
    model: model || null,
    aiCalls: Number(aiCalls || 0),
    toolCalls: Number(toolCalls || 0),
    filesRead: Array.isArray(filesRead) ? [...new Set(filesRead)].slice(0, 40) : [],
    filesWritten: Array.isArray(filesWritten) ? [...new Set(filesWritten)].slice(0, 40) : [],
    stopReason: stopReason || null,
    outcome: String(outcome || 'unknown'),
    acceptance: acceptance ? {
      passed: Boolean(acceptance.passed),
      passedCount: Number(acceptance.passedCount || 0),
      totalCount: Number(acceptance.totalCount || 0),
      criteria: Array.isArray(acceptance.criteria)
        ? acceptance.criteria.map((c) => ({ id: c.id, status: c.status, detail: String(c.detail || '').slice(0, 180) }))
        : [],
    } : null,
    durationMs: Math.max(0, Math.round(Number(durationMs || 0))),
    repeatCount: Number(repeatCount || 0),
    escalationLevel: Number(escalationLevel || 0),
    error: error ? String(error).slice(0, 400) : null,
  });
}

export async function saveTurnReport(projects, project, report) {
  if (!projects || !project || !report) return null;
  const safe = scrubSecretsDeep(report);
  try {
    await projects.saveMetadata(project, 'turn-report.json', safe);
    const list = await projects.readMetadata(project, 'turn-reports.json', []);
    const next = [...(Array.isArray(list) ? list : []), safe].slice(-MAX_TURN_REPORTS);
    await projects.saveMetadata(project, 'turn-reports.json', next);
    return safe;
  } catch {
    return null;
  }
}

export async function loadRecentTurnReports(projects, project, limit = 15) {
  if (!projects || !project) return [];
  try {
    const list = await projects.readMetadata(project, 'turn-reports.json', []);
    if (Array.isArray(list) && list.length) return list.slice(-limit);
    const single = await projects.readMetadata(project, 'turn-report.json', null);
    return single ? [single] : [];
  } catch {
    return [];
  }
}

export async function updateModelCapabilityLedger(projects, project, { provider, model, kind, ok }) {
  if (!projects || !project || !model || !kind) return;
  try {
    const ledger = (await projects.readMetadata(project, 'model-capability-ledger.json', {})) || {};
    const key = `${provider || 'default'}:${model}`;
    const bucket = ledger[key] || {};
    const stat = bucket[kind] || { ok: 0, fail: 0 };
    if (ok) stat.ok += 1;
    else stat.fail += 1;
    stat.lastAt = new Date().toISOString();
    bucket[kind] = stat;
    ledger[key] = bucket;
    await projects.saveMetadata(project, 'model-capability-ledger.json', ledger);
  } catch { /* non-fatal */ }
}

export async function buildDiagnosticBundle(projects, project) {
  const [
    turnReport,
    turnReports,
    telemetry,
    acceptance,
    ledger,
    chat,
  ] = await Promise.all([
    projects.readMetadata(project, 'turn-report.json', null).catch(() => null),
    projects.readMetadata(project, 'turn-reports.json', []).catch(() => []),
    projects.readMetadata(project, 'agent-telemetry.json', null).catch(() => null),
    projects.readMetadata(project, 'acceptance-last.json', null).catch(() => null),
    projects.readMetadata(project, 'model-capability-ledger.json', {}).catch(() => ({})),
    projects.chatHistory(project).catch(() => []),
  ]);
  return scrubSecretsDeep({
    exportedAt: new Date().toISOString(),
    project: {
      id: project.id,
      name: project.name,
      slug: project.slug,
      status: project.status,
    },
    turnReport,
    turnReports: Array.isArray(turnReports) ? turnReports.slice(-30) : [],
    agentTelemetry: telemetry,
    acceptance,
    modelCapabilityLedger: ledger,
    recentChat: Array.isArray(chat) ? chat.slice(-40) : [],
  });
}
