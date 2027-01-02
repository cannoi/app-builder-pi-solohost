# UPGRADE_REPORT — App Builder for Pi SoloHost v1.58.6

- **Phiên bản nguồn:** `1.58.5` (`https://github.com/cannoi/app-builder-pi-solohost.git`)
- **Phiên bản hiện tại:** `1.58.6` (`package.json`, `RELEASE_MANIFEST.json`, ZIP)
- **Lưu ý vùng bảo vệ:** `public/index.html` và `docker-compose.yml` nằm trong vùng bảo vệ nên chuỗi hiển thị tĩnh vẫn giữ `1.58.5`.
- **Trạng thái tổng thể:** **PARTIAL (sẵn sàng tiếp tục kiểm thử AI thật khi quota miễn phí OpenRouter reset hoặc khi người dùng cho phép model trả phí).**

## Tóm tắt theo trạng thái
| Hạng mục | Trạng thái | Bằng chứng |
|---|---|---|
| Sandbox Node `--permission`, chặn mạng ngoài, hỗ trợ test loopback cha-con | **DONE / PASS** | `tests/autonomous-upgrade-v1586.test.js` #1, `tests/intelligent-test-engine.test.js` 19/19 |
| Host DNS-rebinding Guard & CSRF Origin/Sec-Fetch-Site Guard | **DONE / PASS** | Live Preview `Host: evil.example -> 403`, `Origin: https://evil.example -> 403` |
| DNS-pinned SSRF Guard (`web-research.js`) | **DONE / PASS** | `tests/autonomous-upgrade-v1586.test.js` #7 |
| Two-phase Progressive Agent Skills + `testing-verification` builtin | **DONE / PASS** | `tests/autonomous-upgrade-v1586.test.js` #3 |
| Retry policy fail-fast (kể cả lỗi live `AI_QUOTA` / `FREE_DAILY_LIMIT` OpenRouter) | **DONE / PASS** | Live OpenRouter `openrouter/free` dừng sau `944ms` (`status: failed`, không lặp `WAITING_RETRY`, không tự chuyển model trả phí) |
| Resume `create_app` sau restart (`paused`, giữ file hợp lệ) | **DONE / PASS** | `tests/autonomous-upgrade-v1586.test.js` #5, `npm run sim` `resume` |
| Unified Agent Runtime & Full Lifecycle Hooks (`tool:*`, `file:*`, `recovery:*`) | **DONE / PASS** | `tests/autonomous-upgrade-v1586.test.js` #6, `sim` `upgrade/inspect` (`mode=UPGRADE`) |
| 6 ES Barrel Facades kiến trúc mục tiêu | **DONE / PASS** | `src/ai/{agent,intelligence,memory,engineering}/index.js`, `src/{verification,workspace}/index.js` |
| Stdio JSON-RPC 2.0 MCP Client (`G11`, mặc định tắt, allowlist) | **DONE / PASS** | `src/agent/mcp-client.js`, `connectMcpServer()`, `tests/autonomous-upgrade-v1586.test.js` #10 |
| E2E mô phỏng đầy đủ (CREATE, IMPROVE, REPAIR, UPGRADE, RESUME, SECURITY, PREVIEW) | **DONE / PASS** | `npm run sim`: **12/12 PASS** |
| Quốc tế hóa 14 ngôn ngữ (`ar,de,en,es,fil,fr,hi,id,ja,ko,pt-BR,tr,vi,zh`) | **DONE / PASS** | 14/14 locale đủ 660/660 khóa gốc (`missing: 0`, `ar` có thêm 4 khóa số nhiều) |
| Kiểm thử sinh app đầy đủ với **OpenRouter AI thật** | **BLOCKED (free quota)** | Key hợp lệ (`HTTP 200 /api/v1/key`), `free_model_daily_requests: 53/50 (remaining: 0, reset 2027-01-01T00:00:00Z)`. Key có `$1.00` credit nhưng `allowPaidFallback: false` & `aiUsageLevel: "free"` nên **không tự gọi model trả phí**. |
| Phân rã monolith (`pipeline.js`, `dispatcher.js`, `hub.js`, `service.js`) | **PARTIAL** | Đã xuất barrel facades; giữ nguyên lõi ổn định tránh hồi quy |
| Dọn dẹp dead code & tài liệu gốc | **NOT_DONE** | Chưa xóa file cũ khi chưa kiểm chứng động toàn bộ import |
| Chạy dự án Python trong sandbox (`G16`) | **NOT_DONE** | Chưa mở command `python` trong `policy.js` để giữ chặt cách ly Node P0 |
| Docker build ARM64 / Raspberry Pi vật lý / Windows launcher thực tế | **NOT_TESTED** | Môi trường sandbox không có Docker daemon, Pi 4/5 hay Windows |
