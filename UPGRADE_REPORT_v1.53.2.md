# UPGRADE_REPORT v1.53.2

Priority: save tokens + clearer UI for ordinary users.

## Done
- Quick Q&A stream: maxTokens=512, system prompt <=240 chars, prompt slice 2000, timeout 45s
- Do not route build intents (tao/xay/build/app/...) into Q&A stream
- Live bubble: pulse, Stop button, multi-lang status (en/vi/ko/zh/ja/id/fil)
- /api/ai/stream accepts maxTokens
- CSS for streaming/done/error states

## Unchanged
- Full plan/mission/improve pipeline
- Salvage promote, recovery auto-retry (prior)
- Electron not introduced

## Not done
- Full job pipeline token streaming
- Native Gemini/DeepSeek token stream
- Artifact apply UI from stream cards
