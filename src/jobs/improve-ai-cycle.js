import { listFiles } from '../utils/fsx.js';
/**
 * Improve AI cycle (Releases C-2, D1, D4 groundwork).
 *
 * One call to requestImprovePatch() performs a bounded conversation with the AI:
 *   1. ask for a change (edits / files / new_files) — or for more code (NEED_FILES, max 2 rounds);
 *   2. convert anchored edits into whole files (exact-once rule);
 *   3. validate paths (look-alikes / traversal) and syntax BEFORE anything is written;
 *   4. when 2 or 3 fail, send the precise problem back to the AI and ask for a corrected change
 *      (max 2 correction rounds, each prompt is different — no identical retries).
 * It never writes files. The pipeline applies the result, verifies it and may call this again
 * with `problemNote` if verification fails (verify → feedback → retry).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseNeedFiles } from '../ai/response-doctor.js';
import { isSafeRelPathSegments } from '../services/project-index.js';
import { filterPatchFiles, remapAndFilterPatchFiles } from './path-safety.js';
import { applyEdits, describeEditErrors } from './edits.js';
import { syntaxCheckFiles, describeSyntaxErrors } from './syntax-check.js';
import { mapPatchResult, formatOutcomeMessage, outcomeBrief, localeOf, OUTCOMES } from './outcomes.js';
import { classifyError } from '../ai/client.js';
import { readWorkLock, formatWorkLockForPrompt, lockCompletedDeliverables, auditPatchAgainstLock } from './completed-work-lock.js';
import { detectPatchConflicts, validateBatchJsFiles } from '../agent/ast-edit-guard.js';

const FATAL_AI_CODES = new Set(['AI_RATE_LIMIT', 'AI_AUTH', 'AI_QUOTA', 'AI_NO_KEY', 'AI_MODEL_UNAVAILABLE', 'AI_LOCKED_MODEL_EXHAUSTED', 'AI_LOCKED_MODEL_FAILED']);

const asArray = (v) => (Array.isArray(v) ? v : []);

function toNeedSpec(x) {
  if (typeof x === 'string') return x.trim();
  if (x && typeof x === 'object') {
    const p = String(x.path || x.file || '').trim();
    if (!p) return '';
    return x.lines ? `${p}:${String(x.lines).trim()}` : p;
  }
  return '';
}

function collectNeedPaths(r, json = {}) {
  const fromMeta = asArray(r?.needFiles).map(toNeedSpec);
  const fromJson = [
    ...asArray(json?.need_files),
    ...asArray(json?.needFiles),
    ...asArray(json?.files_needed),
    ...asArray(json?.filesNeeded),
  ].map(toNeedSpec);
  const fromText = parseNeedFiles(r?.text || '');
  const out = [];
  for (const x of [...fromMeta, ...fromJson, ...fromText]) {
    const t = String(x || '').trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Inventory + task only — strip heavy --- path --- bodies for the file-pick phase. */
export function inventoryOnlyContext(contextText = '') {
  const s = String(contextText || '');
  const lines = s.split('\n');
  const out = [];
  let skippingBody = false;
  for (const line of lines) {
    if (/^---\s+\S+/.test(line) && !/FILE INVENTORY|LIVE FILE|AUTHORITATIVE|CONTEXT POLICY|ADDITIONAL FILES/i.test(line)) {
      skippingBody = true;
      continue;
    }
    if (skippingBody) {
      if (/^---\s+/.test(line) || /^AUTHORITATIVE|^CONTEXT POLICY|^--- FILE INVENTORY|^--- LIVE FILE|^ADDITIONAL FILES/i.test(line)) {
        skippingBody = false;
        if (/^---\s+\S+/.test(line) && !/FILE INVENTORY|LIVE FILE|ADDITIONAL FILES/i.test(line)) {
          skippingBody = true;
          continue;
        }
      } else {
        continue;
      }
    }
    out.push(line);
  }
  const text = out.join('\n').trim();
  return text || s.slice(0, 8000);
}

