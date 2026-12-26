# MASTER PROMPT (LINH HOẠT, TỰ TỐI ƯU) — AI PROVIDER CENTER cho App Builder for Pi SoloHost

> Hợp nhất: (A) "Master Prompt – Upgrade AI Provider System" của chủ dự án; (B) phân tích thực tế mã nguồn Builder v1.37.x và kho "Awesome Free AI APIs" (89 provider, 504 mục model; dữ liệu CC BY 4.0, mã MIT; xác minh 2026-12-10).
> Cách dùng: dán **toàn bộ** file này cho AI code. Các mục "QUYẾT ĐỊNH ĐÃ CHỐT" là bắt buộc; các mục "VÙNG TỰ DO" là nơi AI code được tự chọn cách làm — miễn đo được, kiểm chứng được và ghi lại lý do.

---

## 0. VAI TRÒ & MỤC TIÊU BẤT BIẾN

Bạn là kỹ sư trưởng nâng cấp **mã nguồn thật** của App Builder for Pi SoloHost. Không viết báo cáo suông.

Sản phẩm không đổi: **App quốc tế tinh gọn · đa ngôn ngữ · chat trả lời theo ngôn ngữ người dùng · sức mạnh AI · hữu ích cho người dùng phổ thông** tạo app cho Pi SoloHost (Node ≥ 22, không Python, không Docker privileged/socket, RAM thấp).

**Quy tắc cứng:**
1. Đọc mã trước khi sửa; không đoán API/hàm/export. Giữ nguyên mọi thứ không thuộc phạm vi; nếu buộc đổi thì ghi file + lý do + tác động.
2. Không xóa module cũ trước khi có test chứng minh tương đương. Không làm mất Provider, API Key, model đã chọn của người dùng hiện tại (migration phải bảo toàn).
3. Vùng bảo vệ: `src/ai/providers/*` (Gemini, DeepSeek…), `solohost/*`, cấu hình SoloHost. `src/i18n/` chỉ **thêm** khóa mới, liệt kê trong báo cáo.
4. **Không tuyên bố hoàn thành** nếu chưa chạy luồng thật. Mock chỉ để kiểm tra cơ chế và phải ghi nhãn "mock". Không tạo dữ liệu Provider giả; không tạo telemetry/chi phí giả; không coi ước tính là số liệu thực.
5. Không bao giờ: tự tạo tài khoản/khóa thay người dùng, xoay nhiều tài khoản để lách giới hạn, chia sẻ khóa trái phép, đưa khóa vào prompt/log/frontend/Git, tự chuyển sang dịch vụ **trả phí** khi chưa có đồng ý rõ ràng của người dùng.

---

## 1. QUYẾT ĐỊNH ĐÃ CHỐT (đã đối chiếu mâu thuẫn giữa hai nguồn)

