/**
 * Execution scope guard — Upgrade must not invoke Build-only repair.
 * Phase: upgrade | build | publish
 */
import path from 'node:path';
import { validateWorkspaceWriteAccess, isForbiddenWorkspacePath } from '../panel/scope.js';
import { isVaultPath } from '../projects/protection.js';
import { applyScopeExpansionToContract } from './task-contract.js';
import { updateTaskProgress, appendTaskEvent, getActiveTaskContext } from './task-context.js';
import { analyzeImpact } from './project-model.js';

export const PHASE = Object.freeze({
  UPGRADE: 'upgrade',
  BUILD: 'build',
  PUBLISH: 'publish',
});

const BUILD_ONLY = new Set([
  'scanProject',
  'runDare',
  'autoRepair',
  'securityRepair',
  'runtimeRepair',
  'fullSecurityScan',
  'releaseValidationRepair',
]);

/**
 * @param {string} phase
 * @param {string} operation
 * @throws {{ code: 'UPGRADE_SCOPE_VIOLATION' }}
 */
export function assertPhaseAllows(phase, operation) {
  const p = String(phase || '').toLowerCase();
  const op = String(operation || '');
  if (p === PHASE.UPGRADE && BUILD_ONLY.has(op)) {
    const err = new Error(
      `UPGRADE_SCOPE_VIOLATION: "${op}" is a Build-phase operation and cannot run during Upgrade. ` +
        'Upgrade changes requested behavior only; use Build for scan/DARE/repair.',
    );
    err.code = 'UPGRADE_SCOPE_VIOLATION';
    err.phase = p;
    err.operation = op;
    throw err;
  }
  return true;
}

/** True when project metadata marks upgrade origin. */
export function isUpgradeOrigin(meta = {}) {
  return meta?.origin === 'upgrade' || meta?.phase === 'upgrade';
}

/**
 * Wrap a Build-only function so Upgrade origin projects cannot call it.
 */
export function guardBuildOperation(operationName, fn, getPhase) {
  return async function guarded(...args) {
    const phase = typeof getPhase === 'function' ? await getPhase(...args) : getPhase;
    assertPhaseAllows(phase, operationName);
    return fn(...args);
  };
}

