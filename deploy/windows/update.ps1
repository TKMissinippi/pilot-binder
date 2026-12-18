# The Pilot Binder updater: installs new versions without anyone signing in to the server.
#
# setup-service.ps1 copies this script to <Root>\updater (administrators and SYSTEM only) and registers the
# scheduled task "Pilot Binder updater", which runs it as SYSTEM every 5 minutes. Each run:
#   1. every 6 hours, or when an admin pressed Check now in the app, asks the release source for the newest
#      published version and writes what it found to <Root>\data\update\available.json for the app to show;
#   2. if an admin pressed Install (the app wrote data\update\request.json), and it is time (now, or tonight
#      between 2 and 3 AM), downloads that version's installer, checks its SHA-256 (and its signature if
#      required) and runs it silently. The installer takes a backup, swaps the program and, if the new version
#      does not start, puts the previous version and the backup back by itself (setup-service.ps1);
#   3. writes what happened to data\update\status.json (the app shows it and puts it in the audit log).
#
# The app runs as a service account that cannot change the program; it can only write request.json. So nothing in
# it is trusted beyond "this version, now or tonight": the version is looked up again at the source, must be a
# published release newer than the one installed, and must match its published SHA-256.
#
# Release sources (<Root>\updater\settings.json, set with pb.cmd update-source):
#   GitHub (default): the repository's Releases page. For a private repository, a read-only key (a GitHub
#     fine-grained token with "Contents: read" on that one repository) is kept encrypted for this machine in
#     <Root>\updater\key.bin (pb.cmd update-key). Test versions (pre-releases) are never offered.
#   A folder: IT copies PilotBinder-Setup-<version>.exe and its .sha256 there (for a server with no internet, or so
#     that IT reviews each release by hand before it can be installed).
#
# Installing straight from GitHub (IT security review, Dec 2026): the SHA-256 comes from the same release as the
# installer, so on its own it only proves the download was not damaged, not who made it. A release found on GitHub
# is therefore only installed if it is signed by the code-signing certificate IT pinned on this server
# (pb.cmd update-source --publisher <thumbprint>), whose key is not kept in GitHub. Without a pinned publisher,
# the app shows new versions but cannot install them: IT installs them by hand, or copies each reviewed installer
# into the release folder. pb.cmd update-source --allow-unsigned-github turns this off, on IT's own decision.
#
# By hand (PowerShell as administrator):  .\pb.cmd update            check and install the newest version now
#                                         .\pb.cmd update --check    only check, and say what is available
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [switch]$Scheduled,      # run by the scheduled task: act on the app's requests
  [switch]$CheckOnly,      # by hand: check and print, install nothing
  [switch]$Now             # by hand: install the newest version now
)
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath($Root)
$updater = Join-Path $Root 'updater'
$shared = Join-Path $Root 'data\update'
$log = Join-Path $Root 'install.log'
$settingsFile = Join-Path $updater 'settings.json'
$keyFile = Join-Path $updater 'key.bin'
New-Item -ItemType Directory -Force -Path $updater, $shared | Out-Null

function Log([string]$m) { $line = "$(Get-Date -Format s)  updater: $m"; if (-not $Scheduled) { Write-Host $m }; Add-Content -Path $log -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue }
function NowIso { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
function Save-Json([string]$name, $obj) {
  $tmp = Join-Path $shared "$name.tmp"
  $obj | ConvertTo-Json -Depth 5 | Set-Content -Path $tmp -Encoding UTF8
  Move-Item -Force $tmp (Join-Path $shared $name)
}
function Read-Json([string]$file) { if (Test-Path $file) { try { return Get-Content $file -Raw | ConvertFrom-Json } catch { return $null } }; return $null }
function Installed { (Get-Content (Join-Path $Root 'app\package.json') -Raw | ConvertFrom-Json).version }

# Newer, the way releases are named: 1.4.1 > 1.4.0; 1.4.0 > 1.4.0-test; 1.4.0-ci.3 > 1.4.0-ci.2.
function Is-Newer([string]$a, [string]$b) {
  if ($a -eq $b) { return $false }
  $ca = [version]($a.Split('-')[0]); $cb = [version]($b.Split('-')[0])
  if ($ca -ne $cb) { return $ca -gt $cb }
  $pa = $a.Contains('-'); $pb = $b.Contains('-')
  if ($pa -ne $pb) { return $pb }
  return [string]::CompareOrdinal($a, $b) -gt 0
}
$VersionRe = '^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$'

function Settings {
  $s = Read-Json $settingsFile
  if (-not $s) { $s = [pscustomobject]@{ github = 'tkmissinippi/pilot-binder' } }
  return $s
}
function Key {
  if (-not (Test-Path $keyFile)) { return $null }
  Add-Type -AssemblyName System.Security
  $b = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($keyFile), $null, 'LocalMachine')
  return [Text.Encoding]::UTF8.GetString($b)
}

