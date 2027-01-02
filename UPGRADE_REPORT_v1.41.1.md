# UPGRADE_REPORT v1.41.1 — Continue / Undo / Preview / Backend contract

**Goal (unchanged):** International lean · multi-language · chat in user language · useful for ordinary users.

## Done
- **Preview:** After successful sandbox **promote**, always restart canonical preview (no longer depends on “was running before”) and keep `preview_refresh` event.
- **Incomplete banner:** When project is partial/incomplete, show orange card with **Continue build** + **Undo last change** (uses existing `continue_build` + `rollbackLast`).
- **Job failed → friendly error card** with Fix for me / Try again (VI/EN).
- **Localized** Continue Improve / Continue Upgrade / paused titles (i18n keys).
- **`BACKEND_CONTRACT`** in prompts: `/api/health`, shared status enums UI↔API, validation errors in user language, data under app dir.

## Not done
- Full visual redesign of all advanced panels
- Click-to-edit on preview
- Auth-in-a-box template
- Live P2 E2E (**NOT_TESTED**)
- Guaranteeing `projectIncomplete` flag is always set on every pause path (server already sets on partialCheckpoint; other pause paths may still rely on actionSession only)

## Protected
- No changes to `src/i18n/`, `src/ai/providers/`, `solohost/` content.
