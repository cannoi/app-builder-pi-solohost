# TEST_RESULTS_AND_EVIDENCE — v1.58.6

## 1. Kiểm thử tự động (Automated Suites)
| Bộ kiểm thử | Lệnh / Phạm vi | Kết quả | Trạng thái |
|---|---|---|---|
| Build check | `compile_applet` (`npm run build` / `node --check src/server.js`) | Build succeeded | **PASS** |
| Lint / undeclared identifiers | `lint_applet` (`tests/no-undeclared-identifiers.test.js`) | **3/3 pass, 0 fail** | **PASS** |
| Autonomous upgrade v1.58.6 | `node --test tests/autonomous-upgrade-v1586.test.js` (G01, G02, G03, G04, G04-OpenRouter, G05, G07/G08, G11-MCP, G14, 6 facades) | **10/10 pass, 0 fail** (3.1s) | **PASS** |
| Core stability & engine | `v1520-stability-fixes`, `v1501-coordinator-template-grounding`, `intelligent-test-engine`, `db`, `access-and-publish-gate`, `http-preview` | **48/48 pass, 0 fail** (8.4s) | **PASS** |
| Unified Agent & v1.61.0 | `tests/v1610-*.test.js tests/unified-agent-*.test.js` | **30/30 pass, 0 fail** | **PASS** |
| Engineering v1.10 | `node --test tests/engineering-v110.test.js` | **38/38 pass, 0 fail** | **PASS** |
| E2E Simulation (`npm run sim`) | 12 kịch bản mock AI (6 CREATE + security + improve + repair + upgrade/inspect + resume + preview HTTP 200) | **12/12 pass, 0 fail** | **PASS** |
| i18n 14 locales | So khớp toàn bộ key trong `public/locales/*.json` với `en.json` (660 keys) | 14/14 locale `missing: 0` (`ar` có +4 khóa số nhiều) | **PASS** |

## 2. Kiểm thử thực tế trên Live Preview (`http://127.0.0.1:3000`) & OpenRouter
| Hạng mục | Bằng chứng thực tế | Trạng thái |
|---|---|---|
| Live Security (`Host` + `CSRF`) | `Host: evil.example` → **403**; `POST /api/projects` `Origin: https://evil.example` → **403** | **PASS** |
| OpenRouter Key Metadata (`GET /api/v1/key`) | `HTTP 200`, label `sk-or-v1-48f...1e6`, `limit_usd: 1`, `spend_usd: 0`, `remaining_usd: 1`, `free_model_daily_requests: used=53, limit=50, remaining=0`, reset `2027-01-01T00:00:00Z` | **PASS** |
| OpenRouter Live Catalog (`POST /api/ai/hub/refresh`) | `HTTP 200`, đồng bộ **342 models** (14 free models có `tools: true`) | **PASS** |
| OpenRouter Health Check (`POST /api/ai/hub/health`) | `healthState: "QUOTA_EXCEEDED"`, `code: "QUOTA_EXHAUSTED"` | **PASS** |
| OpenRouter Capability Probe (`probe-capabilities`) | `openrouter/free` & `google/gemma-4-31b-it:free` → `probed.chat: false, calls: 1` (fail-fast) | **PASS** |
| OpenRouter `create_app` (TRƯỚC bản vá `retry-policy.js`) | `status: "WAITING_RETRY"` sau 523ms (sai — nhầm daily quota là rate limit tạm) | **FAIL (đã sửa)** |
| OpenRouter `create_app` (SAU bản vá `retry-policy.js`) | `status: "failed"` sau **944ms**, `"Daily free-model request quota is exhausted on this provider. Builder stopped immediately and will not switch to a paid model without your permission."` | **PASS** |
| Live E2E `CREATE` / `IMPROVE` / `REPAIR` / `UPGRADE` với OpenRouter free | Bị chặn do `free_model_daily_requests.remaining = 0` đến `2027-01-01T00:00:00Z` | **BLOCKED** |
| Live E2E với OpenRouter paid model | Không tự gọi vì `aiUsageLevel: "free"`, `allowPaidFallback: false` | **SKIPPED** |
| Docker build ARM64 / Pi SoloHost / Windows `.ps1` | Không có Docker daemon, phần cứng Pi hoặc Windows | **NOT_TESTED** |

## 3. Các test cũ thượng nguồn v1.58.5 còn lệch kỳ vọng (chưa sửa để bảo vệ vùng cấm)
- `release-hygiene.test.js` #2 & `continuous-evolution.test.js` #5: kiểm tra `.gitignore` gốc upstream v1.58.5.
- `continuous-evolution.test.js` #6, `master-upgrade-suite.test.js` #4: kiểm tra hành vi `src/ai/hub/**` (vùng bảo vệ).
- `master-upgrade-suite.test.js` #9: regex kiểm source `src/panel/dispatcher.js`.
- `v1416-phase123-architecture.test.js` #2, `v1515-p0-p1-coordinator-upgrade.test.js` #12, `hardening.test.js` #14, `versions.test.js` #5, `upgrade-p0-p1-regression.test.js` #6: lệch hợp đồng cũ upstream v1.58.5 hoặc do `GEMINI_API_KEY` môi trường trả `401`.
