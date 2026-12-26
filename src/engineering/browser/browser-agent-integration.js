/**
 * App Builder integration for @solohost/browser-agent.
 * Wraps createAppBuilderBrowserBridge with App Builder LLM + evidence conventions.
 * Does not replace engineering/browser/agent.js — that path remains for built-in QA.
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  createAppBuilderBrowserBridge,
  BROWSER_AGENT_TOOL_SCHEMA,
  BROWSER_AGENT_SYSTEM_PROMPT,
} from '../../../packages/browser-agent/src/index.js';
import { redactText } from '../../panel/redact.js';
import { pruneBrowserEvidence } from './browser-repair-loop.js';

export { BROWSER_AGENT_TOOL_SCHEMA, BROWSER_AGENT_SYSTEM_PROMPT };
export { BROWSER_TOOL_NAMES, runBrowserTool, closeAllBrowserSessions } from '../../qa/browser/session.js';

/**
 * Build llmComplete adapter from App Builder AI gateway.
 * Accepts either { callJson } or { complete } style clients.
 */
export function createLlmCompleteFromAi(ai, { language = 'en' } = {}) {
  if (!ai) return null;
  return async function llmComplete({ system, prompt, schema } = {}) {
    const messages = [
      system ? { role: 'system', content: String(system) } : null,
      { role: 'user', content: String(prompt || '') },
    ].filter(Boolean);
    try {
      if (typeof ai.callJson === 'function') {
        const r = await ai.callJson({
          messages,
          schema: schema || undefined,
          temperature: 0.1,
          maxTokens: 1200,
        });
        return r?.json || r?.data || r;
      }
      if (typeof ai.complete === 'function') {
        const text = await ai.complete({ messages, temperature: 0.1, maxTokens: 1200 });
        if (typeof text === 'string') {
          try { return JSON.parse(text); } catch { return { raw: text }; }
        }
        return text;
      }
      if (typeof ai.call === 'function') {
        const r = await ai.call({ messages, temperature: 0.1, maxTokens: 1200 });
        const text = r?.text || r?.content || '';
        try { return JSON.parse(text); } catch { return { raw: text }; }
      }
    } catch (err) {
      return { error: String(err?.message || err).slice(0, 400), code: err?.code || 'LLM_ERROR' };
    }
    return null;
  };
}

/**
 * Normalize browser_agent result into Panel/evidence-friendly shape for failure-class & repair loops.
 */
export function normalizeBrowserAgentEvidence(result = {}) {
  const consoleErrors = Array.isArray(result.consoleErrors) ? result.consoleErrors : [];
  const pageErrors = Array.isArray(result.pageErrors) ? result.pageErrors : [];
  const failedRequests = Array.isArray(result.failedRequests) ? result.failedRequests : [];
  const screenshots = Array.isArray(result.screenshots) ? result.screenshots : [];
  const ok = result.ok !== false && !result.error;
  const hardErrors = [];
  for (const e of pageErrors.slice(0, 8)) hardErrors.push({ code: 'PAGE_ERROR', message: redactText(String(e).slice(0, 300)) });
  for (const e of consoleErrors.slice(0, 8)) {
    // Soft-noise already filtered in runner when possible; keep as evidence
    hardErrors.push({ code: 'CONSOLE_ERROR', message: redactText(String(e).slice(0, 300)) });
  }
  for (const e of failedRequests.filter((x) => Number(x.status || 0) >= 400).slice(0, 8)) {
    hardErrors.push({
      code: 'HTTP_ERROR',
      message: redactText(`${e.status || ''} ${e.url || e.error || ''}`.trim().slice(0, 300)),
    });
  }
  const navError = result.errors?.navigationError || (result.failureClass === 'navigation_failed' ? result.summary : null);
  if (navError) hardErrors.push({ code: 'NAVIGATION_FAILED', message: redactText(String(navError).slice(0, 300)) });
  return {
    ok,
    // v1.35.1: keep the runner's classification so repair loops can stop honestly (needs_confirmation / navigation_failed)
    failureClass: result.failureClass || null,
    needsConfirmation: result.needsConfirmation === true,
    plannerDegraded: result.plannerDegraded || null,
    mode: result.mode || null,
    url: result.url || result.finalUrl || null,
    summary: result.summary || result.goal || (ok ? 'Browser agent completed' : 'Browser agent reported issues'),
    consoleErrors,
    pageErrors,
    failedRequests,
    domSummary: result.domSummary || null,
    screenshots,
    history: Array.isArray(result.history) ? result.history.slice(-20) : [],
    errors: hardErrors,
    status: ok ? (hardErrors.length ? 'warning' : 'passed') : 'failed',
    evidenceKind: 'browser_agent',
    raw: result,
  };
}

/**
 * Create a ready-to-use bridge bound to App Builder AI + evidence directory.
 */
export function createBuilderBrowserAgent({
  ai = null,
  evidenceDir = null,
  cfg = null,
  language = 'en',
} = {}) {
  const dir = evidenceDir
    || (cfg?.workspaceDir ? path.join(cfg.workspaceDir, 'browser-agent-evidence') : path.join(process.cwd(), 'data', 'browser-agent-evidence'));
  const llmComplete = createLlmCompleteFromAi(ai, { language });
  const bridge = createAppBuilderBrowserBridge({ llmComplete, evidenceDir: dir });

  return {
    toolSchema: bridge.toolSchema,
    systemPrompt: bridge.systemPrompt,
    evidenceDir: dir,
    async execute(params = {}) {
      const result = await bridge.execute({
        ...params,
        evidenceDir: params.evidenceDir || dir,
      });
      // Best-effort retention: keep disk bounded
      try { await pruneBrowserEvidence(path.dirname(dir), { keepPerProject: 8, maxAgeDays: 14 }); } catch { /* ignore */ }
      return normalizeBrowserAgentEvidence(result);
    },
  };
}

/**
 * Optional verify step for repair loops: open preview URL with mode verify-error.
 * maxRepairAttempts is enforced by the caller.
 */
export async function runBrowserAgentVerify(url, {
  ai = null,
  cfg = null,
  goal = 'Verify preview render, console, and network errors',
  timeoutMs = 20000,
  evidenceDir = null,
} = {}) {
  const agent = createBuilderBrowserAgent({ ai, cfg, evidenceDir });
  return agent.execute({
    url,
    mode: 'verify-error',
    goal,
    timeoutMs,
    maxSteps: 6,
    captureScreenshot: true,
  });
}

export { DEFAULT_MAX_REPAIR_ATTEMPTS, runBrowserRepairLoop, packBrowserEvidenceForRepair } from './browser-repair-loop.js';

export default {
  createBuilderBrowserAgent,
  createLlmCompleteFromAi,
  normalizeBrowserAgentEvidence,
  runBrowserAgentVerify,
  BROWSER_AGENT_TOOL_SCHEMA,
  BROWSER_AGENT_SYSTEM_PROMPT,
};
