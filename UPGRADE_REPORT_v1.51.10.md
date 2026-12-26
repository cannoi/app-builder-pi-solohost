# UPGRADE_REPORT v1.51.10 — Task-sandbox soft promote + i18n backend offline

## Root cause (user logs)
1. Parallel repair/preview caused **TASK_SANDBOX_CONFLICT** → entire staged fix discarded.
2. Message **No verified changes were promoted** repeated → **REPEATED_FAILURE_STOP** after replans.
3. Drafts saved under metadata/drafts but main source unchanged — user sees endless fail on theme-toggle style tasks.
4. Backend offline banner only vi/en.

## Fixes
### src/projects/task-sandbox.js
- `analyzeConcurrentChanges()` — soft merge: promote files still matching baseline on main; skip only true conflicts.
- `shouldPromote` path: on TASK_SANDBOX_CONFLICT, **partial promote** safe files instead of discarding everything.

### src/panel/evaluator.js
- Promotion-only failures need **3** identical evidence hits before REPEATED_FAILURE_STOP (was 2), giving soft-promote/retry room.

### src/preview.js + public/locales/*
- `PREVIEW_I18N` + `previewMsg()` for en/vi/zh/fil/id/ja/ko/es/fr/de/pt-BR/ar/hi/tr.
- Keys: `preview.backend.offline`, `.starting`, `.notRunning`, `evaluator.repeated_failure_stop`.

## Unchanged
- Desktop workbench (1.51.9), completed-work lock (1.51.8), approve fix (1.51.7), Deep Planning.

## Verification
- node --check task-sandbox, evaluator, preview: PASS

## Limits
- Live concurrent sandbox stress test not run in this environment.
- Critic quota skips (pollinations) remain provider-side; not fixed by code.
