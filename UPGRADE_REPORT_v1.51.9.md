# UPGRADE_REPORT v1.51.9 — Desktop workbench + Plan auto-continue + surgical adherence

## Issues addressed
1. Desktop UI looked like a mobile phone column (`#app` max 900px centered).
2. Plan/fix flows still risked pausing or bulk-rewriting finished work.

## Changes
### public/styles.css
- Desktop (>=1024px): full-width workbench, flex height 100dvh, hide large hero to free space.
- Preview split uses real columns; settings as desktop dialog width.
- 1440px+: wider preview column. Mobile rules unchanged.

### src/jobs/completed-work-lock.js
- Prompt block now PLAN ADHERENCE: stick to step goals, reuse verified sandbox files, minimal plan-step adjust if plan is wrong, no wipe of completed steps.

### src/jobs/improve-ai-cycle.js + src/ai/prompts.js SURGICAL_REGRESSION_CONTRACT
- Plan-adherent surgical repair; no user ask when evidence is clear; no bulk rewrite.

### src/panel/prompts.js
- PLAN EXECUTION AUTO-CONTINUE: do not pause Mission for obvious steps; clarification only for irreversible decisions.

## Unchanged
- v1.51.7 approve fix, v1.51.8 lock schema, Deep Planning, providers, SoloHost, i18n locales, Docker.

## Verification
- node --check on changed JS: PASS
- Live browser visual QA / full npm test: NOT run in sandbox

## Limits
- Desktop CSS is additive overrides; very old cached CSS may need hard refresh.
- Auto-continue still respects high-risk confirmation and explicit clarification markers.
