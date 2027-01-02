# PaiArt / App Builder RCA and Fix Report

**Base:** App Builder for Pi SoloHost v1.59.1 + imported project `PaiArt`  
**Request recorded in project chat:** `fix lỗi không upload được ảnh`  
**Scope:** Diagnose the stalled repair session, repair PaiArt upload, and make narrowly scoped Builder reliability improvements. No version bump.

## 1. Confirmed root causes from the uploaded session data

1. **The first AI request was blocked by provider balance.** The project chat records a Pollinations response saying the request needed about `$0.0068` more available balance. This is a provider/account balance message, not the later Builder-internal token budget.
2. **The repair plan drifted beyond the user's request.** The approved mission plan included pinning dependency versions, changing wildcard routes and status validation, fixing upload handling, then running tests and browser QA. The direct user request was only to fix photo upload. This extra scope spent calls and created unrelated work.
3. **Repeated AI work did not converge.** The project diagnosis records repeated reads of `src/server.js`, repeated edits to the same upload handler, and several small jobs that changed only one or two files. Some drafts contained the correct Busboy callback change, but the source was not promoted.
4. **Baseline isolation blocked a directly requested defect.** The static QA check correctly identified the multipart upload hang, but marked it `PRE_EXISTING`. The repair controller only admitted `FAIL + APP + IN_SCOPE`, so a pre-existing bug explicitly named by the user could be excluded from repair.
5. **Verification evidence was contradictory.** The `intent:functional` check said `NOT_TESTED` while its detail said `Intent functional test failed`; the Node test layer was `NOT_TESTED` because OS-level sandboxing was unavailable. The basic browser checks passed 4/4, but those checks only proved page boot, no browser console errors, clickable controls, and scroll layout—not that an image could upload.
6. **The safe promotion gate did its job, but there was no successful verification to promote.** Logs show `VERIFICATION_INCOMPLETE` and changes preserved in drafts. Removing this gate would risk promoting broken product code; the repair/verification decision must be fixed instead.
7. **The mission's internal token cap was reached.** The log records `504529/500000`. This is Builder's internal accounting limit, not proof of provider billing. The session reached this cap after repeated planning, inspection and repair attempts.
8. **Model identity warnings included a false positive.** `isModelResponseMismatch()` stripped everything before the first colon, so an identical OpenRouter model ID ending in `:free` could be reported as a mismatch.
9. **Planning timeout had regressed below its tested target.** The planning fast-path used a 45-second default although the existing regression test expects a 90-second ceiling.
10. **PaiArt metadata described another product.** Its blueprint described a task-management product, and template/config metadata still said Game Hub Starter. This could mislead project intelligence and generate irrelevant tasks.

## 2. PaiArt changes

- Corrected Busboy v1 callback handling to read `{ filename, encoding, mimeType }` from the third `file` event argument.
- Fixed the rejected-file hang: rejected multipart files now drain and the parser completion path returns a response even when no write stream was created.
- Added bounded upload handling (5 MB per file, up to 10 files), explicit field/type/extension checks, and image-signature validation.
- Writes uploads to temporary files and renames only after the stream and image signature are valid; rejected uploads are cleaned up.
- Fixed frontend parsing of nested backend errors (`error.message`) and gallery fetch error handling.
- Tightened the upload path traversal check using `path.relative()`.
- Updated the project blueprint and template/config metadata to describe PaiArt rather than Tasks Studio/Game Hub Starter; set `config_options.yml` to `fields: []` because no user configuration is required.
- Replaced the placeholder test with a real HTTP integration test covering successful upload, gallery listing, image retrieval, invalid MIME, invalid image content, missing file, oversized file, no hanging response, and no orphan files.
- Updated the PaiArt Dockerfile to fail when dependency installation fails and to make `/app/data` writable by the non-root `node` user. Docker image build was not run in this environment.
- Removed the unused Game Hub sample `data/items.json` and ignored runtime upload/metadata files.

## 3. Builder changes

- Repair eligibility now permits a `PRE_EXISTING` APP defect only when the latest explicit repair request clearly matches that defect's domain. Unrelated baseline defects remain blocked.
- Mission planning now has a hard user-goal scope lock: no opportunistic dependency pinning, metadata edits, generic hardening or unrelated route/status work unless proven necessary. A focused single-root-cause repair should be one repair task plus verification.
- Fixed OpenRouter `:free` model ID normalization so identical requested/response IDs are not falsely flagged.
- Restored the planning fast-path timeout to a 90-second per-attempt ceiling and a bounded 120-second total default.
- Updated current Builder Docker image tags and UI cache/version markers from 1.58.8 to the actual package version 1.59.1. Historical reports were left unchanged.

## 4. Verification

### PaiArt

- `node --check src/server.js`: PASS
- `node --check public/app.js`: PASS
- `npm test`: PASS, 2/2 tests
- The integration test starts the real Node HTTP server and exercises upload/list/retrieve/error/cleanup paths.

### App Builder

- `npm run lint`: PASS, 3/3 tests
- `npm run build`: PASS
- Focused regression tests: PASS, 19/19 across builder compose, repair eligibility, model identity, planning scope and planning timeout.
- Full `npm test` was attempted but did not complete within the execution time limit. During that run, a browser preview test reported `ERR_BLOCKED_BY_ADMINISTRATOR` for localhost navigation in this environment. This is recorded as an environment limitation, not silently treated as a product PASS.

## 5. Not completed / limitations

- No real AI-provider calls were made using the uploaded local vault credentials. The vault contains private credential material; this report and release ZIP do not include the local vault key, encrypted credential file, runtime database, or other local runtime state.
- No Windows PowerShell or Docker Desktop end-to-end run was possible here. The local integration test verifies the real upload HTTP flow, but not a deployed SoloHost container. A clean `npm ci` for the standalone PaiArt package also could not be confirmed because the dependency-install attempt timed out; tests ran against the Busboy 1.6.0 dependency already present in the uploaded project snapshot.
- PaiArt's `docker-compose.yml` still contains an `OWNER` image placeholder. A real published image/repository was not supplied, so no registry URL was invented. The app Dockerfile is corrected, but deployment compose still needs the confirmed image name before publishing.
- The full Builder suite remains unverified due the timeout and environment-blocked browser test; do not treat it as a full-suite PASS.

## 6. Scope and preservation

The Builder version remains **1.59.1**. No provider catalog, i18n locale, main UI, or unrelated application modules were intentionally redesigned. Historical audit reports remain unchanged. Runtime secrets and local databases are excluded from the distributable source ZIP for safety; keep the original local `data/` directory as a private backup if you need to retain your existing provider connections and history.
