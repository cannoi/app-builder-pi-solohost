# UPGRADE_REPORT_v1.58.7 — App Builder for Pi SoloHost

Ngày hoàn tất: `2026-12-31`  
Phiên bản: `1.58.6` → **`1.58.7`**  
Kết luận trung thực: **CHƯA production-ready** cho đến khi kiểm thử E2E bằng AI thật (OpenRouter free quota hiện đang hết lượt `53/50` đến `2027-01-01T00:00:00Z`), build/push Docker image lên GHCR, và smoke test trên Raspberry Pi SoloHost thật.

---

## 1. Tóm tắt kết quả theo P0 → P3 & B1 → B8

| Hạng mục | Trạng thái | Bằng chứng chính |
| --- | --- | --- |
| **P0.1** Khôi phục 13 file seed JSON | **PASS** | `src/ai/hub/data/{providers,models,best-picks}-seed.json` (**92** providers, **442** models, **9** best picks) + 10 `templates/domains/*/data/seed.json` (khôi phục từ `DOMAIN_PACK_META` trong `scripts/build-domain-packs.mjs`, giữ nguyên các file domain đã có). |
| **P0.2** Neo `.gitignore` & `.dockerignore` | **PASS** | Neo `/data/`, `/artifacts/`, `/projects/`, `/workspace/`, giữ `!.env.example`, loại `.sandbox-auth/`. Kiểm tra `git check-ignore` trong repo tạm: `0/13` file seed bị ignore, `6/6` đường dẫn runtime/secret bị ignore. `tests/release-hygiene.test.js` **5/5 PASS**. |
| **P0.3** Cách ly OS-level cho `allowChildProcess` | **PASS** | `src/engineering/executor/exec.js` bọc tiến trình con `allowChildProcess` trong `unshare -r -m -n` + `chroot` (RO bind system dirs, RW bind `projectRoot`/`homeDir`, `tmpfs` cho `/tmp`/`/root`/`/home`, chỉ bật loopback `lo`). Fail-closed nếu host không hỗ trợ OS namespace sandbox (trừ khi đặt `PAF_ALLOW_UNISOLATED_CHILD_PROCESS=1`). PoC thực tế: `cat`, `python3` đọc file ngoài dự án/host workspace bị chặn, `curl` ra `1.1.1.1` bị chặn, loopback `127.0.0.1` vẫn PASS. `tests/intelligent-test-engine.test.js` **19/19 PASS**. |
| **P0.4** Resume `create_app` bị ngắt trước khi có `project_id` | **PASS** | Thêm `JobQueue.updatePayload()`, endpoint `POST /api/jobs/:id/resume`, lưu/tái sử dụng `createCheckpoint` (`analysis` + `plan`) trong `src/jobs/pipeline.js`. Test thực tế: ngắt `create_app` khi `project_id = null` → `paused` → `retryNow` → `done`, giữ nguyên checkpoint. |
| **P0.5** Đồng bộ version `1.58.7` | **PASS** (code/compose/UI) / **NOT_TESTED** (GHCR image) | Đã đồng bộ `1.58.7` tại `package.json`, `docker-compose.yml`, `SOLOHOST-docker-compose.yml`, `solohost/docker-compose.yml`, `public/index.html`, `RELEASE_MANIFEST.json`, `public/download.html`. **Chưa build/push image lên GHCR** (môi trường không có Docker daemon / GHCR creds). |
| **P1.1** Kiểm kê regex/từ khóa ngôn ngữ tự nhiên | **PASS** | Đã xuất `docs/audits/language-neutrality-inventory.json`: **101** vị trí legacy trên 13 file ưu tiên (`src/jobs/pipeline.js`: 36, `src/panel/service.js`: 16, `src/scripts/ops.js`: 14, `src/panel/intent.js`: 11, `src/ai/language.js`: 5, `src/testing/intent-test-generator.js`: 4, ...). |
| **P1.2** Một AI Intent Interpreter duy nhất | **PASS** (module + unit) / **BLOCKED** (benchmark 30×10 AI thật) | Tạo `src/ai/intent-interpreter.js` theo đúng schema JSON, cache SHA-256 theo `request + context + schemaVersion` lưu trong `taskState.intentCache`, retry tối đa 1 lần khi sai schema, AI chọn skill từ `{name, description}` catalog, **không fallback regex** khi thiếu AI / JSON hỏng / confidence thấp. Benchmark 30×10 bằng AI thật bị **BLOCKED** do OpenRouter free daily quota đang hết (`53/50`, reset `2027-01-01T00:00:00Z`), không tự chuyển sang model trả phí. |
| **P1.3** An toàn (AI không cấp quyền) | **PASS** | Kết quả Intent Interpreter chỉ phân loại/gắn `risk_flags`; mọi giới hạn đường dẫn, mạng và xác nhận phá hủy vẫn thực thi bằng code & sandbox. |
| **P1.4** RTL & đa ngôn ngữ | **PASS** | Sửa lỗi thật trong `src/ai/language.js`: `isRtlLocale()` trước đây trả `false` cho `'he'`, `'fa'`, `'ur'` khi chưa có file locale; nay nhận diện đúng cả mã BCP-47 lẫn tên ngôn ngữ cho `ar`, `he`, `fa`, `ur`. Giữ nguyên 14/14 locale (`660/660` keys gốc). |
| **P1 Lint** Chặn thêm từ khóa ngôn ngữ tự nhiên | **PASS** | `node scripts/lint-language-neutrality.mjs` → `ok: true`, `totalMatches: 101`, `baselineTotal: 101`, `regressions: []`. |
| **P2 Hooks audit log** | **PASS** | Tạo `src/agent/hooks-audit-logger.js` và gắn vào `src/server.js` — ghi JSONL đã che secret (xoay vòng 1 MB, giữ 3 file) cho các sự kiện `tool:*`, `file:*`, `recovery:*`, `task:*`, `stage:*`, `checkpoint:*`, `verification:*`. |
| **P2 MCP wiring** | **PASS** | Thêm `loadConfiguredMcpServers()` vào `src/agent/mcp-registry.js` và gọi trong `src/server.js` (**mặc định TẮT** trừ khi `MCP_ENABLED=1`, bắt buộc `trusted: true` và `allowedCommands` khác rỗng). |
| **P2 E2E (mock / live)** | **PASS** (mock `12/12`) / **BLOCKED** (live AI) | `npm run sim` đạt **12/12 PASS** (gồm CREATE, VI, scaffold, text-only nudge, partial preserve, quota fallback, Host/CSRF `403`/`403`, IMPROVE, REPAIR, UPGRADE, RESUME, PREVIEW HTTP `200`). E2E bằng AI thật bị **BLOCKED** do OpenRouter free daily quota hết lượt. |
| **P3 Lint & core suite** | **PASS** | `npm run lint` **3/3 PASS**; `tests/v1587-p0-p2.test.js` **8/8 PASS**; `tests/autonomous-upgrade-v1586.test.js` **10/10 PASS**; `tests/release-hygiene.test.js` **5/5 PASS**; `tests/intelligent-test-engine.test.js` **19/19 PASS**; `tests/v1501-coordinator-template-grounding.test.js` **4/4 PASS**. |
| **P3 Barrel facade / dead code** | **NOT_TESTED** (audit note) | Grep xác nhận 6 facade `src/ai/{agent,intelligence,memory,engineering}/index.js`, `src/{verification,workspace}/index.js` hiện chưa có consumer nội bộ trong `src/` (được giữ làm API công khai, không xóa để tránh phá import ngoài/test cũ). |
| **B1** Project Intelligence benchmark | **NOT_TESTED** | Giữ nguyên `src/agent/project-intelligence.js`; chưa đo precision/recall mới. |
| **B2** Agent Skills chuẩn YAML mở | **PASS** | Nâng cấp `src/agent/skills-loader.js` dùng thư viện `yaml` (`^2.6.1`), hỗ trợ `listSkillCatalog()` cho AI chọn skill, `readSkillResource()` nạp lười `references/` & `assets/` (chặn `scripts/`, symlink, path traversal). |
| **B3** Retry/fallback fail-fast | **PASS** | Giữ nguyên fix live `v1.58.6` trong `src/jobs/retry-policy.js` (`AI_QUOTA`/`FREE_DAILY_LIMIT`/401/402 dừng ngay, không lặp `WAITING_RETRY`, không tự đổi sang model trả phí). |
| **B4** DNS-pinned SSRF | **PASS** | Đã xác minh `src/agent/tools/web-research.js` dùng `resolvePinnedPublicAddress` + `pinnedHttpGet` cho từng redirect hop. |
| **B5** Sandbox Python | **NOT_TESTED** | Chưa thêm named Python runner ngang mức Node. |
| **B6** Tách `jobs/pipeline.js` | **NOT_TESTED** | Hoãn tách `pipeline.js` (10,127 dòng) cho đến khi xử lý xong test legacy và E2E AI thật. |
| **B7** Dockerfile / compose / docs | **PARTIAL** | Đã đồng bộ version compose & neo `.dockerignore`. Chưa gộp 3 file compose thành 1 nguồn duy nhất và chưa di chuyển báo cáo cũ vào `docs/history`. |
| **B8** UX plan/progress/i18n | **PARTIAL** | Đã đồng bộ UI version `1.58.7` và giữ nguyên 14/14 locale; chưa rà soát toàn bộ chuỗi UX mới. |

