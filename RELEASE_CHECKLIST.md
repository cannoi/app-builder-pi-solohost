# RELEASE CHECKLIST — App Builder for Pi SoloHost

**Package metadata baseline:** `1.53.0` (not bumped)  
**Current status:** NOT CERTIFIED — environment-blocked checks remain.

## Verified in this workspace

- [x] Original ZIP integrity verified before changes; work performed on a separate extracted copy.
- [x] `npm run build` — PASS.
- [x] `npm run lint` — PASS (3/3).
- [x] Focused model-lock, hybrid planning, Python Engineering Intelligence, and gap-closure tests — PASS.
- [x] 14-locale client and server key/placeholder parity — PASS.
- [x] Release hygiene tests — PASS (5/5) after anchoring root `.gitignore` paths.
- [x] Sandbox worker/client/egress/task-sandbox/Compose tests — PASS (31/31).
- [x] All ten domain templates load their starter seed records into isolated SQLite databases — PASS.
- [x] Root and `SOLOHOST-docker-compose.yml` parse with PyYAML; worker and relay ports are not published.
- [x] Windows worker Compose override parses with PyYAML; relay is bound to loopback only.
- [x] Windows launcher static regression tests cover automatic worker startup, token handoff, fallback messaging, and legacy launcher compatibility.
- [x] Current focused regression run: 92/92 tests PASS; `npm run build`, `npm run lint`, and 354 JS/MJS/CJS syntax checks PASS.
- [x] Protected paths `src/i18n/`, `public/locales/`, `src/ai/providers/` and `solohost/` preserved; the uploaded ZIP has no top-level `providers/` directory.
- [x] Release tree audit reports no missing must-keep files or template references.
- [x] Packaged ZIP audit: 1,388/1,388 entries, no missing/forbidden/unexpected files.
- [x] `UPGRADE_MANIFEST.sha256` validates all 1,386 packaged source entries; protected paths match the original ZIP byte-for-byte.

## Not certified / blocked

- [ ] `npm ci` — blocked by DNS/network failures reaching `registry.npmjs.org`; dependencies remain incomplete in this verification environment.
- [ ] Full `npm test`, full `test:engineering`, and full `test:acceptance` — not certified because dependencies could not be installed completely.
- [ ] Docker/Podman Compose build/up, Windows PowerShell execution, and real worker runtime — Docker, Podman, and PowerShell are unavailable in this environment; static tests and YAML parsing are PASS, runtime is NOT_TESTED.
- [ ] Physical Raspberry Pi ARM64 deployment and SoloHost sidecar-import behavior — NOT_TESTED.
- [ ] Live Gemini/DeepSeek/other provider calls and GitHub publish — NOT_TESTED (no user credentials supplied).
- [ ] Full browser UI journey tests against a real generated app — NOT_TESTED.

Do not publish this ZIP as fully certified until the blocked checks are run in a connected Docker/SoloHost environment.
