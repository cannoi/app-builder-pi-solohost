# BROWSER_AUTOMATION_DESIGN.md — Honest Browser QA Integration

Existing core reused:
- `src/engineering/browser/agent.js` (`detectChromium`, `runBrowserAgent`)
- `src/qa/browser/engine.js` & `src/qa/browser/session.js`
- `src/preview.js` (iframe Element Picker `postMessage` bridge)

Unified Agent adapter:
- `src/agent/tools/project-intel-tools.js` → `runBrowserTool()` (`browser_check`)

## Security & Scope

- `allowBrowser` defaults to `false`.
- Only local loopback preview URLs (`http://127.0.0.1:<port>` or `http://localhost:<port>`) are allowed via `isLocalPreviewUrl()`. Remote URLs are rejected.
- `runBrowserAgent()` tests desktop (`1440×900`) and mobile (`390×844`) viewports, captures console/page/HTTP errors, checks accessibility basics, overflow, stuck spinners, and non-destructive interactions.

## Live Verification Evidence

- Detected executable: `/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell`
- Live `executeAgentTools({ actions: [{ tool: 'browser_check', baseUrl: 'http://127.0.0.1:3000', mobile: false }], allowBrowser: true })`:
  - `ok: true`, `status: "WARNING"`, `consoleErrors: []`, `executable: "chrome-headless-shell"`, `durationMs: 30228` (**PASS — real Chromium executed**).
- When Chromium binary is absent (e.g., minimal host), `browser_check` returns `{ ok: false, status: "NOT_AVAILABLE" }` (never a fake PASS).
- Interactive Preview UI Element Picker (`src/preview.js`) bridge protocol: **PASS** (unit tests).
