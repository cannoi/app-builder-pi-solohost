/**
 * apply_edit — safer patch primitive (P3 foundation).
 * Prefer search/replace blocks over full-file rewrite to reduce token waste and overwrite risk.
 * Does not expand privileges; paths must already pass scope checks.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pyValidatePatch } from '../engineering/python-engine.js';
import { agentLifecycleHooks } from './lifecycle-hooks.js';
import { assertActiveGeneration } from '../ai/usage-context.js';
import { writeFileAtomic } from '../utils/fsx.js';

/**
 * @param {string} sourceDir
 * @param {Array<{ path: string, search?: string, replace?: string, content?: string, create?: boolean }>} edits
 * @returns {Promise<{ written: string[], skipped: Array<{path:string,reason:string}>, errors: string[] }>}
 */
export async function validateEditsWithPython(sourceDir, edits = [], { forbidPaths = [], timeoutMs = 5_000 } = {}) {
  const res = await pyValidatePatch(sourceDir, edits, { forbidPaths, timeoutMs });
  if (res?.ok && res.data) {
    return { ok: Boolean(res.data.ok), engine: 'python', ...res.data };
  }
  return { ok: true, engine: 'node-fallback', skipped: true, reason: res?.error?.code || 'PYTHON_UNAVAILABLE' };
}

export async function applyEdits(sourceDir, edits = [], opts = {}) {
  const written = [];
  const skipped = [];
  const errors = [];
  const root = path.resolve(sourceDir);
  let patchValidation = null;
  let candidateEdits = (edits || []).slice(0, 24);

  if (opts?.validateWithPython || opts?.forbidPaths?.length) {
    patchValidation = await validateEditsWithPython(sourceDir, candidateEdits, { forbidPaths: opts.forbidPaths || [] });
    if (patchValidation?.engine === 'python' && Array.isArray(patchValidation.rejected) && patchValidation.rejected.length) {
      const rejectedIdx = new Set(patchValidation.rejected.map((r) => r.index));
      for (const r of patchValidation.rejected) {
        skipped.push({ path: r.path || '(empty)', reason: `python_rejected:${r.reason}` });
      }
      candidateEdits = candidateEdits.filter((_e, i) => !rejectedIdx.has(i));
    }
  }

  for (const edit of candidateEdits) {
    const rel = String(edit?.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
      skipped.push({ path: rel || '(empty)', reason: 'unsafe_path' });
      continue;
    }
    if (/^(?:\.env$|.*\/(?:\.env$|id_rsa)|node_modules\/)/i.test(rel)) {
      skipped.push({ path: rel, reason: 'protected' });
      continue;
    }
    const abs = path.join(root, rel);
    if (!abs.startsWith(root + path.sep) && abs !== root) {
      skipped.push({ path: rel, reason: 'escape_root' });
      continue;
    }

    try {
      if (typeof opts?.assertGeneration === 'function') opts.assertGeneration();
      else assertActiveGeneration();

      if (typeof edit.content === 'string' && (edit.create || !(await exists(abs)))) {
        await agentLifecycleHooks.emit('file:before_write', { path: rel, tool: 'apply_edit', sourceDir, bytes: Buffer.byteLength(edit.content, 'utf8') }).catch(() => {});
        await writeFileAtomic(abs, edit.content, 'utf8', { skipGenerationCheck: true });
        written.push(rel);
        await agentLifecycleHooks.emit('file:after_write', { path: rel, tool: 'apply_edit', sourceDir, bytes: Buffer.byteLength(edit.content, 'utf8'), changed: true }).catch(() => {});
        continue;
      }

      if (typeof edit.search === 'string' && typeof edit.replace === 'string') {
        let cur = '';
        try {
          cur = await fs.readFile(abs, 'utf8');
        } catch {
          skipped.push({ path: rel, reason: 'missing_for_search' });
          continue;
        }
        if (!cur.includes(edit.search)) {
          skipped.push({ path: rel, reason: 'search_not_found' });
          continue;
        }
        // Replace only first occurrence unless replaceAll flag set
        const next = edit.replaceAll
          ? cur.split(edit.search).join(edit.replace)
          : cur.replace(edit.search, edit.replace);
        if (next === cur) {
          skipped.push({ path: rel, reason: 'no_change' });
          continue;
        }
        await agentLifecycleHooks.emit('file:before_write', { path: rel, tool: 'apply_edit', sourceDir, bytes: Buffer.byteLength(next, 'utf8') }).catch(() => {});
        await writeFileAtomic(abs, next, 'utf8', { skipGenerationCheck: true });
        written.push(rel);
        await agentLifecycleHooks.emit('file:after_write', { path: rel, tool: 'apply_edit', sourceDir, bytes: Buffer.byteLength(next, 'utf8'), changed: true }).catch(() => {});
        continue;
      }

      if (typeof edit.content === 'string') {
        await agentLifecycleHooks.emit('file:before_write', { path: rel, tool: 'apply_edit', sourceDir, bytes: Buffer.byteLength(edit.content, 'utf8') }).catch(() => {});
        await writeFileAtomic(abs, edit.content, 'utf8', { skipGenerationCheck: true });
        written.push(rel);
        await agentLifecycleHooks.emit('file:after_write', { path: rel, tool: 'apply_edit', sourceDir, bytes: Buffer.byteLength(edit.content, 'utf8'), changed: true }).catch(() => {});
        continue;
      }

      skipped.push({ path: rel, reason: 'empty_edit' });
    } catch (e) {
      if (e?.code === 'STALE_GENERATION') throw e;
      if (e && typeof e === 'object' && !e.origin && ['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes(String(e.code || '').toUpperCase())) {
        e.origin = 'env';
      }
      errors.push(`${rel}: ${String(e.message || e).slice(0, 160)}`);
    }
  }

  return { written, skipped, errors, ...(patchValidation ? { patchValidation } : {}) };
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Convert legacy full-file patches into preferred edit form when possible.
 * If old content known and new content is a small delta, emit search/replace.
 */
export function preferSearchReplace(oldContent, newContent, filePath) {
  if (typeof oldContent !== 'string' || typeof newContent !== 'string') {
    return { path: filePath, content: newContent };
  }
  if (oldContent === newContent) return null;
  // Heuristic: if files share a long unique anchor, emit one replace block
  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');
  if (oldLines.length < 3 || newLines.length < 3) {
    return { path: filePath, content: newContent };
  }
  // Find first differing line window (up to 40 lines)
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld > start && endNew > start && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }
  const search = oldLines.slice(Math.max(0, start - 1), endOld + 2).join('\n');
  const replace = newLines.slice(Math.max(0, start - 1), endNew + 2).join('\n');
  if (search.length > 0 && search.length < 12_000 && replace.length < 12_000 && oldContent.includes(search)) {
    return { path: filePath, search, replace };
  }
  return { path: filePath, content: newContent };
}

export default { applyEdits, preferSearchReplace, validateEditsWithPython };
