# Runs the Broker Break agent with Claude Code on this computer, signed in
# as you, instead of inside the container. Turn on "Run the agent on my
# computer" in the dashboard so the app stops starting its own runs, then run
# this from Task Scheduler or by hand. See docs/guide.md.
#
# The data, the vault key and the browser stay in the container: Claude Code
# here only talks to the two tools the container starts for it.
param([int]$MaxJobs = 10, [string]$Claude = "claude")
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

function Pd {
  $out = (& docker compose exec -T app pd @args 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "pd $($args -join ' ') failed: $out" }
  return $out
}

$plan = Pd agent host-plan --max-jobs $MaxJobs | ConvertFrom-Json
if (-not $plan.work) { Write-Host "Nothing is due."; exit 0 }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ([System.IO.Path]::GetRandomFileName())
New-Item -ItemType Directory $tmp | Out-Null
try {
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText((Join-Path $tmp "system.md"), (Pd agent host-part $plan.work system), $utf8)
  [System.IO.File]::WriteAllText((Join-Path $tmp "mcp.json"), (Pd agent host-part $plan.work mcp), $utf8)
  & $Claude -p (Pd agent host-part $plan.work prompt) `
    --append-system-prompt-file (Join-Path $tmp "system.md") `
    --mcp-config (Join-Path $tmp "mcp.json") `
    --strict-mcp-config `
    --allowedTools (Pd agent host-part $plan.work allowed) `
    --disallowedTools (Pd agent host-part $plan.work disallowed) `
    --output-format json
} finally {
  Remove-Item -Recurse -Force $tmp
  try { Pd agent host-done $plan.work | Out-Null } catch {}
}