function filePickPrompt({ project, feedback, inventoryText, language }) {
  const loc = localeOf(language);
  const task = String(feedback || '').slice(0, 4000);
  return `${loc === 'vi' ? 'Ngôn ngữ: chỉ JSON.' : 'Language: JSON only.'}

PROTOCOL STEP 1/2 — SELECT FILES (do not edit yet)

User task:
${task}

Project: ${project?.name || project?.slug || 'app'}

${inventoryText}

Return ONLY JSON:
{"need_files":["path/from/inventory.js","other.js"],"reason":"short why these files"}

Rules:
- Paths must appear in FILE INVENTORY / LIVE FILE INVENTORY.
- Pick the minimum files required for the task (1–8).
- Do NOT return files/edits/new_files content in this step.
- If only a brand-new file is needed, return need_files:[] and say so in reason.
- Prefer the exact file that owns the failing route/fetch (e.g. src/server.js for /api/* JSON errors, public/app.js only for the fetch URL). Do not pull entire UI stacks for an API parse error.`;
}

function workPromptPreamble(providedPaths) {
  return `
PROTOCOL STEP 2/2 — PERFORM THE TASK
You have been given the contents of: ${(providedPaths || []).join(', ') || '(none)'}.
Use ONLY these bodies plus the inventory. If still missing a path, return need_files again (no edits).
Otherwise return the patch (files / edits / new_files).

SURGICAL FIX + PLAN ADHERENCE + COMPLETED-WORK LOCK:
- Change the fewest lines that fix the reported error. Do not redesign UI or rewrite whole files.
- Follow the active Plan step goals and locked completed steps; reuse verified sandbox files as the base.
- NEVER remove gallery images, seed photo data, imageUrl values, or public/images assets that already render in preview.
- For "Unexpected token '<', \"<!DOCTYPE\"" / non-JSON API: fix route registration order or fetch path so /api/* returns JSON. Keep seeds and gallery markup.
- If the Plan is wrong, adjust only the failing step — do not wipe prior achievements.
- Do not expand scope beyond the failing symptom unless the user asked for a broader change.
- Do not ask the user for confirmation when evidence already shows a clear one-line/route fix.
`;
}



export async function loadNeedFileSnippets(sourceDir, specs, { maxFiles = 6, maxChars = 16000, perFile = 8000 } = {}) {
  const out = [];
  let used = 0;
  for (const spec of (specs || []).slice(0, maxFiles)) {
    const raw = String(spec);
    const m = /^(.*?)(?::(\d+)-(\d+))?$/.exec(raw.trim());
    const rel = (m?.[1] || raw).replace(/\\/g, '/').replace(/^\.?\/+/, '');
    if (!isSafeRelPathSegments(rel)) continue;
    let text = '';
    try {
      text = await fs.readFile(path.join(sourceDir, rel), 'utf8');
    } catch {
      out.push({ path: rel, error: 'not found' });
      continue;
    }
    let body = text;
    let note = '';
    if (m?.[2]) {
      const a = Math.max(1, Number(m[2]));
      const b = Math.max(a, Number(m[3]));
      body = text.split('\n').slice(a - 1, b).join('\n');
      note = ` (lines ${a}-${b} of ${text.split('\n').length})`;
    }
    if (body.length > perFile) { body = body.slice(0, perFile); note += ' (cut at limit - ask again with a narrower line range for the rest)'; }
    if (used + body.length > maxChars) break;
    used += body.length;
    out.push({ path: rel, content: body, note });
  }
  return out;
}

function validPatchShape(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (Array.isArray(v.files) || Array.isArray(v.edits) || Array.isArray(v.new_files) || Array.isArray(v.need_files) || Array.isArray(v.needFiles)) return true;
  // Accept single-file objects and common aliases (normalizeShape should have fixed these; keep a safety net).
  if (typeof v.path === 'string' && (typeof v.content === 'string' || typeof v.code === 'string')) return true;
  if (Array.isArray(v.changes) || Array.isArray(v.patches) || Array.isArray(v.modifications)) return true;
  return false;
}

