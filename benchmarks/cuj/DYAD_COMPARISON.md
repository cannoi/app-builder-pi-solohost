# Comparing Builder with Dyad on the same CUJs (what you must run yourself)

`run.mjs` cannot run Dyad (an Electron desktop app) and uses scripted models, so it proves **mechanics**, not intelligence.
A fair head-to-head needs a real model key and both products on the same prompts:

1. Pick the same model in both (e.g. the same provider/model id) and a clean project each time.
2. Run each CUJ prompt below once per product, no manual help:
   - create-app: "Create a todo app with add / complete / delete and a clean mobile UI"
   - precise-edit: (on the generated app) "Make the primary button green"
   - fix-bug: introduce a syntax error by hand, then "The app crashes at start"
   - multi-file-feature: "Add a /api/ping endpoint and a button that calls it"
   - ask-no-edit: "Where is the primary button styled?" (nothing may change)
3. Record per run: first-attempt success (does it work without a follow-up?), number of AI calls / agent steps, wall time,
   files changed vs. needed, unrelated lines changed, whether the preview worked.
4. For Builder, run once with `BUILDER_AGENT_MODE=off` (legacy) and once with `BUILDER_AGENT_MODE=all` to see the agent gain.
5. Put the numbers in `dyad-results.template.json` (same shape as `results-v1.41.0.json` rows) and compare.
