# UPGRADE_REPORT v1.41.0 — Simple Mode + UI Kit + Ordinary-user UX

**Goal (unchanged):** International lean builder · multi-language · chat in user language · useful AI for ordinary users.

## Done in this wave

### A — Easy for ordinary users
- **Simple Mode (default ON):** `body.simple-mode` hides advanced panels; larger type; 48px controls; toggle “Chế độ đơn giản / Simple mode” (localStorage `paf.simpleMode`).
- **Friendly error card helper** `renderFriendlyErrorCard` for single-card errors with large primary/secondary actions.
- **i18n keys** EN/VI for simple mode, error actions, simplified progress stages.

### C — App quality (UI)
- **`UI_KIT_CONTRACT`** in `src/ai/prompts.js`, injected into `SYSTEM` / build path: CSS variables, 16px+ type, 44px controls, mobile-first, empty states in user language, no health-only skeleton as home page.
- SMART BUILD line strengthened to require UI kit.

### Inherited from v1.40.0-P0P1 (unchanged, still in package)
- P0.1–P0.5 (model selection, tool-loop nudge, sandbox checkpoint, bright preview status, package pin checks)
- P1 UI-error → improve routing, honest completion rules
- Multi-language chat instructions

## Not done (deferred)
- Full visual redesign of all advanced panels under Simple Mode (only hide/show + typography)
- Visual click-to-edit on preview
- Undo snapshot UI button wired end-to-end (checkpoint exists server-side)
- Auth-in-a-box SQLite template
- Parallel subagents
- Live P2 E2E with real AI keys (**NOT_TESTED** in this environment)

## Protected paths
- No intentional changes to `src/i18n/`, `src/ai/providers/`, `solohost/` content.

## Checks
- `node --check src/ai/prompts.js` PASS
- Manual: UI_KIT present in SYSTEM and SYSTEM_BUILD
