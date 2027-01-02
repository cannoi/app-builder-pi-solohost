# UPGRADE_REPORT v1.51.11

## Bugs fixed
1. False 'No verified changes were promoted' when sandbox promoted:true with 0 file delta.
2. Recovery card language only vi/en; now ko/zh/ja/id/fil/...
3. Promotion failures auto-retry once without forcing 3-button choice.

## Changes
- pipeline.js wasPromoted fix + soft conflict
- public/app.js recoveryCopy + isPromotionOnlyFailure auto-retry
- everyday-copy shortLangCode expanded
- public/locales recovery.* keys

## Verification
node --check PASS
