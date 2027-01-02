/**
 * Autonomous AI Software Engineer — Memory Facade (`src/ai/memory/`).
 * Re-exports project memory, working memory, task context & checkpoints, and project brain.
 */
export {
  GENERAL_PROJECT_KEY,
  VERIFIED_LESSON_KINDS,
  PanelMemory,
  admitVerifiedLesson,
  reconcileMemoryWithModel,
  selectRelevantMemoryFromData,
  loadRelevantMemoryFromDisk,
  recordVerifiedLessonToDisk,
} from '../../panel/memory.js';
export {
  emptyMemory,
  loadWorkingMemory,
  saveWorkingMemory,
  appendEvidence,
  markResumePoint,
} from '../../agent/working-memory.js';
export {
  emptyTaskContext,
  getActiveTaskContext,
  runWithTaskContext,
  createTaskContext,
  appendTaskEvent,
  updateTaskProgress,
  compactTaskContext,
  buildTaskContextBlock,
  saveTaskCheckpoint,
  loadTaskCheckpoint,
  closeTaskContext,
} from '../../agent/task-context.js';
export {
  saveTaskState,
  readTaskState,
  recordVerifiedCheckpoint,
  filterResumableSteps,
  detectCheckpointConflict,
} from '../../agent/project-intelligence.js';
export {
  refreshProjectBrain,
  rememberFailedRepair,
  wasRepairTried,
} from '../../diagnose/brain.js';
export { BUILDER_KNOWLEDGE } from '../knowledge.js';
