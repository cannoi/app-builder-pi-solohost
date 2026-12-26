# Upgrade Report — 1.42.1 → 1.42.2

## Issues reported
1. Auto mode stuck on `pollinations-ai · deepseek/...` with balance error; did not switch provider.
2. Settings UI showed raw keys `st.wizardStep1` · `st.wizardStep2` · `st.wizardStep3`.

## Done
| Item | Status |
|------|--------|
| Classify Pollinations low-balance as QUOTA_EXHAUSTED | DONE (`errors.js`) |
| Mark account out-of-balance for cooldown + skip connection | DONE (`hub.js`) |
| Exclude deepseek on pollinations-ai for tool loops | DONE (`registry.js`) |
| Add all Settings `st.*` i18n keys (en, vi, + other locales) | DONE |
| Client enBaseline + HTML fallback labels | DONE |

## Not changed
- Multi-layer agent architecture
- Protected modules (providers layout, solohost, i18n framework itself)
- Stage B/C from 1.42.1 plan

## Verify
1. Connect two providers; exhaust/block one → Plan/Build should continue on the other in AUTO.
2. Open Settings in VI/EN → steps read as human text, not `st.wizardStep*`.
