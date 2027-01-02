# Full Source Root-Cause Analysis Report (v1.58.8)

Every fix below corresponds directly to a failure observed during live Playwright runs or targeted regression tests.

1. **Blueprint draft overwrite masking failing code during debugging (`src/jobs/pipeline.js:5196`)**
   - Root cause: Deterministic blueprint drafts ran even during `DIAGNOSE_AND_FIX` / `DEBUGGING`, overwriting real broken source files before the Builder could inspect them.
   - Fix: Skip blueprint draft overwrite (`effectiveBlueprint = null`) in debug/diagnose mode.
2. **Untouched frontend static error discarding valid backend fix (`src/jobs/pipeline.js:8559, 9500`)**
   - Root cause: When a backend task ran ahead of a pending frontend task, pre-existing frontend static errors caused the backend sandbox to be discarded.
   - Fix: Added `filterTaskRelevantStaticResult` to defer pre-existing frontend-only static errors when `deferFinalVerify` + `hasPendingDownstreamCodingTasks` are active and `!touchedFrontend`.
3. **Agent read/write deadlock on trimmed history (`src/agent/native-tool-loop.js`)**
   - Root cause: Trimmed read outputs (`...[trimmed N chars]`) remained in `collectVisibleReadKeys`, preventing `read_range` during `forceWriteTurn` when `search_replace` failed.
   - Fix: Exclude trimmed outputs from visible read keys and allow `read_range` recovery when `writesFailed > 0` or `activeStrategy === 'read_before_patch'`.
4. **ESM syntax error masking (`src/agent/ast-edit-guard.js:100`)**
   - Root cause: Falling back from `sourceType: 'module'` to `'script'` overwrote real line-level syntax errors with line-1 `import`/`export` errors.
   - Fix: Preserve `firstErr` when ESM parse fails.
5. **OpenRouter HTTP 403 spending limit misclassified (`src/ai/hub/errors.js:131`, `src/ai/hub/hub.js:2557`)**
   - Root cause: `"Key limit exceeded (total limit)"` fell into single-model `PERMISSION_DENIED`, triggering pointless sibling retries and reverse-proxy 502 timeouts.
   - Fix: Classify as account-wide `QUOTA_EXHAUSTED` (`subCode: 'KEY_LIMIT_EXCEEDED'`, `accountWide: true`) and skip sibling probes on exhausted keys.
6. **Gemini per-model HTTP 429 misclassified as `FREE_DAILY_LIMIT` or HTTP 402 (`src/ai/hub/errors.js:189-216`)**
   - Root cause: Google Gemini 429 messages mentioning `generativelanguage.googleapis.com` / `PerModel` and `"please check your plan and billing details"` poisoned the whole Gemini connection as account-wide `FREE_DAILY_LIMIT` or misleading `HTTP 402`.
   - Fix: Exclude `isPerModelFreeQuota` from both `FREE_DAILY_LIMIT` and `HTTP_402_BILLING_LIMIT`, keeping them as per-model `RATE_LIMITED` (HTTP 429).
7. **Healthy Gemini models unreachable when S/A models failed at runtime (`src/ai/hub/hub.js:2830`)**
   - Root cause: `enforceStrongModel` blocked `gemini-flash-lite-latest` (verified, ~461–1112ms, 100% success) even after all S/A candidates timed out or returned 404/429/503; the first draft of the failover check also had `allowWeakModel !== false` which was disabled by the default parameter `allowWeakModel = false`.
   - Fix: Add strict last-resort runtime failover ONLY after `>= 1` S/A/B candidate fails at runtime, never overriding locked selections, invalid keys, exhausted keys, or `AI_WEAK_MODEL_BLOCKED` when no strong model exists, and never triggering unauthorized paid fallback.
8. **Cross-provider 30-minute cooldown poisoning (`src/panel/service.js:1174`)**
   - Root cause: When OpenRouter returned `AI_QUOTA`, `PanelService` put Gemini on a 30-minute global cooldown even though Gemini only had a single-model timeout.
   - Fix: Skip multi-model providers (`openrouter`, `gemini`) whose per-model cooldowns are managed by Hub, and only cool down a provider when *that* provider returned `QUOTA_EXHAUSTED` / `RATE_LIMITED` / `429`.
9. **Misleading `AI_TOOL_CALLING_UNAVAILABLE` when providers were cooling down (`src/ai/hub/hub.js:2374`)**
   - Root cause: `cooldownProviders` check ran after `if (requireTools && configured.length)`, telling users with valid keys to "Add an API key".
   - Fix: Check `allHiddenByCooldown` first and throw `AI_RATE_LIMIT` with `retryAfterMs: 30_000`.
10. **Google `genie-4` selected for `generateContent` (`src/ai/hub/registry.js:29`, `errors.js:116`, `hub.js:2819`)**
    - Root cause: `genie-4` was not excluded by `NON_CHAT_MODEL_RE`, and its HTTP 400 `"only available through the Interactions API"` broke out of the Hub fallback loop.
    - Fix: Add `genie` to `NON_CHAT_MODEL_RE` and treat Interactions-API-only HTTP 400 errors as `MODEL_OR_ENDPOINT_UNAVAILABLE`.
11. **Missing `<script src="/app.js"></script>` missed by static QA (`src/testing/engine.js:369`)**
    - Root cause: `runStaticTests` checked unlinked CSS files (`public/*.css`) but not unlinked primary JS entry (`public/app.js`, `main.js`, `script.js`).
    - Fix: Added check `4e` in `runStaticTests`.
12. **Chat error card ignoring user message language (`public/app.js:3828`)**
    - Root cause: Quota/failure cards checked only `isVi` (UI shell locale) instead of matching Vietnamese user messages.
    - Fix: Compute `cardIsVi` from `isVi` or Vietnamese diacritics in `currentMessage`.
