# Attribution

This application's optional offline AI provider catalog seed data (`src/ai/hub/data/*.json`) includes metadata derived from:

- **Awesome Free AI APIs** by **@RitOnchain**
- Source: https://github.com/RitOnchain/awesome-free-ai-apis
- License for written content and data: **Creative Commons Attribution 4.0 International (CC BY 4.0)** — https://creativecommons.org/licenses/by/4.0/
- License for source scripts/code reference: **MIT**

## Modifications Made
- Converted and normalized provider/model entries into App Builder for Pi SoloHost's `AIProviderHub` JSON schema.
- Preserved all 17 built-in App Builder provider IDs (`gemini`, `openai`, `anthropic`, `deepseek`, `openrouter`, `groq`, `mistral`, `xai`, `together`, `fireworks`, `cerebras`, `perplexity`, `nvidia`, `cohere`, `qwen`, `ollama`, `custom`).
- Excluded entries listed in `ended.json` and non-HTTPS/non-OpenAI-compatible remote endpoints.
- Standardized pricing tiers (`FREE FOREVER`, `FREE TIER`, `TRIAL`, `PAID`, `LOCAL AI`, `UNKNOWN`), added conservative privacy hints (`LOCAL_ONLY`, `STANDARD`, `MAY_LOG_OR_TRAIN`), local letter/color avatar configs, and 8-step text setup guide metadata.
- Re-implemented validation checks in Node.js (`src/ai/hub/catalog-validator.js`).

## Disclaimer
Free AI provider offers, quotas, and terms change frequently without notice. Always review each provider's official documentation and terms before relying on a tier or sending sensitive data. App Builder for Pi SoloHost is not affiliated with or endorsed by @RitOnchain or any listed AI provider.
