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
$HelperVersion = "5"
# With no answer from the app for this long, the run that wanted Chrome open is gone.
$AppSilentSeconds = 120
$EnvFile = Join-Path $Repo ".env"
$Task = "Broker Break helper"
$Script = Join-Path $Repo "scripts\helper.ps1"
$RunArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Script`" run"
$State = Join-Path $env:LOCALAPPDATA "Broker Break"
$Mutex = "Local\BrokerBreakHelper"

function GetEnv($key) {
  if (-not (Test-Path $EnvFile)) { return "" }
  $line = @(Get-Content $EnvFile) | Where-Object { $_ -like "$key=*" } | Select-Object -First 1
  if ($line) { return $line.Substring($key.Length + 1).Trim("'") } else { return "" }
}
# As install.ps1 writes it: KEY='value' lines, UTF-8 without a byte-order mark.
function SetEnv($key, $value) {
  $kept = if (Test-Path $EnvFile) { @(Get-Content $EnvFile | Where-Object { $_ -notlike "$key=*" }) } else { @() }
  [System.IO.File]::WriteAllText($EnvFile, ((($kept + "$key='$value'") -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding $false))
}
# The dashboard's port can be changed in Settings, so it's read each time.
function Url { $p = GetEnv "PD_DASHBOARD_PORT"; if ($p -notmatch '^\d+$') { $p = "4321" }; return "http://127.0.0.1:$p" }

function LanAddress {
  $lan = Get-NetIPConfiguration -ErrorAction SilentlyContinue |
    Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq "Up" } | Select-Object -First 1
  $a = if ($lan) { @($lan.IPv4Address)[0].IPAddress } else { "" }
  if ($a -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)') { return $a } else { return "" }
}

# Runs a docker command and returns its output as text. With "Stop", PowerShell 5.1
# would treat docker's progress on stderr as an error and end the helper.
function Native {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { $out = (& $args[0] @($args | Select-Object -Skip 1) 2>&1 | Out-String).Trim() }
  finally { $ErrorActionPreference = $saved }
  return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Out = $out }
}

# Carries out an apply job's plan. Every line is checked here against a fixed
# list: the app says what's wanted, but only these keys and services can change.
# Nothing is written unless every line checks out (as helper.sh does).
function ApplyPlan($plan, $log) {
  $out = New-Object System.Collections.Generic.List[string]
  $sets = New-Object System.Collections.Generic.List[object]
  $stops = New-Object System.Collections.Generic.List[string]
  $newKey = $null
  $ok = $true
  foreach ($line in ($plan -split "`n")) {
    $line = $line.Trim()
    if (-not $line) { continue }
    if ($line -match '^env ([A-Z_]+)=(.*)$') {
      $key = $Matches[1]; $value = $Matches[2]
      if (@("COMPOSE_PROFILES", "PD_PHONE_BIND", "PD_PHONE_HOST", "PD_PHONE_ASKED", "PD_DASHBOARD_PORT", "PD_PHONE_PORT") -notcontains $key) { $out.Add("Refused to set $key."); $ok = $false; continue }
      if ($value -notmatch '^[A-Za-z0-9.,_@-]*$') { $out.Add("Refused the value for $key."); $ok = $false; continue }
      if ($value -eq "@lan") {
        $value = LanAddress
        if (-not $value) { $out.Add("This computer doesn't seem to be on a home or office network, so a phone can't reach it."); $ok = $false; continue }
      }
      $sets.Add(@($key, $value))
    } elseif ($line -match '^stop (ollama|discord|sms)$') {
      $stops.Add($Matches[1])
    } elseif ($line -match '^key ((pd-locked-key\.v1:)?[A-Za-z0-9+/=]+)$') {
      # A new key file from Settings > Passphrase: the app's own key, with or without a passphrase.
      $newKey = $Matches[1]
    } else { $out.Add("Refused: $(($line -split " ")[0])"); $ok = $false }
  }
  if (-not $ok) { $out.Add("Nothing was changed."); Set-Content -Path $log -Value $out; return 1 }
  foreach ($kv in $sets) { SetEnv $kv[0] $kv[1]; $out.Add("Set $($kv[0]) $($kv[1])") }
  if ($newKey) {
    $keyFile = Join-Path $Repo "secrets\vault.key"
    # Written whole and checked before it takes the old one's place.
    try {
      [System.IO.File]::WriteAllText("$keyFile.tmp", "$newKey`n", (New-Object System.Text.UTF8Encoding $false))
      if ((Get-Content -Raw "$keyFile.tmp").Trim() -ne $newKey) { throw "The new key file didn't read back the same." }
      Move-Item -Force "$keyFile.tmp" $keyFile
      $out.Add("Saved the new key file.")
    } catch {
      Remove-Item -Force "$keyFile.tmp" -ErrorAction SilentlyContinue
      $out.Add("Couldn't save the new key file (is the disk full?). The old one is unchanged.")
      Set-Content -Path $log -Value $out
      return 1
    }
  }
  foreach ($svc in $stops) { $out.Add((Native docker compose rm -sf $svc).Out) }
  Set-Content -Path $log -Value $out
  Add-Content $log "==> Restarting what changed"
  $up = Native docker compose up -d
  Add-Content $log $up.Out
  if (-not $up.Ok) { return 1 }
  if ($newKey) {
    # The key file is read when a container starts: start each running one again.
    $running = @((Native docker compose ps --services --status running).Out -split "`r?`n" | Where-Object { $_ })
    if ($running.Count -eq 0) { $running = @("app") }
    $again = Native docker compose up -d --force-recreate @running
    Add-Content $log $again.Out
    if (-not $again.Ok) { return 1 }
  }
  Add-Content $log "==> Waiting for the dashboard"
  for ($i = 0; $i -lt 60; $i++) {
    try { Invoke-WebRequest -UseBasicParsing -Uri "$(Url)/api/session" -TimeoutSec 5 | Out-Null; Add-Content $log "Done."; return 0 }
    catch { Start-Sleep -Seconds 2 }
  }
  Add-Content $log "The dashboard didn't come back. Its log:"
  Add-Content $log (Native docker compose logs --tail 40 --no-color app).Out
  return 1
}