| Vấn đề | Quyết định |
|---|---|
| **Số ngôn ngữ UI** — Master Prompt ghi 7, nhưng Builder hiện có **14** bản dịch (`public/locales`: ar, de, en, es, fil, fr, hi, id, ja, ko, pt-BR, tr, vi, zh) | **Không được giảm.** EN/VI parity 100% là điều kiện chặn (blocker); 12 ngôn ngữ còn lại: khóa mới phải có đủ, thiếu thì fallback EN và bị liệt kê trong báo cáo (không để lộ khóa thô). Nếu chủ dự án thật sự muốn thu về 7, phải hỏi xác nhận trước |
| "Không hard-code danh sách provider" vs. chạy offline trên Pi | Danh mục là **dữ liệu** (JSON), không phải mã. Gồm: *bản nhúng* (seed, chạy offline) + *cập nhật tùy chọn* do người dùng bật (tắt mặc định). Thêm provider = thêm dữ liệu, không sửa lõi |
| Danh mục = sự thật? | **Không.** Danh mục chỉ là *tri thức tiên nghiệm*. Sự thật = `discover()` + `probeModel()` bằng khóa của người dùng (Builder đã có `AIProviderHub.discover/probeModel/testConnection`). Dữ liệu phân rã nhanh (trong ~16 tuần repo ghi 81 mục "model hết miễn phí" + 21 gói kết thúc) |
| "Không gateway trùng chức năng" | **Mở rộng `AIProviderHub` hiện tại** (`src/ai/hub/*`); không tạo hub/gateway thứ hai. Personal AI Hub = một kiểu kết nối OpenAI-compatible do hub quản lý |
| Logo provider | Mặc định: **avatar chữ cái + màu** sinh cục bộ (không tải tài nguyên bên thứ ba, không vướng nhãn hiệu). Logo chính thức chỉ khi giấy phép cho phép, và không tải từ mạng lúc chạy |
| "Hình ảnh minh họa" hướng dẫn lấy khóa | Giao diện nhà cung cấp đổi liên tục nên ảnh chụp nhanh lỗi thời. Mặc định: **từng bước bằng chữ + liên kết sâu tới trang chính thức + sơ đồ đơn giản**; ảnh chụp chỉ khi có nguồn/giấy phép và gắn ngày |
| Hướng dẫn Gemini (URL trong Master Prompt) | Dùng làm điểm khởi đầu, nhưng **xác minh từ trang chính thức của Google** trước khi đưa vào dữ liệu; ghi `verified` (ngày). Không tự bịa bước nếu không xác minh được → đánh dấu `UNVERIFIED_GUIDE` |
| Key "từng người dùng" vs "dùng chung" | Trước tiên **kiểm tra Builder có đa người dùng thật không** (đọc mã). Nếu là đơn người dùng/thiết bị (khả năng cao trên Pi), chỉ làm phạm vi *thiết bị* và ghi rõ; không dựng đa-tenant không cần thiết |
| Trạng thái sức khỏe | Dùng đúng 7 trạng thái của Master Prompt (CONNECTED, HEALTHY, DEGRADED, AUTH_ERROR, QUOTA_EXCEEDED, UNAVAILABLE, UNKNOWN), có bảng ánh xạ từ trạng thái hiện có (`UNVERIFIED/INVALID/...`) và từ `classifyProviderError` (`INVALID_CREDENTIAL`, `QUOTA_EXHAUSTED`, `RATE_LIMITED`, `PROVIDER_TEMPORARY_ERROR`, `NETWORK_ERROR`…) |
| Phân loại gói | FREE FOREVER, FREE TIER, TRIAL, PAID, LOCAL AI, UNKNOWN. Ánh xạ từ repo: `permanent→FREE FOREVER` (*cần* kiểm lại, vì "permanent" ≠ "không bao giờ đổi"), `renewable→FREE TIER`, `trial→TRIAL`, không rõ → UNKNOWN. **Không** suy ra quyền dùng thương mại |

---

## 2. THỰC TẾ HIỆN TẠI CỦA BUILDER (đã đọc mã — hãy tái xác minh, đừng tin mù)

- `src/ai/hub/catalog.js`: `PROVIDER_CATALOG` 17 mục (gemini, openai, anthropic, deepseek, openrouter, groq, mistral, xai, together, fireworks, cerebras, perplexity, nvidia, cohere, qwen, ollama, custom). 81/89 provider của repo chưa có sẵn (chỉ thêm tay qua `custom`).
- `src/ai/hub/hub.js` (`AIProviderHub`): `testConnection`, `discover` (GET /models, cache), `probeModel` (gọi thật "Reply with exactly: OK"), `candidates()` (sắp xếp: model ưu tiên → **thứ tự thêm kết nối** → `scoreModel` bằng regex tên), `execute`, `markModelVerified/Unavailable`, `fallbackLadder`.
- `src/ai/hub/errors.js`: `classifyProviderError`, `parseRetryAfterMs`. `pacer.js`: giãn 800 ms/lần + cooldown. `credentials.js` (`CredentialVault`): AES-256-GCM, **file khóa `ai-provider-hub.key` nằm cạnh file ciphertext** trong cùng `data/` → sao lưu thư mục = lộ cả hai (điểm cần cải thiện).
- `src/ai/hub/openai-compat.js`: luôn gửi thêm header `X-Personal-AI-Key` tới **mọi** host; `custom.baseUrl` **không được kiểm tra** (không thấy guard SSRF/private range).
- `src/ai/council.js: pickRoles()` cứng DeepSeek/Gemini cho builder/reviewer.
- v1.35.1: `src/panel/provider-failure.js` + `provider_paused` (lỗi provider **không** làm đổi plan). v1.36–1.37: `src/qa/cost-tracker.js`, Task Context, Evidence Contract. **Phải giữ nguyên các hành vi này.**
- Mission mặc định 80 lượt gọi AI; prompt Action Loop lớn (đo thật ≈ 29 KB ở một kịch bản debug ≈ vài nghìn token — *ước lượng*), trong khi nhiều gói miễn phí giới hạn ~8K token/phút → **TPM mới là nút thắt, không chỉ RPM**.
- 14 locale ở `public/locales`; UI AI ở `public/ai-module/*`, `public/ai-hub-sdk.js`.

