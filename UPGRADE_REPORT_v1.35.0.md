# Upgrade Report — v1.35.0 Browser Agent Orchestration

## Files changed
| File | Change |
|------|--------|
| `src/agent/verification-orchestrator.js` | Honest browser errors; optional `runBrowserRepairLoop` via `autoBrowserRepair` + `aiRepair`; soft `BROWSER_UNAVAILABLE` |
| `src/engineering/orchestrator/repair-loop.js` | Optional `browserRepair` + `previewUrl` post-hook calling `runBrowserRepairLoop` |
| `packages/browser-agent/src/runner/playwright-runner.js` | type/click/extract fallbacks; interactive elements up to 100 prioritized; extract stores data |
| `packages/browser-agent/src/bridge/app-builder-bridge.js` | Pass `allowDestructive` |
| `src/panel/tool-schemas.js` | `allowDestructive` on `browser_agent` |
| `src/panel/tools.js` | Forward `allowDestructive` to agent.execute |
| `tests/acceptance/browser-agent-upgrade.test.js` | Honesty + schema tests |

## Defaults
- `maxRepairAttempts = 3`
- `allowDestructive = false`
- Silent skip of browser failures **removed**

## Tests
See package output in release notes.