/** Turn an AI answer into whole files: apply edits, add new_files, keep explicit files. */
async function materialize({ sourceDir, json }) {
  const problems = [];
  const byPath = new Map();
  for (const f of asArray(json.files)) if (f && f.path && typeof f.content === 'string') byPath.set(String(f.path).replace(/\\/g, '/'), { path: String(f.path).replace(/\\/g, '/'), content: f.content });
  let declaredNew = [];
  for (const f of asArray(json.new_files)) {
    if (f && f.path && typeof f.content === 'string') {
      const rel = String(f.path).replace(/\\/g, '/').replace(/^\.?\/+/, '');
      byPath.set(rel, { path: rel, content: f.content });
      declaredNew.push(rel);
    }
  }
  if (asArray(json.edits).length) {
    const conflicts = detectPatchConflicts(json.edits);
    if (conflicts.length) {
      problems.push({
        kind: 'edits',
        text: `Conflicting edits in batch (nothing was changed):\n${conflicts.map((c) => `- ${c.detail}`).join('\n')}`,
      });
    } else {
      const applied = await applyEdits({ sourceDir, edits: json.edits });
      if (!applied.ok) problems.push({ kind: 'edits', text: `Some edits could not be applied (nothing was changed):\n${describeEditErrors(applied.errors)}` });
      else for (const f of applied.files) byPath.set(f.path, f);
    }
  }
  const files = [...byPath.values()];
  if (!problems.length && files.length) {
    const astCheck = await validateBatchJsFiles({
      sourceDir,
      files,
      checkMissingRelativeImports: false,
    });
    if (!astCheck.ok) {
      problems.push({
        kind: 'syntax',
        text: `AST/symbol validation errors in proposed files (nothing was written):\n${astCheck.errors.slice(0, 6).map((e) => `- ${e.path}: [${e.code}] ${e.error}${e.hint ? ` | Hint: ${e.hint}` : ''}`).join('\n')}`,
      });
    }
  }
  return { files, declaredNew, problems };
}

/**
 * @returns {Promise<{ ok: boolean, outcome: string, message: string, json: object, files: object[], created: string[],
 *   rejected: string[], rounds: number, brief?: object, error?: Error }>}
 */
