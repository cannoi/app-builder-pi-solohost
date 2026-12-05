import { getActiveTaskContext, runWithTaskContext, appendTaskEvent } from '../agent/task-context.js';
import { createTaskContext } from '../agent/task-context.js';
import { getUnifiedTaskState, policyForMode, runUnifiedTask } from './runtime.js';

export const UPE_ENGINE_MODES = Object.freeze(['CREATE', 'IMPORT', 'DIAGNOSE', 'REPAIR', 'MISSION', 'QUALITY', 'RELEASE', 'PUBLISH', 'EXPORT']);

export function runUPEEngine({ engine, mode, context = getActiveTaskContext(), metadata = {}, execute } = {}) {
  const normalized = String(mode || engine || '').toUpperCase();
  if (!UPE_ENGINE_MODES.includes(normalized)) throw new Error(`Unsupported UPE engine: ${normalized}`);
  if (typeof execute !== 'function') throw new TypeError('UPE engine adapter requires execute().');
  // Nested engines share the active parent task and must not overwrite its primary mode/state.
  if (context && getActiveTaskContext() === context) {
    return runWithTaskContext(context, async () => {
      appendTaskEvent({ type: 'upe_engine_start', stage: normalized.toLowerCase(), summary: `${normalized} engine started` });
      try {
        const result = await execute({ mode: normalized, policy: policyForMode(normalized), state: getUnifiedTaskState(context), metadata });
        const failed = result?.failed === true || result?.ok === false || result?.status === 'failed';
        appendTaskEvent({ type: 'upe_engine_finish', stage: normalized.toLowerCase(), summary: `${normalized} engine ${failed ? 'failed' : 'finished'}`, ok: !failed });
        return result;
      } catch (error) {
        appendTaskEvent({ type: 'upe_engine_error', stage: normalized.toLowerCase(), summary: String(error?.message || error).slice(0, 400), ok: false });
        throw error;
      }
    });
  }
  const task = context || createTaskContext({ taskType: normalized, originalRequest: String(metadata.request || metadata.goal || ''), projectId: metadata.projectId || null });
  return runUnifiedTask({ context: task, mode: normalized, metadata, execute: () => execute({ mode: normalized, policy: policyForMode(normalized), state: task.unifiedState, metadata }) });
}
