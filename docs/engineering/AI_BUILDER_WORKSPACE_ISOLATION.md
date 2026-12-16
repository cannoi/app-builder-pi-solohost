# AI Builder product-workspace isolation

## What the current architecture actually isolates

AI Builder edits a product project's source tree through `ProjectManager.sourceDir(project.slug)`, which resolves to that project's `source/` directory under the configured projects data directory. Project file inventory, file reads, patch filtering, snapshots, preview execution, and export are rooted at that product source directory. The Builder application's own `src/server.js` is not the target path merely because the product contains a file with the same basename.

This is a **project-root/workspace boundary**, not a complete operating-system sandbox. The code-editing path uses path validation and project-root scoping; runtime Preview/Sandbox is a separate execution stage. A process launched for Preview must not be described as a security container unless an OS/container isolation backend actually provides that boundary.

## Fix delivered for `ALLOWED_SCOPE_VIOLATION`

A plan can name `server.js` while the product's actual backend file is `src/server.js`. The previous alias reconciliation skipped nested suffix matches whenever a root-level `server.js` also existed. The mission task could therefore carry an allow-list that did not include the actual nested product file and the final gate rolled the change back.

The fix:
- reconciles basename aliases against the actual product source inventory even if a same-named root file exists;
- runs reconciliation immediately before the Builder edit prompt, so the model receives the real product path;
- refreshes the scope against the product source inventory at the final gate;
- never adds wildcards and does not add protected paths such as `.env`, `.git`, or `node_modules`;
- retains the existing forbidden-path check and rollback behavior.

## Boundaries that remain

This release does not claim a per-task OS-level filesystem/container sandbox for AI code editing. The product source directory is logically isolated from the Builder repository, but AI patch application still occurs against the product workspace. A stronger future boundary should stage each task in a per-job copy-on-write workspace, apply and validate patches there, run tests there, then atomically promote only approved files to the project source tree. Runtime Preview should use an isolated process/container backend with explicit CPU, memory, filesystem, and network limits. This larger lifecycle refactor is intentionally not mixed into the narrow scope fix because it changes persistence, snapshots, concurrent task semantics, and rollback behavior.
