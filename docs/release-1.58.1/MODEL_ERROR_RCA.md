# Model Error RCA
- `ai.complete` throws mid-session after tool progress → `stopReason=model_error`.
- Agent still wrote files (effectiveWrites=9) then incomplete gate threw → mission failed + discard.
- Fix: `model_error_after_progress` when writes>0; agent-create returns structured incomplete with `partialCheckpoint` instead of throw when files exist.
- Does not mark success; preserves staged work for partial promote.
