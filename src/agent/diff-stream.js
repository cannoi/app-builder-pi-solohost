/**
 * Realtime diff stream for agent edits (v1.41).
 * Agent tool executors report {path, before, after}; this module turns them into compact unified diffs,
 * keeps a bounded in-memory ring (single-user local app) and fans them out to SSE subscribers so the UI can
 * show "chat → see the diff now" instead of waiting for the job to finish. Nothing here touches disk.
 */
import { EventEmitter } from 'node:events';

const RING_MAX = 300;
const MAX_DIFF_CHARS = 14_000;
const bus = new EventEmitter();
bus.setMaxListeners(50);
let seq = 0;
const ring = [];

/** Line diff via common prefix/suffix + LCS on the middle (capped). Returns unified-style hunk text. */
export function makeUnifiedDiff(before = '', after = '', path = '') {
  const a = String(before).split('\n');
  const b = String(after).split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA -= 1; endB -= 1; }
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const ops = [];
  if (midA.length * midB.length > 4_000_000 || midA.length > 3000 || midB.length > 3000) {
    midA.forEach((l) => ops.push(['-', l]));
    midB.forEach((l) => ops.push(['+', l]));
  } else {
    const n = midA.length; const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0; let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { ops.push([' ', midA[i]]); i += 1; j += 1; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', midA[i]]); i += 1; }
      else { ops.push(['+', midB[j]]); j += 1; }
    }
    while (i < n) { ops.push(['-', midA[i]]); i += 1; }
    while (j < m) { ops.push(['+', midB[j]]); j += 1; }
  }
  const added = ops.filter((o) => o[0] === '+').length;
  const removed = ops.filter((o) => o[0] === '-').length;
  const ctxBefore = a.slice(Math.max(0, start - 3), start).map((l) => [' ', l]);
  const ctxAfter = a.slice(endA + 1, endA + 4).map((l) => [' ', l]);
  const body = [...ctxBefore, ...ops, ...ctxAfter].map(([k, l]) => `${k}${l}`).join('\n');
  const head = `--- a/${path}\n+++ b/${path}\n@@ -${start + 1} +${start + 1} @@\n`;
  let text = head + body;
  const truncated = text.length > MAX_DIFF_CHARS;
  if (truncated) text = `${text.slice(0, MAX_DIFF_CHARS)}\n… (diff truncated)`;
  return { text, added, removed, truncated };
}

export function pushDiff({ projectId = null, jobId = null, path, tool = 'edit', before = '', after = '', created = false } = {}) {
  if (!path) return null;
  const d = makeUnifiedDiff(before, after, path);
  if (!d.added && !d.removed) return null;
  seq += 1;
  const ev = { id: seq, ts: Date.now(), projectId, jobId, path, tool, created: Boolean(created), added: d.added, removed: d.removed, truncated: d.truncated, diff: d.text };
  ring.push(ev);
  while (ring.length > RING_MAX) ring.shift();
  bus.emit('diff', ev);
  return ev;
}

export function listDiffs({ since = 0, projectId = null, jobId = null, limit = 100 } = {}) {
  return ring.filter((e) => e.id > Number(since || 0) && (!projectId || e.projectId === projectId) && (!jobId || e.jobId === jobId)).slice(-Math.min(Number(limit) || 100, RING_MAX));
}

export function subscribeDiffs(fn) {
  bus.on('diff', fn);
  return () => bus.off('diff', fn);
}

/** Returns the onChange callback to hand to the executor. */
export function diffRecorder({ projectId = null, jobId = null } = {}) {
  return (c) => { pushDiff({ projectId, jobId, ...c }); };
}

export function resetDiffs() { ring.length = 0; seq = 0; }
