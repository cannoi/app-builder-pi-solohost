/**
 * Unified Model-Agnostic Tool-Calling Adapter (`src/agent/tool-adapter.js`).
 *
 * Bridges:
 *   1) Models WITH Native Tool Calling (`toolCalls` array)
 *   2) Models WITHOUT Native Tool Calling / weak text models (JSON envelope `toolCalls`/`tool_actions`,
 *      single-action JSON `{ "tool": "...", ... }`, or `=== FILE: path ===` file blocks)
 * into ONE canonical host-owned Unified Tool Contract — WITHOUT ever asking the AI to emit
 * Python/JS orchestration scripts and WITHOUT silently switching away from a user-locked model.
 */
import { extractJson } from '../utils/validate.js';
import { parseFileBlocks } from './file-block-fallback.js';
import { parseBuilderArtifacts } from '../ai/streaming/incremental-block-parser.js';
import { runNativeToolLoop } from './native-tool-loop.js';
import { executeAgentTools } from './execute-bridge.js';
import { toolsFor } from './tool-schemas.js';

export const NON_NATIVE_FALLBACK_CODES = new Set([
  'MODEL_TOOL_CALLING_UNSUPPORTED',
  'NO_TOOL_CALL',
]);

/**
 * Compact schema instructions taught ONLY when native tool calling is unsupported or unavailable.
 */
export function buildJsonToolEnvelopePrompt(tools = [], { allowWrite = true, allowExec = true } = {}) {
  const names = (Array.isArray(tools) ? tools : [])
    .map((t) => String(t?.name || '').trim())
    .filter(Boolean)
    .slice(0, 18);
  return [
    'UNIFIED JSON TOOL ADAPTER MODE (no native function-calling API needed):',
    'Execute steps strictly by returning JSON containing `"toolCalls"` matched to host tools (NEVER write control scripts or execute shell directly):',
    '```json',
    '{',
    '  "toolCalls": [',
    '    { "name": "<tool_name>", "args": { ... } }',
    '  ]',
    '}',
    '```',
    `Allowed tool names: ${names.join(', ') || 'list_files, read_file, read_range, search_text, search_replace, write_file, batch_write_files, run_command, finish'}.`,
    allowWrite ? 'For writing multiple files use batch_write_files({ files: [{ path, content, overwrite: true }] }) or write_file / search_replace.' : 'Read-only inspection mode: do not call write tools.',
    allowExec ? 'Verify changes with run_command (e.g. node --check / npm test) before calling finish({ summary }).' : '',
    'When completely done, call { "name": "finish", "args": { "summary": "..." } }.',
  ].filter(Boolean).join('\n');
}

/**
 * Normalize raw action / native tool call into canonical `{ tool, ...args }` action shape.
 */
export function normalizeUnifiedToolAction(item) {
  if (!item || typeof item !== 'object') return null;
  const tool = String(item.tool || item.name || '').trim().slice(0, 80);
  if (!tool) return null;
  const args = (item.args && typeof item.args === 'object' && !Array.isArray(item.args))
    ? item.args
    : ((item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)) ? item.arguments : {});
  const merged = { ...item, ...args, tool };
  delete merged.name;
  delete merged.args;
  delete merged.arguments;
  return merged;
}

/**
 * Parse ANY provider response (native toolCalls, JSON envelope, single tool JSON, or === FILE: path === blocks)
 * into canonical `{ source, actions, cleanedText }`.
 */
