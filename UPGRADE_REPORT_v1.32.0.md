# Upgrade Report — v1.32.0 FINAL PRODUCTION HARDENING

## Critical fix
**`src/projects/` was missing from prior delivery zips** (packaging gap). Restored full module from original upstream archive and **included in this zip**.

## 1. Project data protection (highest priority)
- New `src/projects/protection.js` vault under `<workspace>/project-vault/`
- Per-project backup with **SHA-256 manifest** + `verifyBackupDir` (fail if hash mismatch)
- `restoreProject` verifies backup **before** write, safety-backup current tree, post-restore source hash check
- Auto vault backup before IMPROVE (`before-improve`) and before archive
- API: `GET/POST /api/projects/:id/backups`, `POST .../backups/:backupId/restore`
- Guard: refuse mutations inside vault path
- **Evidence:** `tests/acceptance/project-protection.test.js` — 4/4 PASS including destroy+restore content match

## 2. Parallel hardening
- Mission `withMissionLock` serializes parallel wave kicks / status races
- Existing capacity slots + file leases retained

## 3. Unified Action Loop
- Retained real `requestImprovePatch` adapter (v1.31); provider fatals still fail closed

## 4. Tests run this session
| Suite | Result |
|-------|--------|
| project-protection | **4/4 PASS** (real restore) |
| all tests/acceptance | run below |
| Live AI / Chromium | **NOT run** — see `docs/USER_REAL_WORLD_TESTS.md` |

## Not Production-certified offline
- Full AT-01…AT-16 with live providers and browser
- Multi-host SoloHost deploy

## Rollback
`AGENT_RUNTIME=legacy`