export async function requestImprovePatch({
  ai,
  SYSTEM,
  patchPrompt,
  project,
  feedback,
  contextText,
  sourceDir,
  images = [],
  emit = () => {},
  language = 'English',
  maxNeedRounds = 2,
  maxFixRounds = Number(process.env.IMPROVE_MAX_FIX_ROUNDS ?? 2),
  problemNote = '',
  acceptanceSummary = '',
  attemptHistory = [],
  evidencePack = null,
  task = 'DEBUGGING',
  signal = null,
} = {}) {
  const loc = localeOf(language);
  let extra = contextText || '';
  const hasInlineFile = (haystack, relPath) => {
    const escaped = String(relPath || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^---\\s+(?:CURRENT FILE\\s+)?${escaped}(?:\\s+\\([^)]*\\))?\\s*---\\s*$`, 'm').test(haystack);
  };
  const stripInlineFile = (haystack, relPath) => {
    const escaped = String(relPath || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return String(haystack || '').replace(new RegExp(`\\n?---\\s+(?:CURRENT FILE\\s+)?${escaped}(?:\\s+\\([^)]*\\))?\\s*---\\n[\\s\\S]*?(?=\\n---\\s+\\S|\\n(?:ADDITIONAL FILES|PANEL EVIDENCE|ACCEPTANCE CRITERIA|PREVIOUS REPAIR|RECENT ACTIVITY|SECURITY FINDINGS|ATTACHMENTS)|$)`, 'g'), '');
  };
  const abortError = () => {
    const e = new Error('Cancelled');
    e.name = 'AbortError';
    e.code = 'ABORT_ERR';
    return e;
  };
  const epAllowedRead = new Set();
  const epOutsideReads = [];
  if (evidencePack && typeof evidencePack === 'object') {
    const epTargets = Array.isArray(evidencePack.targets) ? evidencePack.targets : [];
    const epRefs = Array.isArray(evidencePack.evidenceRefs) ? evidencePack.evidenceRefs : [];
    const epRelated = Array.isArray(evidencePack.relatedFiles) ? evidencePack.relatedFiles : [];
    const epMayRead = Array.isArray(evidencePack.mayRead) ? evidencePack.mayRead : [];
    for (const t of epTargets) if (t?.path) epAllowedRead.add(String(t.path).replace(/\\/g, '/').replace(/^\/+/, ''));
    for (const r of epRelated) if (r) epAllowedRead.add(String(r).replace(/\\/g, '/').replace(/^\/+/, ''));
    for (const m of epMayRead) if (m) epAllowedRead.add(String(m).replace(/\\/g, '/').replace(/^\/+/, ''));

    const epTargetDetails = epTargets.slice(0, 8).map((t) => {
      const bits = [`${t.path}${t.lines ? `:${t.lines}` : ''}`];
      if (t.changeType) bits.push(`type=${t.changeType}`);
      if (t.anchor) bits.push(`anchor="${t.anchor}"`);
      if (t.contentHash) bits.push(`hash=${t.contentHash}`);
      if (t.why) bits.push(`why="${String(t.why).slice(0, 120)}"`);
      if (t.howToEdit) bits.push(`how="${String(t.howToEdit).slice(0, 140)}"`);
      return `- ${bits.join(' | ')}`;
    }).join('\n');

    const epSummary = [
      evidencePack.rootCauseHypothesis ? `Root-cause hypothesis: ${String(evidencePack.rootCauseHypothesis).slice(0, 700)}` : '',
      evidencePack.driftNote ? `Drift check: ${String(evidencePack.driftNote).slice(0, 260)}` : '',
      epTargetDetails ? `Verified targets:\n${epTargetDetails}` : '',
      epRelated.length ? `Related files: ${epRelated.slice(0, 10).join(', ')}` : '',
      epMayRead.length ? `mayRead allowlist (do NOT scan whole project outside targets + mayRead; if contentHash mismatches, report hash mismatch and refresh evidence): ${epMayRead.slice(0, 16).join(', ')}` : '',
      epRefs.length ? `Evidence refs: ${epRefs.slice(0, 10).join(', ')}` : '',
      Array.isArray(evidencePack.acceptanceProbes) && evidencePack.acceptanceProbes.length
        ? `Required probes: ${evidencePack.acceptanceProbes.join(', ')}`
        : '',
    ].filter(Boolean).join('\n');
    if (epSummary) {
      extra += `\n\nPANEL EVIDENCE PACK v2 (pre-verified by Panel Coordinator):\n${epSummary}\n`;
    }
    if (sourceDir && epTargets.length) {
      const targetSpecs = epTargets
        .map((t) => (t?.path ? (t.lines && /^\d+-\d+$/.test(String(t.lines)) ? `${t.path}:${t.lines}` : t.path) : ''))
        .filter(Boolean);
      if (targetSpecs.length) {
        const preloaded = await loadNeedFileSnippets(sourceDir, targetSpecs).catch(() => []);
        const validPreloaded = preloaded.filter((s) => s.content && !hasInlineFile(extra, s.path));
        if (validPreloaded.length) {
          extra += `\n\nADDITIONAL FILES (preloaded from Panel Evidence Pack — use exact line blocks from below):\n${validPreloaded.map((s) => `--- ${s.path}${s.note || ''} ---\n${s.content}`).join('\n\n')}\n`;
        }
      }
    }
  }
  if (acceptanceSummary) {
    extra += `\n\nACCEPTANCE CRITERIA TO SATISFY:\n${String(acceptanceSummary).slice(0, 1500)}\n`;
  }
  // Completed-work lock: keep gallery/UI/seeds that already passed prior plan steps.
  try {
    const root = sourceDir ? path.join(sourceDir, '..') : null;
    const lockRoot = root || project?.root || project?.dir || null;
    if (lockRoot) {
      const lock = await readWorkLock(lockRoot);
      const lockBlock = formatWorkLockForPrompt(lock);
      if (lockBlock) extra += `\n\n${lockBlock}\n`;
    }
  } catch { /* non-fatal */ }
  if (Array.isArray(attemptHistory) && attemptHistory.length) {
    extra += `\nPREVIOUS REPAIR ATTEMPTS (do NOT repeat identical failing fixes):\n${attemptHistory.slice(-4).map((a, idx) => `#${idx + 1}: files=[${(a.files || []).join(', ')}], root_cause=${a.rootCause || ''}, failure=${String(a.failure || '').slice(0, 260)}`).join('\n')}\n`;
  }
  let note = problemNote ? `\nPREVIOUS ATTEMPT PROBLEM (fix exactly this, do not repeat the same change):\n${String(problemNote).slice(0, 4000)}\n` : '';
  let needRounds = 0;
  let fixRounds = 0;
  let rounds = 0;
  let last = null;

  const trackNeedReads = (reqPaths = []) => {
    if (!epAllowedRead.size) return;
    for (const raw of reqPaths) {
      const p = String(raw || '').split(':')[0].replace(/\\/g, '/').replace(/^\.?\/+/, '');
      if (p && !epAllowedRead.has(p) && !epOutsideReads.includes(p)) {
        epOutsideReads.push(p);
      }
    }
  };

  // --- PROTOCOL: inventory (names) → AI picks files → Builder loads bodies → AI patches ----------
  let providedPaths = [];
  const loadedSnippetPaths = new Set();
  const MAX_EXTRA_SNIPPET_CHARS = 12000;
  const SNIPPET_PER_FILE_CHARS = 4500;
  let extraSnippetChars = 0;
  const normalizeNeedKey = (spec = '') => String(spec || '').split(':')[0].replace(/\\/g, '/').replace(/^\.?\/+/, '').trim().toLowerCase();
  const appendDedupedSnippets = async (specs) => {
    const freshSpecs = [];
    for (const s of (specs || [])) {
      const key = normalizeNeedKey(s);
      if (!key) continue;
      if (loadedSnippetPaths.has(key)) continue;
      if (hasInlineFile(extra, key)) {
        loadedSnippetPaths.add(key);
        continue;
      }
      freshSpecs.push(s);
    }
    if (!freshSpecs.length) return [];
    const remaining = Math.max(0, MAX_EXTRA_SNIPPET_CHARS - extraSnippetChars);
    if (remaining < 400) return [];
    const snippets = await loadNeedFileSnippets(sourceDir, freshSpecs, {
      maxFiles: 4,
      maxChars: remaining,
      perFile: Math.min(SNIPPET_PER_FILE_CHARS, remaining),
    });
    const kept = [];
    for (const s of snippets) {
      if (s.content) {
        const key = normalizeNeedKey(s.path);
        if (loadedSnippetPaths.has(key)) continue;
        loadedSnippetPaths.add(key);
        extraSnippetChars += s.content.length;
        if (!providedPaths.includes(s.path)) providedPaths.push(s.path);
      }
      kept.push(s);
    }
    if (kept.length) {
      extra += `\n\nADDITIONAL FILES (requested by you):\n${kept.map((s) => (s.error ? `--- ${s.path}: ${s.error}` : `--- ${s.path}${s.note || ''} ---\n${s.content}`)).join('\n\n')}\n`;
    }
    return kept;
  };
  if (sourceDir && !/LIVE FILE INVENTORY/.test(extra)) {
    try {
      const live = await listFiles(sourceDir).catch(() => []);
      const inv = live.map((f) => String(f).replace(/\\/g, '/')).filter((f) => !/(^|\/)(node_modules|\.git)(\/|$)/.test(f));
      extra += `\n\n--- LIVE FILE INVENTORY (${inv.length} paths, names only) ---\n`
        + 'STEP 1: return need_files for paths you must read. STEP 2 (after Builder provides them): return the patch.\n'
        + inv.slice(0, 220).join('\n') + '\n';
    } catch { /* ignore */ }
  }

  // Step 1 — force file selection first (task + inventory only), unless caller already attached bodies.
  const alreadyHasBodies = /ADDITIONAL FILES \((?:requested|preloaded)/.test(extra) || /--- [a-zA-Z0-9_./-]+ ---\n[\s\S]{80,}/.test(contextText || '');
  let preloadedAnswer = null;
  if (sourceDir && !alreadyHasBodies && !problemNote) {
    emit('context', 'running', loc === 'vi'
      ? 'Bước 1/2: AI chọn tệp cần đọc…'
      : 'Step 1/2: AI selecting files to read…');
    try {
      const invCtx = inventoryOnlyContext(extra);
      if (signal?.aborted) throw abortError();
      const pick = await ai.completeJson({
        task: 'DEBUGGING',
        system: SYSTEM,
        prompt: filePickPrompt({ project, feedback, inventoryText: invCtx, language }),
        projectId: project.id,
        signal,
        validateJson: (v) => validPatchShape(v) || Boolean(v && (Array.isArray(v.need_files) || Array.isArray(v.needFiles) || Array.isArray(v.files_needed))),
        allowNeedFiles: true,
      });
      last = pick;
      const pickJson = pick.json && typeof pick.json === 'object' ? pick.json : {};
      let needs = collectNeedPaths(pick, pickJson);
      if (!needs.length && Array.isArray(pickJson.need_files)) needs = pickJson.need_files.map(String);
      if (needs.length) {
        needRounds += 1;
        trackNeedReads(needs);
        emit('context', 'running', loc === 'vi'
          ? `Đang cung cấp tệp AI yêu cầu: ${needs.slice(0, 6).join(', ')}`
          : `Providing files AI requested: ${needs.slice(0, 6).join(', ')}`);
        await appendDedupedSnippets(needs);
        note = workPromptPreamble(providedPaths);
      } else if (validPatchShape(pickJson) || (!pick?.json && /"files"|"new_files"|"edits"|```/.test(String(pick?.text || '')))) {
        preloadedAnswer = pick;
      } else {
        note += '\nNo need_files returned in step 1. Proceed only if the inventory + task is enough; otherwise return need_files.\n';
      }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      const code = err?.code || classifyError(err);
      if (FATAL_AI_CODES.has(code)) throw err;
      // Non-fatal: fall through to normal loop (AI may still emit need_files).
      note += `\nFile-pick step skipped (${String(err.message || err).slice(0, 120)}). You may return need_files first.\n`;
    }
  }

  for (;;) {
    if (signal?.aborted) throw abortError();
    rounds += 1;
    if (rounds === 1 && !preloadedAnswer) {
      emit('repair', 'running', loc === 'vi'
        ? 'Bước 2/2: AI thực hiện nhiệm vụ trên các tệp đã cung cấp…'
        : 'Step 2/2: AI performing the task on provided files…');
    }
    const r = (rounds === 1 && preloadedAnswer)
      ? (() => { const ans = preloadedAnswer; preloadedAnswer = null; return ans; })()
      : await ai.completeJson({
          task,
          system: SYSTEM,
          prompt: patchPrompt(project, '', extra + note, feedback),
          projectId: project.id,
          images,
          signal,
          validateJson: validPatchShape,
          allowNeedFiles: true,
        });
    last = r;
    const json = r.json && typeof r.json === 'object' ? r.json : {};

    // Prefer NEED_FILES over any concurrent patch — protocol: files first, then change.
    const needs = collectNeedPaths(r, json);
    const hasChange = asArray(json.files).length || asArray(json.edits).length || asArray(json.new_files).length;
    if (needs.length) {
      if (needRounds >= maxNeedRounds) {
        note = `${workPromptPreamble(providedPaths)}\nYou already received requested files. Answer NOW with a change (or files:[] if impossible).\n`;
        if (hasChange) {
          /* fall through to apply change */
        } else {
          needRounds += 1;
          if (needRounds > maxNeedRounds + 1) break;
          continue;
        }
      } else {
        const addedSnippets = await appendDedupedSnippets(needs);
        needRounds += 1;
        trackNeedReads(needs);
        if (!addedSnippets.length) {
          // All requested files were already sent (or budget cap reached) — force a concrete patch instead of repeating context.
          note = `${workPromptPreamble(providedPaths)}\nAll requested files are already included above (or snippet budget is full). Do NOT request need_files again; return the concrete patch now.\n`;
          if (hasChange) {
            /* fall through to apply change */
          } else if (needRounds > maxNeedRounds) {
            break;
          } else {
            continue;
          }
        } else {
          emit('context', 'running', loc === 'vi'
            ? `Đang cung cấp thêm tệp: ${addedSnippets.map((s) => s.path).slice(0, 6).join(', ')}`
            : `Providing more files: ${addedSnippets.map((s) => s.path).slice(0, 6).join(', ')}`);
          note = workPromptPreamble(providedPaths) + (hasChange ? '\nIgnore your previous patch until you have used the new files.\n' : '') + (epOutsideReads.length ? `\nWARNING: Stay within Evidence Pack targets + mayRead whenever possible (outside reads requested: ${epOutsideReads.join(', ')}).\n` : '');
          continue; // do not apply patch in the same turn as a new need_files request
        }
      }
    }

    // Uncertain AI payload: salvage only when the response was NOT already parsed as valid structured patch JSON
    const parsedStructuredPatch = Boolean(r.json && typeof r.json === 'object' && validPatchShape(r.json));
    if (!hasChange && !parsedStructuredPatch && r.text && /"files"|"new_files"|"edits"|```/.test(String(r.text)) && fixRounds < maxFixRounds) {
      try {
        emit('repair', 'running', loc === 'vi' ? 'Đang nhờ AI đọc lại kết quả chưa rõ…' : 'Asking AI to re-read an unclear result…');
        if (signal?.aborted) throw abortError();
        const salvage = await ai.completeJson({
          task: 'DEBUGGING',
          system: SYSTEM,
          prompt: `Convert the following model output into ONE JSON object with optional keys files, new_files, edits, need_files, explanation, risk.
Use only real relative paths. files[].path + files[].content for full files.
RAW:\n${String(r.text).length > 6000 ? `${String(r.text).slice(0, 4200)}\n...[truncated ${String(r.text).length - 6000} chars]...\n${String(r.text).slice(-1800)}` : String(r.text)}`,
          projectId: project.id,
          signal,
          validateJson: validPatchShape,
        });
        if (salvage?.json && (asArray(salvage.json.files).length || asArray(salvage.json.edits).length || asArray(salvage.json.new_files).length)) {
          fixRounds += 1;
          last = salvage;
          note = '';
          // Restart loop body with salvaged json by stitching into next iteration
          Object.assign(json, salvage.json);
          // fall through: update hasChange via continue after replacing last response
          extra += '\n(Salvaged a non-JSON model answer into structured files.)\n';
          // Process salvaged result immediately by simulating hasChange
          const sj = salvage.json;
          const mat0 = await materialize({ sourceDir, json: sj });
          if (mat0.files.length) {
            const gate0 = await remapAndFilterPatchFiles({ sourceDir, files: mat0.files, allowedNew: mat0.declaredNew || [], allowImplicitNew: true, maxNew: 8 });
            if (gate0.files.length) {
              return { ok: true, outcome: OUTCOMES.DONE, json: { ...sj, files: gate0.files, risk: String(sj.risk || 'low').toLowerCase() }, files: gate0.files, created: gate0.created || [], rejected: gate0.rejected || [], rounds, risk: String(sj.risk || 'low').toLowerCase(), provider: salvage?.provider || r?.provider || null, model: salvage?.model || r?.model || null };
            }
          }
        }
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        if (FATAL_AI_CODES.has(err?.code || classifyError(err))) throw err;
        /* keep original */
      }
    }

    // --- nothing to change ---------------------------------------------------------------------------
    if (!hasChange) {
      const mapped = mapPatchResult({ filesChanged: 0 });
      const brief = outcomeBrief(mapped, language, { detail: json.explanation ? String(json.explanation).slice(0, 400) : '' });
      return { ok: false, outcome: mapped.outcome, message: brief.message, brief, json, files: [], created: [], rejected: [], rounds, provider: r?.provider || null, model: r?.model || null };
    }

    // --- D1: materialize edits / new files, then gate paths + syntax ---------------------------------
    const mat = await materialize({ sourceDir, json });
    let problems = [...mat.problems];
    let files = mat.files;
    let created = [];
    let rejected = [];
    if (!problems.length && files.length) {
      const safe = await remapAndFilterPatchFiles({ sourceDir, files, allowedNew: mat.declaredNew || [], allowImplicitNew: true, maxNew: 8 });
      rejected = safe.rejected;
      created = safe.created;
      if (safe.rejected.length || !safe.files.length) problems.push({ kind: 'paths', text: safe.suggestion || 'No usable file paths in your answer.' });
      else {
        // drop files whose content is byte-identical to what is already there (a "change" that changes nothing)
        const real = [];
        for (const f of safe.files) {
          const cur = await fs.readFile(path.join(sourceDir, f.path), 'utf8').catch(() => null);
          if (cur === null || cur !== f.content) real.push(f);
        }
        if (!real.length) {
          const mapped = mapPatchResult({ filesChanged: 0 });
          const brief = outcomeBrief(mapped, language, { detail: loc === 'vi' ? 'AI trả về nội dung giống hệt tệp hiện có.' : 'The AI returned content identical to the current files.' });
          return { ok: false, outcome: mapped.outcome, message: brief.message, brief, json, files: [], created: [], rejected: [], rounds, provider: r?.provider || null, model: r?.model || null };
        }
        files = real;
        const syn = await syntaxCheckFiles(files, { sourceDir });
        if (!syn.ok) problems.push({ kind: 'syntax', text: `Syntax errors in your proposed files (nothing was written):\n${describeSyntaxErrors(syn.errors)}` });
      }
    }
    if (problems.length && fixRounds < maxFixRounds) {
      fixRounds += 1;
      emit('repair', 'running', loc === 'vi' ? `Đang yêu cầu AI sửa lại đề xuất (${fixRounds}/${maxFixRounds})…` : `Asking the AI to correct its proposal (${fixRounds}/${maxFixRounds})…`);
      let fileBodies = '';
      try {
        const paths = new Set();
        for (const e of asArray(json.edits)) {
          const rel = String(e?.path || '').replace(/\\/g, '/').replace(/^\.?\/+/, '');
          if (rel) paths.add(rel);
        }
        for (const rel of [...paths].slice(0, 3)) {
          try {
            const body = await fs.readFile(path.join(sourceDir, rel), 'utf8');
            extra = stripInlineFile(extra, rel);
            fileBodies += `\n--- CURRENT FILE ${rel} (copy search text EXACTLY from here; make search unique with 3+ surrounding lines) ---\n${body.slice(0, 10000)}\n`;
          } catch { /* missing */ }
        }
      } catch { /* ignore */ }
      note = `\nPROBLEM WITH YOUR PREVIOUS ANSWER (correct it; do not repeat it):\n${problems.map((p) => p.text).join('\n')}\n`
        + 'Rules for the next answer:\n'
        + '- Prefer edits with UNIQUE multi-line search blocks (include 2–4 surrounding lines).\n'
        + '- If search keeps matching multiple places, return full files[].content instead of edits.\n'
        + '- Return exactly one JSON object: files and/or edits and/or new_files.\n'
        + fileBodies;
      continue;
    }
    if (problems.length) {
      const detail = problems.map((p) => p.text).join('\n').slice(0, 800);
      const kinds = new Set(problems.map((p) => p.kind));
      const mapped = {
        outcome: OUTCOMES.NEEDS_ACTION,
        reasonEn: kinds.has('syntax') ? 'The AI proposed code with syntax errors, so nothing was changed.'
          : kinds.has('paths') ? 'The AI named files that do not exist in this project, so nothing was changed.'
            : 'The AI\'s edits did not match the current files, so nothing was changed.',
        reasonVi: kinds.has('syntax') ? 'AI đề xuất mã bị lỗi cú pháp nên chưa thay đổi gì.'
          : kinds.has('paths') ? 'AI nêu tên tệp không tồn tại trong dự án nên chưa thay đổi gì.'
            : 'Các chỉnh sửa AI đề xuất không khớp với tệp hiện tại nên chưa thay đổi gì.',
        nextEn: 'Try again, or describe the change in smaller steps.',
        nextVi: 'Thử lại, hoặc mô tả thay đổi theo từng bước nhỏ hơn.',
      };
      const brief = outcomeBrief(mapped, language, { detail });
      return { ok: false, outcome: OUTCOMES.NEEDS_ACTION, message: brief.message, brief, json, files: [], created: [], rejected, rounds, problems, outsidePackReads: epOutsideReads, provider: r?.provider || null, model: r?.model || null };
    }
    const risk = String(json.risk || 'low').toLowerCase();
    return { ok: true, outcome: OUTCOMES.DONE, json: { ...json, files, risk }, files, created, rejected, rounds, risk, outsidePackReads: epOutsideReads, provider: r?.provider || null, model: r?.model || null };
  }

  const mapped = mapPatchResult({ filesChanged: 0 });
  const brief = outcomeBrief(mapped, language);
  return { ok: false, outcome: mapped.outcome, message: brief.message, brief, json: last?.json || {}, files: [], created: [], rejected: [], rounds, outsidePackReads: epOutsideReads, provider: last?.provider || null, model: last?.model || null };
}

export { mapPatchResult, formatOutcomeMessage, OUTCOMES };
