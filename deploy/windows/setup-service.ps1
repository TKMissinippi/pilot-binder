# Installs or upgrades PTR Windows service. The installer (PilotBinder-Setup-<version>.exe) runs this
# after it has unpacked the new version into <Root>\app.incoming; install.ps1 does the same from an unpacked zip.
# Nothing is downloaded: the Node.js runtime, the service wrapper and every library come inside the package.
#
#   First install: checks the server, puts the program in <Root>\app, makes the configuration (master key,
#     temporary HTTPS certificate, settings) with a one-time setup code, creates the PilotBinder service running as
#     its own virtual account (NT SERVICE\PilotBinder: no password to manage, no rights beyond its folders), locks
#     the folders, opens the port in Windows Firewall for the domain and private networks, and starts it.
#   Upgrade: takes a backup first (and stops if the backup fails), stops the service, keeps the old program as
#     <Root>\app.previous, starts the new one (it updates the database itself) and checks it answers. If it does
#     not, it puts the previous version and the backup back and starts that again.
#
# Writes KEY=value lines to -ResultFile for the installer: STATUS, SETUP_CODE, MESSAGE, PORT, LOG.
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [int]$Port = 8443,
  [string]$ResultFile = '',
  [string]$CodeFile = ''          # silent installs: where to put the setup code (readable by administrators only)
)
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath($Root)
$app = Join-Path $Root 'app'
$incoming = Join-Path $Root 'app.incoming'
$previous = Join-Path $Root 'app.previous'
$config = Join-Path $Root 'config'
$data = Join-Path $Root 'data'
$backups = Join-Path $Root 'backups'
$logDir = Join-Path $data 'logs'
$setupLog = Join-Path $Root 'install.log'
$svcName = 'PilotBinder'
$result = [ordered]@{ STATUS = 'error'; MESSAGE = ''; PORT = $Port; LOG = $setupLog }

function Log([string]$m) { $line = "$(Get-Date -Format s)  $m"; Write-Host $line; Add-Content -Path $setupLog -Value $line -Encoding UTF8 }
function Save-Result {
  if ($ResultFile) { ($result.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join "`r`n" | Set-Content -Path $ResultFile -Encoding UTF8 }
}
function Fail([string]$m) { $result.STATUS = 'error'; $result.MESSAGE = $m; Log "ERROR: $m"; Save-Result; exit 1 }
# Windows PowerShell 5.1 turns a program's stderr lines into errors, and with 'Stop' the first warning a program
# prints would end this script. Programs' output is read with 'Continue', and their exit codes decide.
function Node([string]$appDir, [string[]]$nodeArgs) {
  $ErrorActionPreference = 'Continue'
  $out = & "$appDir\node\node.exe" @nodeArgs 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  foreach ($l in $out) { if ($l -notmatch 'SETUP_CODE=') { Log "  $l" } }
  return @{ Code = $code; Out = $out }
}
function Wait-Healthy([int]$seconds, [int]$port) {
  $ErrorActionPreference = 'Continue'
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    $h = & curl.exe -sk --max-time 5 "https://localhost:$port/healthz" 2>$null
    if ($LASTEXITCODE -eq 0 -and $h -match '"ok":true') { return $h }
    Start-Sleep 2
  }
  return $null
}
function Stop-PB {
  $s = Get-Service $svcName -ErrorAction SilentlyContinue
  if ($s -and $s.Status -ne 'Stopped') {
    Log 'Stopping the service.'
    # A service that is crashing may be starting or stopping by itself: ask, then wait for it to be stopped.
    try { Stop-Service $svcName -Force -ErrorAction Stop } catch { Log "  ($($_.Exception.Message))" }
    $until = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $until) { $s.Refresh(); if ($s.Status -eq 'Stopped') { break }; Start-Sleep 1 }
    if ($s.Status -ne 'Stopped') { Fail 'The PilotBinder service did not stop within a minute.' }
    Start-Sleep 2 # let node release its files
  }
}
# Moving or deleting a program folder fails while anything still has a file in it open: node.exe for a few seconds
# after the service stops, the service wrapper, or a virus scanner reading the new files. Try again for a minute.
function Retry([string]$what, [scriptblock]$action) {
  $until = (Get-Date).AddSeconds(60)
  while ($true) {
    try { & $action; return } catch {
      if ((Get-Date) -gt $until) { throw "$what failed: $($_.Exception.Message)" }
      Start-Sleep 2
    }
  }
}
function Write-ServiceXml([string]$appDir) {
  # The service definition, with this install's real paths (WinSW reads it at every start).
  $x = @"
<!-- Written by setup-service.ps1. To change settings, use the setup wizard (Start menu: PTR setup). -->
<service>
  <id>$svcName</id>
  <name>Pilot Binder</name>
  <description>Pilot records, training and expiry tracking (PTR)</description>
  <executable>$appDir\node\node.exe</executable>
  <arguments>"$appDir\server\dist\index.js"</arguments>
  <workingdirectory>$appDir\server</workingdirectory>
  <env name="PB_CONFIG_DIR" value="$config" />
  <env name="NODE_ENV" value="production" />
  <startmode>Automatic</startmode>
  <delayedAutoStart>true</delayedAutoStart>
  <onfailure action="restart" delay="10 sec" />
  <onfailure action="restart" delay="60 sec" />
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>20 sec</stoptimeout>
  <logpath>$logDir</logpath>
  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>30</keepFiles></log>
</service>
"@
  Set-Content -Path "$appDir\deploy\windows\pilot-binder.xml" -Value $x -Encoding UTF8
}
function Lock-Folders([string]$account) {
  foreach ($d in $config, $data, $backups) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
    & icacls $d /inheritance:r /grant:r 'Administrators:(OI)(CI)F' 'SYSTEM:(OI)(CI)F' "${account}:(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "Could not set permissions on $d." }
  }
  # The program: the service may run it but not change it, so a compromised service cannot plant code.
  & icacls $app /inheritance:r /grant:r 'Administrators:(OI)(CI)F' 'SYSTEM:(OI)(CI)F' "${account}:(OI)(CI)RX" 'Users:(OI)(CI)RX' | Out-Null
  # The root itself: readable to find the folders, nothing more.
  & icacls $Root /inheritance:r /grant:r 'Administrators:(OI)(CI)F' 'SYSTEM:(OI)(CI)F' "${account}:RX" 'Users:RX' | Out-Null
  # The uninstaller, readable by everyone: Settings > Installed apps starts it without admin rights and it asks
  # for them itself, so it must be able to open its own .exe and .dat first. install.log stays for admins only.
  foreach ($f in Get-ChildItem -Path $Root -File -Filter 'unins*' -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.exe', '.dat', '.msg' }) {
    & icacls $f.FullName /grant:r 'Users:RX' | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "Could not set permissions on $($f.FullName)." }
  }
}

