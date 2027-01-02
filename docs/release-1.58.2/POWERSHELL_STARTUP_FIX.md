# PowerShell Startup Fix v1.58.2

## Root cause
In v1.58.0/1.58.1, a UTF-8 console setup statement was inserted **before** `[CmdletBinding()]` / `param()` in `start window.ps1`.

PowerShell only allows `#Requires`, comments, and blank lines before `param()`. Any executable statement before `param` causes:
- Unexpected attribute 'CmdletBinding'
- Unexpected token 'param'

## Fix
Moved console UTF-8 setup to immediately **after** the `param(...)` block. Entry point `start-windows.ps1` remains a thin forwarder via `& $target @args` (not dot-sourcing).

## Version
package.json → 1.58.2. Zip root folder: App-Builder-for-Pi-SoloHost-v1.58.2/
