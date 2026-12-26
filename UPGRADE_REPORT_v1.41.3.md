# UPGRADE_REPORT v1.41.3 — Remaining high-value UX

## Done
- **Drag splitter** between Chat and Preview on desktop (≥1024px); width saved in localStorage (`paf.chatColPct`).
- **Pause → incomplete**: 7 pause return paths mark `build-status.json` with `projectIncomplete` + UI banner on paused job results.
- **AUTH_OPTIONAL_CONTRACT** in prompts (simple self-hosted login only when user asks).
- Settings/template sheets: max-height + overflow auto on desktop.
- Cache bust v1.41.3.

## Already present (not rebuilt)
- Preview **Pick element** for agent-targeted UI edits (visual edit path).
- Versions / Rollback undo.
- Simple Mode, UI Kit, Backend contract, desktop wide layout (1.41.0–1.41.2).

## Still not done
- Parallel subagents / formal AI-SDK on every path
- Full advanced-panel visual redesign
- Live P2 E2E with real AI (**NOT_TESTED**)
- Full production auth hardening beyond prompt contract

## Protected
- `src/i18n/`, `src/ai/providers/`, `solohost/` unchanged intentionally.
