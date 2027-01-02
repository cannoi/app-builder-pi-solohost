# Architecture audit — local-first provider & streaming upgrade

Audit target: `app-builder-pi-solohost-v1.53.0-windows-autostart.zip` (extracted as supplied). This is an evidence-based repository inspection, not a claim of Electron runtime support.

## Platform map
- Runtime: Node.js ESM (`package.json`, Node >=22.5); `npm start`/`npm run dev` -> `src/server.js`.
- HTTP/API: `src/api/routes.js`; server/static renderer under `public/`.
- Renderer: `public/index.html`, `public/app.js`, `public/ai-hub-sdk.js`, `public/provider-center.js`.
- No Electron dependency, Main/Preload/Renderer process split, `ipcMain`, `ipcRenderer`, `contextBridge`, `safeStorage`, or `utilityProcess` was found in source/package manifest.
- Provider orchestration: `src/ai/gateway.js`; `src/ai/hub/hub.js`; adapters `src/ai/hub/openai-compat.js`, `src/ai/providers/gemini.js`, `src/ai/providers/deepseek.js`; credentials `src/ai/hub/credentials.js`; health/model metadata `health-status.js`, `registry.js`, `model-strength.js`, `engine-router.js`.
- API and state: `src/api/routes.js`; DB-backed `aiHub` setting; `src/storage/db.js`.
- Agent execution: `src/agent/tool-adapter.js`, `src/agent/file-block-fallback.js`, `src/agent/execute-bridge.js`, `src/agent/tools/`; engineering execution `src/engineering/executor/`, runtime `src/runtime/`.
- Existing server-sent event channel: `src/agent/ui-mount.js` `/api/agent/diffs/stream`, which streams diff notifications; this is not a model-token stream.

## Findings before changes
| Area | Evidence/current behavior | Risk/gap | Files |
|---|---|---|---|
| Secrets | `CredentialVault` encrypts entries with AES-256-GCM and stores ciphertext in `data/ai-provider-hub.credentials.json`; key defaults to colocated `data/ai-provider-hub.key` (0600). Hub public state masks key values. | Encrypted at rest, but key and ciphertext share the same data directory; not OS keychain/DPAPI/secret-service. `connect` and `discover` accept API key in HTTP POST body from UI. No Electron safeStorage exists to use. | `src/ai/hub/credentials.js`, `src/ai/hub/hub.js`, `src/api/routes.js`, `public/provider-center.js` |
| Logging | Secret redaction utility exists and adapters expose masked keys in metadata. | Need verify all logging callsites and reverse-proxy/body logging in deployments; cannot claim zero plaintext log exposure from static scan alone. | `src/ai/hub/credentials.js`, provider adapters, logger and route middleware |
| Provider abstraction | OpenAI-compatible adapter already supports configured `baseUrl`; Ollama/local compatibility is partially modeled; Gemini/DeepSeek have dedicated complete-only adapters. | No common typed `ModelRef`/`StreamChunk` contract. | `src/ai/hub/openai-compat.js`, `src/ai/providers/*.js`, `src/ai/gateway.js` |
| Auto routing | Hub has model ranking, health states, cooldowns, task complexity and candidate selection; gateway delegates to hub. | This is not yet a unified streaming router with first-byte failover semantics. | `src/ai/hub/hub.js`, `src/ai/hub/model-strength.js`, `src/ai/hub/health-status.js`, `src/ai/gateway.js` |
| Conversation/model switching | Most adapter `complete` signatures receive `prompt` and `system`; hub selects model per request. | No shared message-history normalizer/context-window truncator found in the common provider boundary; per-turn model provenance not enforced by a shared contract. | `src/ai/gateway.js`, `src/ai/hub/hub.js`, adapters |
| Streaming transport | `/api/agent/diffs/stream` uses SSE for diff events; no model-token streaming route/adapter found. | No monotonic turn sequence, explicit turn cancellation registry, or frame batching for model deltas. | `src/agent/ui-mount.js`, `src/api/routes.js`, `public/app.js` |
| File block parser | `parseFileBlocks` uses complete-response regex patterns; `writeFileBlocksToSandbox` writes directly to destination. | No incremental chunk state machine; no closing-marker requirement for chunked writes; duplicate paths replace earlier contents. | `src/agent/file-block-fallback.js`, `src/agent/tool-adapter.js`, `src/agent/agent-create.js` |
| Executor | Unified tool loop uses host-side tools and scoped execution. | Legacy text file-block fallback remains separate and writes files immediately once a complete response is parsed. | `src/agent/tool-adapter.js`, `src/agent/execute-bridge.js`, `src/agent/agent-create.js` |

## Non-negotiable platform decision
The requested Electron-specific APIs are inapplicable without converting the product to Electron. This upgrade must not silently introduce Electron or break SoloHost's Node/web deployment. Secret storage remains the existing Node vault; a future Electron desktop edition can wrap the same credential interface with async `safeStorage`, but that cannot be represented as implemented here.
