# Runs the Broker Break agent with Claude Code on this computer, signed in
# as you, instead of inside the container. Turn on "Run the agent on my
# computer" in the dashboard first, so the app stops starting its own runs,
# then run this from Task Scheduler or by hand. See docs/guide.md.
#
# The data, the vault key and the browser stay in the container: Claude Code
# here only gets the two tools the container starts for it, and keeps no
# transcript.
# -Model picks a model; -OllamaUrl (like http://localhost:11434) uses a local Ollama and needs -Model.
param([int]$MaxJobs = 10, [string]$Claude = "claude", [string]$Model = $env:PD_AGENT_MODEL, [string]$OllamaUrl = $env:PD_OLLAMA_URL)
$ErrorActionPreference = "Stop"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
# Claude Code runs in an empty folder; its tools reach the app through this file.
$env:COMPOSE_FILE = Join-Path $repo "compose.yaml"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

# stdout only: docker's and pd's messages go to the console, not into the output.
function Pd {
  $out = (& docker compose exec -T app pd --actor host-agent @args | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "pd $($args -join ' ') failed: $out" }
  return $out
}

$plan = Pd agent host-plan --max-jobs $MaxJobs | ConvertFrom-Json
if (-not $plan.work) { Write-Host "Nothing is due."; exit 0 }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ([System.IO.Path]::GetRandomFileName())
New-Item -ItemType Directory (Join-Path $tmp "run") | Out-Null
$code = 1
try {
  $utf8 = New-Object System.Text.UTF8Encoding $false
  $files = @{ "{system_file}" = (Join-Path $tmp "system.md"); "{mcp_file}" = (Join-Path $tmp "mcp.json") }
  [System.IO.File]::WriteAllText($files["{system_file}"], (Pd agent host-part $plan.work system), $utf8)
  [System.IO.File]::WriteAllText($files["{mcp_file}"], (Pd agent host-part $plan.work mcp), $utf8)
  $claudeArgs = (Pd agent host-part $plan.work args).TrimEnd() -split "`r?`n" |
    ForEach-Object { if ($files.ContainsKey($_)) { $files[$_] } else { $_ } }
  if ($OllamaUrl) {
    if (-not $Model) { throw "With Ollama, set -Model too." }
    $env:ANTHROPIC_BASE_URL = $OllamaUrl; $env:ANTHROPIC_AUTH_TOKEN = "ollama"; $env:ANTHROPIC_API_KEY = ""
    Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN -ErrorAction SilentlyContinue
  }
  if ($Model) { $claudeArgs = @($claudeArgs) + @("--model", $Model) }
  Push-Location (Join-Path $tmp "run")
  try { & $Claude @claudeArgs; $code = $LASTEXITCODE } finally { Pop-Location }
} finally {
  Remove-Item -Recurse -Force $tmp
  try { Pd agent host-done $plan.work | Out-Null } catch {}
}
exit $code
