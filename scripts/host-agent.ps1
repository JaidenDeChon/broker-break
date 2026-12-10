# Runs the Broker Break agent with Claude Code on this computer, signed in
# as you, instead of inside the container. With "Run the agent on my
# computer" on in the dashboard, the Broker Break helper runs this when work
# is due; you can also run it by hand. See docs/guide.md.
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
# Model variables are set for this run only, and put back afterwards.
$savedEnv = Get-ChildItem Env: | Where-Object { $_.Name -like "ANTHROPIC_*" -or $_.Name -like "CLAUDE_CODE_*" }
try {
  $utf8 = New-Object System.Text.UTF8Encoding $false
  $files = @{ "{system_file}" = (Join-Path $tmp "system.md"); "{mcp_file}" = (Join-Path $tmp "mcp.json") }
  [System.IO.File]::WriteAllText($files["{system_file}"], (Pd agent host-part $plan.work system), $utf8)
  [System.IO.File]::WriteAllText($files["{mcp_file}"], (Pd agent host-part $plan.work mcp), $utf8)
  $claudeArgs = (Pd agent host-part $plan.work args).TrimEnd() -split "`r?`n" |
    ForEach-Object { if ($files.ContainsKey($_)) { $files[$_] } else { $_ } }
  # Checked in the container, so the rules live in one place.
  $model = (& docker compose exec -T -e "PD_OLLAMA_URL=$OllamaUrl" -e "PD_AGENT_MODEL=$Model" app pd --actor host-agent agent host-model | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "Model settings: $model" }
  $lines = $model.TrimEnd() -split "`r?`n" | Where-Object { $_ }
  if ($lines | Where-Object { $_ -like "env=*" }) {
    # Ollama: no Claude login or endpoint from this session reaches it.
    $savedEnv | ForEach-Object { Remove-Item "Env:$($_.Name)" }
  }
  foreach ($line in $lines) {
    if ($line -like "env=*") {
      $name, $value = $line.Substring(4) -split "=", 2
      # An empty value removes the variable, which Claude Code treats the same.
      [Environment]::SetEnvironmentVariable($name, $value)
    } elseif ($line -like "arg=*") {
      $claudeArgs = @($claudeArgs) + $line.Substring(4)
    }
  }
  Push-Location (Join-Path $tmp "run")
  # Run by the helper, whose output is kept in the dashboard: errors only, not the agent's answer.
  try {
    if ($env:PD_FROM_HELPER) { & $Claude @claudeArgs | Out-Null } else { & $Claude @claudeArgs }
    $code = $LASTEXITCODE
  } finally { Pop-Location }
} finally {
  Get-ChildItem Env: | Where-Object { $_.Name -like "ANTHROPIC_*" -or $_.Name -like "CLAUDE_CODE_*" } |
    ForEach-Object { Remove-Item "Env:$($_.Name)" }
  $savedEnv | ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $_.Value) }
  Remove-Item -Recurse -Force $tmp
  try { Pd agent host-done $plan.work | Out-Null } catch {}
}
exit $code
