/**
 * Single Task Outcome schema (v1.59 P3).
 * UI, retry, promote, and resume must consume this shape — not free-text status.
 */
export const TASK_OUTCOME_VERSION = "1.59";

export const ERROR_LAYERS = Object.freeze([
  "model",
  "tool",
  "app",
  "env",
  "builder",
  "promote",
]);

/**
 * @typedef {Object} TaskCheck
 * @property {string} name
 * @property {"pass"|"fail"|"skip"|"unverified"} status
 * @property {string} [evidence]
 */

/**
 * @typedef {Object} TaskError
 * @property {"model"|"tool"|"app"|"env"|"builder"|"promote"} layer
 * @property {string} code
 * @property {string} [evidence]
 */

/**
 * Build a normalized task outcome.
 */
export function buildTaskOutcome(input = {}) {
  const checks = Array.isArray(input.checks) ? input.checks.map((c) => ({
    name: String(c?.name || "check"),
    status: ["pass", "fail", "skip", "unverified"].includes(c?.status) ? c.status : "unverified",
    evidence: c?.evidence != null ? String(c.evidence).slice(0, 2000) : undefined,
  })) : [];
  const errors = Array.isArray(input.errors) ? input.errors.map((e) => ({
    layer: ERROR_LAYERS.includes(e?.layer) ? e.layer : "builder",
    code: String(e?.code || "UNKNOWN").slice(0, 120),
    evidence: e?.evidence != null ? String(e.evidence).slice(0, 2000) : undefined,
  })) : [];
  const promotedFiles = Array.isArray(input.promotedFiles) ? input.promotedFiles.map(String).slice(0, 200) : [];
  const draftOnlyFiles = Array.isArray(input.draftOnlyFiles) ? input.draftOnlyFiles.map(String).slice(0, 200) : [];
  const writes = Number(input.writes || 0) || 0;
  const complete = input.complete === true;
  const verified = checks.length > 0 && checks.every((c) => c.status === "pass" || c.status === "skip");
  return {
    version: TASK_OUTCOME_VERSION,
    writes,
    diff: input.diff && typeof input.diff === "object" ? input.diff : { changed: [], created: [], deleted: [] },
    checks,
    errors,
    promotedFiles,
    draftOnlyFiles,
    blockedReason: input.blockedReason != null ? String(input.blockedReason).slice(0, 500) : null,
    nextAction: input.nextAction != null ? String(input.nextAction).slice(0, 200) : null,
    complete: Boolean(complete && verified && !errors.some((e) => e.layer === "promote")),
    verification: verified ? "verified" : (checks.some((c) => c.status === "unverified") ? "unverified" : "failed"),
  };
}

export function isProductAccepted(outcome) {
  return Boolean(outcome?.complete && outcome?.verification === "verified" && (outcome?.promotedFiles?.length || 0) > 0);
}