---

## 2. Thay đổi bắt buộc vào các file trước đó được giữ nguyên (có giải thích)

- **`.gitignore` & `.dockerignore`**: Sửa theo yêu cầu P0.2 để neo `/data/`, `/artifacts/`, `/projects/`, `/workspace/` và chặn `.sandbox-auth/`, giúp 13 file seed JSON không bị Git/Docker bỏ sót.
- **`src/ai/hub/data/*.json` (3 file) & `templates/domains/*/data/seed.json` (10 file)**: Khôi phục theo yêu cầu P0.1 (nguồn: `v1.58.4.zip` cho 3 file hub và `scripts/build-domain-packs.mjs` cho 10 file domain seed).
- **`package.json`, `docker-compose.yml`, `SOLOHOST-docker-compose.yml`, `solohost/docker-compose.yml`, `public/index.html`**: Đồng bộ version `1.58.7` theo yêu cầu P0.5.
- **`src/ai/language.js`**: Sửa bug `isRtlLocale()` để hỗ trợ `he`, `fa`, `ur` ngoài `ar` và dùng `isRtlLocale(value)` trong `languageInstructionFor`.
- **`src/server.js`**: Gắn `installHooksAuditLogger()` và gọi `loadConfiguredMcpServers()` (mặc định tắt).