export function parseUnifiedToolResponse(res, { limit = 8, allowFileBlocks = true } = {}) {
  const native = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
  if (native.length) {
    return {
      source: 'native',
      cleanedText: String(res?.text || '').trim(),
      actions: native.map((c) => normalizeUnifiedToolAction(c)).filter(Boolean).slice(0, limit),
    };
  }

  const rawText = typeof res?.text === 'string' ? res.text : '';
  const obj = (res?.json && typeof res.json === 'object') ? res.json : extractJson(rawText);
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const rawList = obj.toolCalls || obj.tool_calls || obj.tool_actions || obj.actions || obj.tools;
    if (Array.isArray(rawList) && rawList.length) {
      const actions = rawList.map(normalizeUnifiedToolAction).filter(Boolean).slice(0, limit);
      if (actions.length) {
        return {
          source: 'json_envelope',
          cleanedText: String(rawText.replace(/```(?:json)?[\s\S]*?```/gi, '').trim()),
          actions,
        };
      }
    }
    // Single direct tool object `{ "tool": "read_file", "path": "..." }` or `{ "name": "write_file", "args": {...} }`
    if (obj.tool || obj.name) {
      const single = normalizeUnifiedToolAction(obj);
      if (single) {
        return {
          source: 'json_envelope',
          cleanedText: '',
          actions: [single],
        };
      }
    }
  }

  // Incremental builder-tag protocol (complete response only): no partial artifact is ever applied.
  if (rawText && /<builder-(?:write|delete|cmd)\b/i.test(rawText)) {
    const parsed = parseBuilderArtifacts(rawText);
    if (parsed.artifacts.length) {
      const actions = [];
      const writes = parsed.artifacts.filter((a) => a.type === 'write').map((a) => ({ path: a.path, content: a.content, overwrite: true }));
      if (writes.length) actions.push({ tool: 'batch_write_files', files: writes });
      for (const item of parsed.artifacts.filter((a) => a.type === 'delete')) actions.push({ tool: 'delete_file', path: item.path });
      for (const item of parsed.artifacts.filter((a) => a.type === 'cmd')) actions.push({ tool: 'run_command', command: item.content.trim() });
      if (actions.length) actions.push({ tool: 'finish', summary: `Parsed ${parsed.artifacts.length} complete builder artifact(s); partial blocks were not applied.` });
      if (actions.length) return { source: 'builder_tags', cleanedText: '', actions: actions.slice(0, limit) };
    }
  }

  // Last non-native textual fallback: === FILE: path === blocks mapped cleanly into batch_write_files + finish
  if (allowFileBlocks && rawText) {
    const blocks = parseFileBlocks(rawText);
    if (blocks.length > 0) {
      return {
        source: 'file_blocks',
        cleanedText: '',
        actions: [
          {
            tool: 'batch_write_files',
            files: blocks.map((b) => ({ path: b.path, content: b.content, overwrite: true })),
          },
          {
            tool: 'finish',
            summary: `Updated ${blocks.length} file(s) via unified file-block adapter.`,
          },
        ].slice(0, limit),
      };
    }
  }

  return { source: 'none', cleanedText: rawText.trim(), actions: [] };
}

/**
 * Wraps an `ai` adapter so models lacking native `tools` receive canonical JSON Tool Envelope
 * instructions and have their responses decoded back into native-shaped `toolCalls` WITHOUT altering
 * downstream Hub/Provider code or unlocking user-selected models!
 */
export function createNonNativeToolAiProxy(ai, scope = {}, { allowFileBlocks = true } = {}) {
  const scopeTools = toolsFor({
    allowWrite: Boolean(scope.allowWrite && !scope.planOnly),
    allowExec: Boolean(scope.allowExec && !scope.planOnly),
    includeIntel: Boolean(scope.includeIntel),
    allowWeb: Boolean(scope.allowWeb),
    allowBrowser: Boolean(scope.allowBrowser),
    allowDbProbe: Boolean(scope.allowDbProbe),
    planOnly: Boolean(scope.planOnly),
    profile: scope.profile || 'full',
  });
  const adapterGuide = buildJsonToolEnvelopePrompt(scopeTools, {
    allowWrite: Boolean(scope.allowWrite && !scope.planOnly),
    allowExec: Boolean(scope.allowExec && !scope.planOnly),
  });

  return {
    hub: ai?.hub,
    async complete(req = {}) {
      const promptWithGuide = `${req.prompt || ''}\n\n${adapterGuide}`;
      const res = await ai.complete({
        ...req,
        tools: null,
        toolChoice: null,
        requireTools: false,
        prompt: promptWithGuide,
      });
      const parsed = parseUnifiedToolResponse(res, {
        limit: 8,
        allowFileBlocks: allowFileBlocks && Boolean(scope.allowWrite && !scope.planOnly),
      });
      if (parsed.actions.length > 0) {
        return {
          ...res,
          toolCalls: parsed.actions.map(({ tool, ...rest }) => ({ name: tool, args: rest })),
          text: parsed.cleanedText,
          adapterSource: parsed.source,
        };
      }
      return res;
    },
  };
}