function Call($path, $body, $type) {
  $token = (Get-Content -Raw (Join-Path $Repo "secrets\helper_token") -ErrorAction Stop).Trim()
  if (-not $token) { throw "No helper token." }
  $headers = @{ Authorization = "Bearer $token"; "X-Broker-Break" = "1" }
  return Invoke-RestMethod -Method Post -Uri "$(Url)/helper/$path" -Headers $headers -Body $body -ContentType $type -TimeoutSec 20 -UseBasicParsing
}

# What the job printed so far, and whether it's finished. The app's answer (the job as it stands) is kept in $script:Answer.
function Send($id, $log, $state) {
  $text = ""
  try { if (Test-Path $log) { $text = Get-Content -Raw $log } } catch { }
  if ($null -eq $text) { $text = "" }
  if ($text.Length -gt 16000) { $text = $text.Substring($text.Length - 16000) }
  try {
    $script:Answer = Call "jobs/$id`?state=$state" ([System.Text.Encoding]::UTF8.GetBytes($text)) "text/plain; charset=utf-8"
    return $true
  } catch { return $false }
}

# Closes a Chrome that a run opened and nothing is left to close.
function CloseLeftChrome { try { & (Join-Path $Repo "scripts\host-browser.ps1") -Close } catch { } }

function RunJob($id, $action) {
  New-Item -ItemType Directory -Force -Path $State | Out-Null
  $log = Join-Path $State "job.log"
  Set-Location $Repo
  switch ($action) {
    # Fetch the newest version, rebuild and restart. The installer keeps the key, data and settings.
    "update" { $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $Repo "install.ps1")`" -Update -NoOpen" }
    # "Run the agent on my computer": Claude Code here, with this computer's own login.
    "agent-run" { $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $Repo "scripts\host-agent.ps1")`"" }
    "restart" { $arguments = "-NoProfile -Command docker compose restart app" }
    # "Use Chrome on my computer": Chrome here, for one run in the container to drive.
    "browser" {
      $plan = $null
      try { $plan = Call "jobs/$id/plan" "" "text/plain" } catch { }
      if (-not $plan) { Set-Content -Path $log -Value "Couldn't get the plan for this job."; Send $id $log "failed" | Out-Null; return }
      $planFile = Join-Path $State "browser.plan"
      $stopFile = Join-Path $State "browser.stop"
      [System.IO.File]::WriteAllText($planFile, [string]$plan, (New-Object System.Text.UTF8Encoding $false))
      $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $Repo "scripts\host-browser.ps1")`" -Plan `"$planFile`" -StopFile `"$stopFile`""
    }
    "logs" { $arguments = "-NoProfile -Command `"docker compose ps; docker compose logs --tail 300 --no-color app`"" }
    "apply" {
      $plan = $null
      try { $plan = Call "jobs/$id/plan" "" "text/plain" } catch { }
      if (-not $plan) { Set-Content -Path $log -Value "Couldn't get the settings to apply."; Send $id $log "failed" | Out-Null; return }
      $code = ApplyPlan ([string]$plan) $log
      $state = if ($code -eq 0) { "done" } else { "failed" }
      for ($i = 0; $i -lt 40 -and -not (Send $id $log $state); $i++) { Start-Sleep -Seconds 3 }
      return
    }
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
  # Set-Location doesn't move the process's own folder, and docker compose needs the repo's.
  $psi.WorkingDirectory = $Repo
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables["PD_FROM_HELPER"] = "1"
  $p = [System.Diagnostics.Process]::Start($psi)
  $silentSince = $null
  while (-not $p.WaitForExit(3000)) {
    $script:Answer = $null
    if (Send $id $log "running") { $silentSince = $null } elseif (-not $silentSince) { $silentSince = Get-Date }
    $appGone = $silentSince -and ((Get-Date) - $silentSince).TotalSeconds -ge $AppSilentSeconds
    # The run that wanted Chrome ended or gave up on it: host-browser.ps1 closes Chrome when it sees this file.
    $ended = $script:Answer -and @("failed", "done") -contains $script:Answer.state
    if ($action -eq "browser" -and ($ended -or $appGone)) {
      New-Item -ItemType File -Force -Path $stopFile | Out-Null
    }
  }
  $state = if ($p.ExitCode -eq 0) { "done" } else { "failed" }
  # Whatever ended the script, its Chrome goes with it.
  if ($action -eq "browser") { CloseLeftChrome }
  # The app may be restarting: keep trying for two minutes.
  for ($i = 0; $i -lt 40 -and -not (Send $id $log $state); $i++) { Start-Sleep -Seconds 3 }
  Remove-Item -Force $log -ErrorAction SilentlyContinue
  if ($action -eq "browser") { Remove-Item -Force $planFile, $stopFile -ErrorAction SilentlyContinue }
}

function Run {
  $m = New-Object System.Threading.Mutex($false, $Mutex)
  try { $mine = $m.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $mine = $true }
  if (-not $mine) { return }  # Already running.
  # One this helper's last self left open, if it was stopped partway through a run.
  CloseLeftChrome
  $os = @{ os = "windows"; version = $HelperVersion; dir = $Repo } | ConvertTo-Json -Compress
  while ($true) {
    $answer = $null
    try { $answer = Call "check-in" $os "application/json" } catch { }
    if ($answer -and $answer.job) {
      # Whatever goes wrong in one job, the helper keeps running and says so.
      try { RunJob $answer.job.id $answer.job.action }
      catch {
        $log = Join-Path $State "job.log"
        try { Set-Content -Path $log -Value "The helper hit a problem: $($_.Exception.Message)" } catch { }
        Send $answer.job.id $log "failed" | Out-Null
      }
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
