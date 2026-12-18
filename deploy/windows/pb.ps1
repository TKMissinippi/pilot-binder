# Runs a PTR admin command with the service's configuration. Run in PowerShell as administrator.
#   .\pb.cmd backup | verify-backup [--all] | restore --list | restore --stamp <stamp> --yes | verify-audit
#   .\pb.cmd offsite [--list | --full | --pull <folder>]   (off-site backup copies, docs\DISASTER-RECOVERY.md)
#   .\pb.cmd export-binders [--to <folder>] | key-check --key-file <stored copy>
#   .\pb.cmd check-storage [--write-test] | find-sharepoint --site <url> | create-admin --email <e> --name <n>
#   .\pb.cmd import-master --file <xlsx> [--apply] | rekey --new-key-file <path>
#   .\pb.cmd setup-code      a new one-time code while the setup wizard is open
#   .\pb.cmd reconfigure     opens the setup wizard again to change settings (Start menu: PTR setup)
#   .\pb.cmd update [--now]  shows the newest published version and what changed; --now installs it (backup first,
#                            previous version put back by itself if the new one does not start). docs\INSTALL.md, Updates
#   .\pb.cmd update-key      stores the read-only GitHub key the updater needs when the repository is private
#   .\pb.cmd aerostudies-key   stores AeroStudies' API Access ID (typing hidden), encrypted, then restarts the service
#   .\pb.cmd update-source --github <owner/repo> | --folder <path> [--proxy <url>] [--require-signed]
#                            [--publisher <certificate thumbprint>] [--allow-unsigned-github]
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
if ($Command -eq 'update') {
  $now = $Rest -contains '--now'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Root\app\deploy\windows\update.ps1" -Root $Root $(if ($now) { '-Now' } else { '-CheckOnly' })
  exit $LASTEXITCODE
}
if ($Command -eq 'update-key') {
  # A GitHub fine-grained token with "Contents: read" on the one repository: it can download releases, nothing else.
  # Kept encrypted for this machine (only processes on this server can read it) in a folder for administrators only.
  $sec = Read-Host 'Paste the read-only GitHub key (input hidden; leave empty to remove the key)' -AsSecureString
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  $file = "$Root\updater\key.bin"
  New-Item -ItemType Directory -Force -Path "$Root\updater" | Out-Null
  if (-not $plain) { Remove-Item $file -Force -ErrorAction SilentlyContinue; Write-Host 'Key removed.'; exit 0 }
  Add-Type -AssemblyName System.Security
  [IO.File]::WriteAllBytes($file, [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($plain.Trim()), $null, 'LocalMachine'))
  & icacls $file /inheritance:r /grant:r 'Administrators:F' 'SYSTEM:F' | Out-Null
  Write-Host 'Key saved. Checking GitHub with it...'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Root\app\deploy\windows\update.ps1" -Root $Root -CheckOnly
  exit $LASTEXITCODE
}
if ($Command -eq 'aerostudies-key') {
  # AeroStudies' API Access ID (Ascent > Utilities > API Management). Kept encrypted in secrets.pbe with the master key.
  $sec = Read-Host 'Paste the AeroStudies API Access ID (input hidden; leave empty to remove it)' -AsSecureString
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  $env:PB_CONFIG_DIR = $config
  $plain | & $node "--env-file=$config\pilot-binder.env" "$Root\app\server\dist\scripts\aerostudies-key.js"
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  Restart-Service PilotBinder
  Write-Host 'PTR restarted. Open Admin tools > AeroStudies training and press Register.'
  exit 0
}
if ($Command -eq 'update-source') {
  $file = "$Root\updater\settings.json"
  $s = if (Test-Path $file) { Get-Content $file -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
  $h = @{}; foreach ($p in $s.PSObject.Properties) { $h[$p.Name] = $p.Value }
  for ($i = 0; $i -lt $Rest.Count; $i++) {
    switch ($Rest[$i]) {
      '--github' { $h.github = $Rest[++$i]; $h.Remove('folder') }
      '--folder' { $f = (Resolve-Path $Rest[++$i]).Path; $h.folder = $f }
      '--proxy' { $h.proxy = $Rest[++$i] }
      '--no-proxy' { $h.Remove('proxy') }
      '--require-signed' { $h.requireSigned = $true }
      '--allow-unsigned' { $h.requireSigned = $false }
      '--publisher' { $t = ($Rest[++$i] -replace '\s', '').ToUpper(); if ($t -notmatch '^[0-9A-F]{40}$') { throw "'$t' is not a certificate thumbprint (40 hexadecimal characters)." }; $h.publisher = @(@($h.publisher) + $t | Where-Object { $_ } | Select-Object -Unique) }
      '--no-publisher' { $h.Remove('publisher') }
      '--allow-unsigned-github' { $h.allowUnsignedGithub = $true }
      '--signed-github-only' { $h.Remove('allowUnsignedGithub') }
      default { throw "Unknown option '$($Rest[$i])'." }
    }
  }
  New-Item -ItemType Directory -Force -Path "$Root\updater" | Out-Null
  $h | ConvertTo-Json | Set-Content $file -Encoding UTF8
  Write-Host "Saved: $(Get-Content $file -Raw)"
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Root\app\deploy\windows\update.ps1" -Root $Root -CheckOnly
  exit $LASTEXITCODE
}
$allowed = 'backup', 'verify-backup', 'restore', 'verify-audit', 'check-storage', 'find-sharepoint', 'create-admin', 'import-master', 'rekey', 'setup', 'offsite', 'key-check', 'export-binders'
if ($allowed -notcontains $Command) { throw "Unknown command '$Command'. One of: $($allowed -join ', '), setup-code, reconfigure, update, update-key, update-source, aerostudies-key" }
if (-not (Test-Path "$Root\app\server\dist\scripts\$Command.js")) { throw "This version has no '$Command' command." }
$env:PB_CONFIG_DIR = $config
& $node "--env-file=$config\pilot-binder.env" "$Root\app\server\dist\scripts\$Command.js" @Rest
exit $LASTEXITCODE