> Nếu mã thực tế khác mô tả trên: **mã thực tế thắng**; ghi lại điểm khác biệt trong `PHASE1_AUDIT.md`.

---

## 3. GIAO THỨC TỰ TỐI ƯU (đây là phần "linh hoạt")

Bạn **không** làm theo checklist mù. Với mọi hạng mục ở Mục 4, áp dụng vòng lặp:

1. **ĐO**: chạy baseline trên chính Builder (số lượt gọi AI, số 429/5xx, % nhiệm vụ phải tạm dừng, thời gian, số bước người dùng mới cần để kết nối AI đầu tiên). Lưu `benchmarks/baseline-*.json`.
2. **PHÁT HIỆN TÍNH NĂNG**: kiểm tra trong mã xem năng lực đã có chưa (ví dụ đã có `probeModel`, `pacer`, `provider_paused`) → **mở rộng thay vì xây mới**.
3. **GIẢ THUYẾT → THAY ĐỔI NHỎ NHẤT** mang lại giá trị cao nhất (ma trận giá trị ÷ công sức ở Mục 5).
4. **KIỂM CHỨNG**: test mục tiêu + toàn bộ test hiện có so với baseline (không hồi quy mới). Số đo mới phải **không tệ hơn** trên mọi chỉ số bảo vệ.
5. **GIỮ hoặc HOÀN TÁC** theo số đo; ghi vào `DECISION_LOG.md` (quyết định, lựa chọn đã loại, bằng chứng).
6. **Dừng khi**: hết giá trị biên (cải thiện < ngưỡng bạn đặt trước), hoặc cần dữ liệu/khóa thật mà chưa có → ghi `BLOCKED` kèm điều kiện cần.

**Hàm mục tiêu để tối ưu bộ định tuyến** (trọng số do bạn đề xuất và ghi lại, chủ dự án có thể chỉnh):
`điểm = tỷ lệ nhiệm vụ hoàn thành đúng − λ₁·lượt gọi AI/nhiệm vụ − λ₂·tỷ lệ 429/5xx − λ₃·thời gian − λ₄·rủi ro quyền riêng tư − λ₅·chi phí thật (nếu có)`.
Tối ưu **bằng phát lại (replay) log thật**: ghi lại quyết định định tuyến + kết quả của chính người dùng (không chứa nội dung prompt/khóa) và dùng bộ mô phỏng offline để so tham số/chính sách. **Không** tối ưu trên dữ liệu bịa; nếu chưa có log thật, chạy ở chế độ *shadow* (đề xuất, không áp dụng) và thu thập trước.

**Tự điều chỉnh tại runtime (có kiểm soát):** độ trễ/tỷ lệ lỗi đo được (EWMA) cập nhật thứ hạng; cooldown theo `Retry-After`; hạn mức còn lại nạp từ phản hồi thực của API khi có, ngược lại từ trần trong catalog (đánh nhãn *ước lượng*). Mọi tự điều chỉnh phải **có giới hạn biên** và tắt được trong cài đặt.

---

## 4. CÁC KHỐI CÔNG VIỆC (thứ tự đề xuất; điều chỉnh theo kết quả đo)