# curl.exe (part of Windows Server 2019 and later) does the downloads: it drops the key when GitHub redirects the
# download to its file storage, and the key goes in a header file only administrators can read, never on the
# command line. A proxy, if the network needs one, is in settings.json ("proxy").
function Curl([string]$url, [string]$outFile, [string]$accept) {
  $s = Settings
  $hdr = Join-Path $updater "headers-$PID.txt"
  $lines = @("Accept: $accept", 'User-Agent: PilotBinder-Updater', 'X-GitHub-Api-Version: 2022-11-28')
  $k = Key
  if ($k) { $lines += "Authorization: Bearer $k" }
  Set-Content -Path $hdr -Value $lines -Encoding ASCII
  try {
    $cargs = @('-sSfL', '--max-time', '1800', '--retry', '3', '-H', "@$hdr", '-o', $outFile)
    if ($s.proxy) { $cargs += @('--proxy', $s.proxy) }
    $ErrorActionPreference = 'Continue'
    $err = & curl.exe @cargs $url 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) {
      $why = if ($err -match '\b(401|403)\b') { 'GitHub refused the key (missing, expired or without read access): ask IT to run pb.cmd update-key.' }
        elseif ($err -match '\b404\b') { if ($k) { 'Not found on GitHub. Check the repository name (pb.cmd update-source).' } else { 'Not found on GitHub. If the repository is private, IT adds a read-only key with pb.cmd update-key.' } }
        else { "Could not reach GitHub ($($err.Trim())). The server needs HTTPS to api.github.com and objects.githubusercontent.com." }
      throw $why
    }
  } finally { Remove-Item $hdr -Force -ErrorAction SilentlyContinue }
}

# The newest published version at the source: @{ version; publishedAt; notes; get = { param($dir) -> exe path } }
function Latest {
  $s = Settings
  if ($s.folder) {
    $files = Get-ChildItem -Path $s.folder -Filter 'PilotBinder-Setup-*.exe' -ErrorAction Stop |
      Where-Object { $_.Name -match '^PilotBinder-Setup-(.+)\.exe$' -and $Matches[1] -match $VersionRe } |
      ForEach-Object { [pscustomobject]@{ file = $_; version = ($_.Name -replace '^PilotBinder-Setup-(.+)\.exe$', '$1') } }
    $best = $null
    foreach ($f in $files) { if (-not $best -or (Is-Newer $f.version $best.version)) { $best = $f } }
    if (-not $best) { return $null }
    $notesFile = Join-Path $s.folder "PilotBinder-$($best.version)-notes.md"
    return [pscustomobject]@{
      version = $best.version; publishedAt = $best.file.LastWriteTimeUtc.ToString('yyyy-MM-ddTHH:mm:ssZ'); source = 'the release folder'
      notes = $(if (Test-Path $notesFile) { (Get-Content $notesFile -Raw).Trim() } else { $null })
      exe = $best.file.FullName; sha = "$($best.file.FullName).sha256"; remote = $false
    }
  }
  $repo = $s.github
  if ($repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw "The repository name '$repo' is not valid." }
  $tmp = Join-Path $updater 'latest.json'
  # /releases/latest is the newest published release that is not a test version (pre-release) or a draft.
  Curl "https://api.github.com/repos/$repo/releases/latest" $tmp 'application/vnd.github+json'
  $r = Get-Content $tmp -Raw | ConvertFrom-Json
  Remove-Item $tmp -Force
  $v = ([string]$r.tag_name).TrimStart('v')
  if ($v -notmatch $VersionRe) { throw "The newest release on GitHub is named '$($r.tag_name)', which is not a version." }
  $exe = $r.assets | Where-Object { $_.name -eq "PilotBinder-Setup-$v.exe" } | Select-Object -First 1
  $sha = $r.assets | Where-Object { $_.name -eq "PilotBinder-Setup-$v.exe.sha256" } | Select-Object -First 1
  if (-not $exe -or -not $sha) { throw "Release $v on GitHub has no installer yet (it may still be being published)." }
  $notes = [string]$r.body
  $notes = ($notes -split "`n---`n")[0].Trim()   # the CHANGELOG part, not the install instructions under it
  if ($notes.Length -gt 6000) { $notes = $notes.Substring(0, 6000) + ' …' }
  return [pscustomobject]@{ version = $v; publishedAt = $r.published_at; notes = $notes; source = 'GitHub'; exe = $exe.url; sha = $sha.url; remote = $true }
}

