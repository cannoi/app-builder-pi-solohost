# Local-first Provider & Streaming Upgrade — Report

Baseline: `v1.53.0-windows-zero-config-sandbox` supplied in this conversation. Package version intentionally remains `1.53.0`.

## 1. Platform decision
The repository is a Node.js ESM web application (`src/server.js`, `src/api/routes.js`, `public/`) and not an Electron/TypeScript application. There is no Electron package, Main/Preload process, `ipcMain`, `contextBridge`, `safeStorage`, or `utilityProcess`. Introducing Electron solely to satisfy IPC API names would be a platform migration and would break the current SoloHost deployment contract. Therefore the implementation uses backend HTTP/SSE transport rather than claiming to implement Electron IPC.

See `ARCHITECTURE_AUDIT_LOCAL_FIRST.md` for the pre-change map and current-state findings.

## 2. Implemented

### Provider layer and routing
- Added canonical `ModelRef` normalization (`Auto`, `provider/model`, and legacy `provider:model`).
- Added common `StreamChunk` variants: `text`, `reasoning`, `tool_call`, `usage`, `error`, `done`.
- Added `MessageNormalizer`, preserving system messages and tool-call structure while trimming oldest history against a model context budget.
- Added incremental SSE decoder with UTF-8-safe chunk boundaries.
- Added native streaming methods to `OpenAICompatProvider` for `/chat/completions` and `/responses`.
- OpenAI Responses event mapping covers output text, reasoning summary/text, function-call argument deltas/final arguments, usage, completion, incomplete and failure events.
- Added `AIProviderHub.stream()` using existing ranked candidates/health/cooldown/model-selection policy. It preserves a selected model when `explicitModel` is set and retries Auto candidates only before the first yielded chunk (429/502/503/504/timeouts and equivalent transient errors). It never merges partial output from two providers.
- Complete-only adapters are wrapped as a single-result AsyncIterable. This provides a common interface but is not native token streaming for Gemini, DeepSeek or Anthropic.
- Each hub stream chunk carries the selected provider/model/connection as `modelRef` metadata.

### Web streaming transport (Electron equivalent for this repository)
- Added `POST /api/ai/stream` using SSE, per-turn AbortController, `turnId`, monotonic `seq`, and bounded 32ms batching.
- Added `POST /api/ai/stream/:turnId/stop` to cancel one turn.
- Client disconnect cancels the associated turn. A reused turnId supersedes/cancels the earlier stream.
- Provider error messages are passed through provider-secret redaction before being sent to the renderer.

### Incremental block parser and safe apply boundary
- Added stateful parser with `PROSE`, `OPEN_TAG`, `IN_BLOCK`, `CLOSED_BLOCK`, and `INCOMPLETE` states, UTF-8 decoder, bounded buffer and close-tag lookahead.
- Supports `<builder-write path="...">`, `<builder-delete path="...">`, and `<builder-cmd>`.
- Parser never writes files. `previewDiff()` returns only `diff_ready` blocks; unfinished blocks become `error` and cannot be applied.
- Explicit apply stage writes files sequentially through temp-file + rename, rejects path traversal and symlink escapes, requires explicit `allowDelete` for deletes, and returns commands separately so the caller can run them only after writes complete.
- Unified Tool Adapter now recognizes complete builder-tag blocks. Incomplete blocks are not turned into write/delete/command actions.

## 3. Changed files
- `src/ai/hub/openai-compat.js`
- `src/ai/hub/hub.js`
- `src/ai/gateway.js`
- `src/api/routes.js`
- `src/agent/tool-adapter.js`
- `src/ai/streaming/contracts.js` (new)
- `src/ai/streaming/sse.js` (new)
- `src/ai/streaming/incremental-block-parser.js` (new)
- `src/ai/streaming/turn-stream.js` (new)
- `tests/local-first-streaming.test.js` (new)
- `ARCHITECTURE_AUDIT_LOCAL_FIRST.md` (pre-change audit)
- `LOCAL_FIRST_STREAMING_UPGRADE_REPORT.md` (this report)
- `CHANGELOG.md`
- `RELEASE_MANIFEST.json`
- `UPGRADE_MANIFEST.sha256`

