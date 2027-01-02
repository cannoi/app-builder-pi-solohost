---
name: testing-and-verification
description: "Use this skill when testing, validating, debugging, or deciding whether a task is complete."
---

Derive tests from user-visible acceptance criteria and changed dependency paths. Run cheap deterministic checks first, then targeted tests, full tests, build, and real browser/user-journey checks when available. Distinguish baseline failures from regressions. PASS requires fresh, relevant evidence; skipped checks are SKIPPED, unavailable checks are NOT_TESTED, and environment/provider blockers are BLOCKED. Do not convert HTTP 200, process startup, mocks, or file diffs into proof of feature correctness.
