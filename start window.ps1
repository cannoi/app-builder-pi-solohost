#Requires -Version 5.1
<#
.SYNOPSIS
  Start App Builder for Pi SoloHost on Windows with zero-configuration sandbox support.
.DESCRIPTION
  Runs the Builder natively on Windows. When Docker Desktop is available, it also
  starts the isolated Sandbox Worker + restricted egress relay automatically.
  If Docker is unavailable, Builder starts with its visible local sandbox fallback.
#>
[CmdletBinding()]
param(
  [int]$Port = 0,
  [ValidateRange(1024, 65535)][int]$SandboxPort = 3128,
  [switch]$NoBrowser,
  [switch]$SkipSandboxWorker
)

# Console UTF-8 (must be AFTER param — PowerShell forbids statements before param/CmdletBinding)
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); chcp 65001 > $null } catch {}

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $Root

function Write-Status([string]$Message, [string]$Kind = 'INFO') {
  $color = switch ($Kind) { 'OK' { 'Green' } 'WARN' { 'Yellow' } 'ERROR' { 'Red' } default { 'Cyan' } }
  Write-Host "[$Kind] $Message" -ForegroundColor $color
}
function Stop-WithMessage([string]$Message, [int]$Code = 1) {
  Write-Status $Message 'ERROR'
  Write-Host ''
  if ($Host.Name -match 'ConsoleHost') { Read-Host 'Press Enter to close this window' | Out-Null }
  exit $Code
}
function Import-DotEnv([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  foreach ($line in Get-Content -LiteralPath $Path) {
    if ($line -match '^\s*#' -or $line -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') { continue }
    $name = $Matches[1]
    $value = $Matches[2].Trim()
    if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
      $value = $value.Substring(1, $value.Length - 2)
    } else {
      $value = ($value -replace '\s+#.*$', '').Trim()
    }
    if ($value -match '^(MY_[A-Z0-9_]+|YOUR_[A-Z0-9_]+|CHANGE_ME|REPLACE_ME)$') { continue }
    if (-not [Environment]::GetEnvironmentVariable($name, 'Process')) { [Environment]::SetEnvironmentVariable($name, $value, 'Process') }
  }
}
function Test-Http([string]$Url, [int]$TimeoutSec = 2) {
  try { $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop; return ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300) } catch { return $false }
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '       App Builder for Pi SoloHost - Windows Start' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

# 1. Runtime prerequisites
$node = Get-Command node -ErrorAction SilentlyContinue
$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $node -or -not $npm) { Stop-WithMessage 'Node.js 22.5+ (including npm) is required. Install the current Node.js LTS, then run this script again.' }
$nodeVersion = (& node -p "process.versions.node").Trim()
$version = [version]$nodeVersion
if ($version -lt [version]'22.5.0') { Stop-WithMessage "Node.js $nodeVersion is too old. Please install Node.js 22.5 or newer." }
Write-Status "Node.js $nodeVersion" 'OK'

# 2. Load existing settings without overwriting user configuration
if (-not (Test-Path -LiteralPath '.env')) {
  if (Test-Path -LiteralPath '.env.example') { Copy-Item -LiteralPath '.env.example' -Destination '.env'; Write-Status 'Created .env from the example. Add your AI key later in Settings.' 'OK' }
}
Import-DotEnv (Join-Path $Root '.env')
if ($Port -le 0) { $Port = 3000; if ($env:PORT -match '^\d+$') { $Port = [int]$env:PORT } }
if ($Port -lt 1024 -or $Port -gt 65535) { Stop-WithMessage 'App port must be between 1024 and 65535.' }
$env:PORT = [string]$Port
if (-not $env:FACTORY_BIND -and -not $env:BIND) { $env:FACTORY_BIND = '127.0.0.1' }
$AppUrl = "http://127.0.0.1:$Port"

