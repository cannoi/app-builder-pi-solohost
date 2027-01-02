---
name: project-discovery
description: "Use this skill when mapping an existing project, identifying its stack, entry points, routes, persistence, dependencies, or change impact."
---

Before editing, inspect the real project tree and package scripts. Identify the served entry point, frontend-to-API calls, backend routes, persistence model, environment/configuration, and existing tests. Prefer the project index and AST/dependency graph over guessed filenames. State uncertainty explicitly; do not invent files, routes, tables, or capabilities. Load only relevant source ranges and refresh the map after structural changes.
