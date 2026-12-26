# Upgrade Report — v1.33.0 Browser Agent Integration

## Done
1. **Package vendor:** `packages/browser-agent/` from `solohost-browser-agent-v1.0.0.zip` (ESM).
2. **Integration module:** `src/engineering/browser/browser-agent-integration.js`
   - `createBuilderBrowserAgent({ ai, cfg, evidenceDir })` injects App Builder LLM via `createLlmCompleteFromAi`
   - `normalizeBrowserAgentEvidence` for failure-class / evidence-pack compatible shape
   - `runBrowserAgentVerify` for plan-end optional Chromium check
3. **Panel tools:** schema `browser_agent` in `tool-schemas.js`; handler in `tools.js` (modes verify-error | test-app | action); evidence under `workspace/browser-agent-evidence/<slug>/`
4. **Prompts:** `[BROWSER AGENT PROTOCOL]` in `buildPanelChatSystem`
5. **Verification:** `runFullPlanVerify({ runBrowser, previewUrl, ai, cfg })` optional stage — skips cleanly if Playwright missing
6. **Playwright:** lazy import so package unit tests run without Chromium installed

## Preserved (not overwritten)
- `src/engineering/browser/agent.js` built-in QA path
- `src/testing/playwright.js` interactive preview checks
- Existing Panel read tools, missions, i18n, Unified default

## Tests run
| Suite | Result |
|-------|--------|
| `packages/browser-agent/tests/*.test.js` | **3/3 PASS** |
| `tests/acceptance/browser-agent-integration.test.js` | **4/4 PASS** |
| `tests/acceptance/*.test.js` (full) | **37/37 PASS** (after integration test included) |

## Environment dependencies (user host)
- `npx playwright install chromium` (or root `playwright` dependency)
- Running preview URL for live `browser_agent` calls

## Activation
```bash
npm ci
npx playwright install chromium   # once
AGENT_RUNTIME=unified node src/server.js
# Panel AI can call tool browser_agent with url + mode + goal
```