### K1 — AUDIT & BẢN ĐỒ TÍCH HỢP (Phase 1)
Xuất `PHASE1_AUDIT.md`: toàn bộ điểm AI hiện có (hub, client, gateway, council, Panel, Builder, Action Loop, Personal AI Hub, Ollama), luồng lưu khóa, luồng chọn model, nơi gọi `candidates/execute`, i18n, UI. Liệt kê file **sẽ sửa** / **không đụng**. Xác định: Builder có đa người dùng không? Personal AI Hub là gì trong mã?

### K2 — PROVIDER CATALOG (Phase 2)
- Lược đồ dữ liệu (JSON Schema + validator Node): `id, name, description{i18n}, avatar, website, signup_url, key_url, docs_url, base_url, native_url, openai_compatible, anthropic_compatible, tier(FREE FOREVER|FREE TIER|TRIAL|PAID|LOCAL AI|UNKNOWN), free_offer, limits{rpm,rpd,tpm,quota,source:"catalog|api|user",estimated:bool}, capabilities{streaming,tools,json,vision,embeddings}(từ dữ liệu *hoặc* thăm dò, có `source`), signup{card,phone,region_notes}, privacy_class(LOCAL|ZERO_RETENTION|UNKNOWN|MAY_LOG_OR_TRAIN), commercial_terms_note, data_policy_url, status, verified(YYYY-MM-DD), flags[], attribution{source,license}`.
- **Công cụ nhập** (script Node, port ý tưởng `validate.py`): kebab-case id, URL hợp lệ, `verified` bắt buộc, cảnh báo dữ liệu > 45 ngày, **từ chối "bán lại model đóng"** (GPT/Claude/Grok/Gemini ngoài nhà sở hữu), từ chối provider đã kết thúc (`ended.json`).
- Nạp seed từ repo (CC BY 4.0) **chỉ các trường cần dùng**; `ATTRIBUTION.md` + `THIRD_PARTY_LICENSES` (MIT + CC BY 4.0, link nguồn, ghi chú đã chỉnh sửa) + dòng ghi nguồn trong UI. Không sao chép mô tả dài.
- `tier` không được **mặc định** là miễn phí/thương mại được; thiếu dữ liệu → UNKNOWN. Hiển thị cảnh báo "kiểm tra điều khoản của nhà cung cấp".
- Đồng bộ cập nhật (tùy chọn, tắt mặc định): tải gói danh mục đã băm/ký từ nguồn bạn kiểm soát; luôn qua validator; hiển thị ngày dữ liệu; offline vẫn chạy bằng seed. Không tải thẳng từ repo bên thứ ba lúc chạy.

### K3 — ONBOARDING (Phase 3)
Trình hướng dẫn 8 bước của Master Prompt (giới thiệu → mở trang đăng ký chính thức → đăng ký → lấy khóa → mở đúng trang khóa → sao chép/dán → tự kiểm tra → thành công/giải thích lỗi). Dữ liệu hướng dẫn nằm trong catalog (`guide.steps[]` đa ngôn ngữ, có `verified`), không mã cứng theo từng provider. Bước kiểm tra: `testConnection → discover → probeModel` (đã có) + thông điệp lỗi dễ hiểu từ `classifyProviderError` (đã có mã `INVALID_CREDENTIAL`, `QUOTA_EXHAUSTED`, `MODEL_OR_ENDPOINT_UNAVAILABLE`…) dịch đủ ngôn ngữ kèm cách khắc phục.
**Wizard chọn nhanh theo nhu cầu** (nhanh / mạnh để viết code / hiểu ảnh / riêng tư) dùng `best-picks` làm gợi ý; không bao giờ tự bật provider.
Khóa **không bao giờ** đi qua AI Panel/prompt: ô nhập khóa là kênh riêng tới backend.

