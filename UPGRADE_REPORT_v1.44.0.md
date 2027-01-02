# UPGRADE REPORT — App Builder for Pi SoloHost v1.44.0

Nền tảng xuất phát: **v1.43.1** (đồng bộ trực tiếp từ repo `https://github.com/cannoi/app-builder-pi-solohost.git`, commit `14439d7`).

## 1. ĐÃ LÀM (DONE)

### Yêu cầu trực tiếp của người dùng
- **Nút "Auto hoàn toàn" (`⚡ Auto hoàn toàn` / `auto_run`) trên bảng Plan nhúng trong chat:**
  - Cập nhật `public/plan-view.js` (thêm nút `auto_run` cho `waiting_user`, `draft`, `paused`, `blocked`, `running`).
  - Cập nhật `public/app.js` cho cả thẻ kế hoạch chờ duyệt (`renderPlanApprovalCard`) và bảng Plan nhúng (`handlePlanAction`): bấm sẽ bật `autonomyLevel: 'auto'` và gửi `autoRun: true`, `approvedByUser: true`, `planHash` (sửa luôn lỗi cũ là nút `approve` chưa gửi `approvedByUser` / `planHash`).
- **Xóa chữ `"Desktop Fullscreen"` trên Preview:**
  - Xóa `' · Fullscreen'` khỏi `previewMeta` trong `public/app.js` và xóa chữ `'Desktop'` lặp lại mặc định trong `public/index.html` (`previewMeta` chỉ hiện `Live` khi app đang chạy).
- **Chống đánh rớt API key sớm khi hết quota / hết số dư (2 lần thử ngẫu nhiên ở 2 mức model thấp hơn):**
  - Cập nhật `src/ai/hub/hub.js`: thêm `pickLowerTierQuotaFallbacks()` để khi gặp `QUOTA_EXHAUSTED`, `RATE_LIMITED` hoặc HTTP `402` (`insufficient_balance`), hệ thống **không** đánh rớt key ngay. Với chế độ không khóa model (`!isLockedSelection`), hệ thống tự chọn ngẫu nhiên **2 model ở 2 tầng thấp hơn** trên **cùng key đó** để thử trước; chỉ đánh dấu `QUOTA_EXCEEDED` nếu tất cả đều thất bại.
  - Chế độ khóa model (`lockPreferredModel`) vẫn giữ nguyên cam kết chỉ dùng đúng model đã chọn.
- **Gỡ 2 ô tích gây hoang mang trong Settings → AI Provider (`public/provider-center.js`):**
  - Đã xóa `#pcAllowPaid` (*Allow automatic fallback to PAID providers*) và `#pcAllowTrain` (*Allow sensitive data on providers that may log/train*) khỏi giao diện và khỏi payload lưu policy.
  - Giải thích tác dụng cũ của 2 ô này:
    1. `allowPaidFallback`: chỉ bật/tắt việc tự chuyển sang key trả phí khi key miễn phí hết lượt (vì người dùng tự nhập key vào app thì việc tự điều phối là tự nhiên).
    2. `allowSensitiveOnTrainingProviders`: lọc các provider miễn phí có nhãn `MAY_LOG_OR_TRAIN` khi cờ `sensitiveData: true` được truyền nội bộ. **App Builder KHÔNG hề thu thập telemetry, log nội dung chat hay gửi dữ liệu người dùng về máy chủ nào.**
  - Giữ lại các trường backend tương thích ngược để không phá các bài test API cũ.
- **Menu chọn 3 mức `AI: Auto` đặt ngay TRÊN danh sách khóa model:**
  - Thêm `#aiAutoTierSelect` trong `#aiModelPopover` (`public/index.html` + `public/app.js` + `public/styles.css`), nối với `POST /api/ai/hub/routing` (`src/api/routes.js`) và `src/ai/hub/model-strength.js` + `src/ai/hub/hub.js`:
    - **Trung bình (`medium` — khuyên dùng tài khoản miễn phí):** ưu tiên `B → C → A → S` khi làm task; khi lập kế hoạch ưu tiên `A → B → C → S`.
    - **Mạnh (`strong` — cân bằng):** ưu tiên `A → B → S → C` khi làm task; khi lập kế hoạch ưu tiên `S → A → B → C`.
    - **Tối đa (`max` — khuyên dùng tài khoản trả phí, mặc định giữ tương thích ngược với test v1.41.6–v1.42.5):** ưu tiên `S → A → B → C`.

### Hạng mục nâng cấp từ tài liệu v1.44.0 (`PROMPT_NANG_CAP_v1_44_PHAN_CON_LAI`)
- **P0 — Ổn định race condition `mission_done`:**
  - Trong `src/panel/dispatcher.js`, chuyển `recordEvent('mission_done'/'mission_blocked')` và `memory.appendMessage` lên **trước** `updateMission({ status: finalStatus })` để poller không bao giờ thấy trạng thái `done` khi sự kiện `mission_done` chưa kịp ghi.
