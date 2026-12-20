# servermetric agent (smagent) installer for Windows (Server 2016+ / 10+),
# run as Administrator, e.g. over OpenSSH:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-Uninstall]
#
# Parameters:
#   -Version  release tag (agent-v0.3.2 / 0.3.2); default: latest
#   -Hashes   "name=sha256;name=sha256" for the binaries, from the app, which
#             has checked the release signature. Without it the release's own
#             SHA256SUMS is used (Windows PowerShell can't check ed25519).
#
# The agent lives in %ProgramData%\smagent (admins and SYSTEM only) and runs
# as the "smagent" service, restarted by Windows if it stops.
# The last line on stdout is JSON, like the other agent commands.
param(
    [switch]$Uninstall,
    [string]$Version = $env:SMAGENT_VERSION,
    [string]$Hashes = '',
    [string]$Repo = $(if ($env:SMAGENT_REPO) { $env:SMAGENT_REPO } else { 'cybersamvel-ux/servermetric' })
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Base = Join-Path $env:ProgramData 'smagent'
$Bin = Join-Path $Base 'smagent.exe'
$Svc = 'smagent'

function Write-Log([string]$m) { [Console]::Error.WriteLine("smagent-install: $m") }

function Exit-Error([string]$m, [string]$code = 'FAILED') {
    Write-Log "error: $m"
    $j = @{ ok = $false; error = $m; code = $code } | ConvertTo-Json -Compress
    Write-Output $j
    exit 1
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Exit-Error 'Administrator rights required (run in an elevated session)' 'NOT_ROOT'
}

function Stop-Agent {
    $s = Get-Service -Name $Svc -ErrorAction SilentlyContinue
    if ($s -and $s.Status -ne 'Stopped') { Stop-Service -Name $Svc -Force -ErrorAction SilentlyContinue }
}

if ($Uninstall) {
    try {
        # The agent says on its way out that it was removed, not just stopped.
        $st = Join-Path $Base 'state'
        if (Test-Path $st) { Set-Content -Path (Join-Path $st '.removing') -Value '' -ErrorAction SilentlyContinue }
        Stop-Agent
        if (Get-Service -Name $Svc -ErrorAction SilentlyContinue) { & sc.exe delete $Svc | Out-Null }
        Get-NetFirewallRule -Group 'smagent' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
        if (Test-Path $Base) { Remove-Item -Recurse -Force $Base }
    } catch { Exit-Error "uninstall: $($_.Exception.Message)" }
    Write-Log 'smagent removed'
    Write-Output '{"ok":true,"data":{"uninstalled":true}}'
    exit 0
}

switch ($env:PROCESSOR_ARCHITECTURE) {
    'AMD64' { $arch = 'amd64' }
    'ARM64' { $arch = 'arm64' }
    default { Exit-Error "unsupported architecture: $($env:PROCESSOR_ARCHITECTURE)" }
}
$asset = "smagent-windows-$arch.exe"

if ($Version) {
    if ($Version -like 'agent-v*') { $tag = $Version } elseif ($Version -like 'v*') { $tag = "agent-$Version" } else { $tag = "agent-v$Version" }
    $url = "https://github.com/$Repo/releases/download/$tag"
} else {
    $url = "https://github.com/$Repo/releases/latest/download"
}

$want = $null
foreach ($pair in ($Hashes -split ';')) {
    $kv = $pair -split '=', 2
    if ($kv.Count -eq 2 -and $kv[0] -eq $asset) { $want = $kv[1].ToLower() }
}

$tmp = Join-Path $env:TEMP ("smagent-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    if (-not $want) {
        Write-Log 'signature not checked here (no hashes from the app): using SHA256SUMS'
        $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$url/SHA256SUMS").Content
        if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
        foreach ($line in ($sums -split "`n")) {
            $f = $line.Trim() -split '\s+'
            if ($f.Count -eq 2 -and $f[1].TrimStart('*') -eq $asset) { $want = $f[0].ToLower() }
        }
    }
    if (-not $want) { Exit-Error "the release has no $asset" }

    $file = Join-Path $tmp 'smagent.exe'
    Write-Log "downloading $url/$asset"
    Invoke-WebRequest -UseBasicParsing -Uri "$url/$asset" -OutFile $file
    $got = (Get-FileHash -Algorithm SHA256 -Path $file).Hash.ToLower()
    if ($got -ne $want) { Exit-Error "checksum mismatch ($asset)" }

    $out = & $file version 2>$null
    if (-not ("$out" -like '*"ok":true*')) { Exit-Error 'the downloaded binary does not start' }

    if (-not (Test-Path $Base)) { New-Item -ItemType Directory -Path $Base | Out-Null }
    # Only Administrators and SYSTEM may change the folder; users may run the agent.
    # Any user may create a folder in ProgramData: one made beforehand is theirs, with
    # their own entries, and the service would run whatever they put there. So the
    # owner becomes Administrators and every entry but ours goes, inside it too.
    & icacls.exe $Base /setowner '*S-1-5-32-544' /T /C /Q | Out-Null
    & icacls.exe $Base /reset /Q | Out-Null
    & icacls.exe $Base /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
    if (Get-ChildItem -Force $Base) { & icacls.exe (Join-Path $Base '*') /reset /T /C /Q | Out-Null }
    $owner = (Get-Acl $Base).GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne 'S-1-5-32-544') { Exit-Error "the owner of $Base is $owner, not Administrators" }
    foreach ($d in 'config', 'state') {
        $p = Join-Path $Base $d
        if (-not (Test-Path $p)) { New-Item -ItemType Directory -Path $p | Out-Null }
    }
    # Settings (push tokens, keys) are for admins only.
    & icacls.exe (Join-Path $Base 'config') /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null

    # A change on purpose: the running agent is not to raise the alarm about it.
    Set-Content -Path (Join-Path $Base 'state\.self-update') -Value '' -ErrorAction SilentlyContinue
    Stop-Agent
    # A running .exe can be renamed but not overwritten.
    if (Test-Path $Bin) { Move-Item -Force $Bin "$Bin.prev" }
    Copy-Item -Force $file $Bin
    Write-Log "installed $Bin"

    if (-not (Get-Service -Name $Svc -ErrorAction SilentlyContinue)) {
        New-Service -Name $Svc -BinaryPathName "`"$Bin`" winservice" -DisplayName 'servermetric agent' `
            -Description 'servermetric agent (smagent): alerts and push notifications' -StartupType Automatic | Out-Null
    }
    # Restart after a crash or a self-update (non-zero exit).
    & sc.exe failure $Svc reset= 86400 actions= restart/5000/restart/5000/restart/60000 | Out-Null
    & sc.exe failureflag $Svc 1 | Out-Null
    Start-Service -Name $Svc
    Write-Log 'service smagent started'
} catch {
    Exit-Error $_.Exception.Message
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

& $Bin version
