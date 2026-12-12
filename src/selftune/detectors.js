/**
 * M3: Deterministic Bottleneck Detectors (D1–D8, 0 AI calls).
 * Each detector has a canonical id, condition, and deterministic action.
 */
import fsPromises from 'node:fs/promises';
import path from 'node:path';

// --- D1: CANCEL_AS_FAILURE ---
export function detectUserCancelled({ job = null, mission = null, event = null, message = '' } = {}) {
  const jobStatus = String(job?.status || '').toLowerCase();
  const missionStatus = String(mission?.status || '').toLowerCase();
  const evStatus = String(event?.status || '').toLowerCase();
  const msg = String(message || job?.error || event?.message || '');
  const isCancelled = jobStatus === 'cancelled'
    || missionStatus === 'cancelled'
    || evStatus === 'cancelled'
    || /\bcancelled by user\b|bị người dùng hủy|đã hủy bởi người dùng/i.test(msg);

  if (!isCancelled) return { detected: false, id: 'D1_CANCEL_AS_FAILURE' };
  return {
    detected: true,
    id: 'D1_CANCEL_AS_FAILURE',
    code: 'USER_CANCELLED',
    skipAiDiagnosis: true,
    skipAutoRecovery: true,
    skipMonitorError: true,
    nextMissionStatus: 'paused',
    cleanupPreview: true,
    cleanupWorkspace: true,
  };
}

// --- D2: NO_CODE_CHANGE_LADDER ---
export function nextNoCodeChangeStep({
  consecutiveNoChange = 0,
  routeTable = [],
  sourceFiles = [],
  errors = [],
  dbMode = null,
} = {}) {
  if (consecutiveNoChange < 2) {
    return { detected: false, id: 'D2_NO_CODE_CHANGE_LADDER', step: 0, mode: 'standard' };
  }
  const stepIndex = Math.min(4, consecutiveNoChange - 1); // 2->1, 3->2, 4->3, 5+->4
  if (stepIndex === 1) {
    const contextFiles = new Set();
    for (const r of routeTable || []) if (r?.file) contextFiles.add(r.file);
    for (const f of sourceFiles || []) {
      if (/(?:server|app|routes?|db|sqlite|index|main)\.(?:js|mjs|cjs)$/i.test(f) || /^public\/(?:app|main|index)\.(?:js|html)$/i.test(f)) {
        contextFiles.add(f);
      }
    }
    return {
      detected: true,
      id: 'D2_NO_CODE_CHANGE_LADDER',
      step: 1,
      mode: 'expand_context',
      contextFiles: [...contextFiles].slice(0, 8),
      instruction: 'Context expanded with route handlers, frontend callers, and DB schema. Inspect exact lines before editing.',
    };
  }
  if (stepIndex === 2) {
    const primaryRoute = (routeTable || [])[0] || null;
    return {
      detected: true,
      id: 'D2_NO_CODE_CHANGE_LADDER',
      step: 2,
      mode: 'anchored_edit',
      anchor: primaryRoute ? `${primaryRoute.file}:${primaryRoute.line}` : ((sourceFiles || [])[0] || 'src/server.js:1'),
      instruction: 'ANCHORED EDIT: Return exact file edits at the anchored file:line, or explicitly explain why no edit is needed.',
    };
  }
  if (stepIndex === 3) {
    const errStr = (errors || []).map((e) => String(e?.message || e || '')).join(' ');
    const codemods = [];
    if (/PORT|not open|EADDRINUSE/i.test(errStr)) codemods.push('ensure_process_env_port_and_0000');
    if (dbMode?.hasMemorySqlite || /:memory:/i.test(errStr)) codemods.push('sqlite_memory_to_datafile');
    if (/without a record id|missing id/i.test(errStr)) codemods.push('insert_return_id');
    if (/404|Cannot POST/i.test(errStr)) codemods.push('ensure_crud_route');
    if (!codemods.length) codemods.push('ensure_commit_or_persistence');
    return {
      detected: true,
      id: 'D2_NO_CODE_CHANGE_LADDER',
      step: 3,
      mode: 'deterministic_codemod',
      codemods,
      instruction: `Apply deterministic codemod(s): ${codemods.join(', ')}`,
    };
  }
  return {
    detected: true,
    id: 'D2_NO_CODE_CHANGE_LADDER',
    step: 4,
    mode: 'ask_user',
    instruction: 'Stop retrying and ask the user 1 clear question with a concise summary.',
  };
}

