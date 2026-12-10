# The Broker Break helper, for Windows (PowerShell 5.1 or later).
#
# The app runs in Docker and can't touch this computer, so a few buttons in
# the dashboard (like Update) need something here to do the work. This is
# it: every few seconds it asks the app, on this computer only, whether a
# person clicked one of those buttons, does that one thing, and sends back
# what happened. It only knows the actions listed in RunJob below.
#
# The installer sets it up; nobody needs to run this by hand.
#
#   helper.ps1 install    start it now and at every sign-in
#   helper.ps1 uninstall  stop it and don't start it at sign-in
#   helper.ps1 run        what the sign-in task runs, hidden
param([string]$Command = "")
$ErrorActionPreference = "Stop"
$Repo = Split-Path -Parent $PSScriptRoot
# Raise when the helper's behaviour changes, so the dashboard can tell an old one.
$HelperVersion = "1"
$Url = "http://127.0.0.1:4321"
$Task = "Broker Break helper"
$Script = Join-Path $Repo "scripts\helper.ps1"
$RunArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Script`" run"
$State = Join-Path $env:LOCALAPPDATA "Broker Break"
$Mutex = "Local\BrokerBreakHelper"

function Call($path, $body, $type) {
  $token = (Get-Content -Raw (Join-Path $Repo "secrets\helper_token") -ErrorAction Stop).Trim()
  if (-not $token) { throw "No helper token." }
  $headers = @{ Authorization = "Bearer $token"; "X-Broker-Break" = "1" }
  return Invoke-RestMethod -Method Post -Uri "$Url/helper/$path" -Headers $headers -Body $body -ContentType $type -TimeoutSec 20 -UseBasicParsing
}

# What the job printed so far, and whether it's finished.
function Send($id, $log, $state) {
  $text = ""
  try { if (Test-Path $log) { $text = Get-Content -Raw $log } } catch { }
  if ($null -eq $text) { $text = "" }
  if ($text.Length -gt 16000) { $text = $text.Substring($text.Length - 16000) }
  try {
    Call "jobs/$id`?state=$state" ([System.Text.Encoding]::UTF8.GetBytes($text)) "text/plain; charset=utf-8" | Out-Null
    return $true
  } catch { return $false }
}

function RunJob($id, $action) {
  New-Item -ItemType Directory -Force -Path $State | Out-Null
  $log = Join-Path $State "job.log"
  switch ($action) {
    # Fetch the newest version, rebuild and restart. The installer keeps the key, data and settings.
    "update" { $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $Repo "install.ps1")`" -Update -NoOpen" }
    default {
      Set-Content -Path $log -Value "This helper doesn't know how to do `"$action`". Update Broker Break."
      Send $id $log "failed" | Out-Null
      return
    }
  }
  # cmd joins the output and errors into one file as they come; the quoted path survives spaces.
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "cmd.exe"
  $psi.Arguments = "/d /s /c `"powershell $arguments > `"$log`" 2>&1`""
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables["PD_FROM_HELPER"] = "1"
  $p = [System.Diagnostics.Process]::Start($psi)
  while (-not $p.WaitForExit(3000)) { Send $id $log "running" | Out-Null }
  $state = if ($p.ExitCode -eq 0) { "done" } else { "failed" }
  # The app may be restarting: keep trying for two minutes.
  for ($i = 0; $i -lt 40 -and -not (Send $id $log $state); $i++) { Start-Sleep -Seconds 3 }
  Remove-Item -Force $log -ErrorAction SilentlyContinue
}

function Run {
  $m = New-Object System.Threading.Mutex($false, $Mutex)
  try { $mine = $m.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $mine = $true }
  if (-not $mine) { return }  # Already running.
  $os = @{ os = "windows"; version = $HelperVersion } | ConvertTo-Json -Compress
  while ($true) {
    $answer = $null
    try { $answer = Call "check-in" $os "application/json" } catch { }
    if ($answer -and $answer.job) {
      RunJob $answer.job.id $answer.job.action
      if ($answer.job.action -eq "update") {
        # An update may have brought a new helper: start it, and stop this one.
        $m.ReleaseMutex()
        Start-Process powershell -ArgumentList $RunArgs -WindowStyle Hidden
        return
      }
    }
    Start-Sleep -Seconds 5
  }
}

function StopRunning {
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -like "*helper.ps1*run*" -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Install {
  # A scheduled task for this user starts it hidden at every sign-in (no admin needed), with no time limit.
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $RunArgs
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $Task -Action $action -Trigger $trigger -Settings $settings `
    -Description "Does what the Broker Break dashboard's Update button asks." -Force | Out-Null
  StopRunning
  Start-ScheduledTask -TaskName $Task
}

switch ($Command) {
  "install" { Install }
  "uninstall" {
    Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
    StopRunning
  }
  "run" { Run }
  default { Write-Host "Usage: helper.ps1 install|uninstall|run"; exit 1 }
}
