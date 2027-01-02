# v1.54.1 Single Source of Truth

| Old | New | Decision |
|-----|-----|----------|
| openrouter-free rank/cooldown | routing/free-pool + auto-paid | Shim re-export only |
| preferOpenRouter in hub | routeCandidates | Removed parallel call |
| selectProviderInSettings hubKey form | connectViaSchemaOnly | Schema-only connect |
| Dual catalog connect | Catalog browse + schema connect | Catalog kept for discovery/guide |

Tests 25/25 PASS. node --check PASS.
