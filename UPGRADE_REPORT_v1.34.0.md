# Upgrade Report — v1.34.0 Browser Agent Closed Loop

## New / changed files
| File | Role |
|------|------|
| `packages/browser-agent/src/planner/planner.js` | Natural-language step resolution, smart assertions, destructive detection |
| `packages/browser-agent/src/runner/playwright-runner.js` | Uses planner heuristics, UI findings (blank/overflow/spinner), richer DOM selectors |
| `packages/browser-agent/src/index.js` | Export new planner helpers |
| `src/engineering/browser/browser-repair-loop.js` | **Closed loop** verify→repair→re-verify, `maxRepairAttempts=3`, fingerprint stop |
| `src/engineering/browser/browser-agent-integration.js` | Redaction on evidence, prune evidence dirs, re-exports repair API |
| `src/panel/prompts.js` | Action-mode + re-verify protocol guidance |
| `tests/acceptance/browser-agent-upgrade.test.js` | Unit tests for steps/assertions/repair limits |

## Behavior defaults
- `DEFAULT_MAX_REPAIR_ATTEMPTS = 3`
- Early stop: identical error fingerprint, `needs_confirmation`, Playwright missing, quota/auth
- Evidence path: `workspace/browser-agent-evidence/<slug>/` (prune keep 8 / 14 days)
- Secrets in errors/URLs redacted via `redactText`

## Tests
| Suite | Result |
|-------|--------|
| browser-agent package + integration + upgrade | **16/16 PASS** |
| `tests/acceptance/*` | **46/46 PASS** |
| `npm run build` | PASS |
| `npm run lint` | **3/3 PASS** |

## Live Chromium still required for
- Real page interaction (`npx playwright install chromium`)
- Full repair loop with AI `aiRepair` callback applying patches

```bash
npm run test:browser-agent
npm run test:acceptance
AGENT_RUNTIME=unified node src/server.js
```
