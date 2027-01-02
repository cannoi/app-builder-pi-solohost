# Báo cáo điều tra & nâng cấp v1.55.0 — Phiên `Quản Lý Quán Lý Quán`

**Ngày:** 2026-12-27  
**Project ID:** `6e1d1d2b-ee7c-44f3-a789-8b081066a20c`  
**Mission ID:** `mis_01510f9b-eac`  
**Trạng thái cuối trong DB:** `blocked` (`plan_version: 2`, `recoveryGrants: 2`, `mission.usage`: `totalAiCalls: 52`, `totalTokens: 570,100`, `totalLatencyMs: 515,569`)

---

## 1. Số liệu thực tế từ `data/factory.db` (`ai_requests`: 49 lượt gọi)

- **Tổng tokens (`ai_requests`):** `575,907` tokens
- **Tổng thời gian chờ AI:** `528,920 ms` (`8.8 phút`)

### Theo tác vụ (`task`)
| Tác vụ | Calls | OK / Fail | Tokens | Latency (ms) | Ghi chú |
|---|---:|---:|---:|---:|---|
| `AGENT_EDIT` | 40 | 37 / 3 | 430,381 (74.7%) | 476,629 | 90.1% tổng thời gian chờ AI |
| `DEBUGGING` | 4 | 4 / 0 | **114,906 (20.0%)** | 6,521 | 4 call liên tiếp phình `23,354 → 28,370 → 31,573 → 31,609` |
| `USER_CHAT` | 3 | 3 / 0 | 17,906 (3.1%) | 25,185 | Chat theo ngôn ngữ người dùng |
| `INTENT_FUNCTIONAL_TEST` | 2 | 2 / 0 | 12,714 (2.2%) | 20,585 | Đã giảm mạnh nhờ kiểm tra xác định từ v1.54.0 |

