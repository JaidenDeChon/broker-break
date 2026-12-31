# Opens Google Chrome on this computer for one Broker Break run, when "Use
# Chrome on my computer" is on (Settings > The agent's browser). The helper
# runs this with the plan the app sent: the DevTools port the run drives
# Chrome on, and the most minutes Chrome may stay open. The run closes
# Chrome when it ends; so can you, at any time. See docs/bot-blocking-plan.md.
#
# Chrome gets a profile of its own for Broker Break, never your everyday one,
# and keeps only cookies, site storage and settings between runs, as the
# browser in the container does: history, saved passwords, form data and the
# rest are removed before and after each run. Chrome listens for DevTools on
# this computer only.
#
# Chrome's only way out is Broker Break, in Docker, which opens sites on the
# internet and never this computer or the home network. Without it, Chrome
# isn't opened.
#
#   host-browser.ps1 -Plan <file> -StopFile <file>   (the helper creates StopFile to close Chrome)
#   host-browser.ps1 -Close   (closes a Chrome a run left open, if there is one; the helper does as it starts)
param([string]$Plan, [string]$StopFile, [switch]$Close)
$ErrorActionPreference = "Stop"

$profileDir = Join-Path $env:LOCALAPPDATA "Broker Break\Host browser"

# Chrome's processes on this profile, and only those.
function Ours {
  Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains("--user-data-dir=`"$profileDir`"") }
}

function StopChrome($p) {
  if ($p -and -not $p.HasExited) {
    # Asked to close first, as clicking its close button does, so it saves its cookies.
    $p.CloseMainWindow() | Out-Null
    $p.WaitForExit(10000) | Out-Null
  }
  Ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Close) { StopChrome $null; exit 0 }

if (-not $Plan -or -not (Test-Path $Plan)) { Write-Output "No plan for Chrome."; exit 1 }
$port = 0
$minutes = 0
foreach ($line in (Get-Content $Plan)) {
  $line = $line.Trim()
  if (-not $line) { continue }
  if ($line -match '^port (\d{1,5})$') { $port = [int]$Matches[1] }
  elseif ($line -match '^minutes (\d{1,3})$') { $minutes = [int]$Matches[1] }
  else { Write-Output "Refused: $(($line -split ' ')[0])"; exit 1 }
}
if ($port -lt 1024 -or $port -gt 65535) { Write-Output "Refused the port."; exit 1 }
if ($minutes -lt 1 -or $minutes -gt 600) { Write-Output "Refused the time limit."; exit 1 }

# Where Docker put Broker Break's way out for Chrome, on this computer: any free port.
# With "Stop", PowerShell 5.1 would treat docker's notes on stderr as an error.
$ErrorActionPreference = "Continue"
Push-Location (Join-Path $PSScriptRoot "..")
$gate = @(docker compose port app 14321 2>$null) | Where-Object { $_ -match '^127\.0\.0\.1:[1-9]\d*$' } | Select-Object -First 1
Pop-Location
$ErrorActionPreference = "Stop"
if (-not $gate) {
  Write-Output "Couldn't find the part of Broker Break that keeps Chrome off your home network. Updating Broker Break usually fixes this."
  exit 1
}

$chrome = @(
  (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
  (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $chrome) { Write-Output "Google Chrome isn't installed on this computer."; exit 1 }

# Everything but cookies, site storage and settings. (Newer Chrome keeps cookies under Network.)
function Prune {
  if (-not (Test-Path $profileDir)) { return }
  $keep = @{
    $profileDir = @("Local State", "Default")
    (Join-Path $profileDir "Default") = @("Cookies", "Cookies-journal", "Network", "Local Storage", "Preferences", "Secure Preferences")
    (Join-Path $profileDir "Default\Network") = @("Cookies", "Cookies-journal")
  }
  foreach ($dir in $keep.Keys) {
    if (-not (Test-Path $dir)) { continue }
    Get-ChildItem -Force -LiteralPath $dir | Where-Object { $keep[$dir] -notcontains $_.Name } |
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# A Chrome left open on this profile (the helper restarted partway) would take the new one's place.
if (Ours) { StopChrome $null; Start-Sleep -Seconds 2 }
if ($StopFile) { Remove-Item -Force $StopFile -ErrorAction SilentlyContinue }
Prune
New-Item -ItemType Directory -Force -Path (Join-Path $profileDir "Default") | Out-Null
# The first time: no history, autofill, saved passwords or session restore, and no site may show
# notifications or use the location, camera or microphone (as PROFILE_PREFS in the app).
$prefs = Join-Path $profileDir "Default\Preferences"
if (-not (Test-Path $prefs)) {
  $json = '{"history":{"saving_disabled":true},"autofill":{"enabled":false,"profile_enabled":false,"credit_card_enabled":false},"credentials_enable_service":false,"profile":{"password_manager_enabled":false,"default_content_setting_values":{"notifications":2,"geolocation":2,"media_stream_camera":2,"media_stream_mic":2,"midi_sysex":2,"clipboard":2,"idle_detection":2,"window_placement":2,"local_fonts":2}},"session":{"restore_on_startup":5},"search":{"suggest_enabled":false},"translate":{"enabled":false}}'
  [System.IO.File]::WriteAllText($prefs, $json, (New-Object System.Text.UTF8Encoding $false))
}

$chromeArgs = @(
  "--user-data-dir=`"$profileDir`"",
  "--remote-debugging-port=$port",
  "--no-first-run",
  "--no-default-browser-check",
  # "<-loopback>" sends this computer's own addresses there too, and the WebRTC setting (it has
  # had two names) keeps video calls from going around it.
  "--proxy-server=http://$gate",
  "--proxy-bypass-list=<-loopback>",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--deny-permission-prompts",
  "--window-size=1366,768",
  "about:blank"
)
$p = Start-Process -FilePath $chrome -ArgumentList $chromeArgs -PassThru
Write-Output "Opened Chrome for a run."

$started = Get-Date
while (-not $p.HasExited) {
  if ($StopFile -and (Test-Path $StopFile)) { break }
  if (((Get-Date) - $started).TotalMinutes -ge $minutes) { Write-Output "The run's time was up."; break }
  Start-Sleep -Seconds 2
}
StopChrome $p
Start-Sleep -Seconds 1
Prune
if ($StopFile) { Remove-Item -Force $StopFile -ErrorAction SilentlyContinue }
Write-Output "Chrome closed."
