# Broker Break installer for Windows (PowerShell 5.1 or later).
#
#   .\install.ps1                 from a clone of the repo
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/JaidenDeChon/broker-break/main/install.ps1)))
#
# It checks for Docker, asks where to keep the data, creates the vault key
# (and shows its recovery code once), builds and starts the app, and opens
# the dashboard. It also sets up the Broker Break helper (scripts\helper.ps1),
# which lets the dashboard's Update button work. It's safe to run again: it
# keeps an existing key and data.
#
# Most people never run this by hand: they double-click "Install Broker
# Break.bat" once, and update from Settings > Updates in the dashboard.
#
# Options:
#   -Update         fetch the newest version first (git pull in a clone, else GitHub's download), ask nothing
#   -Yes            don't ask; keep the data in a Docker volume, choose the AI later
#   -Data <folder>  keep the data in this folder (new or empty) instead of a Docker volume
#   -Dir <folder>   where to put the app when not run from a clone (default ~\broker-break)
#   -Recover        rebuild a lost secrets\vault.key from its recovery code
#   -NoOpen         don't open the browser at the end
param(
  [switch]$Yes,
  [string]$Data = "",
  [string]$Dir = (Join-Path $HOME "broker-break"),
  [switch]$Recover,
  [switch]$NoOpen,
  [switch]$Update,
  # Set by -Update when it starts the newly fetched installer.
  [switch]$Updated
)
$ErrorActionPreference = "Stop"
$Slug = "JaidenDeChon/broker-break"
$RepoUrl = "https://github.com/$Slug.git"
# An update keeps every choice made before, so it asks nothing.
if ($Update -or $Updated) { $Yes = [switch]$true }
$Url = "http://localhost:4321"
$Volume = "broker-break_broker-break-data"
$Image = "broker-break:local"

function Say($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
# Throws rather than exits, so a window started for the one-line install stays open to read the error.
function Fail($text) { Write-Host "`nError: $text" -ForegroundColor Red; throw "Broker Break install stopped." }
function Ask($text) { if ($Yes) { return "" } else { return Read-Host $text } }
function AskSecret($text) {
  if ($Yes) { return "" }
  $secure = Read-Host $text -AsSecureString
  return [System.Net.NetworkCredential]::new("", $secure).Password
}
# Runs a native command and returns its output (stdout and stderr) and exit code,
# without PowerShell 5.1 turning its error output into an exception.
function Native {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = (& $args[0] @($args | Select-Object -Skip 1) 2>&1 | Out-String).Trim()
  } finally {
    $ErrorActionPreference = $saved
  }
  return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Out = $out }
}
# Like Native, with a secret on the command's stdin as UTF-8 (PowerShell 5.1 would send it as ASCII).
function PipeTo {
  $saved = $ErrorActionPreference, $OutputEncoding
  $ErrorActionPreference = "Continue"
  $OutputEncoding = New-Object System.Text.UTF8Encoding $false
  try {
    $out = ($args[0] | & $args[1] @($args | Select-Object -Skip 2) 2>&1 | Out-String).Trim()
  } finally {
    $ErrorActionPreference, $OutputEncoding = $saved
  }
  return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Out = $out }
}
# Runs a native command, showing its output, and stops if it fails.
function Run {
  & $args[0] @($args | Select-Object -Skip 1)
  if ($LASTEXITCODE -ne 0) { Fail "$($args -join ' ') failed." }
}
function WriteText($path, $text) {
  # UTF-8 without a byte-order mark: Docker Compose and the app read these files as plain text.
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding $false))
}
# Writes the key file from pd keygen's JSON.
function WriteKey($json) {
  $key = $null
  try { $key = ($json | ConvertFrom-Json).key } catch { }
  if (-not $key) { Fail "Couldn't create the key: $json" }
  WriteText (Join-Path $Repo "secrets\vault.key") "$key`n"
}
function IsRepo($path) {
  $compose = Join-Path $path "compose.yaml"
  return (Test-Path (Join-Path $path "Dockerfile")) -and (Test-Path $compose) -and
    (Select-String -Path $compose -Pattern "^name: broker-break" -Quiet)
}

