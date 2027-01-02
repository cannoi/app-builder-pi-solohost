# Security Report (`v1.58.8`)

## Live HTTP Security Probes (`http://127.0.0.1:3000`)

| Attack Vector | Result | Status |
|---|---|---|
| DNS Rebinding (`Host: evil.example`) | `HTTP 403` | **PASS** |
| CSRF (`POST /api/projects`, `Origin: https://evil.example`) | `HTTP 403` | **PASS** |
| Cross-site fetch (`POST /api/projects`, `Sec-Fetch-Site: cross-site`) | `HTTP 403` | **PASS** |
| Path Traversal (`GET /../../etc/passwd`) | `HTTP 404` | **PASS** |

Also verified inside `npm run sim`: `security: blocks evil Host header (DNS rebinding) and cross-site CSRF POST (host=403, csrf=403)`.

## Static, Policy & Sandbox Security Tests
- **Exec Policy (`npm run test:acceptance`):** Denied all **34** dangerous argv patterns; rejected empty/unknown binaries; safe named allowlist verified (**PASS**).
- **OS Namespace Sandbox (`tests/v1587-p0-p2.test.js`, `tests/v1588-upgrades.test.js`):**
  - `P0.3`: Isolates non-Node `cat`/`python3`/`curl` while allowing loopback tests (**PASS**).
  - `v1.58.8 repro #5`: Does NOT bind-mount `/opt` inside Linux namespace sandbox (**PASS**).
- **Hooks & MCP Security (`P2`):** Redacted JSONL audit logger; MCP loader defaults **OFF** with strict allowlist enforcement (**PASS**).
- **Project Protection Vault (`npm run test:acceptance`):** Hash-verified backup/restore; refuses vault path mutation (**PASS**).
- **Secret Handling & Redaction (`tests/v1560-provider-hub-upgrade.test.js`, `tests/release-hygiene.test.js`):**
  - Plaintext secrets scrubbed from public payloads and fallback error messages (**PASS**).
  - No API keys, tokens, `.env`, or `data/*.db` logged, printed, or packaged into release ZIP (**PASS**).
- **Anchored `.gitignore` & `.dockerignore`:** Root runtime/secret directories anchored (`/data/`, `/artifacts/`, `/projects/`, `/workspace/`, `/solohost`) and `!.env.example` restored (**PASS**, `P0.2`).

## Security Notes
- Docker container sandbox is unavailable in this host (`containerSandbox: false`, `dockerSocket: false`), so Docker-isolated runtime execution is **NOT_TESTED**.
- `GEMINI_API_KEY` env var is present (value never exposed) and returns `HTTP 401` on upstream provider. No OpenRouter key is stored in the current container vault.
