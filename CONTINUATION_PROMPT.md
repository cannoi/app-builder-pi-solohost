# CONTINUATION PROMPT — App Builder for Pi SoloHost (post v1.41.4)

Copy everything below the line into the next AI coding session.

---

## ROLE
You are lead engineer continuing upgrades on **App Builder for Pi SoloHost** (`pi-app-factory`, Node ≥22.5, ESM). Current baseline: **v1.41.4**.

## IMMUTABLE GOALS
- International, lean product
- Multi-language UI + **chat replies always in the user’s language**
- Strong AI that produces **useful apps for ordinary users** (including older adults)
- SoloHost/Pi niche preserved (preview sandbox, GHCR publish, no host Docker socket required)

## HARD RULES
1. Do **not** delete or rewrite `src/i18n/`, `src/ai/providers/` (incl. `gemini.js`, `deepseek.js`), `solohost/`, or provider credential vaults.
2. Do not use mocks as proof of live AI capability — mark live E2E **NOT_TESTED** if keys/Chromium unavailable.
3. Prefer surgical diffs (`search_replace` / small edits) over whole-file rewrites.
4. After changes: `node --check` on touched files; `node --test tests/v1414-upgrade-guards.test.js`; full `npm test` if environment allows. Fail count must not increase vs baseline.
5. Ship a clean zip (no `node_modules`, no `.git`) + `UPGRADE_REPORT` + `RELEASE_MANIFEST` with sha256.

## ALREADY DONE (do not redo unless regression)
- P0: model selection for AGENT_* (no force flash-lite), native tool-loop nudge + `NO_TOOL_CALL`, sandbox partialCheckpoint, bright preview status pages, package pin / Express5 static checks
- P1: UI-error phrases → improve; honest completion messaging; prompt idea cleanup
- UX: Simple Mode default ON; friendly error cards; incomplete banner + Continue/Undo; desktop wide layout; **drag splitter** chat|preview; i18n EN/VI keys
- Contracts in `src/ai/prompts.js`: `UI_KIT_CONTRACT`, `BACKEND_CONTRACT`, `AUTH_OPTIONAL_CONTRACT`, `AGENT_EDIT_CONTRACT`
- `src/design/simple-auth-scaffold.js` + `shouldOfferAuth` in `ideaPlanPrompt`
- `markProjectIncomplete` on major pause returns in `pipeline.js`
- Guards test: `tests/v1414-upgrade-guards.test.js` (must stay green)

## REMAINING WORK (prioritized)

### P1 — Stability & honesty (code)
1. Ensure **every** pause/fail path (build, improve, continue_build) sets `build-status.json` `{ projectIncomplete: true }` OR clear actionSession.resumable consistently; UI always shows Continue when resumable.
2. `continue_build` must reload staged/checkpoint files — never empty `source/` if syntax-valid files existed.
3. Improve path: after promote, **always** restart preview + `preview_refresh` (verify no regression of v1.41.1 condition).
4. When improve produces **0 file changes** for a user “please fix” request → status not success; message in user language “Chưa sửa được” + reason.

### P2 — Agent intelligence (code)
1. Unify improve/chat/create repair paths through one **agent session** API (`runAgentSession` / `native-tool-loop`) with read→edit→verify.
2. Expand tools parity: `list_directory`, `grep`/`search_text`, `search_replace`, read log/preview tools on all agent paths.
3. Context compaction default for long chats (`context-compaction.js` if present).
4. Optional: sequential research-then-edit (planOnly then allowWrite) with user Approve in Simple Mode.

### P3 — Generated app quality (code)
1. Post-generate normalizer: pin `package.json` versions; force `express` ^4.21.2 if `*`; strip TS syntax from `.js`; ensure `/api/health` + non-empty `public/index.html`.
2. Inject UI kit CSS variables into generated `public/styles.css` if missing (deterministic post-process, not only prompt).
3. When `shouldOfferAuth(idea)`: scaffold minimal `data/` + auth routes from `simple-auth-scaffold.js` (still optional).
4. Acceptance gate before “Done”: health 200, home page not empty, one primary flow smoke (can be static checks + fetch).

### P4 — UI polish (code)
1. Simple Mode: hide Publish/GitHub/provider noise until first successful preview.
2. Wire `renderFriendlyErrorCard` for AUTH_ERROR vs NO_TOOL_CALL vs STEP_LIMIT with correct CTA (key vs retry vs continue).
3. Optional: drag-splitter accessibility (keyboard arrows).
4. Ensure `uiLocale` drives all new strings; add keys to `public/locales/en.json` + `vi.json` and parity for other locales (EN fallback).

### P5 — Tests (code, no live AI required)
1. Extend `tests/v1414-upgrade-guards.test.js` or add `tests/v1415-*.test.js` for: `shouldOfferAuth`, inferAction UI phrases → improve (import real `ops.js` if deps resolve), partialCheckpoint promote keeps files (temp dir fixture).
2. Do not mark live kanban/booking E2E PASS without real keys.

### P6 — Live verification (human / env with keys) — NOT for mock
- 4 apps: kanban, booking, recipe CRUD, habit tracker
- Mid-loop plain-text model behavior
- Each: `/health` 200, preview assets 200, UI-API status enum match, no internal strings in UI

## OUT OF SCOPE / DO NOT START UNLESS EXPLICITLY ASKED
- Rewriting SoloHost publish contract
- Replacing AIProviderHub
- Cloud SaaS lock-in (Supabase-only architecture)
- Parallel multi-agent swarm (design only unless timeboxed spike)

## DELIVERABLES EACH SESSION
1. Code changes + tests green for new guards  
2. `UPGRADE_REPORT_vX.Y.Z.md` (done / not done / NOT_TESTED)  
3. Zip without node_modules + sha256 manifest  

## SUCCESS METRICS
- Ordinary user: Simple Mode, large type, one error card, Continue after pause  
- Desktop: chat|preview readable, splitter works  
- Generated app: UI kit + health + no empty shell  
- Chat language matches user message language  
