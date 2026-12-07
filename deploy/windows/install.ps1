# Scripted install or upgrade from an unpacked release zip, for IT who prefer it to the installer
# (PilotBinder-Setup-<version>.exe does exactly the same). In an elevated PowerShell, from the unpacked folder:
#   .\deploy\windows\install.cmd -Root D:\PilotBinder [-Port 8443]
# It prints the one-time setup code; then open https://<this server>:<port>/setup to finish in the browser.
# Without -Root: D:\PilotBinder when D: is a local disk, otherwise PilotBinder on the system drive (as the installer).
param([string]$Root = '', [int]$Port = 8443)
$ErrorActionPreference = 'Stop'
if (-not $Root) {
  $d = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='D:'" -ErrorAction SilentlyContinue
  $Root = if ($d -and $d.DriveType -eq 3) { 'D:\PilotBinder' } else { Join-Path $env:SystemDrive 'PilotBinder' }
}
$release = (Resolve-Path "$PSScriptRoot\..\..").Path
if (-not (Test-Path "$release\node\node.exe")) { throw 'This folder is not an unpacked release (node\node.exe missing).' }
# A zip downloaded from the internet marks every file it unpacks as "from the internet", and Windows then blocks the
# scripts inside. Clear that mark on the release's own files.
Get-ChildItem -Path $release -Recurse -File | Unblock-File -ErrorAction SilentlyContinue
$incoming = Join-Path $Root 'app.incoming'
New-Item -ItemType Directory -Force -Path $Root | Out-Null
if (Test-Path $incoming) { Remove-Item -Recurse -Force $incoming }
Write-Host "Copying the program to $incoming"
Copy-Item -Recurse $release $incoming
$result = Join-Path $env:TEMP "pilot-binder-install-$PID.txt"
& "$PSScriptRoot\setup-service.ps1" -Root $Root -Port $Port -ResultFile $result
$code = $LASTEXITCODE
$r = @{}; Get-Content $result | ForEach-Object { $k, $v = $_ -split '=', 2; $r[$k] = $v }
Remove-Item $result -ErrorAction SilentlyContinue
Write-Host "`n$($r.MESSAGE)"
if ($r.SETUP_CODE) { Write-Host "`nSetup code: $($r.SETUP_CODE)`nOpen https://<this server>:$($r.PORT)/setup (here: https://localhost:$($r.PORT)/setup#code=$($r.SETUP_CODE))" }
if ($code -eq 0) { Write-Host "`nTo remove it later (as administrator): $Root\app\deploy\windows\uninstall.cmd   (add -DeleteData to remove the settings, data and backups too)" }
exit $code
