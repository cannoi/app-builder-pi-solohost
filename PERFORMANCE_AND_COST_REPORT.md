# Performance and Cost Report (`v1.58.8`)

## Measured Telemetry in This Session
- **Total AI Requests Recorded in DB (`data/factory.db`):** 171 calls (`151 OK`, `20 Error/Fallback`), `1,574,806` tokens measured.
- **Top Providers & Models:**
  - `openrouter: openai/gpt-4.1`: 44 calls (43 OK), 389,916 tokens, avg latency `5,347 ms`.
  - `openrouter: deepseek/deepseek-v4.1-flash-1017`: 31 calls (31 OK), 405,592 tokens, avg latency `3,011 ms`.
  - `gemini: gemini-flash-lite-latest`: 27 calls (27 OK), 250,063 tokens, avg latency `1,112 ms`.
  - `gemini: gemini-3-flash-preview`: 19 calls (17 OK), 184,819 tokens, avg latency `8,999 ms`.
  - `gemini: gemini-3.5-flash`: 9 calls (6 OK), 79,241 tokens, avg latency `27,453 ms`.
  - `gemini: gemini-3.1-flash-lite`: 7 calls (7 OK), 58,239 tokens, avg latency `1,542 ms`.
- **OpenRouter Spend & Quota Status:**
  - Key limit: `$1.00`, current usage: `$1.0268` (`limit_remaining: 0`).
  - Free model daily requests: `53/50` (exhausted until daily reset).
  - OpenRouter requests stopped retrying cleanly with `HTTP_403_KEY_LIMIT_EXCEEDED` / `QUOTA_EXHAUSTED` without wasting cycles or triggering unauthorized paid fallback.
- **Google Gemini Performance:**
  - `gemini-flash-lite-latest`: avg latency `1,112 ms`, 100% success rate (27/27 OK).
  - `gemini-3.1-flash-lite`: avg latency `1,542 ms`, 100% success rate (7/7 OK).
  - S-tier / Pro models (`gemini-2.5-pro`, `gemini-2.5-flash`) deprecated (HTTP 404) for new accounts; `gemini-3-flash-preview` hit per-model rate limit (429); `gemini-4-hydrogen` hit timeout (>8s).
  - Last-resort runtime failover enabled `gemini-flash-lite-latest` to rescue requests when all S/A candidates failed at runtime.
- **Client & Preview Performance:**
  - Builder initial page load: `1,013 ms` on Playwright Chromium.
  - Zero horizontal overflow (`overflowX: false`) on Desktop (`1280x800`) and Mobile (`390x844`).
