# Schema-driven Provider Settings (v1.53.3)

## Platform decision
App Builder for Pi SoloHost is **Node.js + web renderer**, not Electron.
Electron `safeStorage` / IPC are **not used**. Secrets remain in server-side `CredentialVault` (AES-256-GCM).

## Dyad-aligned design mapped to this stack
| Dyad concept | SoloHost implementation |
|---|---|
| Main process secrets | `CredentialVault` + `credentialRef` |
| Renderer config UI | `public/provider-center.js` + `/api/ai/hub/provider-*` |
| PROVIDER_DEFINITIONS | `src/shared/ai/providerDefinitions.js` |
| Model picker Auto | Existing hub `routingMode: AUTO` + ranked models |

## APIs
- `GET /api/ai/hub/provider-definitions`
- `GET /api/ai/hub/provider-settings` (no plaintext secrets)

## Manual check
1. Open Provider Center — existing connect/test flows still work.
2. `GET /api/ai/hub/provider-definitions` returns openrouter…custom.
3. Connect key → publicState shows `masked` only.