export async function applyDeterministicCodemod(sourceDir, codemodName, { dataDirExpr = "process.env.DATA_DIR || './data'" } = {}) {
  if (!sourceDir || !codemodName) return { applied: false };
  const candidates = ['src/server.js', 'server.js', 'src/db.js', 'db.js'];
  for (const rel of candidates) {
    const full = path.join(sourceDir, rel);
    const text = await fsPromises.readFile(full, 'utf8').catch(() => null);
    if (text == null) continue;
    let updated = text;
    if (codemodName === 'sqlite_memory_to_file' && /['"`]:memory:['"`]/.test(updated)) {
      updated = updated.replace(/['"`]:memory:['"`]/g, `path.join(${dataDirExpr}, 'app.db')`);
    } else if (codemodName === 'ensure_process_env_port_and_0000' && /\.listen\(\s*(\d{2,5})\s*\)/.test(updated)) {
      updated = updated.replace(/\.listen\(\s*(\d{2,5})\s*\)/, '.listen(process.env.PORT || $1, "0.0.0.0")');
    }
    if (updated !== text) {
      await fsPromises.writeFile(full, updated, 'utf8');
      return { applied: true, file: rel, codemod: codemodName };
    }
  }
  return { applied: false, codemod: codemodName };
}

// --- D3: VERIFIER_WEAK ---
export function detectVerifierWeak({ criteria = [], actionResults = [] } = {}) {
  const critList = Array.isArray(criteria) ? criteria : [];
  const actions = Array.isArray(actionResults) ? actionResults : [];
  const interactionFailed = critList.some((c) => {
    const name = String(c?.id || c?.name || c?.label || '').toLowerCase();
    return (name.includes('interaction') || name.includes('button') || name.includes('control') || name.includes('nhập') || name.includes('bấm'))
      && c?.pass === false;
  });
  if (!interactionFailed) return { detected: false, id: 'D3_VERIFIER_WEAK' };

  const missingSkipReason = actions.some((a) => a && a.performed === false && !String(a.skippedReason || '').trim());
  const nonScrollPerformed = actions.filter((a) => a && a.performed === true && !/^scroll$/i.test(String(a.type || a.action || '')));
  const onlyScrollOrNone = nonScrollPerformed.length === 0;

  if (onlyScrollOrNone || missingSkipReason) {
    return {
      detected: true,
      id: 'D3_VERIFIER_WEAK',
      code: 'VERIFIER_WEAK',
      penalizeApp: false,
      reason: onlyScrollOrNone
        ? 'Interaction check failed without any real input/click action performed (only scroll or no-op).'
        : 'Verifier action returned performed=false without a skippedReason.',
      strategy: 'discovery_interaction',
      recommendedSteps: [
        'Enumerate interactive elements (tag, text, type, placeholder, visible, disabled)',
        'Open modal via trigger button matching Thêm/Add/Tạo/New',
        'Fill fields by label/placeholder/type and submit',
        'Verify new record in DOM + API round-trip + persistence',
      ],
    };
  }
  return { detected: false, id: 'D3_VERIFIER_WEAK' };
}

// --- D4: CLAIM_GROUNDING ---
export function normalizeRoutePath(rawRoute = '') {
  const noQuery = String(rawRoute || '').split('?')[0].trim();
  return noQuery.replace(/\/\d+\b/g, '/:id').replace(/\/+$/, '') || '/';
}

export function extractClaimsFromText(text = '') {
  const s = String(text || '');
  const routes = [];
  for (const m of s.matchAll(/\b(?:(GET|POST|PUT|DELETE|PATCH)\s+)?(\/api\/[A-Za-z0-9_/:.-]+(?:\?[^\s,;)'"]*)?)/gi)) {
    routes.push({
      raw: m[0],
      method: m[1] ? m[1].toUpperCase() : null,
      route: normalizeRoutePath(m[2]),
    });
  }
  const files = [...new Set([...s.matchAll(/\b((?:src|public|tests)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+|server\.js|package\.json)\b/g)].map((m) => m[1]))];
  const dbClaims = [];
  if (/:memory:/i.test(s)) dbClaims.push(':memory:');
  const ports = [...new Set([...s.matchAll(/\bPORT\s*(?:=|:)?\s*(\d{2,5})\b/g)].map((m) => Number(m[1])))];
  return { routes, files, dbClaims, ports };
}

export function groundPanelClaims({
  hint = '',
  diagnosis = '',
  routeTable = [],
  sourceFiles = [],
  stamp = null,
  errors = [],
} = {}) {
  const combined = [diagnosis, hint].filter(Boolean).join('\n');
  const claims = extractClaimsFromText(combined);
  const knownRoutes = new Set((routeTable || []).map((r) => `${String(r.method || '').toUpperCase()}:${normalizeRoutePath(r.route)}`));
  const knownPathsOnly = new Set((routeTable || []).map((r) => normalizeRoutePath(r.route)));
  const knownFiles = new Set((sourceFiles || []).map((f) => String(f)));

  const unverifiedClaims = [];
  let cleanedHint = String(hint || '');

  for (const rc of claims.routes) {
    const exists = rc.method ? knownRoutes.has(`${rc.method}:${rc.route}`) : knownPathsOnly.has(rc.route);
    // Do not mark a route unverified if it is the exact route reported in errors (e.g. 404 missing route)
    const mentionedInError = (errors || []).some((e) => String(e?.message || e || '').includes(rc.route));
    if (!exists && !mentionedInError && knownPathsOnly.size > 0) {
      unverifiedClaims.push({ type: 'route', value: rc.raw });
      cleanedHint = cleanedHint.replace(rc.raw, `[UNVERIFIED: ${rc.raw}]`);
    }
  }

  for (const fc of claims.files) {
    if (knownFiles.size > 0 && !knownFiles.has(fc)) {
      unverifiedClaims.push({ type: 'file', value: fc });
      cleanedHint = cleanedHint.replace(fc, `[UNVERIFIED: ${fc}]`);
    }
  }

  if (claims.dbClaims.includes(':memory:') && stamp?.dbMode && !stamp.dbMode.hasMemorySqlite) {
    unverifiedClaims.push({ type: 'db', value: ':memory:' });
    cleanedHint = cleanedHint.replace(/:memory:/gi, '[UNVERIFIED: :memory:]');
  }

  if (stamp?.port != null) {
    for (const p of claims.ports) {
      if (p !== Number(stamp.port)) {
        unverifiedClaims.push({ type: 'port', value: String(p) });
        cleanedHint = cleanedHint.replace(new RegExp(`\\bPORT\\s*(?:=|:)?\\s*${p}\\b`, 'g'), `[UNVERIFIED: PORT ${p}]`);
      }
    }
  }

  // Deterministic task title from error class + evidence
  const primaryErr = (errors || []).find((e) => e?.code && e.code !== 'NO_CODE_CHANGE' && e.code !== 'MONITORED_BUILDER_ERROR') || (errors || [])[0];
  const errMsg = String(primaryErr?.message || primaryErr || '');
  const httpM = errMsg.match(/\b(GET|POST|PUT|DELETE|PATCH)\s+(\/api\/[^\s:;)]+)[^]*?\b(?:HTTP\s+|returned\s+)?(\d{3})\b/i);
  const deterministicTaskTitle = httpM
    ? `${httpM[1].toUpperCase()} ${normalizeRoutePath(httpM[2])} ${httpM[3]}`
    : (primaryErr?.code ? `${primaryErr.code}: ${errMsg.slice(0, 60)}` : null);

  return {
    id: 'D4_CLAIM_GROUNDING',
    grounded: unverifiedClaims.length === 0,
    unverifiedClaims,
    cleanedHint: cleanedHint.trim(),
    deterministicTaskTitle,
  };
}

// --- D5: PROGRESS_METER ---
const VECTOR_KEYS = ['boot', 'no_errors', 'api_roundtrip', 'persistence', 'interaction', 'scroll'];

export function scoreProgressVector(vec = {}) {
  let score = 0;
  for (const k of VECTOR_KEYS) if (vec[k]) score += 1;
  return score;
}

export function evaluateProgress({
  prevVector = null,
  nextVector = {},
  prevHttpStatus = null,
  nextHttpStatus = null,
  consecutiveSameState = 0,
} = {}) {
  const prevScore = prevVector ? scoreProgressVector(prevVector) : 0;
  const nextScore = scoreProgressVector(nextVector);
  const httpProgressed = prevHttpStatus === 404 && nextHttpStatus != null && nextHttpStatus >= 200 && nextHttpStatus < 300;
  const httpRegressed = prevHttpStatus != null && prevHttpStatus >= 200 && prevHttpStatus < 300 && nextHttpStatus === 404;

  if (nextScore < prevScore || httpRegressed) {
    return {
      id: 'D5_PROGRESS_METER',
      status: 'regression',
      action: 'rollback',
      prevScore,
      nextScore,
    };
  }
  if (nextScore > prevScore || httpProgressed) {
    return {
      id: 'D5_PROGRESS_METER',
      status: 'progress',
      action: 'continue',
      prevScore,
      nextScore,
    };
  }
  if (consecutiveSameState >= 3) {
    return {
      id: 'D5_PROGRESS_METER',
      status: 'stalled_loop',
      action: 'switch_strategy',
      prevScore,
      nextScore,
      consecutiveSameState,
    };
  }
  return {
    id: 'D5_PROGRESS_METER',
    status: 'unchanged',
    action: 'continue',
    prevScore,
    nextScore,
  };
}

// --- D6: CONTRADICTION_ARBITER ---
export function arbitrateContradiction({
  runtimeStampPass = null,
  verifierPerformedPass = null,
  staticPass = null,
  aiClaimPass = null,
} = {}) {
  const sources = [
    { name: 'runtime_evidence_stamp', rank: 4, pass: runtimeStampPass },
    { name: 'verifier_performed_actions', rank: 3, pass: verifierPerformedPass },
    { name: 'static_analysis', rank: 2, pass: staticPass },
    { name: 'ai_diagnosis', rank: 1, pass: aiClaimPass },
  ].filter((s) => typeof s.pass === 'boolean');

  if (!sources.length) return { id: 'D6_CONTRADICTION_ARBITER', contradiction: false, conclusion: null };
  const distinct = new Set(sources.map((s) => s.pass));
  const winner = sources.sort((a, b) => b.rank - a.rank)[0];
  return {
    id: 'D6_CONTRADICTION_ARBITER',
    contradiction: distinct.size > 1,
    conclusion: winner.pass ? 'PASS' : 'FAIL',
    trustedSource: winner.name,
    rank: winner.rank,
  };
}

// --- D7: UNICODE_BOUNDARY ---
export function buildUnicodeBoundaryRegex(terms = [], flags = 'iu') {
  const flagSet = new Set(String(flags || 'iu').split(''));
  flagSet.add('u');
  const escaped = (Array.isArray(terms) ? terms : [terms])
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!escaped.length) return /(?!)/u;
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}_])`, [...flagSet].join(''));
}

// --- D8: STALE_RUNTIME ---
export function checkStaleRuntime({ startedSourceHash = null, currentSourceHash = null } = {}) {
  if (!startedSourceHash || !currentSourceHash) return { id: 'D8_STALE_RUNTIME', stale: false };
  const stale = String(startedSourceHash) !== String(currentSourceHash);
  return {
    id: 'D8_STALE_RUNTIME',
    stale,
    action: stale ? 'restart_clean' : 'none',
    startedSourceHash,
    currentSourceHash,
  };
}

export default {
  detectUserCancelled,
  nextNoCodeChangeStep,
  applyDeterministicCodemod,
  detectVerifierWeak,
  normalizeRoutePath,
  extractClaimsFromText,
  groundPanelClaims,
  scoreProgressVector,
  evaluateProgress,
  arbitrateContradiction,
  buildUnicodeBoundaryRegex,
  checkStaleRuntime,
};
