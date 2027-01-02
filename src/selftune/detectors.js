/**
 * M3: Deterministic Bottleneck Detectors (D1–D8, 0 AI calls).
 * Each detector has a canonical id, condition, and deterministic action.
 */
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { selfTuneDir } from './mode.js';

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
/**
 * Which deterministic codemods are *actually implemented* and justified by evidence.
 * (Never advertise a codemod we cannot apply — an unimplemented one would silently no-op.)
 */
export function planApplicableCodemods({ errors = [], dbMode = null, stamp = null } = {}) {
  const errStr = (errors || []).map((e) => String(e?.message || e || '')).join(' ');
  const codemods = [];
  const db = dbMode || stamp?.dbMode || null;
  if (db?.hasMemorySqlite) codemods.push('sqlite_memory_to_file');
  const boot = stamp?.boot || null;
  const bootErr = /port is not open|EADDRINUSE|startup or health probe timed out/i.test(errStr);
  if (bootErr && (!boot || boot.usesEnvPort === false || boot.bindsZeroHost === false)) {
    codemods.push('ensure_process_env_port_and_0000');
  }
  if (stamp?.http && stamp.http.usesReqBody && stamp.http.usesExpressJson === false) {
    codemods.push('ensure_express_json');
  }
  return codemods;
}