function normScopePath(p) {
  return String(p || '').replace(/\\/g, '/').trim().replace(/^\.\//, '');
}

/**
 * Structured dynamic file scope expansion (v1.37.0 — Phase 4A).
 * Target -> dependency analysis -> validate paths/permissions/vault -> audit log -> update Task Contract.
 * Strictly blocks secrets (.env*, keys, credentials), .git, .ssh, node_modules, vault, and outside-workspace paths.
 */
export function proposeAndApplyScopeExpansion({
  contract = null,
  requestedPaths = [],
  reason = '',
  projectModel = null,
  workspaceRoot = null,
  forbiddenPaths = [],
  evidenceRefs = [],
  actor = 'unified-agent',
  taskContext = null,
  cfg = null,
} = {}) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      addedPaths: [],
      rejectedPaths: [],
      dependencyLinks: [],
      auditEntry: null,
      contract,
      error: 'A concrete root-cause reason is required to expand scope.',
    };
  }

  const candidates = [...new Set((Array.isArray(requestedPaths) ? requestedPaths : [requestedPaths])
    .map(normScopePath)
    .filter(Boolean))];
  if (!candidates.length) {
    return {
      ok: false,
      code: 'PATHS_REQUIRED',
      addedPaths: [],
      rejectedPaths: [],
      dependencyLinks: [],
      auditEntry: null,
      contract,
      error: 'At least one requested path is required.',
    };
  }

  const combinedForbidden = [
    ...(Array.isArray(contract?.scope?.forbiddenPaths) ? contract.scope.forbiddenPaths : []),
    ...(Array.isArray(forbiddenPaths) ? forbiddenPaths : []),
  ];

  const access = validateWorkspaceWriteAccess(candidates, {
    workspaceRoot,
    forbiddenPaths: combinedForbidden,
  });

  const rejectedPaths = [];
  for (const p of access.outsideWorkspaceHits) {
    rejectedPaths.push({ path: p, code: 'OUTSIDE_WORKSPACE', reason: 'Path escapes workspace root' });
  }
  for (const p of access.forbiddenHits) {
    rejectedPaths.push({ path: p, code: 'FORBIDDEN_SCOPE', reason: 'Protected or secret path is forbidden' });
  }

  const existingAllowed = new Set(
    (Array.isArray(contract?.scope?.allowedPaths) ? contract.scope.allowedPaths : []).map(normScopePath),
  );
  const addedPaths = [];
  for (const rel of access.allowedFiles) {
    if (isForbiddenWorkspacePath(rel, combinedForbidden)) {
      rejectedPaths.push({ path: rel, code: 'FORBIDDEN_SCOPE', reason: 'Protected or secret path is forbidden' });
      continue;
    }
    if (cfg && workspaceRoot) {
      const abs = path.resolve(String(workspaceRoot), rel);
      if (isVaultPath(cfg, abs)) {
        rejectedPaths.push({ path: rel, code: 'VAULT_PROTECTED', reason: 'Project vault path is strictly protected' });
        continue;
      }
    }
    if (!existingAllowed.has(rel)) {
      addedPaths.push(rel);
      existingAllowed.add(rel);
    }
  }

  // Dependency linkage analysis explaining how requested paths relate to current task targets
  const dependencyLinks = [];
  const seedTargets = [
    ...(Array.isArray(contract?.targets) ? contract.targets.map((t) => (typeof t === 'string' ? t : t?.path)) : []),
    ...(Array.isArray(contract?.scope?.allowedPaths) ? contract.scope.allowedPaths.filter((p) => !/[*?]/.test(p)) : []),
  ].map(normScopePath).filter(Boolean);

  if (projectModel && addedPaths.length && seedTargets.length) {
    const impact = analyzeImpact(projectModel, seedTargets, { maxDepth: 3 });
    const impactByPath = new Map(impact.impactedFiles.map((i) => [normScopePath(i.path), i]));
    for (const rel of addedPaths) {
      const hit = impactByPath.get(rel);
      if (hit) {
        dependencyLinks.push({ path: rel, relation: hit.relation, distance: hit.distance, confidence: hit.confidence });
      }
    }
  }

  const protectedWarnings = [];
  if (projectModel && addedPaths.length) {
    const addedImpact = analyzeImpact(projectModel, addedPaths, { maxDepth: 2 });
    const warnSet = new Set([
      ...(Array.isArray(addedImpact?.touchedProtected) ? addedImpact.touchedProtected : []),
      ...(Array.isArray(addedImpact?.mustProtect) ? addedImpact.mustProtect : []),
    ]);
    for (const w of warnSet) {
      if (w) protectedWarnings.push(normScopePath(w));
    }
  }

  const auditEntry = {
    at: new Date().toISOString(),
    addedPaths,
    rejectedPaths,
    dependencyLinks,
    ...(protectedWarnings.length ? { protectedWarnings: protectedWarnings.slice(0, 20) } : {}),
    reason: cleanReason.slice(0, 500),
    evidenceRefs: Array.isArray(evidenceRefs) ? evidenceRefs.map(String).slice(0, 20) : [],
    actor: String(actor || 'unified-agent'),
  };

  let nextContract = contract;
  if (contract && (addedPaths.length || rejectedPaths.length)) {
    nextContract = applyScopeExpansionToContract(contract, auditEntry);
  }

  const active = getActiveTaskContext();
  if (taskContext && typeof taskContext === 'object' && taskContext !== active) {
    taskContext.scopeExpansions = [...(taskContext.scopeExpansions || []), auditEntry].slice(-30);
  }
  if (active) {
    updateTaskProgress({ scopeExpansions: [auditEntry] }, active);
  }
  const eventTarget = active || (taskContext && typeof taskContext === 'object' ? taskContext : null);
  if (eventTarget) {
    appendTaskEvent({
      type: 'scope_expansion',
      ok: rejectedPaths.length === 0 || addedPaths.length > 0,
      summary: `Scope expansion: +${addedPaths.length} added, ${rejectedPaths.length} rejected (${cleanReason.slice(0, 120)})`,
      files: addedPaths,
    }, eventTarget);
  }

  return {
    ok: addedPaths.length > 0 && rejectedPaths.length === 0,
    partial: addedPaths.length > 0 && rejectedPaths.length > 0,
    addedPaths,
    rejectedPaths,
    dependencyLinks,
    ...(protectedWarnings.length ? { protectedWarnings: protectedWarnings.slice(0, 20) } : {}),
    auditEntry,
    contract: nextContract,
    ...(addedPaths.length === 0 && rejectedPaths.length > 0
      ? { code: rejectedPaths[0].code, error: rejectedPaths.map((r) => `${r.path}: ${r.reason}`).join('; ') }
      : {}),
  };
}
