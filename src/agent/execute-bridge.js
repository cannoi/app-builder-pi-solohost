/**
 * Unified bridge for host-owned agent tool execution.
 * Call sites should prefer this over raw runAgentTools so allowWrite / limits /
 * permission checks / structured envelopes stay consistent across every tool family.
 */
import { runAgentTools, AGENT_TOOL_CATALOG } from '../ai/agent-tools.js';
import { runToolAgentLoop, DEFAULT_AGENT_LIMITS } from './tool-loop.js';
import { compactToolTranscript } from './context-compaction.js';
import { runNativeToolLoop } from './native-tool-loop.js';
import { diffRecorder } from './diff-stream.js';
import { normalizeToolResult } from './tool-catalog.js';
import { isIdempotentTool } from '../jobs/fault.js';
import { WEB_TOOL_NAMES, runWebResearchTool } from './tools/web-research.js';
import {
  INTEL_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
  DB_TOOL_NAMES,
  runIntelTool,
  runBrowserTool,
  runDbProbeTool,
} from './tools/project-intel-tools.js';
import {
  SANDBOX_TOOL_NAMES,
  SANDBOX_READ_TOOL_NAMES,
  listCustomSandboxToolNames,
  runSandboxTool,
} from './tools/sandbox-tools.js';
import { browserClose } from '../qa/browser/session.js';
import {
  createNonNativeToolAiProxy,
  shouldFallbackToJsonToolAdapter,
  parseUnifiedToolResponse,
  buildJsonToolEnvelopePrompt,
  runModelAgnosticAgentSession,
} from './tool-adapter.js';

export { AGENT_TOOL_CATALOG, DEFAULT_AGENT_LIMITS, parseUnifiedToolResponse, buildJsonToolEnvelopePrompt, runModelAgnosticAgentSession };

const WEB_SET = new Set(WEB_TOOL_NAMES);
const INTEL_SET = new Set(INTEL_TOOL_NAMES);
const BROWSER_SET = new Set(BROWSER_TOOL_NAMES);
const DB_SET = new Set(DB_TOOL_NAMES);
const SANDBOX_SET = new Set(SANDBOX_TOOL_NAMES);

/**
 * Execute a batch of mixed native agent tools through the single host-owned bridge.
 */
