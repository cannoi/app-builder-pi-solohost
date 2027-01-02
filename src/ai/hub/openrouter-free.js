/**
 * @deprecated Shim only — logic lives in routing/free-pool.js and routing/auto-paid.js.
 * New code must call routeCandidates() / classifyCooldown() from routing/index.js.
 */
import { classifyCooldown } from './routing/auto-paid.js';

export {
  isOpenRouterFreeModel,
  contextWindowOf,
  rankOpenRouterFreeModels,
  rankFreeModels,
  preferOpenRouterFreePicks,
  applyFreePoolStrategy,
  isFreeModel,
  collectFreePool,
} from './routing/free-pool.js';

export { classifyCooldown } from './routing/auto-paid.js';

/** @deprecated use classifyCooldown().ms */
export function cooldownMsForError(error) {
  return classifyCooldown(error).ms;
}

/** @deprecated use classifyCooldown() */
export function shouldCooldownAfterStreamError(error) {
  const cd = classifyCooldown(error);
  return cd.kind === 'transient' || cd.kind === 'not_found' || cd.kind === 'other';
}
