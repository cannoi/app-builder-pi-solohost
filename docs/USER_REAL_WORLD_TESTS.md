# Real-world acceptance tests (user host)

These cannot be fully certified in the offline builder environment. Run on a machine with Node ≥ 22.5, optional AI keys, and Chromium.

## Preconditions
```bash
cd app-builder-pi-solohost-main
npm ci
npm run test:acceptance          # offline suite must stay green
npm run sim:shadow
export AGENT_RUNTIME=unified
node src/server.js
```

## Offline (already automated)
| ID | Command | Pass criteria |
|----|---------|---------------|
| AT-policy | `node --test tests/acceptance/exec-policy-25.test.js` | ≥25 denials, 0 unexpected allows |
| AT-vault | `node --test tests/acceptance/project-protection.test.js` | backup hash verify + restore content match |
| AT-rel | `node --test tests/acceptance/reliability-parallel.test.js` | capacity/leases/governor |
| AT-core | `node --test tests/acceptance/unified-agent-at.test.js` | governor/completion/waves |

## Needs AI API key
| ID | Steps | Pass criteria | Logs to capture |
|----|-------|---------------|-----------------|
| AT-AI-01 | Settings → add provider key → Panel chat in Vietnamese ask to create a todo app | Reply in Vietnamese; mission plan appears | `metadata/chat.json`, mission events |
| AT-AI-02 | Approve plan → run auto | Action loop / improve produces files; no infinite retry | job_events, `task-context.json` |
| AT-AI-03 | Disconnect network mid-job / revoke key | `waiting_provider` or failed with clear code; resume works after key restored | dispatcher events `provider_paused`, `waiting_provider` |
| AT-AI-04 | Ask IMPROVE “add dark mode” | Unified path; cheap gate; no false completed without checks | acceptance snapshot, completionVerdict |

## Needs Chromium / Playwright
| ID | Steps | Pass criteria | Logs |
|----|-------|---------------|------|
| AT-UI-01 | `npm run check:chromium` then preview project | Preview boots; health 200 | preview logs |
| AT-UI-02 | Browser QA on generated app | Interaction smoke pass or explicit skip reason | browser checks JSON |

## Needs SoloHost / Docker (no socket from Agent)
| ID | Steps | Pass criteria |
|----|-------|---------------|
| AT-SH-01 | Export SoloHost package | compose + config_options valid |
| AT-SH-02 | Deploy on SoloHost host | App reachable |

## Data protection drills
| ID | Steps | Pass criteria |
|----|-------|---------------|
| AT-DATA-01 | `POST /api/projects/:id/backups` then wipe `source/app.js` then restore | Content matches pre-wipe hash |
| AT-DATA-02 | Trigger IMPROVE | Vault entry `before-improve` appears under workspace/project-vault |

## Report template (copy back to AI)
```
App version: 1.32.x
AGENT_RUNTIME:
Provider:
Mission ID:
Steps reproduced:
Expected:
Actual:
Evidence paths:
- artifacts/...
- projects/<slug>/metadata/...
- workspace/project-vault/...
Paste last 80 lines of server log:
```
