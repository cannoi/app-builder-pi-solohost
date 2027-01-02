# Preview & Sandbox Report (v1.58.8)

- **Isolated task sandbox**: Verified live during `mis_df0d95b9-a35` — when `v1_t3` and `v2_t3_deepfix1` failed verification, the sandbox discarded staged diffs and preserved `main project source unchanged` (`GET /preview/quan-ly-chi-tieu-gia-dinh/api/transactions` remained HTTP 200 with real SQLite items).
- **Preview proxy wrapper**: `GET /preview/quan-ly-chi-tieu-gia-dinh/` wraps the app inside `#bar` + `<iframe>` with `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `cache-control: no-store`.
- **Static verification gap closed**: Added check `4e` in `src/testing/engine.js` to catch missing `<script src="/app.js"></script>` in `public/index.html` alongside the existing stylesheet link check.
- **Known preview baseline finding**: The generated app's `public/app.js` threw `Cannot set properties of null (setting 'innerHTML')` in the inner iframe on the un-upgraded snapshot; this is in the generated test project, not the Builder shell (`0` errors on Builder UI).