No package dependency or lockfile change was needed. No package version bump was made.

## 4. Explicitly not completed / remaining risks
- No Electron migration. Consequently Electron IPC and Electron `safeStorage` are not present. Official Electron documentation describes `ipcMain`/`ipcRenderer` and `contextBridge` as process-separated Electron APIs; those processes do not exist in this product build.
- The existing credential vault remains AES-256-GCM with the default key file colocated under the app data directory. The current server does not return plaintext keys in `publicState`, and responses use masked values, but this is not equivalent to OS-backed DPAPI/Keychain/Linux Secret Service. On Linux, Electron's `safeStorage` backend can vary and can fall back to `basic_text`; that check would be mandatory in a future Electron edition.
- The existing Renderer chat/job UI has not yet been switched to consume `/api/ai/stream`. The backend route and hub streaming entry exist, but no claim is made that the visible main chat now renders streamed token deltas.
- Gemini, DeepSeek and Anthropic adapters remain complete-only; they are adapted to one-result AsyncIterable for compatibility, not native incremental tokens.
- `modelRef` is attached to streamed assistant chunks but is not yet persisted into every existing chat-history assistant turn. The current application does not expose a single unified conversation-history store at the provider boundary.
- The parser is chunk-capable and has been integrated into the complete-response Unified Tool Adapter fallback, but the new streaming endpoint does not yet feed its deltas into a fully rendered Artifact Card UI with `streaming/diff_ready/applied/error` states.
- `streamResponses` is opt-in via `streamApi: "responses"`; custom OpenAI-compatible endpoints may only implement `/chat/completions`. Ollama documents a subset of OpenAI API compatibility, so endpoint support must be probed/configured per server rather than assumed.
- The new SSE endpoints inherit the existing API deployment's authentication/origin model; a hardened remote multi-user deployment should add explicit user/session authorization and CSRF/origin controls before exposing these routes beyond a trusted local/private network.

## 5. Verification
- New streaming/parser tests: 16/16 PASS.
- The test suite run across the selected regression set reported 68 passing tests and 5 test-file failures caused by missing installed dependency `acorn` (`ERR_MODULE_NOT_FOUND`). These failures prevented those test files from loading; they are not reported as passes.
- `npm run build`: PASS (`node --check src/server.js`).
- `npm run lint`: NOT PASS in this environment because `acorn` is missing from `node_modules`; the lint script's AST check cannot load.
- Full `npm test`: NOT CERTIFIED for the same incomplete dependency installation.
- All modified JS modules were separately checked with `node --check`.
- No live API credentials were used; no real OpenAI/Ollama/LM Studio provider stream or deployed HTTP/SSE browser session was exercised.
- No Electron, PowerShell, Docker or external platform deployment test was applicable/performed.

## 6. Manual verification
1. Install dependencies with `npm ci` in a network-enabled environment.
2. Run `npm run build`, `npm run lint`, `npm test`.
3. Start the app and POST to `/api/ai/stream` with a unique `turnId`, a prompt, `modelRef: "Auto"`, and optionally `streamApi: "responses"` for an endpoint supporting `/responses`.
4. Confirm `ready` then `chunk` SSE events have increasing `seq`; send `/api/ai/stream/<turnId>/stop` and confirm the stream stops.
5. Send an incomplete `<builder-write>` through the parser: it must yield no preview diff. Send a complete block: it should appear in `previewDiff`; call explicit apply only after user approval.
6. Test `builder-delete` with and without explicit `allowDelete`; test a symlink pointing outside the project root; both protections must hold.

## 7. Official technical references reviewed
- Electron IPC: https://electronjs.org/docs/latest/tutorial/ipc
- Electron safeStorage (async API and Linux backend semantics): https://electronjs.org/docs/latest/api/safe-storage
- Ollama OpenAI compatibility: https://docs.ollama.com/api/openai-compatibility
- OpenAI Responses streaming events: https://developers.openai.com/api/reference/resources/responses/streaming-events/
