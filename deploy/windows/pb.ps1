# Runs a Pilot Binder admin command with the service's configuration. Run in PowerShell as administrator.
#   .\pb.ps1 backup | verify-backup [--all] | restore --list | restore --stamp <stamp> --yes | verify-audit
#   .\pb.ps1 offsite [--list | --full | --pull <folder>]   (off-site backup copies, docs\DISASTER-RECOVERY.md)
#   .\pb.ps1 export-binders [--to <folder>] | key-check --key-file <stored copy>
#   .\pb.ps1 check-storage [--write-test] | find-sharepoint --site <url> | create-admin --email <e> --name <n>
#   .\pb.ps1 import-master --file <xlsx> [--apply] | rekey --new-key-file <path>
#   .\pb.ps1 setup-code      a new one-time code while the setup wizard is open
#   .\pb.ps1 reconfigure     opens the setup wizard again to change settings (Start menu: Pilot Binder setup)
param([Parameter(Mandatory = $true, Position = 0)][string]$Command, [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
# The install root: PB_ROOT, or the folder this script sits in (<root>\app\deploy\windows), or the old default.
$Root = if ($env:PB_ROOT) { $env:PB_ROOT } elseif (Test-Path "$PSScriptRoot\..\..\..\config") { (Resolve-Path "$PSScriptRoot\..\..\..").Path } else { 'D:\PilotBinder' }
$node = "$Root\app\node\node.exe"
$config = "$Root\config"
if ($Command -eq 'setup-code' -or $Command -eq 'reconfigure') {
  $flag = if ($Command -eq 'setup-code') { '--new-code' } else { '--reopen' }
  $out = & $node "$Root\app\server\dist\scripts\setup-init.js" --config $config $flag
  if ($LASTEXITCODE -ne 0) { $out; exit $LASTEXITCODE }
  if ($Command -eq 'reconfigure') { Restart-Service PilotBinder }
  $code = ($out | Where-Object { $_ -match '^SETUP_CODE=' } | Select-Object -Last 1).Substring(11)
  $port = (Select-String -Path "$config\pilot-binder.env" -Pattern '^PB_PORT=(\d+)' | Select-Object -First 1).Matches[0].Groups[1].Value
  Write-Host "Setup code: $code`nOpen https://<this server>:$port/setup and type it, or open https://localhost:$port/setup#code=$code here."
  exit 0
}
$allowed = 'backup', 'verify-backup', 'restore', 'verify-audit', 'check-storage', 'find-sharepoint', 'create-admin', 'import-master', 'rekey', 'setup', 'offsite', 'key-check', 'export-binders'
if ($allowed -notcontains $Command) { throw "Unknown command '$Command'. One of: $($allowed -join ', '), setup-code, reconfigure" }
if (-not (Test-Path "$Root\app\server\dist\scripts\$Command.js")) { throw "This version has no '$Command' command." }
$env:PB_CONFIG_DIR = $config
& $node "--env-file=$config\pilot-binder.env" "$Root\app\server\dist\scripts\$Command.js" @Rest
exit $LASTEXITCODE
