# SECURITY_AND_RELIABILITY_REPORT — v1.58.6

## Đã xác minh thực tế (`PASS`)
1. **Sandbox Isolation (`G01`)**:
   - Bật Node `--permission` (`--allow-fs-read`, `--allow-fs-write`), chèn `paf-net-guard.cjs` chặn kết nối ngoài (`1.1.1.1:80` → `ERR_SANDBOX_NETWORK_DENIED`), chặn UNIX socket/UDP/external DNS.
   - Tool của AI (`src/ai/agent-tools.js`) luôn giữ `allowChildProcess: false`.
   - Runner host (`src/testing/engine.js` `runNodeTests`) chỉ bật `allowChildProcess: true` cho test app con có `spawn(process.execPath, ['src/server.js'])` và vẫn bị `paf-net-guard.cjs` chặn mạng ngoài.
2. **DNS-Rebinding Host Guard (`G02`)**:
   - Live Preview `GET /api/projects` với `Host: evil.example` → **HTTP 403**.
   - Vẫn cho phép `localhost`, `127.0.0.1`, IP LAN, `.local`, `.ts.net`, `.run.app`, hoặc cấu hình `BUILDER_ALLOWED_HOSTS`.
3. **CSRF Guard (`G02`)**:
   - Live Preview `POST /api/projects` với `Origin: https://evil.example` → **HTTP 403**.
   - Chặn `Sec-Fetch-Site: cross-site` và `Origin`/`Referer` khác host trên request ghi dữ liệu.
4. **DNS-Pinned SSRF Guard (`G14`)**:
   - `resolvePinnedPublicAddress()` chặn loopback (`127.0.0.1`), RFC1918, link-local và cloud metadata (`169.254.169.254`).
5. **MCP Client Safety (`G11`)**:
   - Mặc định tắt (`trusted: false` → `MCP_UNTRUSTED`).
   - Allowlist lệnh thực thi (`node`, `python3`, `python`), `shell: false`, từ chối `curl` (`MCP_COMMAND_DENIED`).
   - Env con chỉ truyền allowlist tối thiểu, timeout chặt (`MCP_TIMEOUT`), đóng tiến trình sạch.
6. **Quota & Billing Safety (`G04` — Live OpenRouter)**:
   - Không đọc/in/lưu API key vào log hoặc ZIP.
   - Khi `openrouter/free` hết quota ngày (`53/50`), `create_app` **dừng ngay sau `944ms`** với `status: failed`, không lặp `WAITING_RETRY`, và **không tự chuyển sang model trả phí** dù key có `$1.00` credit (`allowPaidFallback: false`).
7. **Restart Recovery (`G05`)**:
   - `resumeInterrupted()` đưa `create_app`/`improve`/`repair`/`continue_build` sang `paused`, bảo toàn file đã ghi và giữ lại `WAITING_RETRY` hợp lệ.

## Lưu ý bảo mật còn lại
- Khi chạy với `NODE_ENV` không phải container Docker worker (`containerSandbox: false`), Node `--permission` + `paf-net-guard.cjs` là lớp phòng vệ chính; khuyến nghị đặt `BUILDER_ACCESS_PASSWORD` khi mở cổng ra mạng LAN/Internet và bật Docker sandbox worker trên SoloHost.
- Trong môi trường Preview hiện tại, biến môi trường `GEMINI_API_KEY` đang không hợp lệ (`HTTP 401`), khiến Hub mặc định (khi `preferredProvider` rỗng) chạm `gemini-legacy` trước `openrouter-mybblr5y` (`HTTP 401` dừng an toàn, không xóa key).
