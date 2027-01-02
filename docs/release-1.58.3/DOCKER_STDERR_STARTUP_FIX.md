# v1.58.3 — Docker stderr NativeCommandError fix

## Root cause
`$ErrorActionPreference = 'Stop'` makes PowerShell treat Docker stderr (pull progress / warnings)
as terminating `NativeCommandError` when capturing `& docker compose ... 2>&1`.

## Fix
- Temporarily set `$ErrorActionPreference = 'Continue'` around docker calls
- `docker image inspect` first; if image missing, skip compose entirely (optional worker)
- Continue App Builder startup with local transactional sandbox