function Install-Updater {
  # The updater (update.ps1): a scheduled task running as SYSTEM every 5 minutes, which installs a new version when
  # an admin asks for it in the app (Admin tools > Updates). It runs a copy kept in <Root>\updater, a folder only
  # administrators and SYSTEM can open (it also holds the read-only GitHub key, if any). A problem here never fails
  # the install: updates can always be installed by running the installer.
  try {
    $u = Join-Path $Root 'updater'
    New-Item -ItemType Directory -Force -Path $u, (Join-Path $data 'update') | Out-Null
    & icacls $u /inheritance:r /grant:r 'Administrators:(OI)(CI)F' 'SYSTEM:(OI)(CI)F' | Out-Null
    Copy-Item -Force "$app\deploy\windows\update.ps1" (Join-Path $u 'update.ps1')
    $task = 'Pilot Binder updater'
    $arg = "-NoProfile -ExecutionPolicy Bypass -File `"$u\update.ps1`" -Root `"$Root`" -Scheduled"
    $have = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    # Left as it is when it already exists: this may be running inside it (an update asked for in the app).
    if ($have -and $have.Actions[0].Arguments -eq $arg) { Log 'Updater task in place.'; return }
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument $arg
    $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $boot = New-ScheduledTaskTrigger -AtStartup
    $set = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $who = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $task -Action $action -Trigger $every, $boot -Settings $set -Principal $who -Description 'Installs new versions of PTR when an admin asks for it in the app (Admin tools > Updates). A backup is taken first.' -Force | Out-Null
    Log "Updater task registered ($task, every 5 minutes, as SYSTEM)."
  } catch { Log "WARNING: the updater could not be set up ($($_.Exception.Message)). New versions can still be installed by running the installer." }
}

