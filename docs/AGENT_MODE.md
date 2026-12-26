# Agent mode (v1.41) — how to turn it on / off

Default: **OFF** (the legacy pipeline is used exactly as in v1.40.3).

| Env var | Effect |
|---|---|
| `BUILDER_AGENT_MODE=create` | Create uses the native tool-calling agent (writes files with `write_file`, checks with `node.check` / `npm.test`). Falls back to the 3-phase codegen on any failure. |
| `BUILDER_AGENT_MODE=repair` | The AI-repair step tries the agent first (≤ 8 changed files, runs inside the existing checkpoint/rollback), then the legacy JSON patch. |
| `BUILDER_AGENT_MODE=all` (or `1`/`on`) | create + repair. |
| `BUILDER_AGENT_REVIEW=1` | After an agent create, 3 reviewer subagents (backend / frontend / SoloHost package) run in parallel; real `ISSUE:` findings trigger one fix pass. Needs create or all. |
| `BUILDER_SPLIT_ANALYSIS_PLAN=1` | (v1.39.7) Disable the merged analysis+plan call. |

`GET /api/agent/status` shows the active flags. `GET /api/agent/diffs` and `GET /api/agent/diffs/stream` (SSE) expose live edits;
the UI module (`public/agent-module/`) renders them and adds the "point at what to change" annotator.

Safety: tools = list/read/search/search_replace/write_file/run_command only. `run_command` accepts NAMED commands
(`node.check`, `node.test`, `npm.test`, `npm.run`, `npm.build`) validated by `src/engineering/executor/policy.js`;
no installs, no network, no shell syntax. File paths are confined to the project (no `..`, secrets, symlinks).

Verify before keeping it on: `npm run sim:agent` (mock native tools), then run the CUJ benchmark with your real key (`benchmarks/cuj/DYAD_COMPARISON.md`).
