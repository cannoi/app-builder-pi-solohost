/**
 * Autonomous AI Software Engineer — Workspace Facade (`src/workspace/`).
 * Re-exports ProjectManager, SnapshotStore, file generator, and ZIP exporter.
 */
export { ProjectManager } from '../projects/manager.js';
export { SnapshotStore, isProtectedSnapshot, PROTECTED_SNAPSHOT_REASON } from '../projects/snapshots.js';
export { writeGeneratedFiles, scaffoldFromTemplate, writeGithubWorkflow } from '../projects/generator.js';
export { createProjectZip } from '../projects/exporter.js';
export { applyEdits, preferSearchReplace } from '../agent/apply-edit.js';
export { runAgentTools } from '../ai/agent-tools.js';
