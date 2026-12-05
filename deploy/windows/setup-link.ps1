# Start menu > Pilot Binder > Pilot Binder setup. Opens the setup wizard in the browser with a fresh one-time code:
# while setup is still open it only makes a new code; on a working install it asks first, because the service then
# serves only the setup wizard until someone presses Finish again (settings are kept and shown, secrets are not).
param([switch]$Elevated)
$ErrorActionPreference = 'Stop'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Start-Process powershell.exe -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Elevated')
  exit
}
Add-Type -AssemblyName PresentationFramework
$app = (Resolve-Path "$PSScriptRoot\..\..").Path
$root = Split-Path $app -Parent
$config = Join-Path $root 'config'
$state = Get-Content "$config\setup.json" -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
$port = (Select-String -Path "$config\pilot-binder.env" -Pattern '^PB_PORT=(\d+)' | Select-Object -First 1).Matches[0].Groups[1].Value
if ($state -and $state.pending) {
  $out = & "$app\node\node.exe" "$app\server\dist\scripts\setup-init.js" --config $config --new-code
} else {
  $answer = [System.Windows.MessageBox]::Show("Pilot Binder is running. Open the setup again to change its settings?`n`nUntil you press Finish in the setup, people cannot use Pilot Binder (it shows the setup page instead).", 'Pilot Binder setup', 'YesNo', 'Question')
  if ($answer -ne 'Yes') { exit }
  $out = & "$app\node\node.exe" "$app\server\dist\scripts\setup-init.js" --config $config --reopen
  Restart-Service PilotBinder
  Start-Sleep 5
}
$code = ($out | Where-Object { $_ -match '^SETUP_CODE=' } | Select-Object -Last 1).Substring(11)
Start-Process "https://localhost:$port/setup#code=$code"
