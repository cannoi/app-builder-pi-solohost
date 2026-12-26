#Requires -Version 5.1
<#
.SYNOPSIS
  Start App Builder for Pi SoloHost on Windows.
.DESCRIPTION
  ASCII-safe launcher: checks Node.js, creates .env, installs deps if needed,
  optionally prepares Ollama for Local Intent Helper, starts the server, opens the browser.
#>

param(
  [int]$Port = 0,
  [switch]$NoBrowser,
  [switch]$SkipOllama
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

function Pause-OnExit {
  Write-Host ''
  Read-Host 'Press Enter to close this window'
}

function Find-OllamaExe {
  $cmd = Get-Command ollama -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'),
    (Join-Path $env:ProgramFiles 'Ollama\ollama.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  return $null
}

Write-Host '=================================================' -ForegroundColor Cyan
Write-Host '  App Builder for Pi SoloHost - Windows Launcher ' -ForegroundColor Cyan
Write-Host '=================================================' -ForegroundColor Cyan
Write-Host ''

# 1) Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host '[ERROR] Node.js is not installed or not in PATH.' -ForegroundColor Red
  Write-Host 'Install Node.js 22.5+ LTS from https://nodejs.org/' -ForegroundColor Yellow
  Pause-OnExit
  exit 1
}
$nodeVersionRaw = (& node -v).Trim()
Write-Host "[OK] Node.js detected: $nodeVersionRaw" -ForegroundColor Green
$parts = $nodeVersionRaw.TrimStart('v').Split('.')
$major = [int]$parts[0]
$minor = if ($parts.Length -gt 1) { [int]$parts[1] } else { 0 }
if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 5)) {
  Write-Host '[WARNING] Recommended Node.js version is >= 22.5.0' -ForegroundColor Yellow
}

# 2) .env (never overwrite)
if (-not (Test-Path -LiteralPath '.env')) {
  if (Test-Path -LiteralPath '.env.example') {
    Copy-Item -LiteralPath '.env.example' -Destination '.env'
    Write-Host '[OK] Created .env from .env.example' -ForegroundColor Green
  }
}

# Default Local Intent env for this session if unset
if (-not $env:LOCAL_INTENT_ROUTER_ENABLED) { $env:LOCAL_INTENT_ROUTER_ENABLED = '1' }
if (-not $env:LOCAL_INTENT_ROUTER_URL) { $env:LOCAL_INTENT_ROUTER_URL = 'http://127.0.0.1:11434' }
if (-not $env:LOCAL_INTENT_ROUTER_MODEL) { $env:LOCAL_INTENT_ROUTER_MODEL = 'qwen2.5:0.5b' }

# 3) PORT
if ($Port -le 0) {
  $Port = 3000
  if (Test-Path -LiteralPath '.env') {
    foreach ($line in Get-Content -LiteralPath '.env') {
      if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') {
        $Port = [int]$Matches[1]
        break
      }
    }
  }
}
$env:PORT = "$Port"
$AppUrl = "http://localhost:$Port"

# 4) Dependencies
if (-not (Test-Path -LiteralPath 'node_modules')) {
  Write-Host '[INFO] Installing dependencies (first run only)...' -ForegroundColor Cyan
  if (Test-Path -LiteralPath 'package-lock.json') {
    & npm ci --no-audit --no-fund
  } else {
    & npm install --no-audit --no-fund
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Host '[ERROR] Failed to install dependencies.' -ForegroundColor Red
    Pause-OnExit
    exit $LASTEXITCODE
  }
  Write-Host '[OK] Dependencies installed.' -ForegroundColor Green
} else {
  Write-Host '[OK] node_modules ready.' -ForegroundColor Green
}

# 5) Optional Ollama for Local Intent (non-blocking)
if (-not $SkipOllama -and $env:LOCAL_INTENT_ROUTER_ENABLED -ne '0') {
  $ollamaExe = Find-OllamaExe
  if ($ollamaExe) {
    Write-Host "[OK] Ollama found: $ollamaExe" -ForegroundColor Green
    $ollamaDir = Split-Path -Parent $ollamaExe
    $env:Path = "$ollamaDir;" + $env:Path
    $apiUp = $false
    try {
      $r = Invoke-WebRequest -Uri 'http://127.0.0.1:11434/api/tags' -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
      if ($r.StatusCode -eq 200) { $apiUp = $true }
    } catch { }
    if (-not $apiUp) {
      Write-Host '[INFO] Starting Ollama serve...' -ForegroundColor Cyan
      Start-Process -FilePath $ollamaExe -ArgumentList 'serve' -WindowStyle Hidden
      Start-Sleep -Seconds 2
    }
  } else {
    Write-Host '[INFO] Ollama not in PATH - Local Intent uses built-in rules.' -ForegroundColor DarkGray
    Write-Host '       Optional: install from https://ollama.com for on-device intent help.' -ForegroundColor DarkGray
  }
}

# 6) Open browser when healthy
if (-not $NoBrowser) {
  $null = Start-Job -ScriptBlock {
    param($Url)
    for ($i = 0; $i -lt 40; $i++) {
      try {
        $res = Invoke-WebRequest -Uri ($Url + '/api/status') -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
        if ($res.StatusCode -ge 200 -and $res.StatusCode -lt 500) {
          Start-Process $Url
          return
        }
      } catch {
        Start-Sleep -Milliseconds 500
      }
    }
    Start-Process $Url
  } -ArgumentList $AppUrl
}

# 7) Start server
Write-Host ''
Write-Host "[INFO] Starting App Builder at $AppUrl" -ForegroundColor Cyan
Write-Host '[INFO] Press Ctrl+C to stop the server.' -ForegroundColor DarkGray
Write-Host ''

$exitCode = 0
try {
  & node src/server.js
  $exitCode = $LASTEXITCODE
} catch {
  Write-Host ("[ERROR] " + $_.Exception.Message) -ForegroundColor Red
  $exitCode = 1
}

if ($exitCode -ne 0) {
  Write-Host ("[ERROR] Server exited with code " + $exitCode) -ForegroundColor Red
  Pause-OnExit
  exit $exitCode
}
