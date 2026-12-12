# v1.14.4 — Panel decision loop fix + single "New app" flow via AI Panel

## Fixed
- src/panel/evaluator.js: AI evaluator can no longer choose `ask_user` for a technical failure (only for a question Builder itself raised); prompt no longer lets it invent "Retry is FORBIDDEN".
- src/panel/dispatcher.js: removed the generic 3-option recovery list; a question is never repeated in a Mission (also after replan); max 3 questions per Mission; when automatic recovery is exhausted the Panel stops with an evidence report and one concrete next step ("Inspect real state & plan a fix").
- tests/panel-decision-loop.test.js (new, 2 tests).

## New app flow
- public/ai-panel.js: `window.pafPanelHandoff` (opens Panel in New-app workspace; files/ZIP -> intake summary; text -> plan awaiting user approval).
- public/app.js: in New-app state the chat is handed to the Panel before any build call.
- public/index.html: cache-bust 1.14.4. tests/new-app-panel-handoff.test.js (new, 3 tests).

## Not changed (explained)
- Server endpoints POST /api/chat and POST /api/projects (create_app job) still exist as API/test fallback; the UI no longer calls them for New app.
- Root cause of "every create fails" with a real AI key could not be reproduced offline.
- package.json version left at 1.14.3 (compose tags and tests are tied to it).