export async function executeAgentTools(opts = {}) {
  const {
    sourceDir,
    actions = [],
    allowWrite = false,
    allowExec = false,
    allowWeb = false,
    allowBrowser = false,
    allowDbProbe = false,
    onChange = null,
    maxActions = 12,
    signal = null,
    fetchImpl,
    snapshots = null,
    project = null,
    projects = null,
    selectedElement = null,
    previewCookies = null,
    trackSession = null,
    /** A1: allow write_file to overwrite existing files in create/continue flows */
    preferOverwrite = false,
    /** When true, runAgentTools protects critical existing files from wholesale weak-model write_file overwrites. */
    isWeakModel = false,
    /** When true, allows first-run starter UI redesign overwrites while protecting server/infra files. */
    allowTemplateRedesign = false,
  } = opts;
  const batch = Array.isArray(actions) ? actions.slice(0, maxActions) : [];
  if (!batch.length) return [];

  const results = [];
  const tagResultOrigin = (r, toolName) => {
    if (!r || r.ok !== false || r.origin) return r;
    const errCode = String(r.code || '').toUpperCase();
    const isEnv = ['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EADDRINUSE', 'ENV_SANDBOX_UNAVAILABLE'].includes(errCode)
      || /\b(EACCES|ENOSPC|EROFS|EPERM)\b/.test(String(r.error || ''));
    return { ...r, origin: isEnv ? 'env' : 'tool', tool: r.tool || toolName };
  };
  for (const action of batch) {
    const tool = String(action?.tool || '').trim();
    const runSingle = async () => {
      const started = Date.now();
      if (WEB_SET.has(tool)) {
        if (!allowWeb) {
          return tagResultOrigin(normalizeToolResult(tool, { ok: false, error: 'Web research tools are disabled in this agent scope.' }), tool);
        }
        const r = await runWebResearchTool(action, { signal, fetchImpl });
        return tagResultOrigin(normalizeToolResult(tool, r, { durationMs: Date.now() - started }), tool);
      }
      if (BROWSER_SET.has(tool)) {
        const r = await runBrowserTool(action, { allowBrowser, signal, project, projects, trackSession });
        return tagResultOrigin(normalizeToolResult(tool, r, { durationMs: Date.now() - started }), tool);
      }
      if (DB_SET.has(tool)) {
        const r = await runDbProbeTool(action, { sourceDir, allowDbProbe });
        return tagResultOrigin(normalizeToolResult(tool, r, { durationMs: Date.now() - started }), tool);
      }
      if (!sourceDir) {
        return tagResultOrigin(normalizeToolResult(tool || 'error', { ok: false, error: 'sourceDir required' }), tool);
      }
      if (INTEL_SET.has(tool)) {
        const r = await runIntelTool(action, { sourceDir, project, projects, selectedElement, previewCookies });
        return tagResultOrigin(normalizeToolResult(tool, r, { durationMs: Date.now() - started }), tool);
      }
      if (SANDBOX_SET.has(tool)) {
        const r = await runSandboxTool(action, {
          sourceDir,
          allowWrite,
          allowExec,
          onChange,
          snapshots,
          project,
          projects,
          preferOverwrite,
          isWeakModel,
          allowTemplateRedesign,
        });
        return tagResultOrigin(normalizeToolResult(tool, r, { durationMs: Date.now() - started }), tool);
      }
      const [single] = await runAgentTools({
        sourceDir,
        actions: [action],
        allowWrite,
        allowExec,
        onChange,
        maxActions: 1,
        snapshots,
        project,
        preferOverwrite,
        isWeakModel,
        allowTemplateRedesign,
      });
      return tagResultOrigin(normalizeToolResult(tool || single?.tool, single || { ok: false, error: 'no result' }, { durationMs: Date.now() - started }), tool);
    };

    try {
      let out = await runSingle();
      if (out?.ok === false && isIdempotentTool(tool) && (out.retryable === true || /timeout|ETIMEDOUT|ECONNRESET|EBUSY/i.test(String(out.error || out.code || '')))) {
        const retried = await runSingle().catch(() => null);
        if (retried && typeof retried === 'object') out = retried;
      }
      results.push(out);
    } catch (err) {
      if (isIdempotentTool(tool) && ['ETIMEDOUT', 'ECONNRESET', 'EBUSY', 'TOOL_TIMEOUT'].includes(String(err?.code || '').toUpperCase())) {
        try {
          const retried = await runSingle();
          results.push(retried);
          continue;
        } catch (retryErr) {
          err = retryErr;
        }
      }
      if (err && typeof err === 'object' && !err.origin) {
        err.origin = ['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes(String(err.code || '').toUpperCase()) ? 'env' : 'tool';
      }
      throw err;
    }
  }

  return results;
}

/**
 * Run a full tool agent loop with consistent defaults.
 */
export async function runAgentSession({
  sourceDir,
  prompt,
  callModel,
  allowWrite = false,
  allowExec = false,
  planOnly = false,
  limits = {},
  onProgress,
  onMemory,
  validateJson,
} = {}) {
  const executeTools = async (actions) => {
    const results = await executeAgentTools({ sourceDir, actions, allowWrite: allowWrite && !planOnly, allowExec: allowExec && !planOnly });
    return results;
  };

  const loop = await runToolAgentLoop({
    callModel,
    executeTools,
    prompt,
    validateJson,
    onProgress,
    onMemory,
    limits: { ...DEFAULT_AGENT_LIMITS, ...limits },
    planOnly,
  });

  // Attach compacted transcript for cheaper follow-ups
  return {
    ...loop,
    transcriptCompact: compactToolTranscript(loop.transcript || [], 4),
  };
}

/** Tools safe during Plan mode (no writes). */
export const READ_ONLY_TOOLS = new Set([
  'list_files',
  'list_directory',
  'search_text',
  'grep',
  'read_file',
  'read_range',
  'inspect_package',
  'inspect_compose',
  'inspect_config_options',
  'inspect_diff',
  ...INTEL_TOOL_NAMES.filter((n) => n !== 'start_preview' && n !== 'preview_request'),
  ...WEB_TOOL_NAMES,
  ...DB_TOOL_NAMES,
  ...SANDBOX_READ_TOOL_NAMES,
]);

export function filterReadOnlyActions(actions = []) {
  return (Array.isArray(actions) ? actions : []).filter((a) => READ_ONLY_TOOLS.has(String(a?.tool || '')));
}

/**
 * Sequential specialist flow (lightweight, not parallel subagents):
 * 1) Plan-only research loop (read tools)
 * 2) Optional edit loop with allowWrite when plan is accepted by caller
 */
export async function runResearchThenEditSession({
  sourceDir,
  researchPrompt,
  editPrompt,
  callModel,
  approved = false,
  limits = {},
  onProgress,
  onMemory,
  validateJson,
} = {}) {
  const research = await runAgentSession({
    sourceDir,
    prompt: researchPrompt,
    callModel,
    allowWrite: false,
    planOnly: true,
    limits,
    onProgress,
    onMemory,
    validateJson,
  });

  if (!approved) {
    return { phase: 'research', research, edit: null };
  }

  const edit = await runAgentSession({
    sourceDir,
    prompt: editPrompt || researchPrompt,
    callModel,
    allowWrite: true,
    planOnly: false,
    limits,
    onProgress,
    onMemory,
    validateJson,
  });

  return { phase: 'edit', research, edit };
}

/**
 * Native tool-calling session (preferred). Uses ai.complete({ tools }) through the gateway.
 * Writes stream live diffs (diff-stream.js) tagged with projectId/jobId for the UI.
 */
export async function runNativeAgentSession({
  ai,
  sourceDir,
  prompt,
  system = '',
  task = 'AGENT_LOOP',
  projectId = null,
  jobId = null,
  allowWrite = false,
  allowExec = false,
  includeIntel = false,
  allowWeb = false,
  allowBrowser = false,
  allowDbProbe = false,
  planOnly = false,
  strictTools = undefined,
  limits = {},
  signal = null,
  onProgress,
  onMemory,
  onChange = null,
  fetchImpl,
  snapshots = null,
  project = null,
  projects = null,
  selectedElement = null,
  avoidModels = [],
  profile = 'full',
  /** A1: enable overwrite for write_file in create/continue so existing files never deadlock */
  preferOverwrite = false,
  preferredTier = 'auto',
  preferStrongModel = false,
  allowModelEscalation = true,
  lockModel = null,
  expandWorkspace = false,
  allowTemplateRedesign = false,
  allowNonNativeFallback = false,
} = {}) {
  const effectiveStrictTools = strictTools === undefined ? Boolean(allowWrite || allowExec) : Boolean(strictTools);
  const record = diffRecorder({ projectId, jobId });
  const change = (c) => { record(c); if (typeof onChange === 'function') { try { onChange(c); } catch { /* ignore */ } } };
  const openedBrowserSessions = new Set();
  const previewCookies = new Map();
  const trackSession = (sid) => { if (sid) openedBrowserSessions.add(String(sid)); };
  // Create/continue: default overwrite on so write_file never deadlocks against existing files
  const effectivePreferOverwrite = Boolean(preferOverwrite) || (Boolean(allowWrite) && !planOnly);
  const executeTools = (actions, meta = {}) => executeAgentTools({
    sourceDir,
    actions,
    allowWrite: allowWrite && !planOnly,
    allowExec: allowExec && !planOnly,
    allowWeb,
    allowBrowser,
    allowDbProbe,
    onChange: change,
    signal,
    fetchImpl,
    snapshots,
    project,
    projects,
    selectedElement,
    previewCookies,
    trackSession,
    preferOverwrite: effectivePreferOverwrite,
    isWeakModel: Boolean(meta?.isWeakModel),
    allowTemplateRedesign: Boolean(allowTemplateRedesign),
  });
  const commonOpts = {
    sourceDir,
    prompt,
    system,
    task,
    projectId,
    allowWrite,
    allowExec,
    includeIntel,
    allowWeb,
    allowBrowser,
    allowDbProbe,
    planOnly,
    profile,
    preferredTier,
    preferStrongModel,
    allowModelEscalation,
    lockModel,
    expandWorkspace,
    allowTemplateRedesign,
    avoidModels,
    limits,
    signal,
    getCustomTools: () => listCustomSandboxToolNames({ sourceDir, project, projects }),
    onProgress,
    onMemory,
  };
  try {
    let loop;
    try {
      loop = await runNativeToolLoop({
        ...commonOpts,
        ai,
        executeTools,
        strictTools: effectiveStrictTools,
      });
    } catch (err) {
      if (!allowNonNativeFallback || signal?.aborted || !shouldFallbackToJsonToolAdapter(err)) {
        throw err;
      }
      if (typeof onProgress === 'function') {
        onProgress({ type: 'agent_guard', reason: 'non_native_tool_adapter_fallback', errorCode: err?.code || 'MODEL_TOOL_CALLING_UNSUPPORTED' });
      }
      const proxyAi = createNonNativeToolAiProxy(ai, commonOpts, { allowFileBlocks: true });
      loop = await runNativeToolLoop({
        ...commonOpts,
        ai: proxyAi,
        executeTools,
        strictTools: false,
      });
      loop = { ...loop, protocol: loop.ok ? 'json_envelope_adapter' : loop.protocol, nonNativeAdapterUsed: true };
    }
    if (allowNonNativeFallback && !loop.ok && (loop.writesChanged || 0) === 0 && shouldFallbackToJsonToolAdapter(loop) && !loop.nonNativeAdapterUsed && !signal?.aborted) {
      if (typeof onProgress === 'function') {
        onProgress({ type: 'agent_guard', reason: 'non_native_tool_adapter_fallback', priorStopReason: loop.stopReason });
      }
      const proxyAi = createNonNativeToolAiProxy(ai, commonOpts, { allowFileBlocks: true });
      const retryLoop = await runNativeToolLoop({
        ...commonOpts,
        ai: proxyAi,
        executeTools,
        strictTools: false,
      });
      if (retryLoop.ok || (retryLoop.writesChanged || 0) > 0) {
        loop = { ...retryLoop, protocol: retryLoop.ok ? 'json_envelope_adapter' : retryLoop.protocol, nonNativeAdapterUsed: true };
      }
    }
    return { ...loop, transcriptCompact: compactToolTranscript(loop.transcript || [], 4) };
  } finally {
    for (const sid of openedBrowserSessions) {
      await browserClose({ sessionId: sid }).catch(() => {});
    }
  }
}
