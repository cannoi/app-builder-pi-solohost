#Requires -Version 5.1
# Backward-compatible entry point. The maintained launcher is "start window.ps1".
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = Join-Path $here 'start window.ps1'
if (-not (Test-Path -LiteralPath $target)) {
  Write-Error "Missing start window.ps1 at $target"
  exit 1
}
& $target @args
exit $LASTEXITCODE
