/**
 * Read-only Source-of-Truth projector for AI Panel.
 * Reads Unified Agent Loop checkpoints (`task-context.json`, `uptc-mission-context.json`)
 * and `unified_stages_recorded` events emitted on a Mission without recomputing verdicts.
 */
import { GENERAL_PROJECT_KEY } from './memory.js';

export async function readUnifiedLoopState({ projects = null, projectKey = GENERAL_PROJECT_KEY, mission = null } = {}) {
  const events = Array.isArray(mission?.events) ? mission.events : [];
  const stageEvents = events.filter((ev) => ev && ev.kind === 'unified_stages_recorded');
  const latestStageEvent = stageEvents.length ? stageEvents[stageEvents.length - 1] : null;
  const eventPayload = (latestStageEvent?.data && typeof latestStageEvent.data === 'object')
    ? latestStageEvent.data
    : ((latestStageEvent?.payload && typeof latestStageEvent.payload === 'object') ? latestStageEvent.payload : null);

  let taskCtx = null;
  let uptc = null;
  const candidatePid = projectKey && projectKey !== GENERAL_PROJECT_KEY
    ? projectKey
    : (mission?.projectId && mission.projectId !== GENERAL_PROJECT_KEY ? mission.projectId : null);

  if (candidatePid && projects && typeof projects.get === 'function' && typeof projects.readMetadata === 'function') {
    const project = projects.get(candidatePid);
    if (project) {
      [taskCtx, uptc] = await Promise.all([
        projects.readMetadata(project, 'task-context.json', null).catch(() => null),
        projects.readMetadata(project, 'uptc-mission-context.json', null).catch(() => null),
      ]);
    }
  }

  const hasCheckpoint = Boolean(taskCtx || uptc || latestStageEvent);
  if (!hasCheckpoint) {
    return {
      source: 'unified-loop-checkpoint',
      hasCheckpoint: false,
      mode: null,
      status: null,
      currentStage: null,
      stagesCompleted: [],
      stageHistory: [],
      verificationStatus: null,
      verificationResults: [],
      taskOutcome: null,
      strategyHistory: [],
      modifiedFiles: [],
      detectedErrors: [],
      latestStageEvent: null,
      uptc: null,
      updatedAt: null,
    };
  }

  const stageHistory = Array.isArray(taskCtx?.stageHistory) ? taskCtx.stageHistory.slice(-24) : [];
  const completedFromHistory = stageHistory.filter((s) => s && s.ok === true && s.stage).map((s) => String(s.stage));
  const stagesCompleted = Array.isArray(uptc?.unifiedRuntime?.stagesCompleted) && uptc.unifiedRuntime.stagesCompleted.length
    ? uptc.unifiedRuntime.stagesCompleted.slice(-16)
    : (Array.isArray(eventPayload?.stagesCompleted) && eventPayload.stagesCompleted.length
      ? eventPayload.stagesCompleted.slice(-16)
      : [...new Set(completedFromHistory)]);

  const verificationResults = Array.isArray(taskCtx?.verificationResults) ? taskCtx.verificationResults.slice(-8) : [];
  const lastVer = verificationResults.length ? verificationResults[verificationResults.length - 1] : null;
  const taskOutcome = taskCtx?.taskOutcome
    || uptc?.unifiedRuntime?.taskOutcome
    || eventPayload?.taskOutcome
    || null;
  const verificationStatus = taskCtx?.verificationStatus
    || taskOutcome?.verificationStatus
    || lastVer?.overallStatus
    || lastVer?.verdict
    || null;

  return {
    source: 'unified-loop-checkpoint',
    hasCheckpoint: true,
    sessionId: taskCtx?.sessionId || uptc?.unifiedRuntime?.sessionId || null,
    mode: taskCtx?.taskMode || taskCtx?.taskType || uptc?.unifiedRuntime?.mode || eventPayload?.mode || null,
    status: taskCtx?.fullStatus || taskCtx?.status || uptc?.unifiedRuntime?.status || eventPayload?.status || null,
    currentStage: taskCtx?.currentStage || (stagesCompleted.length ? stagesCompleted[stagesCompleted.length - 1] : null),
    stagesCompleted,
    stageHistory,
    verificationStatus,
    verificationResults,
    taskOutcome,
    strategyHistory: Array.isArray(taskCtx?.strategyHistory) ? taskCtx.strategyHistory.slice(-8) : [],
    modifiedFiles: Array.isArray(taskCtx?.modifiedFiles) ? taskCtx.modifiedFiles.slice(-24) : [],
    detectedErrors: Array.isArray(taskCtx?.detectedErrors) ? taskCtx.detectedErrors.slice(-8) : [],
    latestStageEvent: latestStageEvent
      ? {
          kind: latestStageEvent.kind,
          message: latestStageEvent.message || '',
          createdAt: latestStageEvent.createdAt || latestStageEvent.at || null,
          mode: eventPayload?.mode || null,
          status: eventPayload?.status || null,
          stagesCompleted: Array.isArray(eventPayload?.stagesCompleted) ? eventPayload.stagesCompleted : [],
          taskOutcome: eventPayload?.taskOutcome || null,
        }
      : null,
    uptc: uptc
      ? {
          missionId: uptc.missionId || null,
          planHash: uptc.planHash || null,
          status: uptc.status || null,
          lastFailureFingerprint: uptc.lastFailureFingerprint || null,
          completedFilesCount: uptc.completedFiles && typeof uptc.completedFiles === 'object' ? Object.keys(uptc.completedFiles).length : 0,
          updatedAt: uptc.updatedAt || null,
        }
      : null,
    updatedAt: taskCtx?.updatedAt || uptc?.updatedAt || latestStageEvent?.createdAt || null,
  };
}

export default { readUnifiedLoopState };