export function shouldFallbackToJsonToolAdapter(errOrResult) {
  if (!errOrResult) return false;
  const code = String(errOrResult.code || errOrResult.errorCode || errOrResult?.classify?.code || '').toUpperCase();
  if (NON_NATIVE_FALLBACK_CODES.has(code)) return true;
  const msg = String(errOrResult.message || errOrResult.error || '');
  return /does not support native tool calling|tool calling unsupported|function calling.*not supported|tools?.*unsupported/i.test(msg);
}

/**
 * Run unified agent session with automatic Non-Native Tool-Calling Adapter fallback:
 *  - Respects user model lock (never switches locked/free model to paid API).
 *  - Runs native mode first if supported; seamlessly falls back to JSON Tool Envelope on the SAME model
 *    when native tool calling is unsupported or ignored.
 */
export async function runModelAgnosticAgentSession({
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
  limits = {},
  signal = null,
  onProgress = () => {},
  onMemory = async () => {},
  onChange = null,
  snapshots = null,
  project = null,
  projects = null,
  selectedElement = null,
  avoidModels = [],
  profile = 'full',
  preferOverwrite = false,
  preferredTier = 'auto',
  preferStrongModel = false,
  allowModelEscalation = true,
  lockModel = null,
  expandWorkspace = false,
  allowTemplateRedesign = false,
  forceJsonAdapter = false,
} = {}) {
  const scope = {
    allowWrite,
    allowExec,
    includeIntel,
    allowWeb,
    allowBrowser,
    allowDbProbe,
    planOnly,
    profile,
  };
  const executeTools = (actions, meta = {}) => executeAgentTools({
    sourceDir,
    actions,
    allowWrite: allowWrite && !planOnly,
    allowExec: allowExec && !planOnly,
    allowWeb,
    allowBrowser,
    allowDbProbe,
    onChange,
    signal,
    snapshots,
    project,
    projects,
    selectedElement,
    preferOverwrite: Boolean(preferOverwrite) || (Boolean(allowWrite) && !planOnly),
    isWeakModel: Boolean(meta?.isWeakModel),
    allowTemplateRedesign: Boolean(allowTemplateRedesign),
  });

  if (!forceJsonAdapter) {
    try {
      const nativeRes = await runNativeToolLoop({
        ai,
        executeTools,
        prompt,
        system,
        task,
        projectId,
        ...scope,
        preferredTier,
        preferStrongModel,
        allowModelEscalation,
        lockModel,
        expandWorkspace,
        allowTemplateRedesign,
        avoidModels,
        strictTools: true,
        limits,
        signal,
        onProgress,
        onMemory,
      });
      if (nativeRes.ok || !shouldFallbackToJsonToolAdapter(nativeRes)) {
        return nativeRes;
      }
      // Fall through only when zero writes were applied and provider/model lacked native tools
      if ((nativeRes.writesChanged || 0) > 0) return nativeRes;
      onProgress({ type: 'agent_guard', reason: 'non_native_tool_adapter_fallback', priorStopReason: nativeRes.stopReason });
    } catch (err) {
      if (!shouldFallbackToJsonToolAdapter(err)) throw err;
      onProgress({ type: 'agent_guard', reason: 'non_native_tool_adapter_fallback', errorCode: err?.code || 'MODEL_TOOL_CALLING_UNSUPPORTED' });
    }
  }

  // Fallback uses the EXACT SAME locked/selected provider & model via JSON Tool Envelope
  const proxyAi = createNonNativeToolAiProxy(ai, scope, { allowFileBlocks: true });
  const fallbackRes = await runNativeToolLoop({
    ai: proxyAi,
    executeTools,
    prompt,
    system,
    task,
    projectId,
    ...scope,
    preferredTier,
    preferStrongModel,
    allowModelEscalation,
    lockModel,
    expandWorkspace,
    allowTemplateRedesign,
    avoidModels,
    strictTools: false,
    limits,
    signal,
    onProgress,
    onMemory,
  });
  return {
    ...fallbackRes,
    protocol: fallbackRes.ok ? 'json_envelope_adapter' : fallbackRes.protocol,
    nonNativeAdapterUsed: true,
  };
}

export default {
  NON_NATIVE_FALLBACK_CODES,
  buildJsonToolEnvelopePrompt,
  normalizeUnifiedToolAction,
  parseUnifiedToolResponse,
  createNonNativeToolAiProxy,
  shouldFallbackToJsonToolAdapter,
  runModelAgnosticAgentSession,
};
