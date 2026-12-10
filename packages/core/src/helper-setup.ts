import type { HelperOs } from "./helper";
import { SOURCE_REPO } from "./updates";
import { zip } from "./zip";

/**
 * "Set up the helper": the file Settings > Updates offers when an install
 * has no helper yet (it was installed before there was one). Opened once on
 * the computer Broker Break runs on, it finds that install through Docker,
 * fetches the newest installer and runs it as an update, which also sets up
 * the helper. From then on, updates are a button.
 */

export const SETUP_NAME = "Set up Broker Break helper";
/** Where the Windows file's PowerShell starts. Split on, so it appears exactly twice: here and in the line that splits. */
const MARKER = "#--- PowerShell ---#";
const RAW = `https://raw.githubusercontent.com/${SOURCE_REPO}/main`;
// Compose labels every container with the folder its compose.yaml is in.
const FILTERS = "--filter label=com.docker.compose.project=broker-break --filter label=com.docker.compose.service=app";

function unixScript() {
  return `#!/bin/sh
# ${SETUP_NAME}: updates Broker Break on this computer and sets up its helper,
# so the dashboard's Update button works from now on.
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/.docker/bin:/Applications/Docker.app/Contents/Resources/bin"
finish() {
  printf '\\n%s\\nYou can close this window. (Press Enter to close it.)' "$1"
  read -r _
  exit "$2"
}
printf '\\nBroker Break: updating and setting up the helper. This takes a few minutes.\\n'
command -v docker > /dev/null 2>&1 || finish "Docker isn't installed on this computer. Open this on the computer Broker Break runs on." 1
id="$(docker ps -aq ${FILTERS} | head -n 1)"
dir=""
[ -z "$id" ] || dir="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$id")"
[ -n "$dir" ] && [ -f "$dir/compose.yaml" ] || finish "Couldn't find Broker Break. Is Docker Desktop running? Open this on the computer Broker Break runs on." 1
tmp="$(mktemp -d)"
curl -fsSL "${RAW}/install.sh" -o "$tmp/install.sh" || finish "Couldn't reach GitHub. Check the internet connection and try again." 1
sh "$tmp/install.sh" --update --dir "$dir" || finish "That didn't finish. What went wrong is above." 1
finish "Done. Updates are a button in the dashboard now." 0
`;
}

function windowsScript() {
  return `$ErrorActionPreference = "Stop"
$Host.UI.RawUI.WindowTitle = "${SETUP_NAME}"
Write-Host "Broker Break: updating and setting up the helper. This takes a few minutes."
function Finish($text, $code) { Write-Host ""; Write-Host $text; Read-Host "Press Enter to close" | Out-Null; exit $code }
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Finish "Docker isn't installed on this PC. Open this on the computer Broker Break runs on." 1 }
$id = @(docker ps -aq ${FILTERS})[0]
$dir = ""
if ($id) { $dir = (docker inspect $id | ConvertFrom-Json)[0].Config.Labels."com.docker.compose.project.working_dir" }
if (-not $dir -or -not (Test-Path (Join-Path $dir "compose.yaml"))) { Finish "Couldn't find Broker Break. Is Docker Desktop running? Open this on the computer Broker Break runs on." 1 }
$file = Join-Path ([System.IO.Path]::GetTempPath()) "broker-break-install.ps1"
try { Invoke-WebRequest -UseBasicParsing -Uri "${RAW}/install.ps1" -OutFile $file } catch { Finish "Couldn't reach GitHub. Check the internet connection and try again." 1 }
& powershell -NoProfile -ExecutionPolicy Bypass -File $file -Update -Dir $dir
if ($LASTEXITCODE -ne 0) { Finish "That didn't finish. What went wrong is above." 1 }
Finish "Done. Updates are a button in the dashboard now." 0
`;
}

/** The download for one computer: its file name, type and bytes. */
export function helperSetupDownload(os: HelperOs): { name: string; type: string; bytes: Buffer } {
  if (os === "windows") {
    // cmd runs the first lines, which hand the rest of this same file to PowerShell, readable as it is.
    const bat = [
      "@echo off",
      `rem ${SETUP_NAME}: updates Broker Break on this PC and sets up its helper.`,
      `powershell -NoProfile -ExecutionPolicy Bypass -Command "iex ((Get-Content -Raw -LiteralPath '%~f0') -split '${MARKER}')[2]"`,
      "exit /b",
      MARKER,
      windowsScript(),
    ].join("\r\n");
    return {
      name: `${SETUP_NAME}.bat`,
      type: "application/octet-stream",
      bytes: Buffer.from(bat.replace(/\r?\n/g, "\r\n")),
    };
  }
  // A .command opens in Terminal, which shows the progress; the zip keeps it runnable.
  const file = os === "mac" ? `${SETUP_NAME}.command` : `${SETUP_NAME}.sh`;
  const bytes = zip([{ path: file, data: unixScript(), executable: true }]);
  return { name: `${SETUP_NAME}.zip`, type: "application/zip", bytes };
}
