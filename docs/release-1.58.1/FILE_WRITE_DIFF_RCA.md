# File Write / Diff RCA
- effectiveWrites counts tool write ops; staged `changed` is digest diff vs source baseline.
- 9 writes can yield changed:1 when 8 writes match template content.
- DOM parity hard-fail previously zeroed safeChangedEntries (softDomParity now).
- Soft static no longer blocks partial promote unless staticResult.blocking/fatal.