# 3. Dependencies (install only when absent/incomplete)
$depsOk = (Test-Path -LiteralPath 'node_modules/acorn') -and (Test-Path -LiteralPath 'node_modules/yaml') -and (Test-Path -LiteralPath 'node_modules/@octokit/rest')
if (-not $depsOk) {
  Write-Status 'Installing application dependencies (first run may take a few minutes)...'
  if (Test-Path -LiteralPath 'package-lock.json') { & npm ci --no-audit --no-fund } else { & npm install --no-audit --no-fund }
  if ($LASTEXITCODE -ne 0) { Stop-WithMessage "Dependency installation failed (exit $LASTEXITCODE). Check your internet connection and npm registry access." $LASTEXITCODE }
  Write-Status 'Dependencies installed.' 'OK'
} else { Write-Status 'Application dependencies are ready.' 'OK' }

# 4. Start the isolated worker automatically when Docker Desktop is available.
$workerReady = $false
if (-not $SkipSandboxWorker) {
  $docker = Get-Command docker -ErrorAction SilentlyContinue
  if ($docker) {
    $composeBase = Join-Path $Root 'docker-compose.yml'
    $composeWindows = Join-Path $Root 'docker-compose.windows-worker.yml'
    if ((Test-Path -LiteralPath $composeBase) -and (Test-Path -LiteralPath $composeWindows)) {
      $authDir = Join-Path $Root '.sandbox-auth'
      New-Item -ItemType Directory -Force -Path $authDir | Out-Null
      $authDir = (Resolve-Path -LiteralPath $authDir).Path -replace '\\','/'
      $env:BUILDER_SANDBOX_AUTH_DIR = $authDir
      $env:BUILDER_SANDBOX_EGRESS_PORT = [string]$SandboxPort
      Write-Status 'Checking Docker Desktop for the private Sandbox Worker...'
      # Docker prints progress on stderr; with $ErrorActionPreference=Stop that becomes a terminating NativeCommandError.
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & docker info --format '{{.ServerVersion}}' *> $null
        $dockerEngineOk = ($LASTEXITCODE -eq 0)
      } finally {
        $ErrorActionPreference = $prevEap
      }
      if ($dockerEngineOk) {
        # Prefer local image only — do not block startup on registry pull failures.
        $pkgVer = '1.58.4'
        try {
          $pkgObj = Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json
          if ($pkgObj.version) { $pkgVer = [string]$pkgObj.version }
        } catch {}
        $imgRef = "ghcr.io/cannoi/app-builder-pi-solohost:$pkgVer"
        $ErrorActionPreference = 'Continue'
        try {
          & docker image inspect $imgRef *> $null
          $hasImage = ($LASTEXITCODE -eq 0)
        } finally {
          $ErrorActionPreference = $prevEap
        }
        if (-not $hasImage) {
          Write-Status 'Sandbox Worker image not present locally (optional). Skipping Docker worker; using local transactional sandbox.' 'WARN'
        } else {
          $ErrorActionPreference = 'Continue'
          try {
            # Capture all streams without treating stderr progress as a terminating error.
            $composeOut = & docker compose -f $composeBase -f $composeWindows up -d sandbox-egress 2>&1
            $composeExit = $LASTEXITCODE
          } catch {
            $composeOut = $_
            $composeExit = 1
          } finally {
            $ErrorActionPreference = $prevEap
          }
          if ($composeExit -ne 0) {
            $joined = ($composeOut | Out-String)
            if ($joined -match 'not found' -or $joined -match 'No such image') {
              Write-Status 'Sandbox Worker image could not be started (optional). Using local transactional sandbox.' 'WARN'
            } else {
              $snippet = $joined.Trim()
              if ($snippet.Length -gt 180) { $snippet = $snippet.Substring(0, 180) }
              Write-Status "Sandbox Worker compose warning: $snippet" 'WARN'
            }
          } else {
            $deadline = (Get-Date).AddSeconds(75)
            while ((Get-Date) -lt $deadline) {
              if ((Test-Http "http://127.0.0.1:$SandboxPort/worker/health") -and (Test-Path -LiteralPath (Join-Path $authDir 'worker-token'))) {
                $token = (Get-Content -LiteralPath (Join-Path $authDir 'worker-token') -Raw).Trim()
                if ($token.Length -ge 32) { $env:BUILDER_SANDBOX_WORKER_TOKEN = $token; $env:BUILDER_SANDBOX_WORKER_URL = "http://127.0.0.1:$SandboxPort/worker"; $env:BUILDER_SANDBOX_MODE = 'auto'; $workerReady = $true; break }
              }
              Start-Sleep -Seconds 2
            }
          }
        }
      } else { Write-Status 'Docker Desktop is installed but its engine is not running.' 'WARN' }
    }
  }
  if ($workerReady) { Write-Status 'Sandbox Worker is ready. Builds will prefer isolated worker execution.' 'OK' }
  else {
    if (-not $env:BUILDER_SANDBOX_WORKER_URL) { $env:BUILDER_SANDBOX_MODE = 'auto' }
    Write-Status 'Sandbox Worker could not be started. The app will use its visible local transactional sandbox fallback; Docker Desktop is optional.' 'WARN'
  }
} else { Write-Status 'Sandbox Worker startup was skipped by request.' 'WARN' }

