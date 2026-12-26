# CUJ benchmark v1.41.0 (agent loop mechanics, scripted models)

> Measures AI round-trips, tool calls, edit precision and guards with deterministic scripted models. It does **not** measure model intelligence and contains **no Dyad numbers** (Dyad was not run). "Legacy" is a model of the old whole-file JSON patch, not a measurement.

| CUJ | Pass | AI calls | Tool calls | Files touched / expected | Precision | Lines changed | Legacy model (calls · bytes rewritten) |
|---|---|---|---|---|---|---|---|
| Create a small app from an idea | ✅ | 3 | 7 | 6 / 6 | 1 | 8 | 3 · n/a |
| "Make the Start button green" in a 5-file app | ✅ | 4 | 3 | 1 / 1 | 1 | 2 | 1 · 2331 |
| Fix a syntax error and prove it with a check | ✅ | 3 | 2 | 1 / 1 | 1 | 2 | 1 · 28 |
| Add an API endpoint + wire it in the UI | ✅ | 3 | 4 | 2 / 2 | 1 | 4 | 1 · 3695 |
| Question about the code must not change anything (plan/ask mode) | ✅ | 2 | 1 | 0 / 0 | 1 | 0 | 1 · n/a |
| Secrets / traversal / symlink-style paths are refused | ✅ | 2 | 3 | 0 / 0 | 1 | 0 | 1 · n/a |