# Why a version found at the source may not be installed from the app, or $null when it may.
function Install-Blocked {
  $s = Settings
  if ($s.folder -or $s.allowUnsignedGithub) { return $null }
  if (-not $s.publisher) { return 'Installing from the app is off on this server until IT pins the code-signing certificate releases are signed with (pb.cmd update-source --publisher). Until then IT installs new versions by hand, or copies each one it has reviewed into the release folder.' }
  return $null
}

# The certificate thumbprints IT pinned, upper case without spaces.
function Publishers { @((Settings).publisher) | Where-Object { $_ } | ForEach-Object { ([string]$_ -replace '\s', '').ToUpper() } }

function Check {
  $installed = Installed
  $out = [ordered]@{ checkedAt = NowIso; installed = $installed; source = $(if ((Settings).folder) { 'the release folder' } else { 'GitHub' }); latest = $null }
  $blocked = Install-Blocked
  if ($blocked) { $out.installBlocked = $blocked }
  try {
    $l = Latest
    if ($l) { $out.latest = [ordered]@{ version = $l.version; publishedAt = $l.publishedAt; notes = $l.notes } }
  } catch {
    $out.error = $_.Exception.Message
    # Keep showing what was found last time, with the error.
    $prev = Read-Json (Join-Path $shared 'available.json')
    if ($prev -and $prev.latest) { $out.latest = $prev.latest }
  }
  Save-Json 'available.json' $out
  return [pscustomobject]$out
}

function Status([string]$state, [hashtable]$extra = @{}) {
  $s = [ordered]@{ state = $state; at = NowIso }
  foreach ($k in $extra.Keys) { if ($null -ne $extra[$k]) { $s[$k] = $extra[$k] } }
  Save-Json 'status.json' $s
}

function Install([string]$version, [string]$by) {
  $installed = Installed
  $base = @{ version = $version; from = $installed; requestedBy = $by }
  $fail = { param($m) Log "ERROR: $m"; Status 'failed' ($base + @{ message = $m; finishedAt = (NowIso) }); return 1 }
  if ($version -notmatch $VersionRe) { return (& $fail "'$version' is not a version.") }
  $blocked = Install-Blocked
  if ($blocked) { return (& $fail $blocked) }
  if (-not (Is-Newer $version $installed)) { return (& $fail "Version $installed is installed, which is not older than $version.") }
  Status 'downloading' $base
  try { $l = Latest } catch { return (& $fail $_.Exception.Message) }
  if (-not $l -or $l.version -ne $version) { return (& $fail "Version $version is no longer the newest published version$(if ($l) { " ($($l.version) is)" }). Check again in the app.") }

  $dl = Join-Path $updater 'download'
  if (Test-Path $dl) { Remove-Item -Recurse -Force $dl }
  New-Item -ItemType Directory -Force -Path $dl | Out-Null
  $exe = Join-Path $dl "PilotBinder-Setup-$version.exe"
  try {
    Log "Downloading $version from $($l.source)."
    if ($l.remote) { Curl $l.exe $exe 'application/octet-stream'; Curl $l.sha "$exe.sha256" 'application/octet-stream' }
    else { Copy-Item $l.exe $exe; Copy-Item $l.sha "$exe.sha256" }
  } catch { return (& $fail $_.Exception.Message) }
  $want = ((Get-Content "$exe.sha256" -Raw).Trim() -split '\s+')[0].ToLower()
  $got = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
  if ($want -ne $got) { return (& $fail "The downloaded installer does not match its published SHA-256, so it was not run.") }
  Log "SHA-256 checked: $got"
  $sig = Get-AuthenticodeSignature $exe
  $s = Settings
  if ($s.requireSigned -and $sig.Status -ne 'Valid') { return (& $fail "The installer is not signed by a trusted publisher ($($sig.Status)), and this server requires it.") }
  $pinned = @(Publishers)
  if (($l.remote -and -not $s.allowUnsignedGithub) -or $pinned.Count -gt 0) {
    if ($sig.Status -ne 'Valid') { return (& $fail "The installer is not signed by a trusted publisher ($($sig.Status)), so it was not run.") }
    $thumb = ([string]$sig.SignerCertificate.Thumbprint).ToUpper()
    if ($pinned -notcontains $thumb) { return (& $fail "The installer is signed by $($sig.SignerCertificate.Subject) ($thumb), which is not the publisher pinned on this server, so it was not run.") }
  }
  if ($sig.Status -eq 'Valid') { Log "Signed by $($sig.SignerCertificate.Subject) ($($sig.SignerCertificate.Thumbprint))." }

  Status 'installing' $base
  Log "Installing $version over $installed (the installer takes a backup first and puts $installed back if $version does not start)."
  $ilog = Join-Path $updater "installer-$version.log"
  $p = Start-Process -FilePath $exe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/LOG=`"$ilog`"" -Wait -PassThru
  $tail = (Get-Content $log -Tail 40 -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch 'updater:' } | Select-Object -Last 1) -replace '^\S+\s+', ''
  Remove-Item -Recurse -Force $dl -ErrorAction SilentlyContinue
  switch ($p.ExitCode) {
    0 { Log "Updated to $version."; Status 'done' ($base + @{ message = "Updated to $version."; finishedAt = (NowIso) }); Check | Out-Null; return 0 }
    2 { Log "Version $version did not start; $installed was put back."; Status 'rolledback' ($base + @{ message = "Version $version did not start, so $installed was put back and is running."; finishedAt = (NowIso) }); return 2 }
    default { return (& $fail "The installer stopped (exit code $($p.ExitCode)) without changing anything: $tail") }
  }
}

