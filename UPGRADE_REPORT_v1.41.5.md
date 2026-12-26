# UPGRADE_REPORT v1.41.5 — Domain fidelity (from real flashcard product analysis)

## Root cause (uploaded product)
User idea: *flashcard học từ vựng + luyện tập + theo dõi tiến độ*.
Builder output: **Knowledge Starter / notes** template (`/api/notes`, "Save note", title/content) with only cosmetic rename to "Flashcard Vocabulary".
Improve (`customizeReason: improve_files_changed`) did **not** change domain.

## Fixes in Builder
1. `domainFeatureHints`: FLASHCARD domain checklist (front/back, practice, progress, no notes CRUD).
2. `domainDriftIssues` + `isStrongTemplateMatchAllowed`: detect flashcard-as-notes; block strong match on `education-knowledge` / notes templates.
3. `matchTemplates` score penalized (`domain-mismatch-penalized`, score≤12) for domain mismatch.
4. `DOMAIN_FIDELITY_CONTRACT` in `src/ai/prompts.js`.
5. Tests: `tests/v1415-domain-fidelity.test.js` + fixture from real product.

## Not done
- Auto-rewrite loop that forces improve until domainDriftIssues empty (pipeline integration)
- Live E2E re-generate flashcard with AI keys (**NOT_TESTED**)
- Fix the uploaded product zip itself (user may re-run improve on Builder)

## Protected
`src/i18n/`, `src/ai/providers/`, `solohost/` unchanged.