### K4 — API KEY MANAGER (Phase 2–6)
Mở rộng `CredentialVault`, không viết lại: nhiều khóa/provider (nhãn, ngày thêm, `lastVerified`, `expiresAt` nếu API cung cấp), hiện/ẩn có xác nhận, thay/xóa, kiểm tra hợp lệ, phát hiện thu hồi (khi lỗi 401/403 lặp), **che khóa** (chỉ `…abcd`), không trả khóa đầy đủ qua API sau khi lưu, redact trong log (kiểm tra `redactText`/`redactDeep` đang bao phủ mẫu khóa của các provider mới). Cải thiện lưu trữ: **tách khóa mã hóa khỏi file ciphertext** (ví dụ khóa chủ lấy từ biến môi trường/passphrase do người dùng đặt khi có thể; nếu không, giữ tương thích ngược và cảnh báo trong UI về rủi ro sao lưu). Backup/restore **được mã hóa bằng passphrase** (không xuất khóa dạng rõ). Migration không làm mất khóa hiện có. Chỉ gửi header `X-Personal-AI-Key` tới Personal AI Hub. Validate `baseUrl` (https; http chỉ localhost/LAN do người dùng xác nhận; chặn link-local/metadata `169.254.0.0/16`, scheme lạ, DNS rebinding cơ bản).

### K5 — MODEL REGISTRY & TƯƠNG THÍCH (Phase 2–4)
Hợp nhất `discover()` + catalog thành Model Registry: mỗi model có `capabilities{chat,reasoning,coding,embeddings,vision,tools,structured_output,streaming}` mỗi cờ kèm `source: "probed|api|catalog|name-heuristic"` và `testedAt`. **Thăm dò thực tế** (≤ 3 lệnh gọi nhỏ, khi thêm khóa/model mới, có cache theo ngày): JSON mode, tools, vision, streaming, ngữ cảnh thử. Router chỉ giao việc cần tính năng X cho model **đã chứng minh** (heuristic tên chỉ là gợi ý yếu). Phát hiện model bị ngừng/đổi endpoint: so `discover()` với bản đã lưu → đánh dấu `markModelUnavailable` (đã có) và thông báo.

### K6 — AI ROUTER (Phase 4–5) — mở rộng `AIProviderHub.candidates()`
- Chế độ: **Auto**, **Manual**, **Theo tác vụ**, ưu tiên provider, ưu tiên model, **cost-aware**, **quality-aware** (người dùng chọn).
- Phân công mặc định (Panel/Builder): phân tích & lập kế hoạch & đánh giá → *reasoning*; viết/sửa code → *coding (+reasoning khi debug)*; giao diện → đa năng mạnh lập trình; việc đơn giản → model nhẹ. Dựa trên `capabilities` **đã thăm dò** + cấu hình người dùng + số đo thật, không dựa tên/quảng cáo.
- Ràng buộc trước khi chọn: năng lực cần thiết (tools/JSON/ảnh), **ngữ cảnh đủ cho prompt**, **TPM/RPD còn lại** (bộ đếm cửa sổ trượt cục bộ; nạp trần từ catalog hoặc từ header phản hồi của API), `privacy_class` so với độ nhạy dữ liệu của tác vụ, người dùng đã cho phép provider đó dùng cho việc này, và (nếu có) ngân sách.
- Giữ **Persistent Task Context**: đổi model không đổi ngữ cảnh (kiểm tra bằng test: cùng task context trước/sau khi chuyển).
- Bỏ thiên vị "kết nối thêm sau cùng thắng" khi có số đo tốt hơn.
- Council: `pickRoles()` chọn reviewer **khác họ & khác nhà** với builder từ kết nối đã xác minh; một provider duy nhất → bỏ reviewer, không giả vờ.

### K7 — SMART FALLBACK (Phase 4)
Dùng `classifyProviderError` + `provider-failure.js` (đã có). Chuỗi: phân loại → lọc ứng viên **được phép** (người dùng đã cho dự phòng; **không** vào dịch vụ trả phí nếu chưa đồng ý — ghi lại sự đồng ý) → còn tương thích (năng lực/ngữ cảnh/quyền riêng tư) → ưu tiên **cùng họ model ở provider khác** (`families`) trước, khác họ sau → chuyển, giữ nguyên task context → **thông báo người dùng** (đa ngôn ngữ, nêu lý do). Cooldown theo `Retry-After` (mặc định 60 s); `QUOTA_EXHAUSTED` loại tới giờ reset ước tính (đánh nhãn ước lượng). Giới hạn số lần chuyển/nhiệm vụ; **không retry vô hạn**; không còn ứng viên → `provider_paused` giữ plan (hành vi hiện có), chờ người dùng.

