# WEB_RESEARCH_DESIGN.md — SSRF-Guarded Web Research Tools

Implementation: `src/agent/tools/web-research.js` (reuses `src/ai/hub/url-guard.js` and `src/engineering/redact.js`).

## Tools

- `web_search({ query, limit })`: Queries optional `WEB_SEARCH_ENDPOINT` (server env) or DuckDuckGo Instant Answer JSON API.
- `web_read({ url, maxChars })`: Fetches safe public `http:`/`https:` pages, strips `<script>`, `<style>`, `<noscript>`, `<svg>`, and HTML tags to readable plain text.
- `search_package({ query, limit })`: Queries `https://registry.npmjs.org/-/v1/search` for real npm packages, versions, descriptions, and homepages.
- `search_documentation({ query, stack })`: Queries MDN public developer docs API (`https://developer.mozilla.org/api/v1/search`).
- `search_github({ query, limit })`: Read-only GitHub REST API repository search (uses optional server-side `GITHUB_TOKEN`, never leaked).

## Security Controls

1. **SSRF Protection**: Every request and redirect hop passes `validatePublicUrl()` and `assertSafeEndpointHost()`.
   - Blocks non-`http:`/`https:` schemes (`file:`, `ftp:`, `javascript:`, etc.).
   - Blocks embedded URL credentials (`user:pass@host`).
   - Blocks loopback (`localhost`, `127.0.0.1`, `::1`), RFC1918 private ranges (`10/8`, `172.16/12`, `192.168/16`), link-local (`169.254/16`, `fe80::`), and cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`).
   - Performs manual redirect following (max 3 hops) with full re-validation per hop.
2. **Untrusted-Data Boundary**: All fetched body content is wrapped with:
   ```
   [UNTRUSTED_EXTERNAL_DATA source="<url>"]
   ...redacted text...
   [/UNTRUSTED_EXTERNAL_DATA]
   ```
   This prevents prompt injection from fetched web pages or READMEs from acting as system instructions.
3. **Bounds & Redaction**: Max response body `512 KB`, timeout capped at `25 s`, `AbortSignal` cancellation, and `redactText()` scrubbing before return.
4. **Honest Failures**: Offline/rate-limited/blocked requests return `ok: false, status: "NOT_AVAILABLE"` or `"FAIL"`. Zero fabricated search results.

## Verification Status

- URL validation, SSRF blocking, HTML sanitization, untrusted framing, redaction, mocked-fetch parsing, and offline `NOT_AVAILABLE` handling: **PASS** (unit tests).
- Live external internet calls to npm/GitHub/MDN/DuckDuckGo in this container: **NOT TESTED** (unit tests avoid external network flakiness).
