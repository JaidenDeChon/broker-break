# Broker Break installer for Windows (PowerShell 5.1 or later).
#
#   .\install.ps1                 from a clone of the repo
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/JaidenDeChon/broker-break/main/install.ps1)))
#
# It checks for Docker, asks where to keep the data, creates the vault key
# (and shows its recovery code once), builds and starts the app, and opens
# the dashboard. It's safe to run again: it keeps an existing key and data.
#
# Options (when run as a file):
#   -Yes            don't ask; keep the data in a Docker volume, skip the Claude token
#   -Data <folder>  keep the data in this folder instead of a Docker volume
#   -Dir <folder>   where to put the app when not run from a clone (default ~\broker-break)
#   -NoOpen         don't open the browser at the end
param(
  [switch]$Yes,
  [string]$Data = "",
  [string]$Dir = (Join-Path $HOME "broker-break"),
  [switch]$NoOpen
)
$ErrorActionPreference = "Stop"
$RepoUrl = "https://github.com/JaidenDeChon/broker-break.git"
$Url = "http://localhost:4321"

function Say($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Fail($text) { Write-Host "`nError: $text" -ForegroundColor Red; exit 1 }
function Ask($text) { if ($Yes) { return "" } else { return Read-Host $text } }
# Runs a native command and stops if it fails (PowerShell 5.1 doesn't on its own).
function Run { & $args[0] @($args | Select-Object -Skip 1); if ($LASTEXITCODE -ne 0) { Fail "$($args -join ' ') failed." } }

Say "Checking for Docker"
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Fail "Docker isn't installed. Get Docker Desktop from https://docs.docker.com/desktop/setup/install/windows-install/ and run this again."
}
docker compose version *> $null
if ($LASTEXITCODE -ne 0) { Fail "Docker Compose v2 isn't available. Update Docker Desktop and run this again." }
docker info *> $null
if ($LASTEXITCODE -ne 0) { Fail "Docker Desktop is installed but not running. Start it, wait for it to finish starting, and run this again." }

# Run from a clone, or fetch one.
$here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
if ((Test-Path (Join-Path $here "compose.yaml")) -and (Test-Path (Join-Path $here "Dockerfile"))) {
  Set-Location $here
} elseif (Test-Path (Join-Path $Dir "compose.yaml")) {
  Say "Using the copy in $Dir"
  Set-Location $Dir
} else {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Fail "git isn't installed. Install it (winget install Git.Git), or download the repo from $RepoUrl and run install.ps1 inside it."
  }
  Say "Downloading Broker Break to $Dir"
  Run git clone --depth 1 $RepoUrl $Dir
  Set-Location $Dir
}

# Where the data lives: a Docker volume unless a folder is chosen. Kept in .env.
$envFile = Join-Path (Get-Location) ".env"
$envLines = if (Test-Path $envFile) { @(Get-Content $envFile) } else { @() }
$saved = $envLines | Where-Object { $_ -like "BROKER_BREAK_DATA=*" } | Select-Object -First 1
if (-not $Data -and $saved) {
  $Data = $saved.Substring("BROKER_BREAK_DATA=".Length)
  Say "Keeping the data in $Data, as before"
} elseif (-not $Data) {
  Write-Host "`nWhere should Broker Break keep its data?"
  Write-Host "  1) A Docker volume (recommended)"
  Write-Host "  2) A folder you choose"
  if ((Ask "Choose 1 or 2 [1]") -eq "2") {
    Write-Host "Note: on Windows a folder is slower than a volume and its file locking is less reliable."
    $Data = Ask "Folder path"
    if (-not $Data) { Fail "No folder given." }
  }
}
if ($Data) {
  New-Item -ItemType Directory -Force -Path $Data | Out-Null
  $Data = (Resolve-Path $Data).Path
  # Compose reads forward slashes on Windows too.
  $line = "BROKER_BREAK_DATA=$($Data -replace '\\', '/')"
  $kept = @($envLines | Where-Object { $_ -notlike "BROKER_BREAK_DATA=*" })
  Set-Content -Path $envFile -Value ($kept + $line) -Encoding ascii
}

New-Item -ItemType Directory -Force -Path "secrets" | Out-Null
foreach ($f in "claude_token", "discord_token") {
  $p = Join-Path "secrets" $f
  if (-not (Test-Path $p)) { New-Item -ItemType File -Path $p | Out-Null }
}

Say "Building the app (the first build takes a few minutes)"
Run docker compose build

$keyFile = Join-Path "secrets" "vault.key"
if (-not ((Test-Path $keyFile) -and (Get-Item $keyFile).Length -gt 0)) {
  Say "Creating the vault key"
  $keys = Join-Path (Get-Location) "secrets"
  $out = docker run --rm -v "${keys}:/keys" broker-break:local pd keygen --out /keys/vault.key
  if ($LASTEXITCODE -ne 0) { Fail "Couldn't create the key: $out" }
  $code = ($out | ConvertFrom-Json).recoveryCode
  Write-Host ""
  Write-Host "  Your recovery code:"
  Write-Host ""
  Write-Host "      $code" -ForegroundColor Yellow
  Write-Host ""
  Write-Host "  Save it in a password manager now. It's the only way back in if"
  Write-Host "  secrets\vault.key is lost, and it won't be shown again."
  Ask "Press Enter once it's saved" | Out-Null
} else {
  Say "Keeping the existing vault key"
}

$tokenFile = Join-Path "secrets" "claude_token"
if ((Get-Item $tokenFile).Length -eq 0 -and -not $Yes) {
  Write-Host "`nOptional: let the built-in agent search and file opt-outs. Run"
  Write-Host "`"claude setup-token`" on this computer and paste the token here."
  Write-Host "You can also add it later to secrets\claude_token."
  $secure = Read-Host "Token (Enter to skip)" -AsSecureString
  $token = [System.Net.NetworkCredential]::new("", $secure).Password
  if ($token) {
    # No byte-order mark: the app reads the file as plain text.
    [System.IO.File]::WriteAllText((Join-Path (Get-Location) $tokenFile), $token)
    Write-Host "Saved."
  }
}

Say "Starting Broker Break"
Run docker compose up -d
Run docker compose exec -T app pd init

Say "Waiting for the dashboard"
$ready = $false
for ($i = 0; $i -lt 60 -and -not $ready; $i++) {
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$Url/api/session" -TimeoutSec 5 | Out-Null
    $ready = $true
  } catch {
    Start-Sleep -Seconds 2
  }
}
if (-not $ready) { Fail "The dashboard didn't start. See: docker compose logs app" }

Write-Host "`nBroker Break is running: $Url" -ForegroundColor Green
Write-Host "The first visit shows a short notice and asks you to choose a dashboard password."
Write-Host "To stop it: docker compose down   To update: git pull; .\install.ps1"
if (-not $NoOpen) { Start-Process $Url }