### K8 — COST OPTIMIZER (Phase 4)
Theo dõi usage/token/chi phí **chỉ khi API cung cấp**; phân biệt rõ `measured` / `estimated` / `unknown` trong dữ liệu và UI (không trộn). Cảnh báo gần quota; ngân sách/chính sách do người dùng đặt (hạn mức chặn cứng/mềm); ưu tiên model rẻ cho `taskComplexity=low`; chỉ dùng model mạnh khi cần. Giảm lượt gọi: **cắt context theo TPM** (dùng `analyzeImpact`/tóm tắt dự án), cache prompt giống hệt (TTL ngắn, không cache nội dung nhạy cảm), gộp câu nhỏ. Tích hợp `src/qa/cost-tracker.js`, không tạo bộ đếm thứ hai.

### K9 — HEALTH & MONITOR (Phase 4–6)
Kiểm tra thật (không chỉ ping): xác thực, model còn, độ trễ, phản hồi hợp lệ, streaming, quota/rate-limit khi API trả. Trạng thái 7 mức (Mục 1). Lịch kiểm tra **thưa** để tiết kiệm hạn mức (mặc định theo yêu cầu/khi có lỗi, không poll liên tục). Không đánh dấu HEALTHY chỉ vì endpoint truy cập được.

### K10 — GIAO DIỆN "AI PROVIDER CENTER" (Phase 6)
Marketplace · Đã kết nối · Quản lý khóa · Thư viện model · Định tuyến · Dự phòng · Dùng & chi phí · Sức khỏe · Hướng dẫn. Mỗi thẻ provider: avatar, tên, mô tả, loại gói, model nổi bật, trạng thái, nút *Get API Key / Connect / Test / Manage*, huy hiệu quyền riêng tư (Riêng tư / Có thể dùng để huấn luyện / Chưa rõ) và ngày xác minh. **Giản dị cho người dùng phổ thông**: chế độ "Đơn giản" (mặc định: 1–2 lựa chọn, ngôn ngữ thường) và "Nâng cao". Tái dùng `public/ai-module/*` và hệ i18n sẵn có; không thêm thư viện UI nặng. AI hướng dẫn trả lời **đúng ngôn ngữ người dùng**.

### K11 — BẢO MẬT & PHÁP LÝ (xuyên suốt)
Tôn trọng điều khoản từng provider (cảnh báo: khóa trial có thể "chỉ để đánh giá", mô hình có giấy phép riêng, hạn chế vùng, xác minh danh tính). Không né giới hạn. Cho người dùng **xóa Provider và Key** (xóa thật, kể cả khỏi cache/backup nội bộ sau xác nhận). Hiển thị chính sách lưu trữ/sử dụng dữ liệu của provider (từ catalog + liên kết chính thức). Mặc định chặn dữ liệu nhạy cảm tới `MAY_LOG_OR_TRAIN`, hỏi người dùng một câu khi chỉ còn lựa chọn đó.

---

## 5. MA TRẬN ƯU TIÊN (điều chỉnh bằng số đo ở Bước ĐO)

| Hạng mục | Giá trị | Công sức | Gợi ý |
|---|---|---|---|
| Vá header khóa + validate baseUrl | Bảo mật | Rất thấp | Làm **đầu tiên** |
| Catalog + validator + ATTRIBUTION | Nền tảng | Thấp | Sớm |
| Onboarding + wizard + huy hiệu | Rất cao (phổ thông) | Vừa | Sớm |
| Bộ đếm TPM/RPD + router nhận biết hạn mức | Rất cao | Vừa | Sau khi có baseline |
| Thăm dò năng lực + registry | Cao | Vừa | Song song |
| Fallback theo họ model | Cao | Thấp | Sau router |
| Key manager nâng cao (tách khóa, backup mã hóa) | Cao | Vừa | Cẩn thận migration |
| Cost optimizer + cắt context | Cao | Vừa | Sau router |
| Council reviewer độc lập | Vừa | Thấp | Cuối |
| Đồng bộ danh mục từ mạng | Vừa | Thấp | Tùy chọn, tắt mặc định |

