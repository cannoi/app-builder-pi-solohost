# FINAL ACCEPTANCE MATRIX — v1.14.6

| # | Item | Status |
|---|------|--------|
| 1 | Full source tree from v1.14.4-panel-flow, server imports resolve, server boots | PASSED |
| 2 | `node --check src/server.js` + syntax check of every .js/.mjs | PASSED |
| 3 | Lint (no-undeclared-identifiers) | PASSED |
| 4 | Full test suite: 699 tests (693 pass, 0 fail, 6 skipped: octokit offline) | PASSED |
| 5 | Create crash fix (cfg.ai undefined) + updateMetadata alias | PASSED |
| 6 | UPE: Improve family via runUnifiedChange + nested guard | PASSED (unit/static) |
| 7 | UPE: requirement matrix + chat-reply-language MUST in Create plan (EN/VI) | PASSED (unit) |
| 8 | Panel decision-loop fix + New-app via AI Panel (v1.14.4) | PASSED (existing tests) |
| 9 | Release ZIP clean: no data/, node_modules, projects/, nested ZIPs, .env | PASSED |
| 10 | Create/Upgrade/Run jobs through runUnifiedTask | PARTIAL |
| 11 | Repair Controller as single repair entry | NOT_TESTED / PARTIAL |
| 12 | Behavioural quality probes live (browser) | NOT_TESTED |
| 13 | Mock-AI sim harness (`npm run sim`) | FAILED on base and here (harness outdated vs Provider Hub) |
| 14 | Live AI create→build E2E, Docker/GHCR build, SoloHost device, mobile visual QA | NOT_TESTED |

Product goals (lean international app, multi-language, chat replies in user's language, useful AI apps): direction preserved; requirement matrix now enforces the chat-language rule at Create.
