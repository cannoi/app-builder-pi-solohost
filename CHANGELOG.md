## 1.12.0

- Upgraded the floating AI Panel into a workspace-isolated multi-agent AI Coordinator (`PanelService`, `PanelPlanner`, `PanelEvaluator`, `PanelDispatcher`, `PanelIntake`, `PanelReadTools`, `PanelMemory`, `MissionStore`, `PanelBudget`).
- Added independent Panel model selection (`auto`, `follow_builder`, `specific`) using `explicitModel` without mutating Builder's Provider Hub lock, plus one-shot localized fallback notice.
- Added isolated per-project workspaces (`_general` auto-attaching to newly created projects), rolling conversation summaries, `projectDigest`, debounced drafts, UI scroll/tab persistence, and `archived` read-only preservation on deleted projects.
- Added structured Intake (files/ZIP/200KB paste -> Brief -> clarifying questions -> 1-3 Proposals), dependency-ordered Mission execution via scoped `mission_task` jobs, retry/replan guardrails, high-risk per-task confirmation gate, pause/cancel job cancellation, Browser QA integration, and 9-locale + RTL UI support.
- Added kill switch `PANEL_MISSIONS=off` to disable Mission endpoints cleanly while keeping Panel chat functional.

## 0.1.0

- Initial release generated from your idea.
