# Security & Remaining Risks

- Credentials remain vault-encrypted; no plaintext logging added.
- AUTH INVALID requires user reconnect — intentional.
- Partial promote can land code without runtime PASS — status stays failed / productAccepted false.
- Full monorepo regression NOT_TESTED.
- Historical token rows not backfilled.