---

## 3. Số liệu kiểm thử thực tế

- `node --test tests/v1587-p0-p2.test.js`: **8/8 PASS** (`1.85s`)
- `node --test tests/autonomous-upgrade-v1586.test.js tests/release-hygiene.test.js tests/intelligent-test-engine.test.js tests/v1501-coordinator-template-grounding.test.js`: **38/38 PASS**
- `node --test tests/continuous-evolution.test.js tests/engineering-v110.test.js tests/v1610-agent-runtime.test.js tests/unified-agent-runtime.test.js`: **47/48 PASS** (1 lỗi legacy có sẵn ở `continuous-evolution.test.js` #6; bài #5 `.gitignore` đã chuyển sang **PASS** sau P0.2)
- `npm run lint`: **3/3 PASS**
- `node scripts/lint-language-neutrality.mjs`: **PASS** (`101/101` baseline, `0` regressions)
- `npm run sim`: **12/12 PASS**
- **Lượt giải nén sạch ZIP `v1_58_7.zip`**: xem kết quả ở phần cuối / `RELEASE_MANIFEST.json`.
- **AI calls trước/sau**:
  - `create_app` resume trước khi có `project_id`: trước đây gọi lại `IDEA_ANALYSIS` + `PRODUCT_PLANNING` (hoặc kẹt `paused`); nay tái sử dụng `createCheckpoint` (`0` lần gọi lặp).
  - `intent-interpreter`: tối đa `1` lần gọi AI (retry `1` lần nếu sai schema), các lần resume/trùng hash dùng cache `0` AI calls.

---

## 4. Việc còn lại (cần môi trường / quyền bên ngoài)

1. Chạy benchmark 30 ý định × 10 ngôn ngữ và E2E 20+ yêu cầu bằng **AI thật** sau khi OpenRouter free quota reset (`2027-01-01T00:00:00Z`) hoặc khi bạn cho phép dùng model trả phí / key khác.
2. Build & push Docker image `ghcr.io/cannoi/app-builder-pi-solohost:1.58.7` trên môi trường có Docker + GHCR token.
3. Smoke test trực tiếp trên thiết bị **Raspberry Pi SoloHost** thật.
4. Chuyển dần 101 vị trí regex/từ khóa legacy trong `docs/audits/language-neutrality-inventory.json` sang `src/ai/intent-interpreter.js`.
5. Xử lý các hạng mục B1, B5, B6, B7/B8 còn lại.
