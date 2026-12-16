# Upgrade Report — v1.16.2 (base: v1.16.1)

## Done (verified)
- Versions backend: `SnapshotStore.createVersion/listVersions/getVersion/deleteVersion/hasVersionForMission`, metadata in `<project>/versions.json`, protected from retention (`version-*`), clean copies (no node_modules/.env/logs), 5 API routes.
- Automatic version before a plan starts changing an existing app (once per mission, with the full prompt, plan outline); restore saves the current app first; delete needs `confirm:true`.
- UI: "🕘 Versions" button replaces "💛 Donate" (icon + name, same style as Run/Publish); modal lists versions, details (request text, plan steps, file count, Copy / Restore / Delete) are hidden until the user opens a version; 14 languages; checked in real Chromium at 390 px.
- Donation removed everywhere (both buttons, modal, Pi Wallet address, MB Bank account, QR image, Feedback-tab box, locale keys, CSS, docs).
- Tests: full suite + syntax check on the extracted release ZIP; release-check before/after.

## Not done / notes
- A version is created for **Panel plans (Missions) on an existing app** and manually. A brand-new app has no earlier state (its first copy is the "Initial version"). Builder-chat "Improve" without a plan and Upgrade-from-GitHub keep using their existing internal checkpoints (not shown in Versions).
- Docker/GHCR build and device test: NOT_TESTED. The "Initial version" row (baseline) has no stored request.
- The Feedback Hub ID `SHFH-CANNOI-0905428801` contains a number; it is a Hub identifier used for feedback sync, NOT a donation account, so it was left unchanged (changing it would break Feedback). Tell me if you want it replaced.

## Changed outside the request
Compose tag 1.16.1 → 1.16.2; previous report moved to `docs/history/`.
