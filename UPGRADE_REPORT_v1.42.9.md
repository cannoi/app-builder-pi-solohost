# UPGRADE REPORT — v1.42.9

## Root Causes Diagnosed (Why AI failed across multiple providers)
1. **30s HTTP Timeout on Full-App Generation (`src/ai/hub/hub.js`, `src/ai/hub/errors.js`)**: Large full-stack tool-calling turns (`AGENT_CREATE` generating 4–8 files) routinely take 35–75s on free/public providers and were aborted at 30s (`TimeoutError`), which `errors.js` misclassified as `NETWORK_ERROR` (triggering provider failover storms instead of transient retry handling).
2. **Missing Explicit Output Token Ceiling (`openai-compat.js`, `gemini.js`)**: Omitting `max_tokens` / `maxOutputTokens` caused providers (OpenRouter, Groq, Mistral, Nvidia, Gemini Flash) to truncate mid-way through `batch_write_files` JSON payloads, which `parseOpenAiToolArgs()` silently turned into `{}` — making `write_file` fail repeatedly with `"Unsafe path: "`.
3. **Contradictory Prompt & Oversized Context (`prompts.js`, `tool-schemas.js`)**: `SYSTEM_BUILD` was ~20KB (including SoloHost/GitHub FAQ docs) and `tool-schemas.js` injected ~14.5KB (30+ tools including DB probe, web search, compose inspectors), consuming ~6,000–8,000 input tokens before turn 1, while `codePrompt` said `"one call per file"` vs `CREATE_PREAMBLE`'s `batch_write_files`.
4. **Locked-Model Boundary Leaks (`hub.js`, `agent-create.js`, `pipeline.js`)**:
   - Calling `ai.complete({ task: 'AGENT_CREATE', requireTools: false })` had explicit `requireTools = false` silently overwritten back to `true` by `TOOL_CALLING_TASKS`.
   - `runAgentCreate` retried on a 2nd attempt / ran file-block fallback even when a locked model failed due to quota/rate-limit/unavailable, and overwrote accumulated `writes`/`aiCalls` when a second turn/attempt failed.
   - `pipeline.js` wrapped `generateCode` failures with `new Error(...)` without copying `code`, `lockedModelName`, `providerName`, `reasonCode`, `noFallback`, or `preservedFiles`.
5. **Reviewer Subagent Storm (`agent-mode.js`)**: `BUILDER_AGENT_REVIEW` defaulted to `'1'`, immediately firing 3 parallel reviewer LLM calls right after `runAgentCreate`, exhausting free-tier RPM/TPM before `testAndMaybeFix`.
6. **Preventable Post-Gen Quality Failures & Lost Drafts (`post-gen-normalizer.js`, `task-sandbox.js`)**: Apps missing `<meta name="viewport">`, missing form `<label>`/`aria-label`, missing `"type": "module"`, or missing `mkdirSync('data')` before `DatabaseSync` failed unnecessarily, and non-empty workspaces discarding failed jobs did not save staged diffs into `metadata/drafts/<token>`.

## Changes Implemented in v1.42.9
- **AI Hub & Providers (`src/ai/hub/errors.js`, `hub.js`, `gateway.js`, `openai-compat.js`, `providers/gemini.js`)**:
  - Added distinct transient `TIMEOUT` classification (`TimeoutError` / HTTP 408 / `AbortError`).
  - Raised `perAttemptCap` for codegen/tool tasks to **90s** (**120s** when single-model locked; up to **150s** explicit override) with **240s** total budget; kept interactive chat fast at 30s/60s.
  - Preserved explicit `requireTools: false` with empty tools so 1-shot file-block mode works cleanly.
  - Defaulted `max_tokens` / `maxOutputTokens` to **8192** on tool-calling/JSON codegen calls (with automatic HTTP 400 fallback to `4096`/omit if a strict model caps lower).
  - Enhanced `parseOpenAiToolArgs()` to handle pre-parsed object args, salvage complete `{ path, content }` entries from truncated `batch_write_files` payloads, and flag `__parseError` / `__truncated` cleanly.
- **Prompts & Agent Loop (`src/ai/prompts.js`, `tool-schemas.js`, `execute-bridge.js`, `native-tool-loop.js`, `agent-create.js`, `agent-mode.js`)**:
  - Trimmed `SYSTEM_BUILD` from ~20.2KB to **~4.3KB** (keeping full `SYSTEM` untouched for chat/diagnose/upgrade) and aligned `codePrompt()` with `batch_write_files`.
  - Added focused `profile: 'create'` (**14 core tools**, including `batch_write_files` + `create_sandbox_tool`/`list_sandbox_tools`/`run_sandbox_tool`) used only by `runAgentCreate`, leaving `runAgentEdit`/`runAgentRepair` full toolset intact.
  - Taught `runNativeToolLoop()` to surface `__parseError` / `__partialSalvage` hints without useless `executeTools` calls, and preserve full error metadata.
  - Updated `runAgentCreate()` to respect `lockPreferredModel` strictly (1 attempt, zero fallback/retry messages on fatal errors, locked-only file-block exclusively on non-tool-capable models) and accumulate/retain valid writes across turns.
  - Defaulted `BUILDER_AGENT_REVIEW` to opt-in (`'0'`) to eliminate free-tier RPM spikes after create.
- **Normalizer, Sandbox Recovery & Pipeline Error Wrapping (`src/jobs/post-gen-normalizer.js`, `src/projects/task-sandbox.js`, `src/jobs/pipeline.js`)**:
  - Added ESM `"type": "module"` alignment, expanded dependency pins, `<meta name="viewport">` + form `aria-label` injection, mobile CSS breakpoint fallback, and SQLite `data/` `mkdirSync` injection.
  - Preserved staged workspace diffs into `metadata/drafts/<token>` on failures/non-promoted runs even when `source/` already had files (`before.size > 0`), without promoting dirty files to `source/`.
  - Preserved structured `code`, `lockedModelName`, `providerName`, `reasonCode`, `noFallback`, `partialCheckpoint`, `preservedFiles`, and `draftDir` across `pipeline.js:generateCode`.