### Model chậm nhất vs nhanh nhất
| Model | Calls | OK / Fail | Latency tổng (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `ai-horde:Qwen/Qwen4-35B-A3B` | 2 | 2 / 0 | **104,259** | 53,528 |
| `gemini:gemini-helium` | 2 | 1 / 1 | **102,697** | 71,902 |
| `gemini:gemini-4-hydrogen` | 2 | 2 / 0 | **94,590** | 49,141 |
| `mistral:ministral-8b-2512` | 2 | 2 / 0 | **58,024** | 56,388 |
| `gemini:gemini-3.1-flash-lite-preview` | 2 | 2 / 0 | 1,496 | 815 |
| `gemini:gemini-3.5-flash-lite` | 1 | 1 / 0 | 1,808 | 1,808 |
| `mistral:ministral-14b-latest` | 2 | 2 / 0 | 3,800 | 2,336 |
| `mistral:ministral-3b-latest` | 3 | 3 / 0 | 5,461 | 3,617 |
| `mistral:codestral-latest` | 3 | 3 / 0 | 7,272 | 4,280 |

> **8 lượt gọi** trên 4 model chậm (`ai-horde`, `gemini-helium`, `gemini-4-hydrogen`, `ministral-8b-2512`) chiếm **359,570 ms / 528,920 ms = 68.0%** tổng thời gian chờ AI.

### Nguyên nhân gốc đã xác minh
1. **P0 — `provider_failure` bị bọc thành `SOURCE_ERROR` / `No verified changes were promoted.`:**  
   Job `c9fd7825` (`08:54:35.019Z`) ghi rõ `[repair] AI quota/rate limit was reached. cohere/command-a-03-2025: The provider is temporarily rate-limited.`, nhưng wrapper `task-sandbox` ghi đè thành `No verified changes were promoted.` → `dispatcher` đếm `SOURCE_ERROR` (`occurrences: 5`) và chặn mission thay vì tạm dừng theo quota provider.
2. **P0 — `recoveryGrants` không reset `failureIncidents`:**  
   Khi người dùng bấm tiếp tục (`recoveryGrants: 1 → 2`), `fingerprints` được reset nhưng `failureIncidents` vẫn giữ `occurrences: 4–5`, khiến lần lỗi kế tiếp bị `REPEATED_FAILURE_STOP` ngay ở `attempt 1`.
3. **P1 — Phình ngữ cảnh `DEBUGGING` `need_files` (114,906 tokens trong 7 giây):**  
   `src/jobs/improve-ai-cycle.js` nối dồn `extra +=` file snippets mà không khử trùng lặp file đã nạp và không giới hạn tổng dung lượng snippet.
4. **P1 — Routing ưu tiên model chậm / public-queue (`ai-horde`):**  
   `src/ai/hub/model-strength.js` chưa đẩy provider xếp hàng công khai (`ai-horde`) xuống sau API trực tiếp khi cold-start, và chỉ so sánh EWMA khi **cả hai** model đều đã có số liệu.
5. **P1 — `intent_functional_test` cắt mất dòng lỗi thực & summary thành công bị bắt nhầm thành lỗi:**  
   Job `3c39425b` đạt 9/10 check (`static`, `unit_test`, `security`, `preview`, `browser_qa`, `backend_contract`, `ui_not_skeleton`, `minimal_syntax_imports`, `ui_data_reality`) nhưng `intent_functional_test` bị cắt ở dòng `TAP version 13 / # Subtest / duration_ms`. Ngoài ra `monitor_error_detected` bắt nhầm dòng `"✓ Hoàn tất\nĐã áp dụng và kiểm tra đạt..."` làm summary lỗi.
6. **P1 — 2 nút Recovery tách rời (`▶ Tiếp tục` & `🛠 Tự sửa lỗi`) gây bối rối cho người dùng.**

---

## 2. Đã làm được (v1.55.0)

- **Gộp 2 nút `▶ Tiếp tục` + `🛠 Tự sửa lỗi` thành 1 nút thông minh duy nhất (`▶ Tiếp tục`)** trong `public/app.js` (`renderRecoveryCard()`):
  - Nếu có `mission`: tự gọi resume với `grantRecovery: true`; nếu mission hết giới hạn phục hồi hoặc không chạy tiếp được thì tự chuyển sang `triggerQuickAiRepair`.
  - Nếu lỗi trực tiếp trên project (không có mission): tự chọn sửa lỗi AI (`triggerQuickAiRepair`) cho lỗi code/build, hoặc resume nếu là tạm dừng/hủy.
  - Giữ nguyên nút `↩ Hoàn tác` (`undoBtn`) để đảm bảo an toàn.
  - Cập nhật `recovery.bodySafe` ở toàn bộ 14 file ngôn ngữ trong `public/locales/*.json` (không còn nói "3 cách / 3 options"). Vẫn giữ khóa `recovery.autoFix` trong JSON để tương thích ngược.
- **Chặn phình token `DEBUGGING` `need_files`** (`src/jobs/improve-ai-cycle.js`):
  - Khử trùng đường dẫn file đã gửi (`loadedSnippetPaths`), áp trần `MAX_EXTRA_SNIPPET_CHARS = 12000` và `SNIPPET_PER_FILE_CHARS = 4500`, không lặp lại `workPromptPreamble`.
  - Đã bắt và sửa thêm 1 edge case khi AI xin trùng file ở vòng 2 (trước đây dễ `break` sớm trước khi nhận patch).
- **Cải thiện routing độ trễ** (`src/ai/hub/model-strength.js`):
  - Thêm `isPublicQueueProvider()` để đẩy `ai-horde` / `koboldcpp` xuống sau các provider API trực tiếp khi cold-start (vẫn giữ làm fallback).
  - Thêm demote 1 phía cho model có EWMA `>= 20,000 ms` (tránh lặp lại model 50s+ ở retry).
- **Sửa phân loại `provider_failure` & reset `failureIncidents`** (`src/jobs/pipeline.js`, `src/panel/dispatcher.js`):
  - `task-sandbox` wrapper nhận diện `isProviderPaused` và giữ nguyên trạng thái tạm dừng provider, không ghi đè thành `No verified changes were promoted.`.
  - `dispatcher.resume()` reset `failureIncidents: []` khi cấp cửa sổ phục hồi mới (`shouldGrantRecovery`).
  - `dispatcher` quét thêm `settledJob.events` để phát hiện `AI quota/rate limit` nếu sandbox unwind làm rơi `providerCode`.
- **Làm sạch thông điệp lỗi `intent_functional_test` & summary thành công** (`src/jobs/pipeline.js`, `src/panel/error-standard.js`):
  - Lọc bỏ header `TAP version 13`, `# Subtest:`, `duration_ms:` để giữ nguyên dòng assertion lỗi thật cho lần sửa mục tiêu kế tiếp (không làm yếu test).
  - `isNonErrorSummaryMessage()` nhận diện `Đã áp dụng và kiểm tra đạt` / `Applied and verified`.

## 3. File buộc phải cập nhật test cũ (đã thông báo rõ)
- `tests/v1460-fixes.test.js` (dòng 33–52): trước đây kiểm tra cố định 3 nút (`is-fix` riêng). Do bạn yêu cầu gộp 2 nút làm 1 nên test đã được cập nhật để xác minh đúng thiết kế mới (`is-primary` thông minh + `is-undo`, không còn `is-fix` riêng).

## 4. Chưa làm được / Giới hạn cần lưu ý
- Không tự sửa/giảm độ chặt của `intent_functional_test` (giữ nguyên nguyên tắc không làm yếu assertion).
- Không chạy lại phiên tạo app AI thật với API key trực tiếp trong lượt này (`NOT_TESTED` end-to-end với provider thật), do đó mức giảm token/latency thực tế sau nâng cấp cần đo ở phiên chạy mới tiếp theo.
- Các provider ngoài (Cohere rate-limit, Gemini model queue/hết quota tạm thời) vẫn phụ thuộc hạn mức API của tài khoản bạn.
- Hai test có sẵn từ trước (không liên quan thay đổi lần này) vẫn giữ nguyên: `tests/v1515-p0-p1-coordinator-upgrade.test.js` (subtest 12) và `tests/v1520-stability-fixes.test.js` (A7).
- Nút `autofix` riêng trong thanh trạng thái crash Preview (`public/app.js:5293`, `src/preview.js:1149`) được giữ nguyên vì chỉ hiển thị khi tiến trình Preview bị sập, khác với Recovery Card ở chat.

## 5. Kết quả kiểm tra xác minh
- `compile_applet`: **PASS**
- `lint_applet` (`tests/no-undeclared-identifiers.test.js`): **PASS (3/3)**
- `node --check` trên 6 file đã sửa: **PASS**
- `node --test tests/v1550-smart-continue.test.js tests/v1540-perf-token-recovery.test.js tests/v1460-fixes.test.js`: **PASS (19/19)**
