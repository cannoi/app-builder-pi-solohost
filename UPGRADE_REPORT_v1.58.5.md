# Upgrade Report — App Builder for Pi SoloHost v1.58.5

## Scope
Review and strengthen the v1.58.4 codebase toward an Autonomous AI Software Engineer without creating a second orchestrator or replacing the existing hybrid agent architecture.

## Findings from v1.58.4
1. The canonical nine-stage Unified Agent Runtime, task checkpoints, file leases, adaptive native tool loop, project intelligence, evidence-based verification, and recovery already exist. Replacing them would add risk and duplication.
2. `src/agent/project-context.js` used five hard-coded skill hints only; no standards-based `SKILL.md` discovery/loading was present.
3. `src/agent/mcp-registry.js` adapted MCP descriptors into the shared tool registry but did not implement a client transport or connect to an MCP server. `docs/engineering/MCP_DEFERRED.md` accurately described the deferred state.
4. Existing hooks were scattered (for example shadow inspection) and were not a shared lifecycle API wired into the canonical runtime.
5. Package identity still used `pi-app-factory`, and the SoloHost Compose image tags lagged at `1.58.0` while the package reported `1.58.4`.

## Implemented
- Added `src/agent/skills-loader.js`: validates required Agent Skills frontmatter (`name`, `description`), discovers package `skills/` and project `.agents/skills/`, rejects symlinked/oversized files, loads only top relevant skill bodies, redacts secrets, marks project-local skills untrusted in prompt context, and never executes skill scripts.
- Added five built-in `SKILL.md` files for project discovery, implementation/refactoring, testing/verification, security/tool safety, and SoloHost release.
- Integrated selected Skills into `buildProjectContextSnapshot()` and prompt context while preserving the existing built-in skill matcher as fallback.
- Added `src/agent/lifecycle-hooks.js`: typed event allowlist, priority ordering, listener cap, bounded timeout, error isolation, unsubscribe, and shared bus.
- Wired task/stage/verification/checkpoint lifecycle events into `runUnifiedAgentTask()`. Hook failures are recorded but do not bypass or silently weaken execution policy.
- Exported the Skills and lifecycle APIs from `src/agent/index.js`.
- Updated package identity/version, metadata, changelog/release notes, and SoloHost Compose image tags to `1.58.5`.

## Tests performed
- `node --check` on changed runtime modules and new test file: PASS.
- `node --test tests/autonomous-engineer-skills-hooks.test.js`: PASS (4/4).
- `node --check src/server.js`: PASS.
- Existing test suite was attempted, but the dependency install did not complete. `npm ci` timed out; offline retry confirmed required package tarballs were not cached. Subsequent test failures due to missing `acorn`/`yaml` are environment/dependency blockers, not established product regressions. Full suite status: NOT TESTED.

## Not completed / not claimed
- Real MCP client transport using the official MCP TypeScript SDK is not implemented in this patch. The current MCP registry remains descriptor-to-registry adaptation only. This must be a separately tested integration with explicit server configuration, transport lifecycle, auth, SSRF/DNS-rebinding defenses, tool trust and permission gates.
- Live provider calls, real user app creation, browser journeys against a running Builder, Windows PowerShell launch, SoloHost deployment, and Raspberry Pi resource profiling were not run in this environment.
- No claim of production-ready autonomous operation is made until the full test matrix and real-world smoke tests pass.

## Architecture decision
Keep one Unified Agent Runtime. Skills provide task-specific knowledge; hooks provide deterministic lifecycle extensions; native tools remain the primary local execution path; MCP is external connectivity only. Do not switch the default engine to agent-only or remove deterministic maintenance recipes without evidence: current `hybrid` mode already uses tool-calling first for CREATE and retains narrow deterministic maintenance paths with escalation.
