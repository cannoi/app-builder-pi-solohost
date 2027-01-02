# Builder Optimization Report

Applied without new orchestrator:
- Stop AI repair loops on promote-discard fingerprints
- Sticky AUTH skip reduces wasted calls
- Partial promote preserves work → fewer re-generation loops
- Token rollup enables real budget enforcement

Not done: pipeline.js split, model ranking cost optimization, full context pruning redesign.
