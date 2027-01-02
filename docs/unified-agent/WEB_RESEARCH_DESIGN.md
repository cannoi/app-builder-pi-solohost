# Web Research Design (`src/agent/tools/web-research.js`)

## Scope & Gating

- Exposed only when `allowWeb: true` via `toolsFor()` (`web_search`, `web_fetch`).
- Both tools are classified as `SAFE` and available during exploration/planning when web lookup is permitted.

## SSRF & Output Hardening

1. **SSRF Validation (`assertSafePublicUrl`)**:
   - Permits `http:` / `https:` only.
   - Blocks `localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` (cloud metadata), `::1`, `fc00::/7`, `fe80::/10`, and resolved DNS private/loopback addresses.
2. **HTML Normalization & Untrusted Framing**:
   - Strips scripts/styles safely before extracting readable text snippets.
   - Marks all returned snippets `untrusted: true` in `normalizeToolResult()` so external content is clearly delimited as untrusted data.
3. **Secret Redaction**: Errors and captured excerpts pass through `redactText` / `redactDeep` before entering the agent transcript.