Nếu số đo cho thấy một hạng mục có giá trị biên thấp hơn dự đoán → hạ ưu tiên và ghi lý do.

---

## 6. KIỂM THỬ & NGHIỆM THU (bằng chứng thật)

**Tự động (không cần khóa):** schema/validator catalog (từ chối model đóng bán lại, URL xấu, dữ liệu cũ); che khóa trong log/API response/prompt; `baseUrl` nguy hiểm bị chặn; header khóa chỉ cho Personal Hub; router loại ứng viên vượt TPM/RPD; `QUOTA_EXHAUSTED` không retry; fallback không vào dịch vụ trả phí khi chưa đồng ý; task context giữ nguyên khi đổi model; migration giữ khóa/provider cũ; `provider_paused` vẫn giữ plan; i18n đủ khóa EN/VI (blocker) + 12 ngôn ngữ còn lại có fallback; UI không lộ khóa thô. (Dùng server giả lập 429/5xx/timeout **chỉ** để kiểm tra cơ chế — ghi nhãn "mock".)

**Cần khóa thật (không có khóa → `NOT_TESTED`, không PASS):** kết nối Gemini; DeepSeek hoặc 1 provider khác; khóa sai; model không tồn tại; rate limit/quota thật; fallback thật giữa ≥ 2 provider; Panel gọi đúng model; Builder thực thi đúng model; Ollama/Personal AI Hub nếu có. Liệt kê rõ provider **đã kiểm API thật** và provider **chỉ có metadata**.

**Nghiệm thu giao diện:** chạy Chromium thật qua luồng: mở Provider Center → thêm provider → onboarding → dán khóa → test → thấy trạng thái → xóa. Chụp ảnh, kiểm tra console/network không lộ khóa.

**Tương thích SoloHost:** chạy bộ kiểm tra cấu hình compose/`config_options` hiện có; không thêm service nặng, không Docker socket/privileged.

---

## 7. BÁO CÁO & GIAO NỘP

Tài liệu: `PHASE1_AUDIT.md`, `ARCHITECTURE_OLD_VS_NEW.md`, `DECISION_LOG.md`, `ATTRIBUTION.md`, `UPGRADE_REPORT.md`, `REGRESSION_REPORT.md`, `RELEASE_MANIFEST.json`, hướng dẫn người dùng (kết nối AI từng provider, có ngày xác minh).

Báo cáo gồm: kiến trúc cũ/mới · file thêm/sửa/xóa · **file bảo vệ đã thay đổi và lý do** · provider tích hợp thật / chỉ metadata / đã kiểm API thật · tính năng xong / chưa xong · kết quả test (so baseline, 0 hồi quy mới) · benchmark trước-sau (lượt gọi AI/nhiệm vụ, % 429/5xx, % tạm dừng, thời gian, số bước thêm AI đầu tiên) · rủi ro & giới hạn · thay đổi ảnh hưởng chức năng cũ · phần **không thể kiểm chứng**.

ZIP cuối: sạch (không `node_modules`, secrets, `data/`), đồng bộ version metadata (`package.json`, tag image compose — dùng `scripts/sync-version.mjs` nếu có), `.gitignore`/`.dockerignore` neo gốc (không làm rơi `templates/**/data`, giữ `.env.example`), chạy được trên SoloHost. Chỉ tuyên bố hoàn thành khi đã chạy luồng thật hoặc ghi rõ phần chưa chạy.

---

## 8. KHI GẶP TÌNH HUỐNG KHÔNG CÓ TRONG PROMPT
Chọn phương án **nhỏ nhất, đảo ngược được, giữ tương thích**, ghi vào `DECISION_LOG.md`; nếu ảnh hưởng chức năng hiện tại, quyền riêng tư, chi phí của người dùng hoặc vùng bảo vệ → **dừng và hỏi** trước khi làm. Ưu tiên khả năng suy luận đúng, bằng chứng đo được và sự đơn giản cho người dùng phổ thông hơn là số lượng tính năng.