Say "Checking for Docker"
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Fail "Docker isn't installed. Get Docker Desktop from https://docs.docker.com/desktop/setup/install/windows-install/ and run this again."
}
if (-not (Native docker compose version).Ok) { Fail "Docker Compose v2 isn't available. Update Docker Desktop and run this again." }
if (-not (Native docker info).Ok) { Fail "Docker Desktop is installed but not running. Start it, wait until it's running, and run this again." }

$start = (Get-Location).Path
if ($Data) { $Data = [System.IO.Path]::GetFullPath((Join-Path $start $Data)) }

# Run from a clone, or fetch one. The one-line install has no script folder to start from.
if ($PSScriptRoot -and (IsRepo $PSScriptRoot)) {
  Set-Location $PSScriptRoot
} elseif (IsRepo $Dir) {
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
$Repo = (Get-Location).Path

# Fetches the newest version into this folder: with git in a clone, else
# GitHub's download of the newest commit, which replaces the app's files and
# keeps .env and secrets\.
if ($Update) {
  if ((Test-Path (Join-Path $Repo ".git")) -and (Get-Command git -ErrorAction SilentlyContinue)) {
    Say "Fetching the newest version"
    # The newest version is on main; pulling another branch would build that branch and look like it worked.
    $branch = (git rev-parse --abbrev-ref HEAD 2>$null)
    if ($branch -ne "main") {
      Fail "This copy is on the branch `"$branch`", not main, so updating wouldn't bring the newest version. Run `"git checkout main`" in $Repo, then update again."
    }
    Run git pull --ff-only
  } else {
    Say "Downloading the newest version"
    $sha = ""
    try {
      $sha = (Invoke-WebRequest -UseBasicParsing -Headers @{ Accept = "application/vnd.github.sha" } `
          -Uri "https://api.github.com/repos/$Slug/commits/main").Content.Trim()
    } catch { Fail "Couldn't reach GitHub. Check the internet connection and try again." }
    if ($sha -notmatch '^[0-9a-f]{40}$') { Fail "GitHub didn't say which version is the newest." }
    # In this folder, so moving files in and out is a rename on the same disk. The old files are put
    # aside first and put back if anything goes wrong, so a failed download never leaves half an app.
    $work = Join-Path $Repo (".update." + [guid]::NewGuid().ToString("N").Substring(0, 8))
    $old = Join-Path $work "old"
    New-Item -ItemType Directory -Path $old | Out-Null
    $new = $null
    try {
      $zip = Join-Path $work "new.zip"
      Invoke-WebRequest -UseBasicParsing -Uri "https://codeload.github.com/$Slug/zip/$sha" -OutFile $zip
      Expand-Archive -Path $zip -DestinationPath (Join-Path $work "new")
      $new = Get-ChildItem -Directory (Join-Path $work "new") | Select-Object -First 1
    } catch { }
    if (-not $new -or -not (IsRepo $new.FullName)) {
      Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
      Fail "Couldn't download the newest version. Nothing was changed."
    }
    try {
      foreach ($item in Get-ChildItem -Force $new.FullName) {
        if (@("secrets", ".env", ".version", ".git") -contains $item.Name -or $item.Name -like ".update.*") { continue }
        $target = Join-Path $Repo $item.Name
        if (Test-Path $target) { Move-Item $target (Join-Path $old $item.Name) }
        Move-Item $item.FullName $target
      }
    } catch {
      foreach ($item in Get-ChildItem -Force $old) {
        $target = Join-Path $Repo $item.Name
        if (Test-Path $target) { Remove-Item -Recurse -Force $target }
        Move-Item $item.FullName $target
      }
      Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
      Fail "Couldn't replace the app's files, so the old version was put back. Is a file in $Repo open somewhere?"
    }
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
    WriteText (Join-Path $Repo ".version") "$sha`n"
  }
  # Carry on with the installer that just arrived, which may know more.
  $next = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $Repo "install.ps1"), "-Updated")
  if ($NoOpen) { $next += "-NoOpen" }
  & powershell @next
  exit $LASTEXITCODE
}

# Settings kept in .env, as KEY='value' lines.
$envFile = Join-Path $Repo ".env"
function GetEnv($key) {
  if (-not (Test-Path $envFile)) { return "" }
  $line = @(Get-Content $envFile) | Where-Object { $_ -like "$key=*" } | Select-Object -First 1
  if ($line) { return $line.Substring($key.Length + 1).Trim("'") } else { return "" }
}
function SetEnv($key, $value) {
  $kept = if (Test-Path $envFile) { @(Get-Content $envFile | Where-Object { $_ -notlike "$key=*" }) } else { @() }
  WriteText $envFile ((($kept + "$key='$value'") -join "`n") + "`n")
}
# Settings > This computer can move the dashboard to another port.
$port = GetEnv "PD_DASHBOARD_PORT"
if ($port -match '^\d+$') { $Url = "http://localhost:$port" }

# Where the data lives: a Docker volume unless a folder is chosen. A folder is
# kept in .env; a volume that already exists means the volume was chosen before.
$saved = (GetEnv "BROKER_BREAK_DATA") -replace "/", "\"
$hasVolume = (Native docker volume inspect $Volume).Ok
if (-not $Data -and $saved) {
  $Data = $saved
  Say "Keeping the data in $Data, as before"
} elseif (-not $Data -and $hasVolume) {
  Say "Keeping the data in its Docker volume, as before (-Data <folder> uses a new folder instead)"
} elseif (-not $Data) {
  Write-Host "`nWhere should Broker Break keep its data?"
  Write-Host "  1) A Docker volume (recommended)"
  Write-Host "  2) A new or empty folder you choose"
  if ((Ask "Choose 1 or 2 [1]") -eq "2") {
    Write-Host "Note: on Windows a folder is slower than a volume and its file locking is less reliable."
    $answer = Ask "Folder path"
    if (-not $answer) { Fail "No folder given." }
    $Data = [System.IO.Path]::GetFullPath((Join-Path $start $answer))
  }
}
if ($Data) {
  if (($Data + "\").StartsWith($Repo + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail "Choose a folder outside $Repo; the app is built from that folder."
  }
  $isOurs = Test-Path (Join-Path $Data "broker-break.db")
  $hasFiles = (Test-Path $Data) -and (Get-ChildItem -Force $Data | Select-Object -First 1)
  if ($Data -ne $saved -and $hasFiles -and -not $isOurs) { Fail "$Data isn't empty. Choose a new or empty folder." }
  New-Item -ItemType Directory -Force -Path $Data | Out-Null
  # Compose reads forward slashes on Windows too.
  SetEnv "BROKER_BREAK_DATA" ($Data -replace '\\', '/')
}

# Optional: adding a redacted ID from a phone on the same Wi-Fi. The app
# listens on the network only while a one-time link is open. Asked once; a
# yes is kept and its address refreshed on every run (addresses change).
$lan = Get-NetIPConfiguration -ErrorAction SilentlyContinue |
  Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq "Up" } |
  Select-Object -First 1
$addr = if ($lan) { @($lan.IPv4Address)[0].IPAddress } else { "" }
# A private (home or office) address only, never a public one.
if ($addr -notmatch '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)') { $addr = "" }
if ((GetEnv "PD_PHONE_BIND") -eq "0.0.0.0") {
  if ($addr) { SetEnv "PD_PHONE_HOST" $addr }
} elseif ($addr -and -not $Yes -and -not (GetEnv "PD_PHONE_ASKED")) {
  Write-Host "`nSome sites want a redacted photo ID (a driver's license or state ID with the"
  Write-Host "number, address and barcode covered). The dashboard can show a QR code so you"
  Write-Host "can take that photo with your phone. While the code is on screen (ten minutes"
  Write-Host "at most), the app accepts that one photo from your Wi-Fi at $addr."
  $answer = Ask "Allow adding an ID from your phone? [Y/n]"
  SetEnv "PD_PHONE_ASKED" "1"
  if ($answer -notmatch "^(n|no)$") {
    SetEnv "PD_PHONE_BIND" "0.0.0.0"
    SetEnv "PD_PHONE_HOST" $addr
  }
}

New-Item -ItemType Directory -Force -Path (Join-Path $Repo "secrets") | Out-Null
foreach ($f in "claude_token", "discord_token", "hibp_key", "twilio") {
  $p = Join-Path $Repo "secrets\$f"
  if (-not (Test-Path $p)) { New-Item -ItemType File -Path $p | Out-Null }
}
# Lets the helper on this computer, and nothing else, ask the app for work.
# The app only gets its hash, so nothing in the container can act as the helper.
$tokenFile = Join-Path $Repo "secrets\helper_token"
if (-not ((Test-Path $tokenFile) -and (Get-Item $tokenFile).Length -gt 0)) {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  WriteText $tokenFile (($bytes | ForEach-Object { $_.ToString("x2") }) -join "")
}
WriteText (Join-Path $Repo "secrets\helper_token.sha256") ((Get-FileHash -Algorithm SHA256 $tokenFile).Hash.ToLower())

# The version this is, so the dashboard can tell when there's a newer one.
$env:PD_VERSION = ""
$rev = $null
if ((Test-Path (Join-Path $Repo ".git")) -and (Get-Command git -ErrorAction SilentlyContinue)) { $rev = Native git rev-parse HEAD }
if ($rev -and $rev.Ok) { $env:PD_VERSION = $rev.Out }
elseif (Test-Path (Join-Path $Repo ".version")) { $env:PD_VERSION = (Get-Content -Raw (Join-Path $Repo ".version")).Trim() }

Say "Building the app (the first build takes a few minutes)"
Run docker compose build

$keyFile = Join-Path $Repo "secrets\vault.key"
$hasKey = (Test-Path $keyFile) -and (Get-Item $keyFile).Length -gt 0
if (-not $hasKey) {
  if (Test-Path $keyFile) { Remove-Item $keyFile }
  $hasData = if ($Data) { Test-Path (Join-Path $Data "broker-break.db") } else { $hasVolume }
  $code = ""
  if ($Recover) {
    $code = AskSecret "Recovery code"
    if (-not $code) { Fail "No recovery code given." }
  } elseif ($hasData) {
    Fail "secrets\vault.key is missing, but there's Broker Break data already. A new key can't open it. Put the old secrets\vault.key back, or run: .\install.ps1 -Recover (it asks for the recovery code)."
  } elseif (-not $Yes) {
    # Moving computers: the old key opens the old backup, which is then restored in the dashboard.
    Write-Host "`nMoving Broker Break from another computer? Type that install's recovery code, and"
    Write-Host "restore its backup under Settings > Backups afterwards. For a new install, press Enter."
    $code = AskSecret "Recovery code (or Enter)"
  }
  if ($code) {
    Say "Rebuilding the vault key from its recovery code"
    $r = PipeTo $code docker run --rm -i $Image pd keygen --stdout --recover
    if (-not $r.Ok) { Fail "That recovery code didn't work: $($r.Out)" }
    WriteKey $r.Out
  } else {
    Say "Creating the vault key"
    $made = Native docker run --rm $Image pd keygen --stdout
    if (-not $made.Ok) { Fail "Couldn't create the key: $($made.Out)" }
    WriteKey $made.Out
    $code = ($made.Out | ConvertFrom-Json).recoveryCode
    Write-Host ""
    Write-Host "  Your recovery code:"
    Write-Host ""
    Write-Host "      $code" -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  Save it in a password manager now. It's the only way back in if"
    Write-Host "  secrets\vault.key is lost. (Settings > Backups in the dashboard can show it again.)"
    Ask "Press Enter once it's saved" | Out-Null
  }
} elseif ($Recover) {
  Fail "secrets\vault.key already exists. Move it aside first if you mean to replace it."
}

Say "Starting Broker Break"
# --force-recreate picks up a changed key or token file.
Run docker compose up -d --force-recreate app
# Optional services that are running (Discord, SMS, the CAPTCHA model) move to the new version too.
# Naming them starts them even though they're behind a profile.
$others = @(((Native docker compose ps --services --status running).Out -split "\r?\n") | Where-Object { $_ -and $_ -ne "app" })
if ($others.Count -gt 0) { Run docker compose up -d @others }
if (-not $env:PD_FROM_HELPER) {
  Say "Setting up the Broker Break helper"
  try { & (Join-Path $Repo "scripts\helper.ps1") install }
  catch { Write-Host "The helper didn't start, so the dashboard's Update button won't work. Everything else does." }
}
# Passphrase mode: nothing opens the data until the key is unlocked.
# (Unless another service, still running, kept it unlocked.)
if ((Get-Content -Raw $keyFile) -match "pd-locked-key" -and (Native docker compose exec -T app pd status).Out -match "vault_locked") {
  # The dashboard asks for it.
  Write-Host "`nBroker Break is running and waiting for its passphrase: type it at $Url"
  if (-not $NoOpen) { Start-Process $Url }
  exit 0
}
$init = Native docker compose exec -T app pd init
if (-not $init.Ok) { Fail "Setup didn't finish: $($init.Out)" }

# Optional: the AI the agent uses, asked until one is ready. Any provider
# works; the common ones are asked here and the rest are in the dashboard.
# The key goes to pd on stdin, which keeps it sealed in the vault.
$show = Native docker compose exec -T app pd agent show
$agent = $null
if ($show.Ok) { try { $agent = $show.Out | ConvertFrom-Json } catch { } }
if ($agent -and $agent.current.problem -and -not $Yes) {
  Write-Host "`nOptional: choose the AI that searches and files opt-outs. Any AI works:"
  Write-Host "  1) Claude      a token from `"claude setup-token`", or an Anthropic API key"
  Write-Host "  2) ChatGPT     an OpenAI API key (platform.openai.com)"
  Write-Host "  3) Gemini      a Google AI Studio API key"
  Write-Host "  4) OpenRouter  one key for hundreds of models"
  Write-Host "  Others (a model on this computer with Ollama, any OpenAI-compatible API,"
  Write-Host "  or your own agent like Codex) are under Settings > AI agent in the dashboard."
  $provider = @{ "1" = "claude"; "2" = "openai"; "3" = "gemini"; "4" = "openrouter" }[(Ask "Choice (Enter to skip)")]
  if ($provider) {
    $useArgs = @("agent", "use", $provider, "--key-stdin")
    if ($provider -ne "claude") {
      $hint = ($agent.providers | Where-Object { $_.id -eq $provider }).modelHint
      $model = Ask "Model (Enter for $hint)"
      $useArgs += @("--model", $(if ($model) { $model } else { $hint }))
    }
    $key = AskSecret "Key (it isn't shown)"
    if ($key) {
      $use = PipeTo $key docker compose exec -T app pd @useArgs
      if ($use.Ok) {
        Write-Host "Saved. Checking it with one small request..."
        $test = Native docker compose exec -T app pd agent test
        try { Write-Host "  $(($test.Out | ConvertFrom-Json).message)" } catch { }
      } else {
        Write-Host "That didn't save: $($use.Out)"
        Write-Host "You can finish this under Settings > AI agent."
      }
    }
  }
}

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
Write-Host "To update, use Settings > Updates in the dashboard."
if (-not $NoOpen) { Start-Process $Url }
