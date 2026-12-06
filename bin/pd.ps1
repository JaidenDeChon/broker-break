# Runs pd inside the Broker Break container, for agents on this computer.
#
#   .\bin\pd.ps1 status
#   claude mcp add broker-break -- powershell -File C:\path\to\broker-break\bin\pd.ps1 mcp
#
# Set $env:PD_ACTOR to your agent's name so the audit log records who acted.
$repo = Split-Path -Parent $PSScriptRoot
$compose = Join-Path $repo "compose.yaml"
if ($env:PD_ACTOR) {
  docker compose -f $compose exec -T -e "PD_ACTOR=$($env:PD_ACTOR)" app pd @args
} else {
  docker compose -f $compose exec -T app pd @args
}
exit $LASTEXITCODE