# 5. Single-instance Mutex lock per port to prevent duplicate launch corrupting SQLite
$mutexName = "Global\AppBuilderPiSoloHost_$Port"
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
$mutexAcquired = $false
try {
  $mutexAcquired = $mutex.WaitOne(0, $false)
} catch [System.Threading.AbandonedMutexException] {
  $mutexAcquired = $true
}
if (-not $mutexAcquired) {
  Write-Status "App Builder is already running on port $Port (lock: $mutexName)." 'WARN'
  exit 0
}

try {
  # 6. Open browser only after the server responds
  if (-not $NoBrowser) {
    $null = Start-Job -ArgumentList $AppUrl -ScriptBlock {
      param($Url)
      for ($i = 0; $i -lt 50; $i++) {
        try { $r = Invoke-WebRequest -Uri ($Url + '/health') -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop; if ($r.StatusCode -eq 200) { Start-Process $Url; return } } catch { Start-Sleep -Milliseconds 500 }
      }
    }
  }

  # 7. Run the app with bounded auto-restart (max 3 crashes within 10 minutes)
  Write-Host ''
  Write-Status "Starting App Builder at $AppUrl" 'OK'
  if ($workerReady) { Write-Status 'Sandbox: isolated Worker enabled' 'OK' } else { Write-Status 'Sandbox: local transactional fallback' 'WARN' }
  Write-Host 'Press Ctrl+C to stop App Builder. The optional worker containers remain available for the next start.' -ForegroundColor DarkGray
  Write-Host ''

  $maxCrashes = 3
  $windowSec = 600
  $crashTimes = [System.Collections.Generic.List[datetime]]::new()
  $exitCode = 0

  while ($true) {
    try {
      & node src/server.js
      $exitCode = $LASTEXITCODE
    } catch {
      Write-Status $_.Exception.Message 'ERROR'
      $exitCode = 1
    }
    if ($exitCode -eq 0) { break }

    $now = Get-Date
    $cutoff = $now.AddSeconds(-$windowSec)
    for ($i = $crashTimes.Count - 1; $i -ge 0; $i--) {
      if ($crashTimes[$i] -lt $cutoff) { $crashTimes.RemoveAt($i) }
    }
    $crashTimes.Add($now)

    if ($crashTimes.Count -gt $maxCrashes) {
      Write-Status "App Builder crashed more than $maxCrashes times in 10 minutes. Stopping auto-restart so you can inspect the error." 'ERROR'
      break
    }

    Write-Status "App Builder exited unexpectedly (code $exitCode). Auto-restarting ($($crashTimes.Count)/$maxCrashes in 10 min)..." 'WARN'
    Start-Sleep -Seconds 2
  }

  if ($exitCode -ne 0) { Stop-WithMessage "App Builder exited with code $exitCode." $exitCode }
} finally {
  if ($mutexAcquired) {
    try { $mutex.ReleaseMutex() } catch {}
  }
  $mutex.Dispose()
}