New-Item -ItemType Directory -Force -Path $Root | Out-Null
Log "---- PTR setup-service.ps1, root $Root, port $Port"
try {
  # ---- 1. Checks before touching anything ----
  if (-not [Environment]::Is64BitOperatingSystem) { Fail 'PTR needs 64-bit Windows.' }
  $os = Get-CimInstance Win32_OperatingSystem
  if ([version]$os.Version -lt [version]'10.0.17763') { Fail "PTR needs Windows Server 2019 or later (this is $($os.Caption) $($os.Version))." }
  if (-not (Test-Path "$incoming\node\node.exe")) { Fail "The new version is not in $incoming (node\node.exe missing)." }
  $drive = Get-PSDrive -Name ([IO.Path]::GetPathRoot($Root).Substring(0, 1))
  if ($drive.Free -lt 2GB) { Fail "Only $([math]::Round($drive.Free / 1GB, 1)) GB free on $($drive.Name):. PTR needs at least 2 GB, more for documents and backups." }
  $newVersion = (Get-Content "$incoming\package.json" -Raw | ConvertFrom-Json).version
  $svc = Get-Service $svcName -ErrorAction SilentlyContinue
  $upgrade = Test-Path "$app\server\dist\index.js"
  if ($upgrade) {
    $oldVersion = (Get-Content "$app\package.json" -Raw | ConvertFrom-Json).version
    Log "Upgrading $oldVersion to $newVersion."
    $envFile = Join-Path $config 'pilot-binder.env'
    if (Test-Path $envFile) {
      $p = Select-String -Path $envFile -Pattern '^PB_PORT=(\d+)' | Select-Object -First 1
      if ($p) { $Port = [int]$p.Matches[0].Groups[1].Value; $result.PORT = $Port }
    }
  } else {
    Log "Installing $newVersion."
    $busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($busy) { Fail "Port $Port is already used by another program (process $($busy[0].OwningProcess)). Run the installer again and choose another port." }
  }

  # ---- 2. Upgrade: a backup first ----
  $stamp = $null
  $setupPending = (Test-Path "$config\setup.json") -and ((Get-Content "$config\setup.json" -Raw | ConvertFrom-Json).pending)
  if ($upgrade -and (Test-Path "$config\pilot-binder.env") -and -not $setupPending) {
    Log 'Taking a backup before the upgrade.'
    $env:PB_CONFIG_DIR = $config
    $b = Node $app @("--env-file=$config\pilot-binder.env", "$app\server\dist\scripts\backup.js")
    if ($b.Code -ne 0) { Fail "The backup before the upgrade failed, so nothing was changed. See $setupLog." }
    $m = ($b.Out -join "`n") | Select-String -Pattern 'Backup (\d{8}-\d{6})'
    if ($m) { $stamp = $m.Matches[0].Groups[1].Value; Log "Backup $stamp taken and checked." }
  }

  # ---- 3. Swap the program folders ----
  Stop-PB
  if (Test-Path $previous) { Retry "Removing $previous" { Remove-Item -Recurse -Force $previous -ErrorAction Stop } }
  if (Test-Path $app) { Retry "Moving $app to $previous" { Rename-Item $app $previous -ErrorAction Stop } }
  Retry "Moving $incoming to $app" { Rename-Item $incoming $app -ErrorAction Stop }
  if (-not (Test-Path "$app\deploy\windows\pilot-binder.exe")) { Fail 'The service wrapper (pilot-binder.exe) is missing from the package.' }

  # ---- 4. Configuration (first install: key, certificate, settings, setup code; upgrade: kept as it is) ----
  $fqdn = try { [Net.Dns]::GetHostEntry($env:COMPUTERNAME).HostName.ToLower() } catch { $env:COMPUTERNAME.ToLower() }
  $env:PB_CONFIG_DIR = $null
  $init = Node $app @("$app\server\dist\scripts\setup-init.js", '--config', $config, '--data', $data, '--backups', $backups, '--port', "$Port", '--fqdn', $fqdn)
  if ($init.Code -ne 0) { Fail "Could not prepare the configuration. See $setupLog." }
  $code = ($init.Out | Where-Object { $_ -match '^SETUP_CODE=' } | Select-Object -Last 1)
  if ($code) { $result.SETUP_CODE = $code.Substring(11) }

  # ---- 5. The service ----
  Write-ServiceXml $app
  if (-not $svc) {
    Log 'Creating the PilotBinder service.'
    $ErrorActionPreference = 'Continue'
    & "$app\deploy\windows\pilot-binder.exe" install 2>&1 | ForEach-Object { Log "  $_" }
    $installed = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($installed -ne 0) { Fail 'Could not create the Windows service.' }
    # Its own virtual account: Windows manages it, there is no password, and it has no rights beyond what the
    # folders below give it. On the network it acts as this computer (DOMAIN\SERVER$).
    & sc.exe config $svcName obj= "NT SERVICE\$svcName" | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail 'Could not set the service account.' }
  }
  $account = (Get-CimInstance Win32_Service -Filter "Name='$svcName'").StartName
  if ($account -eq 'LocalSystem') { Fail 'The PilotBinder service runs as LocalSystem; it must run as its own account. Remove the service and install again.' }
  if ($account -like '.\*') { $account = "$env:COMPUTERNAME\$($account.Substring(2))" }
  Log "Service account: $account"
  Lock-Folders $account

  if (-not (Get-NetFirewallRule -Name 'PilotBinder-HTTPS' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'PilotBinder-HTTPS' -DisplayName "Pilot Binder (HTTPS $Port)" -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Domain, Private | Out-Null
    Log "Opened TCP $Port in Windows Firewall for domain and private networks."
  } else { Set-NetFirewallRule -Name 'PilotBinder-HTTPS' -LocalPort $Port -NewDisplayName "Pilot Binder (HTTPS $Port)" | Out-Null }

  # ---- 6. Start and check ----
  Log 'Starting the service.'
  # Whether it really started is decided by it answering below (a failed start goes to the rollback).
  try { Start-Service $svcName -ErrorAction Stop } catch { Log "  ($($_.Exception.Message))" }
  $h = Wait-Healthy 120 $Port
  if (-not $h) {
    if ($upgrade -and (Test-Path $previous)) {
      Log 'The new version did not start. Putting the previous version back.'
      # Windows restarts a crashed service after 10 seconds; disabled, it cannot, so the folders can be swapped.
      Set-Service $svcName -StartupType Disabled
      Stop-PB
      Start-Sleep 3
      $failed = Join-Path $Root 'app.failed'
      if (Test-Path $failed) { Retry "Removing $failed" { Remove-Item -Recurse -Force $failed -ErrorAction Stop } }
      Retry "Moving $app to $failed" { Rename-Item $app $failed -ErrorAction Stop }
      Retry "Moving $previous to $app" { Rename-Item $previous $app -ErrorAction Stop }
      Write-ServiceXml $app
      if ($stamp) {
        Log "Restoring backup $stamp (taken just before the upgrade, with the service stopped since)."
        $env:PB_CONFIG_DIR = $config
        $r = Node $app @("--env-file=$config\pilot-binder.env", "$app\server\dist\scripts\restore.js", '--stamp', $stamp, '--yes')
        if ($r.Code -ne 0) { Log 'WARNING: the restore did not finish. See OPERATIONS.md, Restore.' }
      }
      Lock-Folders $account
      & sc.exe config $svcName start= delayed-auto | Out-Null
      try { Start-Service $svcName -ErrorAction Stop } catch { Log "  ($($_.Exception.Message))" }
      $h2 = Wait-Healthy 120 $Port
      $result.STATUS = 'rolledback'
      $result.MESSAGE = "Version $newVersion did not start, so $oldVersion was put back$(if ($h2) { ' and is running' } else { ', but it is not answering either' }). The failed version is in $failed; its log is in $logDir."
      Log $result.MESSAGE
      Save-Result
      exit 2
    }
    Fail "The service did not answer on https://localhost:$Port within 2 minutes. Look at the newest log in $logDir."
  }
  Log "Running: $h"
  # The master key's file, locked to this server by Windows (server/src/security/keyLock.ts), once a stored copy was
  # confirmed. After the new version answered, never before: the previous version, put back, could not read a locked
  # file. A problem here does not undo the install: the key works as it is, and Server health asks for it.
  if ($upgrade -and -not $setupPending -and (Test-Path "$config\pilot-binder.env")) {
    $env:PB_CONFIG_DIR = $config
    $k = Node $app @("--env-file=$config\pilot-binder.env", "$app\server\dist\scripts\protect-key.js", '--if-copied')
    if ($k.Code -ne 0) { Log 'WARNING: the master key file could not be locked to this server. Server health says how.' }
  }
  Install-Updater
  $result.STATUS = $(if ($upgrade) { 'upgraded' } else { 'installed' })
  $result.MESSAGE = $(if ($upgrade) { "Upgraded to $newVersion. The previous version is kept in $previous$(if ($stamp) { " and backup $stamp was taken first" })." } else { "PTR $newVersion is installed and waiting to be set up." })
  if ($CodeFile -and $result.SETUP_CODE) {
    Set-Content -Path $CodeFile -Value $result.SETUP_CODE -Encoding ASCII
    & icacls $CodeFile /inheritance:r /grant:r 'Administrators:F' 'SYSTEM:F' | Out-Null
  }
  Save-Result
  exit 0
} catch {
  Fail "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
}