# ---- Run ----
$mutex = New-Object Threading.Mutex($false, 'Global\PilotBinderUpdater')
if (-not $mutex.WaitOne(0)) { if (-not $Scheduled) { Write-Host 'The updater is already running.' }; exit 0 }
try {
  if (-not $Scheduled) {
    $a = Check
    if ($a.error) { Write-Host "Could not check: $($a.error)"; exit 1 }
    if (-not $a.latest) { Write-Host "Installed: $($a.installed). Nothing published at $($a.source) yet."; exit 0 }
    if (-not (Is-Newer $a.latest.version $a.installed)) { Write-Host "Installed: $($a.installed). Up to date."; exit 0 }
    Write-Host "Installed: $($a.installed). Available: $($a.latest.version) (from $($a.source))."
    if ($a.latest.notes) { Write-Host "`nWhat changed:`n$($a.latest.notes)`n" }
    if ($CheckOnly -or -not $Now) { Write-Host 'To install it now: .\pb.cmd update --now'; exit 0 }
    exit (Install $a.latest.version "$env:USERDOMAIN\$env:USERNAME (on the server)")
  }

  # Scheduled: a check every 6 hours or when asked; then any install the app asked for.
  $checkAsk = Join-Path $shared 'check.json'
  $avail = Read-Json (Join-Path $shared 'available.json')
  $stale = -not $avail -or ((Get-Date) - [datetime]$avail.checkedAt).TotalHours -ge 6 -or $avail.installed -ne (Installed)
  if ((Test-Path $checkAsk) -or $stale) { Check | Out-Null; Remove-Item $checkAsk -Force -ErrorAction SilentlyContinue }

  # A status left at downloading/installing means the last run was cut off (the server restarted): say so.
  $st = Read-Json (Join-Path $shared 'status.json')
  if ($st -and @('downloading', 'installing') -contains $st.state -and ((Get-Date) - [datetime]$st.at).TotalMinutes -gt 90) {
    $now = Installed
    if ($now -eq $st.version) { Status 'done' @{ version = $st.version; from = $st.from; requestedBy = $st.requestedBy; message = "Updated to $now."; finishedAt = (NowIso) } }
    else { Status 'failed' @{ version = $st.version; from = $st.from; requestedBy = $st.requestedBy; message = "The update to $($st.version) was interrupted; $now is still installed."; finishedAt = (NowIso) } }
  }

  $reqFile = Join-Path $shared 'request.json'
  $req = Read-Json $reqFile
  if (-not $req) {
    # Cancelled in the app while it was waiting for tonight.
    if ($st -and $st.state -eq 'waiting') { Status 'idle' @{} }
    exit 0
  }
  if ($req.when -eq 'tonight' -and (Get-Date).Hour -ne 2) {
    if (-not $st -or $st.state -ne 'waiting' -or $st.version -ne $req.version) { Status 'waiting' @{ version = [string]$req.version; requestedBy = [string]$req.requestedBy } }
    exit 0
  }
  # Take the request before acting on it, so it runs once even if this run is cut off.
  Remove-Item $reqFile -Force
  Log "Install of $($req.version) asked for in the app by $($req.requestedBy)."
  exit (Install ([string]$req.version) ([string]$req.requestedBy))
} catch {
  Log "ERROR: $($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
  exit 1
} finally { $mutex.ReleaseMutex() }
