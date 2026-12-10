# Opens a Chrome window on this computer for Broker Break's agents to browse
# with, instead of the browser inside the container. See scripts/host-chrome.sh
# and docs/guide.md. Uses its own profile, never your everyday one. Its control
# port has no password: any program or container on this computer can drive
# it, so don't sign in to your own accounts in it, and quit it when you're not
# using Broker Break.
#
#   $env:CHROME               the Chrome to run
#   $env:PD_HOST_CHROME_DIR   the profile folder (default ~\.broker-break\chrome)
#   $env:PD_HOST_CHROME_PORT  the port (default 9339; set the same in the container's .env)
$ErrorActionPreference = "Stop"
$port = if ($env:PD_HOST_CHROME_PORT) { $env:PD_HOST_CHROME_PORT } else { "9339" }
$dir = if ($env:PD_HOST_CHROME_DIR) { $env:PD_HOST_CHROME_DIR } else { Join-Path $HOME ".broker-break\chrome" }
$chrome = $env:CHROME
if (-not $chrome) {
  $chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $chrome) {
  Write-Error "Couldn't find Chrome. Install it from https://www.google.com/chrome/ or set CHROME to its path."
}
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Write-Host "Chrome for Broker Break is open. Agent runs use it until you quit it."
& $chrome "--user-data-dir=$dir" "--remote-debugging-port=$port" --no-first-run --no-default-browser-check about:blank
