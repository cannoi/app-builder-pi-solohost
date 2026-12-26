# UPGRADE_REPORT v1.51.6 — Progress bar step-ratio + Project name fix

## Problems addressed
1. **Chay lau khong thay gi / Progress bar khong dung ti le buoc Plan**
   - Thin chat progress bar previously used only heuristic stage weights.
   - When a real Plan/mission with steps existed, the bar did not reflect completed_steps / total_steps.
2. **Ten project van "New app"**
   - Some create paths used plan.name || analysis.name without pickProjectName.
   - UI did not refresh the project selector early when the job bound a projectId.

## Changes
### public/app.js
- Added computePlanStepProgressPct() from activePlan/pending/orchestrator steps.
- estimatePlanProgressPct prefers real step ratio; stage weights as fallback.
- renderOrchestratorCard stores state.activePlan and drives thin progress bar.
- During job poll: early projectId -> loadProjects + select value so real name shows.

### public/progress-checklist.js
- Partial credit for currently running step so bar moves during long AI work.

### src/projects/manager.js
- create() always uses pickProjectName so placeholders never become stored name.

### src/jobs/pipeline.js
- Classic create path also uses pickProjectName.

### package.json
- Version 1.51.6.

## Unchanged
- Multi-language AI replies, strong-model escalation, design contracts, SoloHost, Docker, templates, i18n files, agent tools.

## Verification
- Patched files syntax-checked; patterns confirmed present.
- Full original tree preserved except the five replaced files + this report.
