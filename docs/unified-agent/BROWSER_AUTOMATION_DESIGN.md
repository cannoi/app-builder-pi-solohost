# Browser Automation Design (`src/qa/browser/session.js` + `src/agent/tools/project-intel-tools.js`)

## Tool Surface

- **One-shot health/smoke verification**: `browser_check`
- **Interactive Playwright Session Tools** (13 tools wired into `BROWSER_TOOL_NAMES` in `project-intel-tools.js`, backed by the 12 core session actions in `src/qa/browser/session.js` plus combined `browser_console_network` telemetry):
  - Lifecycle: `browser_start`, `browser_close`
  - Navigation & Input: `browser_navigate`, `browser_click`, `browser_fill`, `browser_select`, `browser_submit`, `browser_scroll`
  - Inspection & Assertions: `browser_screenshot`, `browser_console`, `browser_network`, `browser_console_network`, `browser_assert`

## Security & Resource Lifecycle

1. **Loopback-Only Browser URL Guard**:
   - `browser_start` and `browser_navigate` validate URLs with loopback-only SSRF enforcement (`127.0.0.1` / `localhost` / `[::1]` only), rejecting public domains (`example.com`), private LANs, and metadata endpoints.
2. **Automatic Cleanup Guarantee**:
   - `runNativeAgentSession` registers every opened `sessionId` via `trackSession` and closes all open Playwright sessions in a `finally` block even when the agent throws or stops without calling `browser_close`.
3. **Honest Availability Reporting**:
   - Never fakes Chromium passes: when `allowBrowser` is `false` or Chromium binary is missing, returns `ok: false` / `NOT_AVAILABLE` with actionable details.
