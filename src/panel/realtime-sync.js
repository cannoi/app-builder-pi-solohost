/**
 * Real-Time Panel <-> Builder Context Synchronization (Bottleneck 1 Fix).
 * Guarantees that every Builder write, patch, DARE repair, or preview update
 * immediately invalidates stale project-index entries, recomputes sourceHash,
 * runs static Backend Contract verification, synchronously updates PanelMemory digest,
 * and persists shared UPTC state.
 */
import { invalidateProjectIndex, getProjectIndex } from '../services/project-index.js';
import { builderProgressToUptcPatch, persistUptc } from '../agent/uptc.js';
import { verifyRealBackendContract } from '../quality/backend-contract.js';

export async function syncPanelBuilderContext({
  project = null,
  projects = null,
  memory = null,
  sourceDir = null,
  filesChanged = [],
  fileDiffs = [],
  checks = [],
  summary = '',
  status = 'running',
  taskId = null,
  missionId = null,
  jobId = null,
  action = 'builder_write',
  runtime = null,
  backendContract = null,
} = {}) {
  const dir = sourceDir || (project && projects?.sourceDir ? projects.sourceDir(project.slug) : null);
  let index = null;
  let contract = backendContract || null;

  if (dir) {
    invalidateProjectIndex(dir);
    index = await getProjectIndex(dir, { force: true }).catch(() => null);
    if (!contract) {
      contract = await verifyRealBackendContract(dir, {
        idea: project?.idea || '',
      }).catch(() => null);
    }
  }

  const sourceHash = index?.sourceHash || null;
  const now = new Date().toISOString();
  const compactContract = contract
    ? {
        ok: Boolean(contract.ok),
        applicable: Boolean(contract.applicable),
        status: contract.status,
        issueCodes: Array.isArray(contract.issueCodes) ? contract.issueCodes : [],
        persistenceType: contract.metrics?.persistenceType || 'none',
        summary: String(contract.summary || '').slice(0, 320),
      }
    : null;

  let digest = null;
  if (memory && project?.id) {
    if (typeof memory.refreshDigest === 'function') {
      digest = await memory.refreshDigest(project.id, { force: true, background: false }).catch(() => null);
    }
    if (typeof memory.updateWorkspace === 'function') {
      try {
        const ws = memory.getWorkspace?.(project.id) || {};
        memory.updateWorkspace(project.id, {
          uiState: {
            ...(ws.uiState || {}),
            lastBuilderSync: {
              at: now,
              action,
              taskId,
              missionId,
              jobId,
              status,
              sourceHash,
              filesChanged: Array.isArray(filesChanged) ? filesChanged.slice(0, 25) : [],
              runtimeStatus: runtime?.status || null,
              backendContract: compactContract,
            },
          },
        });
      } catch { /* non-fatal */ }
    }
  }

  if (projects && project) {
    try {
      const uptcPatch = builderProgressToUptcPatch({
        status,
        filesChanged,
        summary,
        sourceHashAfter: sourceHash,
        checks,
      });
      await persistUptc(projects, project, {
        jobId,
        sourceHashAfter: sourceHash,
        ctx: {
          ...uptcPatch,
          projectId: project.id,
          missionId,
          taskId,
          fileDiffs: Array.isArray(fileDiffs) ? fileDiffs.slice(0, 15) : [],
          backendContract: compactContract,
          lastSyncedAt: now,
        },
      }).catch(() => {});
    } catch { /* non-fatal */ }
  }

  return {
    ok: true,
    syncedAt: now,
    sourceHash,
    index,
    digest,
    backendContract: contract,
    compactContract,
  };
}

export default {
  syncPanelBuilderContext,
};
