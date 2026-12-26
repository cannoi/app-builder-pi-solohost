# PROJECT_CONTEXT_DESIGN.md — Project Index, Rules & On-Demand Skills

Implementation: `src/agent/project-context.js` (reuses `src/services/project-index.js` and `src/engineering/redact.js`).

## Components

1. **Full Project Index (`getProjectIndex`)**:
   - Inventory walk with skip dirs (`node_modules`, `.git`, `dist`, `build`, `coverage`, `snapshots`, `artifacts`, `logs`, etc.).
   - Hash-keyed cache over non-generated files.
   - Stack detection (languages, frameworks, Dockerfile, compose, test runner).
   - Served asset graph (`entryPoint`, `staticDirs`, HTML → CSS/JS chains, `whoServesFile`).
   - CSS theme strategy detection (`tailwind`, `css-variables`, dark selector).
2. **Project Rules Loader (`loadProjectRules`)**:
   - Safely checks `AI_RULES.md`, `AGENTS.md`, and `.ai-rules.md` at project root.
   - Enforces path confinement, rejects symlinks, caps file size (`16 KB` each / `12 KB` total), and runs `redactText()` to avoid leaking secrets into prompts.
3. **On-Demand Skills (`matchSkillsForTask`)**:
   - Matches only up to 3 relevant concise guidance snippets by detected stack + task prompt (`express-api`, `sqlite-persistence`, `solohost-packaging`, `responsive-ui`, `security-baseline`).
   - Never injects all skills into every prompt.
4. **Prompt Injection Integration**:
   - `src/agent/agent-create.js` calls `buildProjectContextSnapshot()` + `formatContextHintsBlock()` cleanly in both `runAgentCreate()` and `runAgentRepair()`, and enables `includeIntel: true` so the Agent can inspect routes, env, deps, project index, and syntax before editing.
