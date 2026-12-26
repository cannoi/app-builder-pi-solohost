/**
 * Hybrid v1.43.0 — JSON Pipeline Core (L0 / L1 execution path).
 *
 * Reuses existing v1.42.9 primitives:
 *   - applyEdits() from ./apply-edit.js (safe search/replace blocks)
 *   - writeGeneratedFiles() from ../projects/generator.js
 *   - recordAttempt() / fingerprint() / isDuplicateFailure() from ./attempt-ledger.js
 *
 * Inspired by v1.39.6 pipeline protocol:
 *   { files: [{ path, content }], edits: [{ path, search, replace }], need_files: string[], root_cause, explanation }
 *   - Handles `need_files` requests (up to 4 safe relative files/round, up to 2 rounds).
 *   - Retries once on schema error with concrete feedback before returning failure.
 *   - Works smoothly on free / flaky / non-tool-calling models.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyEdits } from './apply-edit.js';
import { writeGeneratedFiles } from '../projects/generator.js';
import { fingerprint, loadLedger, recordAttempt, isDuplicateFailure } from './attempt-ledger.js';

export const DEFAULT_MAX_NEED_FILES = 4;
export const DEFAULT_MAX_NEED_ROUNDS = 2;
const MAX_PRELOAD_FILE_CHARS = 12_000;

export function isSafeRelPath(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!rel || rel.length > 260) return '';
  if (rel.includes('..') || path.isAbsolute(rel) || rel.includes('\0')) return '';
  if (/^(?:\.env$|.*\/(?:\.env$|id_rsa)|node_modules\/|\.git\/)/i.test(rel)) return '';
  return rel;
}

export function validateJsonPipelinePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Response must be a JSON object with files[], edits[], or need_files[].'] };
  }
  const hasFiles = Array.isArray(raw.files);
  const hasEdits = Array.isArray(raw.edits);
  const hasNeed = Array.isArray(raw.need_files);
  if (!hasFiles && !hasEdits && !hasNeed) {
    return { ok: false, errors: ['Missing required field: provide at least one of files[], edits[], or need_files[].'] };
  }
  const errors = [];
  if (hasFiles) {
    raw.files.forEach((f, i) => {
      if (!f || typeof f !== 'object' || !isSafeRelPath(f.path) || typeof f.content !== 'string') {
        errors.push(`files[${i}] must have a safe relative "path" and string "content".`);
      }
    });
  }
  if (hasEdits) {
    raw.edits.forEach((e, i) => {
      if (!e || typeof e !== 'object' || !isSafeRelPath(e.path)) {
        errors.push(`edits[${i}] must have a safe relative "path".`);
      } else if (typeof e.content !== 'string' && !(typeof e.search === 'string' && typeof e.replace === 'string')) {
        errors.push(`edits[${i}] must provide either {search, replace} or {content}.`);
      }
    });
  }
  if (hasNeed) {
    const bad = raw.need_files.filter((p) => typeof p !== 'string' || !isSafeRelPath(p));
    if (bad.length) errors.push(`need_files contains unsafe or non-string paths: ${bad.slice(0, 3).join(', ')}`);
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    files: hasFiles ? raw.files : [],
    edits: hasEdits ? raw.edits : [],
    needFiles: hasNeed ? raw.need_files.map(isSafeRelPath).filter(Boolean).slice(0, DEFAULT_MAX_NEED_FILES) : [],
    rootCause: String(raw.root_cause || '').trim(),
    explanation: String(raw.explanation || '').trim(),
  };
}

async function readRequestedFiles(sourceDir, relPaths = []) {
  const root = path.resolve(sourceDir);
  const blocks = [];
  const loaded = [];
  for (const raw of relPaths.slice(0, DEFAULT_MAX_NEED_FILES)) {
    const rel = isSafeRelPath(raw);
    if (!rel) continue;
    const abs = path.join(root, rel);
    if (!abs.startsWith(root + path.sep)) continue;
    try {
      const content = await fs.readFile(abs, 'utf8');
      blocks.push(`--- ${rel} ---\n${content.slice(0, MAX_PRELOAD_FILE_CHARS)}`);
      loaded.push(rel);
    } catch {
      blocks.push(`--- ${rel} ---\n[FILE_NOT_FOUND]`);
    }
  }
  return { text: blocks.join('\n\n'), loaded };
}

export async function runJsonPipelineStep({
  ai,
  sourceDir,
  project = null,
  projects = null,
  task = 'CODE_GENERATION',
  system = '',
  prompt = '',
  maxNeedRounds = DEFAULT_MAX_NEED_ROUNDS,
  maxNeedFiles = DEFAULT_MAX_NEED_FILES,
  schemaRetries = 1,
  emit = null,
  signal = null,
  tier = 'L0',
  evidence = '',
  mode = 'create',
} = {}) {
  if (!ai || typeof ai.completeJson !== 'function') {
    return {
      ok: false,
      protocol: 'json-pipeline',
      tier,
      files: [],
      writes: 0,
      editsApplied: 0,
      skipped: [],
      aiCalls: 0,
      toolCalls: 0,
      reasonCode: 'NO_JSON_AI',
      error: 'AI adapter does not support completeJson.',
    };
  }

  let currentPrompt = evidence
    ? `${prompt}\n\nEVIDENCE FROM PREVIOUS ATTEMPT (fix specifically without repeating the same mistake):\n${String(evidence).slice(0, 3500)}`
    : String(prompt || '');

  let aiCalls = 0;
  let needRound = 0;
  let schemaAttempts = 0;
  let provider = null;
  let model = null;
  const loadedNeedFiles = new Set();

  while (true) {
    if (signal?.aborted) {
      return {
        ok: false,
        protocol: 'json-pipeline',
        tier,
        files: [],
        writes: 0,
        editsApplied: 0,
        skipped: [],
        aiCalls,
        toolCalls: 0,
        reasonCode: 'ABORTED',
        error: 'Operation cancelled.',
      };
    }

    aiCalls += 1;
    let res;
    try {
      res = await ai.completeJson({
        task,
        system,
        prompt: currentPrompt,
        projectId: project?.id,
        signal,
      });
    } catch (err) {
      const msg = String(err?.message || err);
      const fp = fingerprint({ prompt: currentPrompt.slice(0, 800), failure: msg });
      if (projects && project) {
        await recordAttempt(projects, project, {
          taskId: `${mode}-${tier}`,
          provider: err?.provider || provider || '',
          model: err?.model || model || '',
          prompt: currentPrompt.slice(0, 800),
          result: 'failed',
          failureFingerprint: fp,
        }).catch(() => {});
      }
      return {
        ok: false,
        protocol: 'json-pipeline',
        tier,
        files: [],
        writes: 0,
        editsApplied: 0,
        skipped: [],
        aiCalls,
        toolCalls: 0,
        reasonCode: String(err?.code || 'JSON_CALL_FAILED'),
        failureFingerprint: fp,
        provider: err?.provider || provider,
        model: err?.model || model,
        error: msg,
      };
    }

    provider = res?.provider || provider || null;
    model = res?.model || model || null;
    const validated = validateJsonPipelinePayload(res?.json);

    if (!validated.ok) {
      if (schemaAttempts < schemaRetries) {
        schemaAttempts += 1;
        currentPrompt = `${currentPrompt}\n\nSCHEMA ERROR (retry ${schemaAttempts}/${schemaRetries}): ${validated.errors.join(' ')} Return ONLY valid JSON matching {"files":[{"path":"...","content":"..."}],"edits":[{"path":"...","search":"...","replace":"..."}],"need_files":[],"root_cause":"","explanation":""}.`;
        continue;
      }
      const fp = fingerprint({ prompt: currentPrompt.slice(0, 800), failure: validated.errors.join('|') });
      return {
        ok: false,
        protocol: 'json-pipeline',
        tier,
        files: [],
        writes: 0,
        editsApplied: 0,
        skipped: [],
        aiCalls,
        toolCalls: 0,
        provider,
        model,
        reasonCode: 'SCHEMA_INVALID',
        failureFingerprint: fp,
        error: validated.errors.join(' '),
      };
    }

    // Handle need_files expansion up to maxNeedRounds
    const freshNeed = validated.needFiles
      .filter((p) => !loadedNeedFiles.has(p))
      .slice(0, maxNeedFiles);
    if (freshNeed.length && validated.files.length === 0 && validated.edits.length === 0 && needRound < maxNeedRounds) {
      needRound += 1;
      const { text, loaded } = await readRequestedFiles(sourceDir, freshNeed);
      loaded.forEach((p) => loadedNeedFiles.add(p));
      if (typeof emit === 'function') {
        emit('code', 'running', `Reading ${loaded.length || freshNeed.length} requested file(s)…`);
      }
      currentPrompt = `${currentPrompt}\n\nREQUESTED FILES (round ${needRound}/${maxNeedRounds}):\n${text}\n\nNow return the concrete JSON patch (files[] or edits[]) without requesting the same files again.`;
      continue;
    }

    const writtenSet = new Set();
    const skipped = [];
    let editsApplied = 0;

    if (validated.edits.length) {
      const editRes = await applyEdits(sourceDir, validated.edits);
      for (const rel of editRes.written) writtenSet.add(rel);
      editsApplied = editRes.written.length;
      skipped.push(...editRes.skipped);
    }

    if (validated.files.length) {
      const safeFiles = validated.files
        .map((f) => ({ path: isSafeRelPath(f.path), content: f.content }))
        .filter((f) => Boolean(f.path));
      if (safeFiles.length) {
        const fw = await writeGeneratedFiles(sourceDir, safeFiles);
        for (const rel of fw) writtenSet.add(rel);
      }
    }

    const files = [...writtenSet];
    const writes = files.length;
    const fp = writes === 0 ? fingerprint({ prompt: currentPrompt.slice(0, 800), failure: 'NO_CHANGES_WRITTEN' }) : '';

    if (projects && project) {
      const ledger = await loadLedger(projects, project).catch(() => ({ attempts: [] }));
      const dup = fp ? isDuplicateFailure(ledger, fp) : false;
      await recordAttempt(projects, project, {
        taskId: `${mode}-${tier}`,
        provider: provider || '',
        model: model || '',
        prompt: currentPrompt.slice(0, 800),
        patch: files.join(','),
        result: writes > 0 ? 'ok' : 'failed',
        failureFingerprint: fp,
      }).catch(() => {});
      if (writes === 0) {
        return {
          ok: false,
          protocol: 'json-pipeline',
          tier,
          files,
          writes,
          editsApplied,
          skipped,
          aiCalls,
          toolCalls: 0,
          provider,
          model,
          reasonCode: dup ? 'DUPLICATE_NO_CHANGE' : 'NO_PROGRESS',
          failureFingerprint: fp,
          duplicateFailure: dup,
          rootCause: validated.rootCause,
          explanation: validated.explanation,
          error: skipped.length
            ? `No edits applied (${skipped.map((s) => `${s.path}:${s.reason}`).slice(0, 3).join(', ')}).`
            : 'JSON pipeline returned zero written files.',
        };
      }
    }

    return {
      ok: writes > 0,
      protocol: 'json-pipeline',
      tier,
      files,
      writes,
      editsApplied,
      skipped,
      aiCalls,
      toolCalls: 0,
      provider,
      model,
      rootCause: validated.rootCause,
      explanation: validated.explanation,
      reasonCode: writes > 0 ? 'OK' : 'NO_PROGRESS',
      failureFingerprint: fp,
      error: writes > 0 ? '' : 'JSON pipeline returned zero written files.',
    };
  }
}

export default {
  DEFAULT_MAX_NEED_FILES,
  DEFAULT_MAX_NEED_ROUNDS,
  isSafeRelPath,
  validateJsonPipelinePayload,
  runJsonPipelineStep,
};
