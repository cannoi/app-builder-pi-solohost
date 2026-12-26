/**
 * Non-intrusive QA / Repair Cost Tracker (Phase 0+).
 * Uses AsyncLocalStorage so any nested QA path (playwright.js, agent.js,
 * packages/browser-agent, backend-qa.js, repair calls) reports real counts:
 * - aiCalls, promptBytes
 * - chromiumLaunches
 * - checksExecuted, duplicateChecks
 * - durationMs
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

export function createCostCollector(label = 'qa') {
  return {
    label,
    startedAt: Date.now(),
    aiCalls: 0,
    aiRepairCalls: 0,
    promptBytes: 0,
    maxPromptBytes: 0,
    chromiumLaunches: 0,
    checksExecuted: [],
    checkCounts: Object.create(null),
    duplicateChecks: 0,
    serverSpawns: 0,
    notes: [],
  };
}

export async function withCostTracking(collector, fn) {
  const c = collector || createCostCollector();
  return als.run(c, fn);
}

export function currentCostCollector() {
  return als.getStore() || null;
}

export function recordChromiumLaunch(source = 'unknown') {
  const c = als.getStore();
  if (!c) return;
  c.chromiumLaunches += 1;
  c.notes.push({ kind: 'chromium_launch', source, at: Date.now() - c.startedAt });
}

export function recordServerSpawn(source = 'unknown') {
  const c = als.getStore();
  if (!c) return;
  c.serverSpawns += 1;
  c.notes.push({ kind: 'server_spawn', source, at: Date.now() - c.startedAt });
}

export function recordAiCall({ task = '', promptBytes = 0, repair = false } = {}) {
  const c = als.getStore();
  if (!c) return;
  const bytes = Number(promptBytes || 0);
  c.aiCalls += 1;
  if (repair || /DEBUGGING|REPAIR/i.test(String(task))) c.aiRepairCalls += 1;
  c.promptBytes += bytes;
  if (bytes > c.maxPromptBytes) c.maxPromptBytes = bytes;
}

export function recordCheckRun(checkKey = 'unknown', source = 'unknown') {
  const c = als.getStore();
  if (!c) return;
  const k = String(checkKey || 'unknown');
  c.checksExecuted.push({ key: k, source, at: Date.now() - c.startedAt });
  c.checkCounts[k] = (c.checkCounts[k] || 0) + 1;
  if (c.checkCounts[k] > 1) {
    c.duplicateChecks += 1;
  }
}

export function snapshotCost(collector = null) {
  const c = collector || als.getStore();
  if (!c) {
    return {
      aiCalls: 0,
      aiRepairCalls: 0,
      promptBytes: 0,
      maxPromptBytes: 0,
      chromiumLaunches: 0,
      serverSpawns: 0,
      duplicateChecks: 0,
      checksCount: 0,
      durationMs: 0,
    };
  }
  return {
    label: c.label,
    aiCalls: c.aiCalls,
    aiRepairCalls: c.aiRepairCalls,
    promptBytes: c.promptBytes,
    maxPromptBytes: c.maxPromptBytes,
    chromiumLaunches: c.chromiumLaunches,
    serverSpawns: c.serverSpawns,
    duplicateChecks: c.duplicateChecks,
    checksCount: c.checksExecuted.length,
    checkCounts: { ...c.checkCounts },
    durationMs: Date.now() - c.startedAt,
  };
}

export default {
  createCostCollector,
  withCostTracking,
  currentCostCollector,
  recordChromiumLaunch,
  recordServerSpawn,
  recordAiCall,
  recordCheckRun,
  snapshotCost,
};
