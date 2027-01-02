# @solohost/browser-agent

Standalone Browser Agent package extracted and adapted for **App Builder for Pi SoloHost** (`app-builder-pi-solohost`).

## Structure
- `src/index.js`: Main entry exporting runner, planner, tool schema, prompt, and App Builder bridge.
- `src/planner/planner.js`: Step-by-step action planner with alias normalization and prompt-injection fencing.
- `src/runner/playwright-runner.js`: Real Chromium runner supporting `verify-error`, `test-app`, and `action` modes with console/page/network error capture and screenshots.
- `src/bridge/app-builder-bridge.js`: Ready-to-wire tool schema, system prompt, and `createAppBuilderBrowserBridge` adapter for App Builder.

## Quick Integration in App Builder
1. Extract this package into `packages/browser-agent/` inside `app-builder-pi-solohost`.
2. Import `createAppBuilderBrowserBridge` from `../../packages/browser-agent/src/index.js`.
3. Pass App Builder's LLM completion callback into `createAppBuilderBrowserBridge({ llmComplete })` and register `bridge.toolSchema` + `bridge.execute` in your tool/verification pipeline.
