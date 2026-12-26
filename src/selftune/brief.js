/**
 * M6: Compact AuditBrief (<= 1.2 KB) for AI Panel & Builder Dispatch,
 * plus 1-click redacted User Error Report from the latest ledger entries.
 */
import { redactDeep, redactText } from '../panel/redact.js';
import { readRecentAuditEvents } from './ledger.js';

const MAX_BRIEF_BYTES = 1228; // 1.2 KB strict cap

export function buildAuditBrief({
  errorClass = 'SOURCE_ERROR',
  stamp = null,
  unverifiedClaims = [],
  nextLadderStep = null,
  forbiddenActions = [],
  errors = [],
  failing = null,
} = {}) {
  const routesSummary = Array.isArray(stamp?.routeTable)
    ? stamp.routeTable.slice(0, 8).map((r) => `${r.method} ${r.route}@${r.file}:${r.line}`)
    : [];

  const briefObj = {
    errorClass,
    ...(failing ? { failing: String(failing).slice(0, 80) } : {}),
    facts: {
      port: stamp?.port ?? null,
      db: stamp?.dbMode?.mode || 'unknown',
      routes: routesSummary,
      primaryError: redactText(String(errors?.[0]?.message || errors?.[0] || '').slice(0, 180)),
    },
    rejectedClaims: (unverifiedClaims || []).slice(0, 4).map((c) => `${c.type}:${c.value}`),
    nextStep: nextLadderStep ? `${nextLadderStep.mode}${nextLadderStep.anchor ? ` (${nextLadderStep.anchor})` : ''}` : 'targeted_fix',
    forbidden: [
      ...(forbiddenActions || []),
      ...((errors || []).some((e) => /succeeded \(HTTP 2\d\d/i.test(String(e?.message || e || ''))) ? ['do_not_rewrite_express_json_post_already_2xx'] : []),
    ].slice(0, 5),
  };

  let json = JSON.stringify(redactDeep(briefObj));
  while (Buffer.byteLength(json, 'utf8') > MAX_BRIEF_BYTES && briefObj.facts.routes.length > 0) {
    briefObj.facts.routes.pop();
    json = JSON.stringify(redactDeep(briefObj));
  }
  while (Buffer.byteLength(json, 'utf8') > MAX_BRIEF_BYTES && briefObj.facts.primaryError.length > 40) {
    briefObj.facts.primaryError = briefObj.facts.primaryError.slice(0, Math.floor(briefObj.facts.primaryError.length * 0.7));
    json = JSON.stringify(redactDeep(briefObj));
  }
  return {
    brief: briefObj,
    text: json.slice(0, MAX_BRIEF_BYTES),
    bytes: Buffer.byteLength(json.slice(0, MAX_BRIEF_BYTES), 'utf8'),
  };
}

export async function buildUserErrorReport({ dataDir = null, jobId = null, missionId = null, limit = 30 } = {}) {
  const events = await readRecentAuditEvents({ dataDir, limit, jobId, missionId });
  return redactDeep({
    generatedAt: new Date().toISOString(),
    jobId: jobId || events[0]?.jobId || null,
    missionId: missionId || events[0]?.missionId || null,
    eventCount: events.length,
    events,
  });
}

export default { buildAuditBrief, buildUserErrorReport };
