# Installs or upgrades Pilot Binder as a Windows service. Run in an elevated PowerShell from the unpacked release folder.
#   .\deploy\windows\install.ps1 -Root D:\PilotBinder
# Upgrades: stops the service, swaps the app folder (keeping the previous one for rollback), starts it again.
param([string]$Root = 'D:\PilotBinder', [switch]$FirstInstall)
$ErrorActionPreference = 'Stop'
$release = (Resolve-Path "$PSScriptRoot\..\..").Path
$app = Join-Path $Root 'app'
foreach ($d in 'config', 'data', 'data\logs') { New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null }

# The zip's SHA-256 must match the .sha256 file published with the release (INSTALL.md shows how to check it first).
if (-not (Test-Path "$release\node\node.exe")) { throw 'This folder is not an unpacked release (node\node.exe missing).' }

$svc = Get-Service PilotBinder -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -eq 'Running') { Write-Host 'Stopping service'; Stop-Service PilotBinder; Start-Sleep 3 }
if (Test-Path $app) {
  $prev = "$app.previous"
  if (Test-Path $prev) { Remove-Item -Recurse -Force $prev }
  Rename-Item $app $prev
  Write-Host "Previous version kept at $prev (for rollback)."
}
Copy-Item -Recurse $release $app

# Only the service account and administrators may read config and data.
foreach ($d in 'config', 'data') {
  $p = Join-Path $Root $d
  icacls $p /inheritance:r /grant:r 'Administrators:(OI)(CI)F' 'SYSTEM:(OI)(CI)F' 'svc-pilotbinder:(OI)(CI)M' | Out-Null
}
# The program itself: the service account may run it but not change it, so a compromised service (or any other
# user on this server) cannot plant code that runs at the next start. Folders on a D: drive otherwise let every
# signed-in user create and change files.
icacls $app /inheritance:r /grant:r 'Administrators:(OI)(CI)F' 'SYSTEM:(OI)(CI)F' 'svc-pilotbinder:(OI)(CI)RX' | Out-Null

if ($FirstInstall) {
  & "$app\node\node.exe" "$app\server\dist\scripts\setup.js" --dir (Join-Path $Root 'config')
  Write-Host 'Fill in config\pilot-binder.env, then run this script again without -FirstInstall.'
  exit 0
}
Push-Location "$app\deploy\windows"
if (-not $svc) {
  .\pilot-binder.exe install
  # Run as the dedicated account. It needs "Log on as a service" (INSTALL.md step 2), nothing more.
  $cred = Get-Credential -UserName '.\svc-pilotbinder' -Message 'Password of the Pilot Binder service account'
  $s = Get-CimInstance Win32_Service -Filter "Name='PilotBinder'"
  $r = Invoke-CimMethod -InputObject $s -MethodName Change -Arguments @{ StartName = $cred.UserName; StartPassword = $cred.GetNetworkCredential().Password }
  if ($r.ReturnValue -ne 0) { throw "Could not set the service account (code $($r.ReturnValue))." }
}
Pop-Location
Start-Service PilotBinder
Start-Sleep 4
$health = & curl.exe -sk https://localhost:8443/healthz
if ($LASTEXITCODE -eq 0 -and $health -match '"ok":true') { Write-Host "Running: $health" } else { Write-Warning 'Health check failed: see data\logs.' }
