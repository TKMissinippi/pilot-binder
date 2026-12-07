# Removes the Pilot Binder service and program. Run by the uninstaller (Settings > Apps > Pilot Binder > Uninstall).
# The configuration (with the master key), the data and the backups are KEPT unless -DeleteData is given: they are
# the company's records, and a reinstall in the same folder picks them up again.
param([Parameter(Mandatory = $true)][string]$Root, [switch]$DeleteData)
$ErrorActionPreference = 'Continue'
$Root = [IO.Path]::GetFullPath($Root)
$log = Join-Path $Root 'install.log'
function Log([string]$m) { $line = "$(Get-Date -Format s)  uninstall: $m"; Write-Host $line; Add-Content -Path $log -Value $line -ErrorAction SilentlyContinue }
function Svc { Get-CimInstance Win32_Service -Filter "Name='PilotBinder'" -ErrorAction SilentlyContinue }
Log "---- removing Pilot Binder from $Root$(if ($DeleteData) { ', with its data' })"
$s = Svc
if ($s) {
  Log "Service state: $($s.State) (process $($s.ProcessId))."
  # Keep Windows from starting it again while it is being removed.
  & sc.exe config PilotBinder start= disabled | Out-Null
  if ($s.State -ne 'Stopped') { & sc.exe stop PilotBinder | Out-Null }
  $until = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $until -and (Svc).State -ne 'Stopped') { Start-Sleep 1 }
  $s = Svc
  if ($s.State -ne 'Stopped') {
    # Still not stopped (a stuck stop): end the wrapper and Node.js by force.
    Log "Not stopped after 45 seconds ($($s.State)); ending process $($s.ProcessId) and its children."
    if ($s.ProcessId) { & taskkill.exe /PID $s.ProcessId /T /F 2>&1 | ForEach-Object { Log "  $_" } }
    Start-Sleep 3
  }
  Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like (Join-Path $Root 'app*') } | ForEach-Object { Log "Ending leftover node.exe $($_.Id)."; Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
  $wrapper = Join-Path $Root 'app\deploy\windows\pilot-binder.exe'
  if (Test-Path $wrapper) { & $wrapper uninstall 2>&1 | ForEach-Object { Log "  $_" } }
  if (Svc) { & sc.exe delete PilotBinder 2>&1 | ForEach-Object { Log "  $_" } }
  # Windows removes a deleted service once nothing holds it open: wait for that, so the program folder can go.
  $until = (Get-Date).AddSeconds(60)
  while ((Svc) -and (Get-Date) -lt $until) { Start-Sleep 1 }
  if (Svc) { Log "WARNING: the service is still listed ($((Svc).State)); Windows removes it at the next restart." } else { Log 'Service removed.' }
  Start-Sleep 2
}
Remove-NetFirewallRule -Name 'PilotBinder-HTTPS' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'Pilot Binder updater' -Confirm:$false -ErrorAction SilentlyContinue
Remove-Item -Force (Join-Path $Root 'updater\update.ps1') -ErrorAction SilentlyContinue
foreach ($d in 'app', 'app.previous', 'app.failed', 'app.incoming') {
  $p = Join-Path $Root $d
  # node.exe may hold files for a few seconds after the service stops: try again for up to a minute.
  $until = (Get-Date).AddSeconds(60)
  while ((Test-Path $p) -and (Get-Date) -lt $until) { Remove-Item -Recurse -Force $p -ErrorAction SilentlyContinue; if (Test-Path $p) { Start-Sleep 2 } }
}
if ($DeleteData) {
  foreach ($d in 'config', 'data', 'backups', 'updater') { $p = Join-Path $Root $d; if (Test-Path $p) { Remove-Item -Recurse -Force $p } }
  Remove-Item -Force (Join-Path $Root 'install.log') -ErrorAction SilentlyContinue
  if (-not (Get-ChildItem $Root -Force -ErrorAction SilentlyContinue)) { Remove-Item -Force $Root -ErrorAction SilentlyContinue }
  Write-Host 'Pilot Binder, its settings, data and local backups were removed.'
} else {
  Write-Host "Pilot Binder was removed. Settings, master key, data and backups are kept in $Root (config, data, backups)."
}
