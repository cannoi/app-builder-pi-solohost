# Unified Agent Design

## Core Principles

1. **One Unified Loop (`runNativeToolLoop`)**: Replaces legacy text-only codegen/patch fallbacks with iterative native function calling (`tools` + `toolChoice: 'auto'` + `requireTools: true`).
2. **Strict Tool Capability Enforcement**:
   - `src/ai/hub/hub.js` filters and ranks models capable of tool calling for `TOOL_CALLING_TASKS` (`AGENT_CREATE`, `AGENT_EDIT`, `AGENT_REPAIR`, `IMPROVE`, `UPGRADE_WORKSHOP`, `AGENT_EXPLORER`, `SECURITY`, etc.) and tracks unsupported models via `markModelToolsUnsupported`.
   - `openai-compat.js`, `gemini.js`, and `deepseek.js` throw explicit `MODEL_TOOL_CALLING_UNSUPPORTED` errors when `requireTools: true` is passed to non-tool-capable endpoints/models rather than silently stripping `tools`.
3. **Read-Only Scoping for Planning & Diagnosis (`planOnly: true`)**:
   - Stripping all `WRITE_TOOL_NAMES` and `EXEC_TOOL_NAMES` inside `toolsFor()` (`src/agent/tool-schemas.js`) guarantees read-only safety for `planOnly` (`builder_chat`, `/api/chat`), `ask`, `diagnoseProject`, and `diagnoseUpgradeRequest`.
4. **Session & Resource Safety**:
   - `runNativeAgentSession` tracks browser session IDs opened during execution and closes every open browser session inside a `finally` block.
   - `native-tool-loop.js` enforces `maxIterations`, `maxToolCalls`, `maxWrites`, `maxConsecutiveFailures`, repeated identical batch detection, and concurrent execution of read-only tool calls within a turn.
5. **Visual Context Integration (`selectedElement`)**:
   - Preview element selection metadata (`tag`, `id`, `selector`, `classes`, `text`, `route`) flows from UI → `/api/chat` or `/api/projects/:id/chat` → `pipeline.js` → `runAgentEdit` / `diagnoseUpgradeRequest` / `inspect_selected_element`.
