# PROVIDER_AND_MODEL_REPORT — App Builder for Pi SoloHost v1.58.8

**Ngày kiểm tra:** 2026-12-31  
**Bảo mật:** Không lưu, in hoặc hardcode API keys, tokens, `.env` hay `data/*.db` (`secretCheck: {"ok":true,"leakedCount":0}`).

## 1. Trạng thái kết nối thực tế (Live Hub)
| Provider | Connection ID | Status | Health State | Models | Verified Models | Trạng thái hiện tại |
| --- | --- | --- | --- | --- | --- | --- |
| Google Gemini | `gemini-mybkevs1` | `VERIFIED` | `HEALTHY` | 28 | `gemini-flash-lite-latest`, `gemini-flash-latest`, `gemini-3.5-flash`, `gemini-3.7-flash`, `gemini-3.8-flash`, `gemini-3-flash-preview` | Khả dụng (các model flash-lite hoạt động nhanh trong 460–1100ms; các model Pro/S-tier cũ trả về 404 hoặc 429 per-model) |
| OpenRouter | `openrouter-myblapie` | `VERIFIED` | `QUOTA_EXCEEDED` | 340 (14 `:free`) | `meta-llama/llama-3.1-8b-instruct`, `google/gemini-3.1-pro-preview-customtools` | Chi tiêu đạt `$1.0268 / $1.00`, `limit_remaining: 0`; `:free` đạt 53/50 reqs/ngày; Hub tự ngắt retry trên key này theo đúng quy tắc I.6 |

## 2. Các cải tiến & sửa lỗi cốt lõi trong Provider Hub
1. **Phân loại lỗi OpenRouter HTTP 403 `Key limit exceeded`:** Trước đây bị rơi vào `PERMISSION_DENIED`, gây ra thử lại liên tục với các model khác trên cùng một key đã hết tiền và dẫn đến lỗi 502 gateway timeout. Đã phân loại thành `QUOTA_EXHAUSTED` (`KEY_LIMIT_EXCEEDED`, `accountWide: true`) để dừng retry ngay lập tức.
2. **Bảo vệ Gemini per-model HTTP 429:** Loại trừ các lỗi rate-limit ghi rõ model/metric của Gemini (`generativelanguage.googleapis.com`) khỏi việc bị gán nhầm thành `FREE_DAILY_LIMIT` của toàn bộ tài khoản hay `HTTP 402` giả mạo, giữ chúng ở `RATE_LIMITED` (429).
3. **Cơ chế Last-Resort Runtime Failover:** Khi người dùng ở chế độ tự động và TẤT CẢ các model S/A/B được chọn ban đầu đều thất bại runtime (do 404 deprecated, 429 rate limit, 503 tạm thời hoặc 408 timeout), Hub tự động cứu vãn request bằng cách thử tối đa 2 model chat/tool-calling nhẹ khả dụng (như `gemini-flash-lite-latest`) kèm thông báo `budgetNotice`.
4. **Loại trừ Google `genie-4`:** Bổ sung `genie` vào `NON_CHAT_MODEL_RE` và bắt lỗi HTTP 400 `only available through the Interactions API` thành `MODEL_OR_ENDPOINT_UNAVAILABLE` để không làm gián đoạn luồng fallback của Hub.
5. **Cách ly cooldown đa model:** `PanelService` không còn phạt 30 phút toàn bộ provider `gemini` khi một provider khác bị hết hạn mức hoặc khi một model đơn lẻ bị timeout.