- **P1 — Handoff Packet v2 & Return Report (`src/panel/task-contract-v3.js`):**
  - Thêm `buildHandoffPacketV2()` với ngân sách theo tầng (6000 ký tự model mạnh / 3000 ký tự model yếu) và cắt giảm theo đúng thứ tự ưu tiên (`style → attachments → evidence → facts → decisions`, giữ `acceptance` sau cùng).
  - Thêm `validateReturnReport()` (bắt buộc 6 mảng: `filesChanged`, `assumptions`, `unverified`, `decisionsMade`, `risks`, `nextSuggestions`) kèm `retryPrompt` cụ thể.
  - Thêm `detectRequirementContradictions()` phát hiện mâu thuẫn yêu cầu phổ biến (song ngữ Anh/Việt).
- **P2 — Attachments Phase 2 (`public/index.html`, `public/app.js`, `src/panel/attachment-digest.js`):**
  - Thêm `.docx,.xlsx` vào `accept` của `#fileInput`.
  - Giữ lại danh sách tệp đính kèm khi hiển thị thẻ "Connect AI".
  - Hiển thị dung lượng, nhãn giới hạn 20 MB, trạng thái và nút xóa trên chip đính kèm.
  - Bổ sung `status: 'read' | 'partial' | 'unreadable'`, phát hiện PDF scan (`scannedPdfLikely`), `classifyZipIntent()` (`webapp`/`api`/`static`/`data`/`docs`/`library`), và trích xuất `requirementsMatrix`.
- **P3 — Originality & Security Phase 2 (`src/jobs/uniqueness-security-gate.js`, `src/jobs/originality.js`):**
  - Quét toàn bộ 11 template trong `templates/domains/*`: `raw-innerhtml-user-data` khớp 10/11 template nên giữ ở mức `medium` để tránh chặn nhầm; nâng `permissive-cors-credentials` (0 false positive trên template) lên mức `high`.
  - Thêm `autoFixSafeSecurityIssues()` tự động sửa an toàn CORS `*` + `credentials: true` → `false`.
  - Thêm `appScopedKeyPrefix()`, `stripTemplateOriginHints()`, và `buildDeploymentSecretsTemplate()` (giữ secret ngoài `source/`).
- **P4 — Đa ngôn ngữ 14 ngôn ngữ & Release:**
  - Bổ sung đồng bộ 11 key mới (`ai.autoTier.*`, `plan.autoRun`, `plan.autoRunStarted`, `attach.tooLarge`, `attach.statusQueued`, `attach.remove`) vào đủ **14 file `public/locales/*.json`**.
  - Nâng version lên **`1.44.0`** trong `package.json` và `public/index.html?v=1.44.0`.

## 2. CHƯA LÀM (DEFERRED / OUT OF SCOPE)
- Chưa thêm **Vision description hook** gọi AI mô tả ảnh đính kèm (cần AI thật + chi phí token; giữ nguyên cơ chế chuyển ảnh trực tiếp sang Builder như v1.43.1).
- Chưa thêm `templates/domains/*/data/seed.json` vì trên repo GitHub gốc `14439d7` thư mục `data/` trong các template domain cũng không được commit (xem mục 3).
- Chưa thêm recon cache theo `sourceHash` sâu bên trong pipeline tạo app hay tự động sửa `mission_task` template branches để giữ phạm vi thay đổi tối thiểu và an toàn.

## 3. CHƯA KIỂM (NOT TESTED / KNOWN BASELINE)
- **Test với API AI thật (live providers):** `NOT_TESTED` (môi trường sandbox không chạy key thật).
- **Kiểm tra trực tiếp trên trình duyệt / điện thoại thật:** `NOT_TESTED`.
- **Tài liệu PDF/DOCX/XLSX thật có công cụ `unzip`/`zip`:** test `v1.43.1 digest: ZIP project` được `SKIP` trong container vì thiếu CLI `zip`.
- **Baseline fail sẵn trên repo gốc `14439d7`:** `tests/v1430-hybrid.test.js` (`H0: all 10 domain templates ship data/seed.json`) lỗi `ENOENT` do repo gốc không chứa `templates/domains/*/data/seed.json`.

## 4. GIỮ NGUYÊN (UNCHANGED)
- Không chạm vào `src/ai/providers/`, `src/i18n/`, `src/projects/`, `solohost/`.
- Không thay đổi dữ liệu người dùng (`data/`, `projects/`) hay `.env`.
- Giữ nguyên nhân lõi hybrid (L0/L1 → L2), Task Contract v3, chế độ khóa model (`lockPreferredModel`), Agent tool-calling, và quy tắc trả lời theo ngôn ngữ người dùng.
