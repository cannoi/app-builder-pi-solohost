# Upgrade Report — v1.14.8 (base: v1.14.7 uploaded ZIP)

## Done (verified)
| Item | Evidence |
|---|---|
| Restored 16 missing `Dockerfile` files (root + templates); fixed 6 failing tests | full test run |
| P0 Discovery-first: first message never creates a Mission; plan only after confirm (server guard + Confirm/Keep-editing buttons) | tests/panel-new-app-flow (E2E) |
| P0 Naming: placeholder never used; name from plan/analysis/idea | tests/new-app-naming-and-busy, E2E |
| P0 Mission goal = agreed discovery brief; analysis/plan/template use it | pipeline `mission_task` |
| P1 Busy check scoped + heartbeat TTL; backoff; event dedupe; shorter delays; B5 re-attach restored | unit + E2E (2-step mission completes) |
| P2 Template matcher: whole-word folded hints, vi domain hints, relevance gate (pet hospital → std-business-crm) | tests |
| P2 Product gate: score ≤100, `TEMPLATE_BASELINE_ONLY` tier, honest Mission message + `domain_customization` check | tests |
| ZIP hygiene, version 1.14.8 | zip listing |

## Not done / not verified
- Live brief card state machine stored in SQLite (`newAppDraft`) — only prompt-driven discovery + confirm buttons were implemented; no persistent structured brief.
- Post-create rename/slug sync (placeholder is prevented instead of renamed afterwards).
- Evaluator-AI skip for passed tasks (P1 item 6 partial: delays only).
- Job heartbeat writes (`updated_at` on progress): scoped check relies on existing `updated_at`; orphan TTL not yet backed by explicit heartbeat updates.
- Hard failure gate for domain fidelity (kept soft on purpose so offline/no-AI creation still works); screenshot/vision UI QA (P2 4.3), requirement-matrix MUST rows from discovery answers (4.4).
- Live AI E2E, Docker/GHCR build, SoloHost device, mobile visual QA: NOT_TESTED.
- Test `Community Hub product workspace (if present)` fails only when the user's `projects/community-hub` exists locally; it skips in the release ZIP.

## Changed outside the request
Compose tags 1.14.7→1.14.8 (publish image). Old reports moved to `docs/history/`. Existing hand-off test updated because the behaviour it asserted (auto `makePlan`) was intentionally removed.
