/**
 * Implementation Blueprint file reuse & hash verification engine (Phase P2).
 * Validates baseFileHash and applies ready_to_write drafts deterministically without AI regeneration.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { applyEdits } from '../agent/apply-edit.js';
import { writeGeneratedFiles } from '../projects/generator.js';
import { syntaxCheckFiles } from '../jobs/syntax-check.js';

export function computeSha256_16(content = '') {
  return createHash('sha256').update(String(content)).digest('hex').slice(0, 16);
}

/**
 * Partition implementation blueprint file drafts by hash verification state.
 */
export async function partitionBlueprintWork({
  sourceDir,
  implementationBlueprint = null,
  targetPaths = [],
  completedFiles = {},
  forceRepair = false,
} = {}) {
  const fileDrafts = Array.isArray(implementationBlueprint?.fileDraftsOrPatches)
    ? implementationBlueprint.fileDraftsOrPatches
    : [];

  const alreadyCompleted = [];
  const readyDrafts = [];
  const driftedDrafts = [];
  const pendingCompletion = [];

  const targets = new Set([
    ...(targetPaths || []).map((t) => (typeof t === 'string' ? t : t?.path)).filter(Boolean),
    ...fileDrafts.map((d) => d?.path).filter(Boolean),
  ]);

  for (const relPath of targets) {
    const absPath = path.join(sourceDir, relPath);
    let liveContent = null;
    let liveHash = 'NEW_FILE';
    try {
      liveContent = await fs.readFile(absPath, 'utf8');
      liveHash = computeSha256_16(liveContent);
    } catch {
      liveHash = 'NEW_FILE';
    }

    const draft = fileDrafts.find((d) => d?.path === relPath);
    const isCompletedInUptc = completedFiles[relPath] && completedFiles[relPath].hash === liveHash && !forceRepair;

    if (isCompletedInUptc) {
      alreadyCompleted.push({ path: relPath, hash: liveHash, reason: 'Completed in UPTC and hash matches on disk' });
      continue;
    }

    if (draft && draft.draftStatus === 'ready_to_write') {
      const expectedBaseHash = draft.baseFileHash || 'NEW_FILE';
      if (liveHash === expectedBaseHash || (draft.mode === 'create_draft' && liveHash === 'NEW_FILE')) {
        readyDrafts.push({
          ...draft,
          liveHash,
          absPath,
        });
      } else {
        driftedDrafts.push({
          ...draft,
          liveHash,
          expectedBaseHash,
          liveContent,
          absPath,
          reason: `Hash drifted: expected=${expectedBaseHash}, actual=${liveHash}`,
        });
      }
    } else {
      pendingCompletion.push({
        path: relPath,
        liveHash,
        liveContent,
        absPath,
        draft: draft || null,
      });
    }
  }

  return {
    alreadyCompleted,
    readyDrafts,
    driftedDrafts,
    pendingCompletion,
  };
}

/**
 * Apply verified blueprint drafts deterministically with syntax checks and snapshot safety.
 */
export async function applyVerifiedBlueprintDrafts({
  sourceDir,
  readyDrafts = [],
  snapshotCreate = null,
  snapshotRestore = null,
  project = null,
} = {}) {
  const appliedFiles = [];
  const fileHashes = {};
  const errors = [];
  const root = path.resolve(sourceDir);

  let cpId = null;
  if (snapshotCreate && project) {
    try {
      const snap = await snapshotCreate(project, 'before-apply-verified-drafts');
      cpId = snap?.id || null;
    } catch { /* non-fatal */ }
  }

  try {
    for (const draft of readyDrafts) {
      const relPath = draft.path;
      const absPath = path.join(root, relPath);
      if (!absPath.startsWith(root + path.sep) && absPath !== root) {
        errors.push({ file: relPath, message: 'Unsafe path escape' });
        continue;
      }

      const isPatchAnchor = draft.mode === 'patch_anchor'
        || (typeof draft.search === 'string' && draft.search.trim().length > 0 && typeof draft.replace === 'string');

      if (isPatchAnchor) {
        let curContent = null;
        try {
          curContent = await fs.readFile(absPath, 'utf8');
        } catch {
          errors.push({ file: relPath, message: 'Target file missing for patch_anchor draft' });
          continue;
        }
        if (!curContent.includes(draft.search)) {
          errors.push({ file: relPath, message: 'Patch anchor search block not found in live file' });
          continue;
        }
        const candidateContent = curContent.replace(draft.search, draft.replace);
        if (/\.js$/i.test(relPath)) {
          const syn = await syntaxCheckFiles([{ path: relPath, content: candidateContent }], { sourceDir });
          if (!syn.ok) {
            errors.push({ file: relPath, message: `Syntax check failed: ${syn.errors?.[0]?.message || 'invalid JS'}` });
            continue;
          }
        }
        const editRes = await applyEdits(root, [{ path: relPath, search: draft.search, replace: draft.replace }]);
        if (!editRes.written.includes(relPath)) {
          const reason = editRes.errors?.[0] || editRes.skipped?.[0]?.reason || 'patch_not_applied';
          errors.push({ file: relPath, message: `Patch apply failed: ${reason}` });
          continue;
        }
        const updated = await fs.readFile(absPath, 'utf8');
        appliedFiles.push(relPath);
        fileHashes[relPath] = computeSha256_16(updated);
        continue;
      }

      const content = draft.content || draft.draftSnippetOrContent || '';
      if (typeof content !== 'string' || !content.trim()) {
        errors.push({ file: relPath, message: 'Draft content missing or empty' });
        continue;
      }

      // Pre-commit syntax check on JS/JSON
      if (/\.js$/i.test(relPath)) {
        const syn = await syntaxCheckFiles([{ path: relPath, content }], { sourceDir });
        if (!syn.ok) {
          errors.push({ file: relPath, message: `Syntax check failed: ${syn.errors?.[0]?.message || 'invalid JS'}` });
          continue;
        }
      }

      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, content, 'utf8');

      const newHash = computeSha256_16(content);
      appliedFiles.push(relPath);
      fileHashes[relPath] = newHash;
    }

    if (errors.length > 0 && cpId && snapshotRestore && project) {
      await snapshotRestore(project, cpId).catch(() => {});
      return { ok: false, appliedFiles: [], fileHashes: {}, errors };
    }

    return {
      ok: errors.length === 0,
      appliedFiles,
      fileHashes,
      errors,
    };
  } catch (err) {
    if (cpId && snapshotRestore && project) {
      await snapshotRestore(project, cpId).catch(() => {});
    }
    return { ok: false, appliedFiles: [], fileHashes: {}, errors: [{ file: '*', message: String(err?.message || err) }] };
  }
}

export default {
  computeSha256_16,
  partitionBlueprintWork,
  applyVerifiedBlueprintDrafts,
};