export function nextNoCodeChangeStep({
  consecutiveNoChange = 0,
  routeTable = [],
  sourceFiles = [],
  errors = [],
  dbMode = null,
  stamp = null,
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
  const primaryRoute = (routeTable || [])[0] || null;
  const anchor = primaryRoute ? `${primaryRoute.file}:${primaryRoute.line}` : ((sourceFiles || [])[0] || 'src/server.js:1');
  if (stepIndex === 2) {
    return {
      detected: true,
      id: 'D2_NO_CODE_CHANGE_LADDER',
      step: 2,
      mode: 'anchored_edit',
      anchor,
      instruction: 'ANCHORED EDIT: Return exact file edits at the anchored file:line, or explicitly explain why no edit is needed.',
    };
  }
  if (stepIndex === 3) {
    const codemods = planApplicableCodemods({ errors, dbMode, stamp });
    if (!codemods.length) {
      return {
        detected: true,
        id: 'D2_NO_CODE_CHANGE_LADDER',
        step: 3,
        mode: 'anchored_edit',
        anchor,
        codemods: [],
        instruction: 'No deterministic codemod applies to the verified evidence. ANCHORED EDIT (strict): return exact edits at the anchor, or say precisely why no edit is needed.',
      };
    }
    return {
      detected: true,
      id: 'D2_NO_CODE_CHANGE_LADDER',
      step: 3,
      mode: 'deterministic_codemod',
      anchor,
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

const CODEMOD_ALIASES = {
  sqlite_memory_to_datafile: 'sqlite_memory_to_file',
  sqlite_memory_to_file: 'sqlite_memory_to_file',
  ensure_process_env_port_and_0000: 'ensure_process_env_port_and_0000',
  ensure_express_json: 'ensure_express_json',
};

const CODEMOD_FILE_CANDIDATES = [
  'src/server.js', 'server.js', 'src/index.js', 'index.js', 'src/app.js', 'app.js',
  'src/db.js', 'db.js', 'src/database.js', 'database.js', 'src/server.mjs', 'server.mjs',
];

const DATA_FILE_EXPR = "(() => { const fs = process.getBuiltinModule('node:fs'); const p = process.getBuiltinModule('node:path'); const d = process.env.DATA_DIR || './data'; fs.mkdirSync(d, { recursive: true }); return p.join(d, 'app.db'); })()";

function splitTopLevelArgs(inner) {
  const args = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += inner[++i] || ''; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth += 1;
    if (')]}'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) { args.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() || args.length) args.push(cur);
  return args;
}

/** Pure text transform for `.listen(...)`: honour process.env.PORT and bind 0.0.0.0. */
export function rewriteListenCall(text) {
  const idx = text.search(/\.listen\s*\(/);
  if (idx < 0) return { changed: false, text };
  const open = text.indexOf('(', idx);
  let depth = 0;
  let quote = null;
  let close = -1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') { depth -= 1; if (depth === 0) { close = i; break; } }
  }
  if (close < 0) return { changed: false, text };
  const args = splitTopLevelArgs(text.slice(open + 1, close));
  if (!args.length) return { changed: false, text };
  const a0 = args[0].trim();
  const fileUsesEnvPort = /process\.env\.PORT/.test(text);
  let newA0 = a0;
  if (/^\d{2,5}$/.test(a0)) newA0 = `Number(process.env.PORT) || ${a0}`;
  else if (/^[A-Za-z_$][\w$]*$/.test(a0) && !fileUsesEnvPort) newA0 = `Number(process.env.PORT) || ${a0}`;
  const rest = args.slice(1).map((a) => a.trim());
  const isStr = (a) => /^(['"`]).*\1$/.test(a || '');
  let hostHandled = false;
  const outRest = [];
  for (let i = 0; i < rest.length; i++) {
    if (i === 0 && isStr(rest[0])) {
      hostHandled = true;
      outRest.push(/^['"`](?:127\.0\.0\.1|localhost)['"`]$/.test(rest[0]) ? "'0.0.0.0'" : rest[0]);
    } else {
      outRest.push(rest[i]);
    }
  }
  if (!hostHandled) {
    // numeric backlog / host omitted: insert host right after the port
    outRest.unshift("'0.0.0.0'");
  }
  const rebuilt = [newA0, ...outRest].join(', ');
  const before = text.slice(open + 1, close).trim();
  if (rebuilt === before) return { changed: false, text };
  return { changed: true, text: `${text.slice(0, open + 1)}${rebuilt}${text.slice(close)}` };
}

/** Pure text transform: add express.json() right after `const app = express()` when absent. */
export function ensureExpressJson(text) {
  if (/express\.json\s*\(|bodyParser\.json\s*\(|express\.urlencoded\s*\(/.test(text)) return { changed: false, text };
  const m = text.match(/^([ \t]*)(?:const|let|var)\s+(\w+)\s*=\s*express\(\)\s*;?[ \t]*$/m);
  if (!m) return { changed: false, text };
  const insertAt = m.index + m[0].length;
  return { changed: true, text: `${text.slice(0, insertAt)}\n${m[1]}${m[2]}.use(express.json());${text.slice(insertAt)}` };
}

export function rewriteSqliteMemory(text) {
  if (!/['"`]:memory:['"`]/.test(text)) return { changed: false, text };
  return { changed: true, text: text.replace(/['"`]:memory:['"`]/g, DATA_FILE_EXPR) };
}

/**
 * Apply ONE deterministic codemod to the project source. Every touched file is backed up first
 * (under {dataDir}/self-tuning/backups/<ts>/) so the change can always be reverted.
 */
export async function applyDeterministicCodemod(sourceDir, codemodName, { dataDir = null, dryRun = false } = {}) {
  const name = CODEMOD_ALIASES[String(codemodName || '')];
  if (!sourceDir || !name) return { applied: false, codemod: codemodName || null, reason: 'unknown_or_missing_codemod' };
  for (const rel of CODEMOD_FILE_CANDIDATES) {
    const full = path.join(sourceDir, rel);
    const text = await fsPromises.readFile(full, 'utf8').catch(() => null);
    if (text == null) continue;
    let res = { changed: false, text };
    if (name === 'sqlite_memory_to_file') res = rewriteSqliteMemory(text);
    else if (name === 'ensure_process_env_port_and_0000') res = rewriteListenCall(text);
    else if (name === 'ensure_express_json') res = ensureExpressJson(text);
    if (!res.changed) continue;
    if (dryRun) return { applied: false, dryRun: true, wouldChange: rel, codemod: name };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(selfTuneDir(dataDir), 'backups', stamp, rel);
    await fsPromises.mkdir(path.dirname(backupPath), { recursive: true });
    await fsPromises.writeFile(backupPath, text, 'utf8');
    await fsPromises.writeFile(full, res.text, 'utf8');
    return { applied: true, file: rel, codemod: name, backupPath };
  }
  return { applied: false, codemod: name, reason: 'pattern_not_found' };
}

// --- D3: VERIFIER_WEAK ---
// A "real" action is one that can change app state: it must have been performed AND be an
// input/click style action. scroll/wait/screenshot/navigate never prove (or disprove) interactivity.
const REAL_ACTION_KINDS = new Set(['click', 'fill_and_submit', 'type', 'canvas_and_keys', 'theme_toggle', 'key', 'press']);

function actionKind(a) {
  return String(a?.kind || a?.type || a?.action || '').toLowerCase();
}

function criterionFailed(c) {
  return c?.status === 'failed' || c?.pass === false;
}

function criterionIsInteraction(c) {
  const hay = `${c?.type || ''} ${c?.id || ''} ${c?.name || ''}`.toLowerCase();
  return /interaction|interactive|form_interaction|interactive_start|interactive_smoke/.test(hay);
}

/**
 * Real shapes: criteria = evaluateAcceptance().criteria[] ({id,type,status:'passed'|'failed'|'unverified'}),
 * actionResults = playwright evidence.actionResults[] ({kind, performed, changed, note, skippedReason}).
 * A weak verifier = the interaction criterion failed although NO real input/click action was performed.
 * If a real action WAS performed and nothing changed, that is a genuine app failure, not a weak verifier.
 */
export function detectVerifierWeak({ criteria = [], actionResults = [] } = {}) {
  const critList = Array.isArray(criteria) ? criteria : [];
  const actions = Array.isArray(actionResults) ? actionResults : [];
  const interactionFailed = critList.some((c) => criterionIsInteraction(c) && criterionFailed(c));
  if (!interactionFailed) return { detected: false, id: 'D3_VERIFIER_WEAK' };

  const realPerformed = actions.filter((a) => a && a.performed === true && REAL_ACTION_KINDS.has(actionKind(a)));
  const unexplained = actions.filter((a) => a && a.performed === false && REAL_ACTION_KINDS.has(actionKind(a)) && !String(a.skippedReason || a.note || '').trim());
  const skipped = actions
    .filter((a) => a && a.performed === false && REAL_ACTION_KINDS.has(actionKind(a)))
    .map((a) => ({ kind: actionKind(a), reason: String(a.skippedReason || a.note || 'unknown').slice(0, 80) }));

  if (realPerformed.length === 0) {
    return {
      detected: true,
      id: 'D3_VERIFIER_WEAK',
      code: 'VERIFIER_WEAK',
      penalizeApp: false,
      reason: 'Interaction check failed although no real input/click action was performed (only scroll, no-op or skipped actions).',
      skippedActions: skipped,
      missingSkipReason: unexplained.length > 0,
      strategy: 'discovery_interaction',
      recommendedSteps: [
        'Enumerate interactive elements (tag, text, type, placeholder, visible, disabled)',
        'Open the create modal via a trigger button (add/new/create/Thêm/Tạo/Nhập)',
        'Fill fields by label/placeholder/type and submit',
        'Verify new record in DOM + API round-trip + persistence',
      ],
    };
  }
  return { detected: false, id: 'D3_VERIFIER_WEAK', realActionsPerformed: realPerformed.length };
}

// --- D4: CLAIM_GROUNDING ---
export function normalizeRoutePath(rawRoute = '') {
  const noQuery = String(rawRoute || '').split('?')[0].trim();
  return noQuery.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/+$/, '') || '/';
}

const METHOD_RE = /\b(GET|POST|PUT|DELETE|PATCH)\b/g;
const MISSING_TRIGGER_RE = /(?<![\p{L}\p{N}_])(?:thiếu|chưa có|không có|missing|lacks?|lacking|without|absent|no)(?![\p{L}\p{N}_])[^.\n]{0,70}/giu;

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
  const files = [...new Set([...s.matchAll(/(?<![\w/.-])((?:src|public|tests)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+|server\.js|package\.json)(?![\w-])/g)].map((m) => m[1]))];
  const dbClaims = [];
  if (/:memory:|in-?memory|bộ nhớ tạm|bộ nhớ trong/iu.test(s)) dbClaims.push(':memory:');
  const ports = [...new Set([...s.matchAll(/\bPORT\s*(?:=|:)?\s*(\d{2,5})\b/g)].map((m) => Number(m[1])))];
  // "missing PUT/DELETE" style claims: the HTTP methods the diagnosis says are absent
  const missingMethods = new Set();
  for (const mm of s.matchAll(MISSING_TRIGGER_RE)) {
    for (const x of mm[0].matchAll(METHOD_RE)) missingMethods.add(x[1].toUpperCase());
  }
  return { routes, files, dbClaims, ports, missingMethods: [...missingMethods] };
}

function routeIsKnown(rc, routeTable, mountPrefixes) {
  const route = rc.route;
  const entries = (routeTable || []).map((r) => ({ method: String(r.method || '').toUpperCase(), route: normalizeRoutePath(r.route) }));
  const exact = entries.some((e) => e.route === route && (!rc.method || e.method === rc.method));
  if (exact) return true;
  // Mounted routers: app.use('/api/products', router) + router.post('/')
  for (const prefix of mountPrefixes || []) {
    const pre = normalizeRoutePath(prefix);
    if (route === pre || route.startsWith(`${pre}/`)) return true;
  }
  // router-relative entries (e.g. '/:id') matched against the tail of the claimed path
  return entries.some((e) => e.route !== '/' && route.endsWith(e.route) && (!rc.method || e.method === rc.method));
}

export function groundPanelClaims({
  hint = '',
  diagnosis = '',
  routeTable = [],
  sourceFiles = [],
  stamp = null,
  errors = [],
  mountPrefixes = null,
} = {}) {
  const combined = [diagnosis, hint].filter(Boolean).join('\n');
  const claims = extractClaimsFromText(combined);
  const mounts = mountPrefixes || stamp?.mountPrefixes || [];
  const knownFiles = new Set((sourceFiles || []).map((f) => String(f)));

  const unverifiedClaims = [];
  const uncheckedClaims = [];
  let cleanedHint = String(hint || '');

  const errTexts = (errors || []).map((e) => String(e?.message || e || ''));
  const primaryErr = (errors || []).find((e) => e?.code && e.code !== 'NO_CODE_CHANGE' && e.code !== 'MONITORED_BUILDER_ERROR') || (errors || [])[0];
  const errMsg = String(primaryErr?.message || primaryErr || '');
  const httpM = errMsg.match(/\b(GET|POST|PUT|DELETE|PATCH)\s+(\/api\/[^\s:;)]+)[^]*?\b(?:HTTP\s+|returned\s+)?(\d{3})\b/i);
  const evidenceMethod = httpM ? httpM[1].toUpperCase() : null;

  const hasRouteKnowledge = (routeTable || []).length > 0 || mounts.length > 0;
  for (const rc of claims.routes) {
    const mentionedInError = errTexts.some((t) => t.includes(rc.route));
    if (mentionedInError) continue;
    if (!hasRouteKnowledge) { uncheckedClaims.push({ type: 'route', value: rc.raw }); continue; }
    if (!routeIsKnown(rc, routeTable, mounts)) {
      unverifiedClaims.push({ type: 'route', value: rc.raw });
      cleanedHint = cleanedHint.replace(rc.raw, `[UNVERIFIED: ${rc.raw}]`);
    }
  }

  // "missing PUT/DELETE" while the verified failure is a different method (or those methods exist)
  if (claims.missingMethods.length > 0) {
    const tableMethods = new Set((routeTable || []).map((r) => String(r.method || '').toUpperCase()));
    const evidenceDisagrees = Boolean(evidenceMethod) && !claims.missingMethods.includes(evidenceMethod);
    const contradictedByCode = claims.missingMethods.some((m) => tableMethods.has(m));
    if (evidenceDisagrees || contradictedByCode) {
      const value = `missing ${claims.missingMethods.join('/')}${evidenceMethod ? ` (verified failure is ${evidenceMethod})` : ''}`;
      unverifiedClaims.push({ type: 'method', value });
      cleanedHint = `[UNVERIFIED method claim: ${value}] ${cleanedHint}`.trim();
    }
  }

  for (const fc of claims.files) {
    if (knownFiles.size > 0 && !knownFiles.has(fc)) {
      unverifiedClaims.push({ type: 'file', value: fc });
      cleanedHint = cleanedHint.replace(fc, `[UNVERIFIED: ${fc}]`);
    } else if (knownFiles.size === 0) {
      uncheckedClaims.push({ type: 'file', value: fc });
    }
  }

  if (claims.dbClaims.includes(':memory:')) {
    if (stamp?.dbMode && stamp.dbMode.mode !== 'unknown') {
      if (!stamp.dbMode.hasMemorySqlite) {
        unverifiedClaims.push({ type: 'db', value: ':memory:' });
        cleanedHint = cleanedHint.replace(/:memory:/gi, '[UNVERIFIED: :memory:]');
      }
    } else {
      uncheckedClaims.push({ type: 'db', value: ':memory:' });
    }
  }

  if (stamp?.port != null) {
    for (const p of claims.ports) {
      if (p !== Number(stamp.port)) {
        unverifiedClaims.push({ type: 'port', value: String(p) });
        cleanedHint = cleanedHint.replace(new RegExp(`\\bPORT\\s*(?:=|:)?\\s*${p}\\b`, 'g'), `[UNVERIFIED: PORT ${p}]`);
      }
    }
  }

  // Guard against AI Panel advising to weaken numeric validation for synthetic rt_ test strings
  const mentionsRtMarker = /\brt_[a-z0-9]+/i.test(cleanedHint);
  const advisesWeakeningNumeric = /(?:n[ơo]i\s*l[ỏo]ng|b[oỏ]\s*ki[eể]m\s*tra|weaken|bypass|relax)\s+(?:server\s+)?(?:numeric|number|NaN|type|s[oố])\s*validation/i.test(cleanedHint)
    || /(?:cho\s*ph[eé]p|accept)\s+(?:synthetic|gi[aả]|chu[oỗ]i\s*test)\s+["'`]?rt_/i.test(cleanedHint);
  if ((mentionsRtMarker && /(?:NaN|number|numeric|score|ki[ểe]m\s*tra|validation)/i.test(cleanedHint)) || advisesWeakeningNumeric) {
    unverifiedClaims.push({ type: 'validation_guard', value: 'weakening_numeric_validation_for_rt_marker' });
    cleanedHint = 'DO NOT weaken server numeric validation to accept synthetic "rt_..." test strings. Keep strict numeric validation in src/server.js; ensure test payload or client form sends valid numeric values.';
  }

  // Deterministic task title from error class + evidence (never from the AI's own guess)
  const deterministicTaskTitle = httpM
    ? `${httpM[1].toUpperCase()} ${normalizeRoutePath(httpM[2])} ${httpM[3]}`
    : (primaryErr?.code ? `${primaryErr.code}: ${errMsg.slice(0, 60)}` : null);

  return {
    id: 'D4_CLAIM_GROUNDING',
    grounded: unverifiedClaims.length === 0,
    unverifiedClaims,
    uncheckedClaims,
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
  planApplicableCodemods,
  applyDeterministicCodemod,
  rewriteListenCall,
  ensureExpressJson,
  rewriteSqliteMemory,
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
