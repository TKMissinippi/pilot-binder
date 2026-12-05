# Runs a Pilot Binder admin command with the service's configuration.
#   .\pb.ps1 backup | verify-backup [--all] | restore --list | restore --stamp <stamp> --yes | verify-audit
#   .\pb.ps1 offsite [--list | --full | --pull <folder>]   (off-site backup copies, docs\DISASTER-RECOVERY.md)
#   .\pb.ps1 export-binders [--to <folder>] | key-check --key-file <stored copy>
#   .\pb.ps1 check-storage [--write-test] | find-sharepoint --site <url> | create-admin --email <e> --name <n>
#   .\pb.ps1 import-master --file <xlsx> [--apply] | rekey --new-key-file <path>
param([Parameter(Mandatory = $true, Position = 0)][string]$Command, [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
$Root = if ($env:PB_ROOT) { $env:PB_ROOT } else { 'D:\PilotBinder' }
$allowed = 'backup', 'verify-backup', 'restore', 'offsite', 'export-binders', 'key-check', 'verify-audit', 'check-storage', 'find-sharepoint', 'create-admin', 'import-master', 'rekey', 'setup'
if ($allowed -notcontains $Command) { throw "Unknown command '$Command'. One of: $($allowed -join ', ')" }
& "$Root\app\node\node.exe" "--env-file=$Root\config\pilot-binder.env" "$Root\app\server\dist\scripts\$Command.js" @Rest
exit $LASTEXITCODE
