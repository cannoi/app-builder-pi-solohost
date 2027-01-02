# Product Acceptance Report

States: TEMPLATE_BASELINE_ONLY, PARTIAL_PROMOTED, VERIFICATION_INCOMPLETE, PRODUCT_ACCEPTED, FAILED, BUILDING, REPAIRING, DRAFT, UNKNOWN.

Rules enforced in `deriveAcceptanceState`:
- Template never PRODUCT_ACCEPTED
- Partial promote never PRODUCT_ACCEPTED / successMessageAllowed=false
- PRODUCT_ACCEPTED requires explicit acceptance.productAccepted + QA static+runtime passed

UI wiring of success toasts to `successMessageAllowed` is **partial** (module exported; not every chat path audited).
