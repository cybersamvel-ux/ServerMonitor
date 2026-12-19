/**
 * Package updates over plain SSH: apt, dnf, yum, zypper, pacman, apk,
 * FreeBSD pkg (plus freebsd-update for the base system) and Windows Update.
 * Long operations run as a detached job on the server (setsid + nohup; a
 * SYSTEM scheduled task on Windows), so a dropped connection or a closed app
 * never interrupts the package manager halfway; the app only polls the log.
 */
import { agentChanged, runShell } from './agent';
import { pl, tr } from './i18n';
import { JOB_DONE_NAME, JOB_MARK_NAME, REBOOT_FAST, REBOOT_FULL, RUN_DIR } from './job-marker';
import { refreshServer } from './monitor';
import { muteForReboot } from './maintenance';
import {
  ensurePlatform,
  isWindows,
  platformOf,
  psCommand,
  bytesToBase64,
  type ServerPlatform,
} from './platform';
import { setRebooting } from './reboot-state';
import { loadSecret } from './secrets';
import { getServer, type Server } from './servers';
import { closeServer, connectTo } from './ssh/connection-manager';
import { logged } from './action-log';

/** Package managers the updates screen can drive. */
export type UpdPm = 'apt' | 'dnf' | 'yum' | 'zypper' | 'pacman' | 'apk' | 'pkg' | 'winupdate';
const PMS: UpdPm[] = ['apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'pkg', 'winupdate'];

export const PM_NAME: Record<UpdPm, string> = {
  apt: 'apt',
  dnf: 'dnf',
  yum: 'yum',
  zypper: 'zypper',
  pacman: 'pacman',
  apk: 'apk',
  pkg: 'pkg',
  winupdate: 'Windows Update',
};

/** There is a «security only» channel (apk and pacman have none). */
export const hasSecurityChannel = (pm: UpdPm | null) => !!pm && pm !== 'apk' && pm !== 'pacman';
/** Package versions can be rolled back from the backup (history / old versions in the repo). */
export const canRollback = (pm: UpdPm | null) => pm === 'apt' || pm === 'dnf' || pm === 'yum';
/** Safe mode (pre-check, /etc backup, SSH check after) exists: every Unix manager. */
export const hasSafeMode = (pm: UpdPm | null) => !!pm && pm !== 'winupdate';

/** Why the manager itself skips a package that has a newer version. */
export type PkgWait = 'held' | 'phased' | 'kept';
export const WAIT_TEXT: Record<PkgWait, string> = {
  held: tr('заморожен: версия не меняется', 'on hold: the version stays'),
  phased: tr(
    'выходит постепенно: до этого сервера ещё не дошло',
    'rolled out in stages: not this server’s turn yet',
  ),
  kept: tr(
    'отложено: нужно удалить или поменять другие пакеты',
    'kept back: other packages would have to be removed or changed',
  ),
};

/** A chosen package can be updated alone (Arch and Alpine update as a whole). */
export const canPick = (pm: UpdPm | null) =>
  pm === 'apt' || pm === 'dnf' || pm === 'yum' || pm === 'zypper' || pm === 'pkg';

/** Services a restart of which drops more than themselves: they wait for a reboot. */
const REBOOT_ONLY =
  /^(dbus(-broker)?|systemd-.*|init|getty@.*|serial-getty@.*|user@.*|user-runtime-dir@.*|gdm3?|sddm|lightdm|docker|containerd|podman|libvirtd|NetworkManager|networking|networkd-dispatcher|wpa_supplicant|ModemManager|polkit|unattended-upgrades|k3s.*|kubelet|wg-quick@.*|openvpn.*|tailscaled|cloudflared)$/;
export const restartableNow = (service: string) =>
  !REBOOT_ONLY.test(service.replace(/\.service$/, ''));

export type Pkg = {
  name: string;
  /** apt: suites ("jammy-updates,jammy-security"); dnf: repo; zypper: repo / "patch". */
  source: string;
  version: string;
  from?: string;
  arch?: string;
  security: boolean;
  /** Advisory severity: Critical, Important, Moderate, Low. */
  severity?: string;
  /** Set when «update all» would leave it as it is. */
  wait?: PkgWait;
  /** A zypper patch rather than a package (counted for «security», not for «all»). */
  patch?: boolean;
};

export type UpdatesInfo = {
  pm: UpdPm | null;
  os: string;
  kernel: string;
  packages: Pkg[];
  /** When package lists were last refreshed (ms), if known. */
  listsAt: number | null;
  /** The list has never been fetched on the server (Windows Update cache, pacman). */
  neverChecked: boolean;
  reboot: boolean;
  rebootPkgs: string[];
  /** Latest safe-mode backup, for «Откатить». fs: its filesystem snapshot, if one was made. */
  backup: { at: number; kind: string; rolledBack: boolean; fs?: FsSnapshot } | null;
  /** /etc/os-release ID and VERSION_ID. */
  osId: string;
  osVersion: string;
  /** What can snapshot the root filesystem before updates. */
  fsSnap: FsSnapKind | null;
  /** Services still running old library versions (needrestart). */
  stale: string[];
  /** The server installs security updates by itself; lastAt: its last run. Null: unknown. */
  auto: { on: boolean; lastAt: number | null } | null;
  /** FreeBSD base system: installed kernel and userland versions. */
  freebsd?: { kernel: string; user: string; canUpdate: boolean };
};

export type FsSnapKind = 'snapper' | 'btrfs' | 'zfs' | 'lvm' | 'bectl';
export type FsSnapshot = { kind: FsSnapKind; ref: string };

export function fsSnapName(k: FsSnapKind) {
  return k === 'snapper'
    ? 'snapper'
    : k === 'bectl'
      ? tr('ZFS (среда загрузки)', 'ZFS boot environment')
      : k.toUpperCase();
}

const FS_DETECT = [
  'fst=$(findmnt -no FSTYPE / 2>/dev/null); src=$(findmnt -no SOURCE / 2>/dev/null)',
  'sk=',
  "if command -v snapper >/dev/null 2>&1 && snapper list-configs 2>/dev/null | grep -qE '^[[:space:]]*root[[:space:]]'; then sk=snapper",
  'elif [ "$fst" = btrfs ] && command -v btrfs >/dev/null 2>&1; then sk=btrfs',
  'elif [ "$fst" = zfs ] && command -v zfs >/dev/null 2>&1; then sk=zfs',
  // FreeBSD on ZFS: boot environments (no findmnt there).
  'elif command -v bectl >/dev/null 2>&1 && bectl list >/dev/null 2>&1; then sk=bectl',
  'elif [ -n "$src" ] && command -v lvs >/dev/null 2>&1 && lv=$(lvs --noheadings -o vg_name,lv_name "$src" 2>/dev/null | awk \'NF==2{print $1 "/" $2}\') && [ -n "$lv" ]; then sk=lvm',
  'fi',
].join('\n');

const FS_SNAP_KIND = `(\n${FS_DETECT}\n[ -n "$sk" ] && echo "fs_snap=$sk"\n) 2>/dev/null`;

/** mtime in epoch seconds: GNU/BusyBox stat, then BSD stat. */
const MTIME_FN = 'mt() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }';
/** Prints lists_at=<newest mtime of the existing files>. */
const NEWEST_FN =
  'newest() { n=0; for f in "$@"; do [ -e "$f" ] || continue; t=$(mt "$f"); [ "${t:-0}" -gt "$n" ] && n=$t; done; [ "$n" -gt 0 ] && echo "lists_at=$n"; }';

const DIR = '/var/lib/servermonitor';
/** Touched when the app's "check for updates" job succeeds. */
const CHECKED = `${DIR}/checked`;
/** Prints never=1 when none of the files exists: no package lists were ever fetched. */
const NEVER_FN = 'nev() { for f in "$@"; do [ -e "$f" ] && return 0; done; echo never=1; }';
const BACKUPS = '/var/backups/servermonitor';
/** pacman: the last `checkupdates` result (it syncs into a temp db, not the system one). */
const PACMAN_CACHE = `${DIR}/pacman-updates`;

/** "1" when apt installs security updates by itself, with the time of its last run. */
const APT_AUTO = [
  "uu=$(apt-config dump 2>/dev/null | awk -F'\"' '/^APT::Periodic::Unattended-Upgrade /{u=$2} /^APT::Periodic::Enable /{e=$2} END{print (u+0>0 || u ~ /always|[0-9][smhd]/) && e!=\"0\" ? 1 : 0}')",
  'dpkg-query -W -f=\'${Status}\' unattended-upgrades 2>/dev/null | grep -q "ok installed" || uu=0',
  'echo "auto=$uu $(mt /var/lib/apt/periodic/unattended-upgrades-stamp)"',
].join('\n  ');
const DNF_AUTO =
  'a=0; for t in dnf-automatic.timer dnf-automatic-install.timer dnf5-automatic.timer; do [ "$(systemctl is-enabled $t 2>/dev/null)" = enabled ] && a=1; done; echo "auto=$a"';

/**
 * What `apt-get upgrade` would really do with the listed packages: "U name" for each it
 * installs, "H name" on hold, "L name" deferred by phasing; "sim=1" when the answer is good.
 */
const APT_SIM = [
  'apt-mark showhold 2>/dev/null | sed "s/^/H /"',
  'if s=$(apt-get -s upgrade --with-new-pkgs 2>/dev/null); then',
  '  echo sim=1',
  '  printf "%s\\n" "$s" | awk \'/^Inst /{print "U " $2} /^[^ ]/{l = /deferred due to phasing/} l && /^ /{for(i=1;i<=NF;i++) print "L " $i}\'',
  'fi',
].join('\n  ');

/** Services on old libraries and a pending kernel. `-b -r l` only lists, nothing restarts. */
const STALE = [
  'if command -v needrestart >/dev/null 2>&1; then',
  '  T=; command -v timeout >/dev/null 2>&1 && T="timeout 25"',
  '  $T needrestart -b -r l 2>/dev/null </dev/null | sed -n "s/^NEEDRESTART-SVC: */V /p; s/^NEEDRESTART-KSTA: *3.*/reboot=1/p"',
  'fi',
].join('\n');

/** awk: trims a zypper table cell. */
const AWK_TRIM = 'function t(s){gsub(/^[ \\t]+|[ \\t]+$/,"",s);return s}';

/**
 * Listing per manager. Normalized lines: "P …" (apt/dnf/yum native), "S sev nevra"
 * (dnf/yum advisories), "N\tname\tfrom\tto\tsource", "Z\tpatch\tseverity\tsummary"
 * (zypper security patches), "A pkg" (FreeBSD pkg audit).
 */
const LIST_BRANCH: Record<Exclude<UpdPm, 'winupdate'>, { test: string; body: string[] }> = {
  apt: {
    test: 'command -v apt-get >/dev/null 2>&1',
    body: [
      'echo pm=apt',
      // Not pkgcache.bin: apt rebuilds it on every install, lists as old as they were.
      `if [ -e /var/lib/apt/periodic/update-success-stamp ]; then newest /var/lib/apt/periodic/update-success-stamp ${CHECKED}; else newest /var/lib/apt/lists/partial ${CHECKED}; fi`,
      // Fresh images (containers, minimal installs) ship with no lists: nothing is known yet.
      'nev /var/lib/apt/lists/*_Packages*',
      "up=$(apt list --upgradable 2>/dev/null | grep -v '^Listing' | grep / | sed 's/^/P /')",
      `if [ -n "$up" ]; then printf "%s\\n" "$up"; ${APT_SIM}; fi`,
      APT_AUTO,
    ],
  },
  dnf: {
    test: 'command -v dnf >/dev/null 2>&1',
    body: [
      'echo pm=dnf',
      `newest ${CHECKED}`,
      'cu=$(dnf -q check-update 2>/dev/null | awk \'/^Obsoleting/ {exit} NF==3 && $1 ~ /\\./ {print "P " $0}\'); [ -n "$cu" ] && printf "%s\\n" "$cu"',
      // Installed versions, for "old → new".
      '[ -z "$cu" ] || rpm -q --qf "I %{NAME}.%{ARCH} %{VERSION}-%{RELEASE}\\n" $(printf "%s\\n" "$cu" | awk \'{print $2}\') 2>/dev/null | grep "^I "',
      'dnf -q updateinfo list --security 2>/dev/null | awk \'NF>=3 {print "S " $2 " " $3}\'',
      DNF_AUTO,
    ],
  },
  yum: {
    test: 'command -v yum >/dev/null 2>&1',
    body: [
      'echo pm=yum',
      `newest ${CHECKED}`,
      'cu=$(yum -q check-update 2>/dev/null | awk \'/^Obsoleting/ {exit} NF==3 && $1 ~ /\\./ {print "P " $0}\'); [ -n "$cu" ] && printf "%s\\n" "$cu"',
      // Installed versions, for "old → new".
      '[ -z "$cu" ] || rpm -q --qf "I %{NAME}.%{ARCH} %{VERSION}-%{RELEASE}\\n" $(printf "%s\\n" "$cu" | awk \'{print $2}\') 2>/dev/null | grep "^I "',
      'yum -q updateinfo list security 2>/dev/null | awk \'NF>=3 && $2 ~ /\\// {print "S " $2 " " $3}\'',
    ],
  },
  zypper: {
    test: 'command -v zypper >/dev/null 2>&1',
    body: [
      'echo pm=zypper',
      `newest /var/cache/zypp/solv/*/solv ${CHECKED}`,
      'nev /var/cache/zypp/solv/*/solv',
      `zypper -n --no-refresh lu 2>/dev/null | awk -F'|' '${AWK_TRIM} NF>=6 && t($1)=="v" {printf "N\\t%s\\t%s\\t%s\\t%s\\n", t($3), t($4), t($5), t($2)}'`,
      `zypper -n --no-refresh lp -g security 2>/dev/null | awk -F'|' '${AWK_TRIM} !h && NF>3 && /Category/ {for(i=1;i<=NF;i++) c[t($i)]=i; h=1; next} h && NF>3 && c["Name"] && t($(c["Category"]))=="security" {printf "Z\\t%s\\t%s\\t%s\\n", t($(c["Name"])), (c["Severity"] ? t($(c["Severity"])) : ""), (c["Summary"] ? t($(c["Summary"])) : "")}'`,
    ],
  },
  pacman: {
    test: 'command -v pacman >/dev/null 2>&1',
    body: [
      'echo pm=pacman',
      `C=${PACMAN_CACHE}`,
      `newest /var/lib/pacman/sync/core.db "$C" ${CHECKED}`,
      'nev /var/lib/pacman/sync/*.db "$C"',
      // The cached checkupdates list, minus what got upgraded since; else the synced db.
      'if [ -f "$C" ] && command -v checkupdates >/dev/null 2>&1; then',
      '  pacman -Q 2>/dev/null | awk \'NR==FNR {v[$1]=$2; next} ($1 in v) && v[$1] != $4\' - "$C"',
      'else pacman -Qu 2>/dev/null; fi | awk \'NF>=4 && $3=="->" {printf "N\\t%s\\t%s\\t%s\\t\\n", $1, $2, $4}\'',
    ],
  },
  apk: {
    test: 'command -v apk >/dev/null 2>&1',
    body: [
      'echo pm=apk',
      `newest /var/cache/apk/APKINDEX.* ${CHECKED}`,
      'nev /var/cache/apk/APKINDEX.*',
      // "name-1.2.3-r0 < 1.2.4-r0"
      'apk version -l \'<\' 2>/dev/null | awk \'$2=="<" && match($1, /-[0-9][^-]*-r[0-9]+$/) {printf "N\\t%s\\t%s\\t%s\\t\\n", substr($1,1,RSTART-1), substr($1,RSTART+1), $3}\'',
    ],
  },
  pkg: {
    test: '[ "$(uname -s)" = FreeBSD ] && command -v pkg >/dev/null 2>&1',
    body: [
      'echo pm=pkg',
      `newest /var/db/pkg/repo-*.sqlite /var/db/pkg/repos/*/db ${CHECKED}`,
      'nev /var/db/pkg/repo-*.sqlite /var/db/pkg/repos/*/db',
      // "nginx-1.24.0_1,3   <   needs updating (remote has 1.26.0,3)"; -U: no catalogue fetch.
      'env ASSUME_ALWAYS_YES=yes pkg version -vURL= 2>/dev/null | awk \'$2=="<" {n=$1; sub(/-[^-]*$/, "", n); o=substr($1, length(n)+2); v="?"; if (match($0, /remote has [^)]*/)) v=substr($0, RSTART+11, RLENGTH-11); printf "N\\t%s\\t%s\\t%s\\t\\n", n, o, v}\'',
      "pkg audit -q 2>/dev/null | sed 's/^/A /'",
      'echo "fbsd=$(freebsd-version -k 2>/dev/null) $(freebsd-version -u 2>/dev/null)"',
    ],
  },
};

const DEFAULT_ORDER: Exclude<UpdPm, 'winupdate'>[] = [
  'apt',
  'dnf',
  'yum',
  'zypper',
  'pacman',
  'apk',
  'pkg',
];

/** The list command for a Unix server; the detected manager is tried first. */
function unixListCommand(first?: string) {
  const order = [
    ...DEFAULT_ORDER.filter((pm) => pm === first),
    ...DEFAULT_ORDER.filter((pm) => pm !== first),
  ];
  const chain = order
    .map((pm, i) =>
      [
        `${i ? 'elif' : 'if'} ${LIST_BRANCH[pm].test}; then`,
        ...LIST_BRANCH[pm].body.map((l) => `  ${l}`),
      ].join('\n'),
    )
    .join('\n');
  return [
    'export LC_ALL=C',
    MTIME_FN,
    NEWEST_FN,
    NEVER_FN,
    '( [ -r /etc/os-release ] && . /etc/os-release; echo "os=${PRETTY_NAME:-$(uname -sr)}"; echo "osid=${ID:-} ${VERSION_ID:-}" )',
    FS_SNAP_KIND,
    'echo "kernel=$(uname -r)"',
    `${REBOOT_FULL} && echo reboot=1`,
    '[ -f /var/run/reboot-required.pkgs ] && sort -u /var/run/reboot-required.pkgs | sed "s/^/R /"',
    chain,
    'fi',
    STALE,
    `b=$(ls -1d ${BACKUPS}/2* 2>/dev/null | sort | tail -1)`,
    'if [ -n "$b" ]; then echo "backup=$(mt "$b/kind" || mt "$b") $(cat "$b/kind" 2>/dev/null)$([ -f "$b/rolled-back" ] && echo " rb")"; [ -f "$b/fs-snapshot" ] && echo "backup_fs=$(cat "$b/fs-snapshot")"; fi',
    'echo __UPDATES_OK__',
  ].join('\n');
}

/** Unix list command when the platform isn't known (apt first, as before). */
export const LIST_COMMAND = unixListCommand();

// ---------- Windows Update ----------

/** A string as a PowerShell single-quoted literal. */
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

const WIN_HEAD = String.raw`[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
$d = Join-Path $env:ProgramData 'ServerMonitor'
function Unix($t) { [int64]($t.ToUniversalTime() - [datetime]'1970-01-01').TotalSeconds }
function RebootPending {
  if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { return $true }
  if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { return $true }
  try { return [bool](New-Object -ComObject Microsoft.Update.SystemInfo).RebootRequired } catch { return $false }
}`;

/** The list comes from the cache the last search (a job) wrote: a live search takes minutes. */
const WIN_LIST = String.raw`${WIN_HEAD}
$o = Get-CimInstance Win32_OperatingSystem
'os=' + ($o.Caption -replace '^Microsoft\s+', '')
'osid=windows ' + $o.Version
$ubr = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction SilentlyContinue).UBR
'kernel=' + $o.Version + $(if ($ubr) { '.' + $ubr } else { '' })
'pm=winupdate'
if (RebootPending) { 'reboot=1' }
$f = Join-Path $d 'wu-list.txt'
if (Test-Path $f) { 'lists_at=' + (Unix (Get-Item $f).LastWriteTime); Get-Content $f -Encoding UTF8 } else { 'never=1' }
'__UPDATES_OK__'`;

/** Search + cache helpers for the Windows job ("W<TAB>sec<TAB>severity<TAB>KB<TAB>title"). */
const WIN_FNS = String.raw`$T = [char]9
function Find-Updates($s) {
  $r = $s.CreateUpdateSearcher().Search("IsInstalled=0 and IsHidden=0 and Type='Software'")
  return ,$r.Updates
}
function Is-Security($u) {
  if ($u.MsrcSeverity) { return $true }
  foreach ($c in $u.Categories) { if ($c.CategoryID -eq '0fa1201d-4330-4fa8-8ae9-b877473b6441') { return $true } }
  return $false
}
function Save-List($ups) {
  $lines = @(foreach ($u in $ups) {
    $kb = @($u.KBArticleIDs) | Select-Object -First 1
    $sec = if (Is-Security $u) { '1' } else { '0' }
    $k = if ($kb) { 'KB' + $kb } else { '' }
    'W' + $T + $sec + $T + $u.MsrcSeverity + $T + $k + $T + ($u.Title -replace '\s+', ' ')
  })
  $tmp = $f + '.tmp'
  [IO.File]::WriteAllLines($tmp, [string[]]$lines, (New-Object Text.UTF8Encoding $false))
  Move-Item -Force $tmp $f
}`;

function winJobScript(kind: JobKind) {
  const install = kind === 'upgrade-all' || kind === 'upgrade-security';
  const secOnly = kind === 'upgrade-security' ? '$true' : '$false';
  return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$d = Join-Path $env:ProgramData 'ServerMonitor'
$log = Join-Path $d 'job.log'
$f = Join-Path $d 'wu-list.txt'
Set-Content -LiteralPath (Join-Path $d 'job.pid') -Value $PID
function L($m) { Add-Content -LiteralPath $log -Value $m -Encoding UTF8 }
${WIN_FNS}
function Run-Job {
  $s = New-Object -ComObject Microsoft.Update.Session
  $s.ClientApplicationID = 'ServerMonitor'
  L ${psq(tr('== Поиск обновлений Windows Update', '== Searching Windows Update'))}
  $ups = Find-Updates $s
  Save-List $ups
  L (${psq(tr('найдено: ', 'found: '))} + $ups.Count)
  if (${install ? '$false' : '$true'}) { return 0 }
  $c = New-Object -ComObject Microsoft.Update.UpdateColl
  foreach ($u in $ups) {
    if ($u.InstallationBehavior.CanRequestUserInput) { continue }
    if (${secOnly} -and -not (Is-Security $u)) { continue }
    if (-not $u.EulaAccepted) { $u.AcceptEula() }
    [void]$c.Add($u)
    L ('  ' + $u.Title)
  }
  if ($c.Count -eq 0) { L ${psq(tr('Устанавливать нечего', 'Nothing to install'))}; return 0 }
  L ${psq(tr('== Загрузка', '== Downloading'))}
  $dl = $s.CreateUpdateDownloader()
  $dl.Updates = $c
  [void]$dl.Download()
  $ic = New-Object -ComObject Microsoft.Update.UpdateColl
  foreach ($u in $c) { if ($u.IsDownloaded) { [void]$ic.Add($u) } }
  if ($ic.Count -eq 0) { L ${psq(tr('Ничего не загрузилось', 'Nothing was downloaded'))}; return 1 }
  L ${psq(tr('== Установка', '== Installing'))}
  $in = $s.CreateUpdateInstaller()
  $in.AllowSourcePrompts = $false
  $in.Updates = $ic
  $res = $in.Install()
  $codes = @{ 0 = 'not started'; 1 = 'in progress'; 2 = 'OK'; 3 = 'OK with errors'; 4 = 'FAILED'; 5 = 'aborted' }
  for ($i = 0; $i -lt $ic.Count; $i++) { L ($ic.Item($i).Title + ': ' + $codes[[int]$res.GetUpdateResult($i).ResultCode]) }
  if ($res.RebootRequired) { L ${psq(tr('Нужна перезагрузка', 'Reboot required'))} }
  try { Save-List (Find-Updates $s) } catch { }
  if ($res.ResultCode -eq 2) { return 0 } elseif ($res.ResultCode -eq 3) { return 2 } else { return 1 }
}
$rc = 1
try { $rc = [int](Run-Job | Select-Object -Last 1) } catch { L ('ERROR: ' + $_.Exception.Message); $rc = 1 }
Set-Content -LiteralPath (Join-Path $d 'job.exit') -Value $rc`;
}

/** UTF-8 bytes of a string (no TextEncoder needed). */
function utf8(s: string) {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

/**
 * Writes a text file (UTF-8 with BOM, so Windows PowerShell reads it right)
 * in pieces: one -EncodedCommand must stay under cmd.exe's 8191 characters.
 */
async function writeWinFile(server: Server, name: string, text: string) {
  const bytes = utf8(text);
  const CHUNK = 1800;
  for (let i = 0, end = 0; i < bytes.length || i === 0; i = end) {
    end = Math.min(bytes.length, i + CHUNK);
    // Never split a multi-byte character: each piece is decoded on its own.
    while (end < bytes.length && end > i + 1 && (bytes[end] & 0xc0) === 0x80) end--;
    const b64 = bytesToBase64(bytes.slice(i, end));
    const script = [
      "$d = Join-Path $env:ProgramData 'ServerMonitor'",
      'New-Item -ItemType Directory -Force -Path $d | Out-Null',
      `$p = Join-Path $d ${psq(name)}`,
      i === 0 ? 'Remove-Item -Force -ErrorAction SilentlyContinue $p' : '',
      `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))`,
      '[IO.File]::AppendAllText($p, $t, (New-Object Text.UTF8Encoding $true))',
      "'__CHUNK_OK__'",
    ].join('\n');
    const r = await runShell(server, psCommand(script), { root: true });
    if (!r.stdout.includes('__CHUNK_OK__'))
      throw new Error(
        (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') ||
          tr('Не удалось записать файл на сервер', 'Could not write the file to the server'),
      );
  }
}

function winStartScript(kind: JobKind) {
  return String.raw`${WIN_HEAD}
New-Item -ItemType Directory -Force -Path $d | Out-Null
$pf = Join-Path $d 'job.pid'; $ef = Join-Path $d 'job.exit'; $st = Join-Path $d 'job.start'
if ((Test-Path $pf) -and -not (Test-Path $ef)) {
  $p = ([string](Get-Content $pf -Raw)).Trim()
  if ($p -and (Get-Process -Id $p -ErrorAction SilentlyContinue)) { '__BUSY__'; exit 0 }
}
if ((Test-Path $st) -and -not (Test-Path $ef) -and -not (Test-Path $pf)) {
  if ((Unix (Get-Date)) - [int64]([string](Get-Content $st -Raw)).Trim() -lt 90) { '__BUSY__'; exit 0 }
}
Remove-Item -Force -ErrorAction SilentlyContinue $ef, $pf, (Join-Path $d 'job.log')
Set-Content -LiteralPath (Join-Path $d 'job.kind') -Value '${kind}'
Set-Content -LiteralPath $st -Value (Unix (Get-Date))
$job = Join-Path $d 'job.ps1'
Move-Item -Force (Join-Path $d 'job.ps1.new') $job
$tr = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + $job
$null = schtasks.exe /Create /F /TN 'ServerMonitorJob' /RU SYSTEM /RL HIGHEST /SC ONCE /ST 00:00 /TR $tr 2>&1
if ($LASTEXITCODE -ne 0) { 'schtasks /Create failed: ' + $LASTEXITCODE; exit 1 }
$null = schtasks.exe /Run /TN 'ServerMonitorJob' 2>&1
if ($LASTEXITCODE -ne 0) { 'schtasks /Run failed: ' + $LASTEXITCODE; exit 1 }
'__STARTED__'`;
}

const WIN_STATUS = String.raw`${WIN_HEAD}
$k = Join-Path $d 'job.kind'
if (-not (Test-Path $k)) { '__NOJOB__'; exit 0 }
'kind=' + ([string](Get-Content $k -Raw)).Trim()
$sf = Join-Path $d 'job.start'; $start = 0
if (Test-Path $sf) { $start = [int64]([string](Get-Content $sf -Raw)).Trim() }
'start=' + $start
$ef = Join-Path $d 'job.exit'; $pf = Join-Path $d 'job.pid'
function Alive {
  if (-not (Test-Path $pf)) { return $false }
  $p = ([string](Get-Content $pf -Raw)).Trim()
  return [bool]($p -and (Get-Process -Id $p -ErrorAction SilentlyContinue))
}
if (Test-Path $ef) { 'exit=' + ([string](Get-Content $ef -Raw)).Trim(); 'end=' + (Unix (Get-Item $ef).LastWriteTime) }
elseif (Alive) { 'running=1' }
else {
  Start-Sleep 1
  if (Test-Path $ef) { 'exit=' + ([string](Get-Content $ef -Raw)).Trim() }
  elseif ((Test-Path $pf) -or ((Unix (Get-Date)) - $start -gt 90)) { 'exit=lost' }
  else { 'running=1' }
}
if (RebootPending) { 'reboot=1' }
'__LOG__'
$lf = Join-Path $d 'job.log'
if (Test-Path $lf) { $t = [string](Get-Content $lf -Raw -Encoding UTF8); if ($t.Length -gt 6000) { $t = $t.Substring($t.Length - 6000) }; $t }`;

/** The list command for this server. */
export function listCommand(p?: ServerPlatform | null) {
  if (isWindows(p ?? undefined)) return psCommand(WIN_LIST);
  return unixListCommand(p?.pm || undefined);
}

export function parseUpdates(stdout: string): UpdatesInfo {
  if (!stdout.includes('__UPDATES_OK__'))
    throw new Error(
      tr('Сервер не вернул список обновлений', 'The server did not return the update list'),
    );
  let pm: UpdatesInfo['pm'] = null;
  let os = '';
  let kernel = '';
  let listsAt: number | null = null;
  let never = false;
  let reboot = false;
  let backup: UpdatesInfo['backup'] = null;
  let backupFs: FsSnapshot | undefined;
  let osId = '';
  let osVersion = '';
  let fsSnap: FsSnapKind | null = null;
  let freebsd: UpdatesInfo['freebsd'];
  const rebootPkgs: string[] = [];
  const packages: Pkg[] = [];
  const advisories: { severity: string; nevra: string }[] = [];
  const audit = new Set<string>();
  const stale: string[] = [];
  let auto: UpdatesInfo['auto'] = null;
  let simulated = false;
  const will = new Set<string>();
  const held = new Set<string>();
  const phased = new Set<string>();
  const installed = new Map<string, string>();

  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('pm=')) {
      const v = line.slice(3).trim() as UpdPm;
      pm = PMS.includes(v) ? v : null;
    } else if (line.startsWith('os=')) os = line.slice(3).trim();
    else if (line.startsWith('kernel=')) kernel = line.slice(7).trim();
    else if (line.startsWith('osid='))
      [osId = '', osVersion = ''] = line.slice(5).trim().split(/\s+/);
    else if (line.startsWith('fs_snap=')) fsSnap = (line.slice(8).trim() as FsSnapKind) || null;
    else if (line.startsWith('backup_fs=')) {
      const [kind, ...ref] = line.slice(10).trim().split(' ');
      if (ref.length) backupFs = { kind: kind as FsSnapKind, ref: ref.join(' ') };
    } else if (line.startsWith('lists_at=')) listsAt = Number(line.slice(9)) * 1000 || null;
    else if (line === 'never=1') never = true;
    else if (line === 'reboot=1') reboot = true;
    else if (line === 'sim=1') simulated = true;
    else if (line.startsWith('U ')) will.add(line.slice(2).trim());
    else if (line.startsWith('H ')) held.add(line.slice(2).trim());
    else if (line.startsWith('L ')) phased.add(line.slice(2).trim());
    else if (line.startsWith('V ')) stale.push(line.slice(2).trim());
    else if (line.startsWith('auto=')) {
      const [on, at] = line.slice(5).trim().split(/\s+/);
      auto = { on: on === '1', lastAt: Number(at) * 1000 || null };
    } else if (line.startsWith('fbsd=')) {
      const [k = '', u = ''] = line.slice(5).trim().split(/\s+/);
      if (k) freebsd = { kernel: k, user: u || k, canUpdate: /-RELEASE/.test(u || k) };
    } else if (line.startsWith('backup=')) {
      const [at, kind, rb] = line.slice(7).trim().split(/\s+/);
      if (Number(at)) backup = { at: Number(at) * 1000, kind: kind ?? '', rolledBack: rb === 'rb' };
    } else if (line.startsWith('R ')) rebootPkgs.push(line.slice(2).trim());
    else if (line.startsWith('A ')) audit.add(line.slice(2).trim());
    else if (line.startsWith('I ')) {
      const [na, ver] = line.slice(2).trim().split(/\s+/);
      if (na && ver) installed.set(na, ver);
    } else if (line.startsWith('S ')) {
      const [severity, nevra] = line.slice(2).trim().split(/\s+/);
      if (nevra) advisories.push({ severity: severity.split('/')[0], nevra });
    } else if (line.startsWith('N\t')) {
      const [, name, from, to, source] = line.split('\t');
      if (name)
        packages.push({
          name,
          from: from || undefined,
          version: to || '',
          source: source ?? '',
          security: false,
        });
    } else if (line.startsWith('Z\t')) {
      const [, name, severity, summary] = line.split('\t');
      if (name)
        packages.push({
          name,
          version: summary || '',
          source: 'patch',
          security: true,
          severity: severity && severity !== '-' ? severity : undefined,
          patch: true,
        });
    } else if (line.startsWith('W\t')) {
      const [, sec, severity, kb, title] = line.split('\t');
      if (title)
        packages.push({
          name: title,
          version: kb || '',
          source: 'Windows Update',
          security: sec === '1',
          severity: severity || undefined,
        });
    } else if (line.startsWith('P ')) {
      const p = line.slice(2).trim();
      // apt: "name/suite1,suite2 1.2-3 amd64 [upgradable from: 1.2-2]"
      const apt = p.match(
        /^([^/\s]+)\/(\S+)\s+(\S+)\s+(\S+)(?:\s+\[upgradable from:\s*([^\]]+)\])?/,
      );
      if (apt) {
        packages.push({
          name: apt[1],
          source: apt[2],
          version: apt[3],
          arch: apt[4],
          from: apt[5]?.trim(),
          security: /-security\b/.test(apt[2]),
        });
        continue;
      }
      // dnf/yum: "name.arch  version  repo"
      const dnf = p.match(/^(\S+)\.(\S+?)\s+(\S+)\s+(\S+)$/);
      if (dnf) {
        packages.push({
          name: dnf[1],
          arch: dnf[2],
          version: dnf[3],
          source: dnf[4],
          security: false,
        });
      }
    }
  }
  if (pm === 'dnf' || pm === 'yum') {
    for (const p of packages) {
      // Installed versions come after the list.
      p.from ??= installed.get(`${p.name}.${p.arch}`);
      const adv = advisories.find(
        // name-version-…: the version starts with a digit, so "nss" doesn't take "nss-util-3.1".
        (a) =>
          a.nevra.startsWith(`${p.name}-`) &&
          /^\d/.test(a.nevra.slice(p.name.length + 1)) &&
          (!p.arch || a.nevra.endsWith(`.${p.arch}`)),
      );
      if (adv) {
        p.security = true;
        p.severity = adv.severity;
      }
    }
  }
  if (pm === 'pkg' && audit.size) {
    for (const p of packages)
      if (audit.has(p.name) || audit.has(`${p.name}-${p.from}`)) p.security = true;
  }
  if (simulated) {
    for (const p of packages) {
      const has = (s: Set<string>) => s.has(p.name) || s.has(`${p.name}:${p.arch}`);
      if (!has(will)) p.wait = has(held) ? 'held' : has(phased) ? 'phased' : 'kept';
    }
  }
  packages.sort(
    (a, b) =>
      Number(!!a.wait) - Number(!!b.wait) ||
      Number(b.security) - Number(a.security) ||
      a.name.localeCompare(b.name),
  );
  return {
    pm,
    os,
    kernel,
    packages,
    listsAt,
    neverChecked: never,
    reboot: reboot || rebootPkgs.length > 0,
    rebootPkgs,
    backup: backup && backupFs ? { ...backup, fs: backupFs } : backup,
    osId,
    osVersion,
    fsSnap,
    stale: [...new Set(stale)].sort(),
    auto,
    freebsd,
  };
}

/** Packages «update all» touches (zypper patches only count for security). */
export const upgradable = (info: UpdatesInfo | null | undefined) =>
  (info?.packages ?? []).filter((p) => !p.patch && !p.wait);
/** Security updates «security only» installs. */
export const securityUpdates = (info: UpdatesInfo | null | undefined) =>
  hasSecurityChannel(info?.pm ?? null)
    ? (info?.packages ?? []).filter((p) => p.security && !p.wait)
    : [];

// ---------- background jobs ----------

export type JobKind =
  'refresh' | 'upgrade-security' | 'upgrade-all' | 'upgrade-packages' | 'rollback' | 'base-update';

export const JOB_LABEL: Record<JobKind, string> = {
  refresh: tr('Проверка обновлений', 'Update check'),
  'upgrade-security': tr('Установка обновлений безопасности', 'Install security updates'),
  'upgrade-all': tr('Обновление всех пакетов', 'Upgrade all packages'),
  'upgrade-packages': tr('Обновление выбранных пакетов', 'Upgrade chosen packages'),
  rollback: tr('Откат последнего обновления', 'Roll back last update'),
  'base-update': tr('Обновление базовой системы FreeBSD', 'FreeBSD base system update'),
};

/** Short «what's going on» text for cards and the server screen. */
export const JOB_ACTIVITY: Record<string, string> = {
  refresh: tr('Проверяет обновления…', 'Checking for updates…'),
  'upgrade-security': tr('Ставит обновления безопасности…', 'Installing security updates…'),
  'upgrade-all': tr('Обновляет пакеты…', 'Upgrading packages…'),
  'upgrade-packages': tr('Обновляет пакеты…', 'Upgrading packages…'),
  rollback: tr('Откатывает обновление…', 'Rolling back the update…'),
  'base-update': tr('Обновляет базовую систему…', 'Updating the base system…'),
};

const APT_ENV = [
  // English messages: the script looks for «Could not get lock» below.
  'export DEBIAN_FRONTEND=noninteractive LC_ALL=C',
  // Ubuntu's needrestart: only list services, never restart them by itself.
  'export NEEDRESTART_MODE=l',
  'APT="apt-get -y -q -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"',
  // The lists have a lock of their own that DPkg::Lock::Timeout doesn't wait for: while the
  // daily check runs, a plain `apt-get update` fails at once.
  'apt_update() {',
  '  n=0; while :; do',
  `    r=0; $APT update 2>${DIR}/apt.err || r=$?`,
  `    if [ $r -ne 0 ] && [ $n -lt 60 ] && grep -q 'get lock .*/lists/lock' ${DIR}/apt.err; then`,
  tr(
    '      [ $n -gt 0 ] || echo "списки пакетов занял другой процесс apt — жду…"',
    '      [ $n -gt 0 ] || echo "another apt process holds the package lists — waiting…"',
  ),
  '      n=$((n + 1)); sleep 5; continue',
  '    fi',
  `    cat ${DIR}/apt.err; rm -f ${DIR}/apt.err; return $r`,
  '  done',
  '}',
].join('\n');

/** zypper: wait for the lock; 103 = zypper updated itself (run again); 100–103 are fine. */
const ZYPPER_ENV = [
  'export ZYPP_LOCK_TIMEOUT=300',
  'zyp() { zypper --non-interactive "$@"; r=$?; if [ $r -eq 103 ]; then zypper --non-interactive "$@"; r=$?; fi; case $r in 0|100|101|102|103) return 0 ;; esac; return $r; }',
].join('\n');

function pmEnv(pm: UpdPm) {
  if (pm === 'apt') return APT_ENV;
  if (pm === 'zypper') return ZYPPER_ENV;
  if (pm === 'pkg') return 'export ASSUME_ALWAYS_YES=yes PAGER=cat';
  return ':';
}

/** Another program holds the package database (managers that don't wait by themselves). */
const PM_BUSY: Partial<Record<UpdPm, string>> = {
  apk: 'pgrep -x apk >/dev/null 2>&1',
  pacman: '[ -f /var/lib/pacman/db.lck ]',
  pkg: '{ pgrep -x pkg >/dev/null 2>&1 || pgrep -x pkg-static >/dev/null 2>&1 || pgrep -x freebsd-update >/dev/null 2>&1; }',
};

/** Waits up to 5 minutes for the package database; then refuses (as a pre-check). */
function waitForPm(pm: UpdPm) {
  const busy = PM_BUSY[pm];
  if (!busy) return ':';
  const what =
    pm === 'pacman'
      ? tr(
          'База pacman заблокирована (/var/lib/pacman/db.lck). Если pacman не запущен, удалите этот файл',
          'The pacman database is locked (/var/lib/pacman/db.lck). If pacman isn’t running, delete that file',
        )
      : tr(
          `Менеджер пакетов ${pm} занят другой программой больше 5 минут`,
          `The ${pm} package manager has been busy with another program for over 5 minutes`,
        );
  return [
    'i=0',
    `while ${busy}; do`,
    `  if [ $i -ge 60 ]; then echo "__PREFLIGHT__ ${what}"; exit 10; fi`,
    tr(
      '  [ $i = 0 ] && echo "менеджер пакетов занят — жду…"',
      '  [ $i = 0 ] && echo "the package manager is busy — waiting…"',
    ),
    '  i=$((i + 1)); sleep 5',
    'done',
  ].join('\n');
}

const SSHD = 'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)';

/** Safe mode, before: refuse to start on a server that is already in trouble. */
const PREFLIGHT = [
  tr('echo "== Проверка перед обновлением"', 'echo "== Pre-update check"'),
  SSHD,
  "free=$(df -Pk / | awk 'NR==2{print $4}')",
  tr(
    'if [ "${free:-0}" -lt 1048576 ]; then echo "__PREFLIGHT__ На диске меньше 1 ГБ свободного места"; exit 10; fi',
    'if [ "${free:-0}" -lt 1048576 ]; then echo "__PREFLIGHT__ Less than 1 GB of free disk space"; exit 10; fi',
  ),
  tr(
    'if mountpoint -q /boot 2>/dev/null; then bf=$(df -Pk /boot | awk \'NR==2{print $4}\'); if [ "${bf:-0}" -lt 102400 ]; then echo "__PREFLIGHT__ В /boot меньше 100 МБ — новое ядро может не поместиться"; exit 10; fi; fi',
    'if mountpoint -q /boot 2>/dev/null; then bf=$(df -Pk /boot | awk \'NR==2{print $4}\'); if [ "${bf:-0}" -lt 102400 ]; then echo "__PREFLIGHT__ Less than 100 MB free in /boot — a new kernel may not fit"; exit 10; fi; fi',
  ),
  tr(
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then echo "__PREFLIGHT__ В конфиге sshd уже есть ошибка (sshd -t) — сначала исправьте её"; exit 10; fi',
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then echo "__PREFLIGHT__ The sshd config already has an error (sshd -t) — fix it first"; exit 10; fi',
  ),
  tr('echo "место на диске и конфиг sshd в порядке"', 'echo "disk space and sshd config are fine"'),
].join('\n');

const PKG_LIST: Record<Exclude<UpdPm, 'winupdate'>, string> = {
  apt: "dpkg-query -W -f='${Package}:${Architecture}=${Version}\\n'",
  dnf: "rpm -qa --qf '%{NAME}.%{ARCH}=%{EPOCHNUM}:%{VERSION}-%{RELEASE}\\n'",
  yum: "rpm -qa --qf '%{NAME}.%{ARCH}=%{EPOCHNUM}:%{VERSION}-%{RELEASE}\\n'",
  zypper: "rpm -qa --qf '%{NAME}.%{ARCH}=%{EPOCHNUM}:%{VERSION}-%{RELEASE}\\n'",
  pacman: 'pacman -Q',
  apk: 'apk info -v',
  pkg: "pkg query '%n=%v'",
};

/** Safe mode, before: copy /etc and the list of package versions. */
function snapshot(pm: Exclude<UpdPm, 'winupdate'>, kind: JobKind) {
  return [
    tr('echo "== Резервная копия"', 'echo "== Backup"'),
    `mkdir -p ${BACKUPS}; chmod 700 ${BACKUPS}`,
    `b=${BACKUPS}/$(date +%Y%m%d-%H%M%S)`,
    'mkdir -p "$b"',
    // A half-made copy must not pass for the latest one.
    'tar -czf "$b/etc.tar.gz" -C / etc 2>/dev/null || [ -s "$b/etc.tar.gz" ] || { rm -rf "$b"; exit 1; }',
    `${PKG_LIST[pm]} > "$b/packages.txt" 2>/dev/null || true`,
    pm === 'dnf' || pm === 'yum'
      ? `${pm} -q history list 2>/dev/null | awk '$1 ~ /^[0-9]+$/ {print $1; exit}' > "$b/dnf-history-id" || true`
      : ':',
    `echo ${kind} > "$b/kind"`,
    // Keep the three newest copies.
    `ls -1d ${BACKUPS}/2* 2>/dev/null | sort -r | tail -n +4 | while read -r old; do rm -rf "$old"; done`,
    tr(
      'echo "сохранено: $b (/etc и версии пакетов)"',
      'echo "saved: $b (/etc and package versions)"',
    ),
  ].join('\n');
}

/** Restores /etc/ssh from the copy in "$b" if sshd's config got broken; makes sure sshd runs. */
const RESTORE_SSH = [
  SSHD,
  'if [ -n "$b" ] && [ -f "$b/etc.tar.gz" ] && [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then',
  tr(
    '  echo "конфиг sshd сломан — восстанавливаю /etc/ssh из копии"',
    '  echo "sshd config is broken — restoring /etc/ssh from the backup"',
  ),
  '  t=$(mktemp -d)',
  '  tar -xzf "$b/etc.tar.gz" -C "$t" etc/ssh && cp -Rp "$t/etc/ssh/." /etc/ssh/',
  '  rm -rf "$t"',
  '  "$S" -t && echo "__SSH_RESTORED__"',
  'fi',
  tr(
    'SSH_UP=\'echo "служба SSH была остановлена — запущена снова"\'',
    'SSH_UP=\'echo "the SSH service was stopped — started it again"\'',
  ),
  'if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
  '  if ! systemctl is-active --quiet ssh && ! systemctl is-active --quiet sshd && ! systemctl is-active --quiet ssh.socket; then',
  '    systemctl start ssh 2>/dev/null || systemctl start sshd 2>/dev/null || true; eval "$SSH_UP"',
  '  fi',
  '  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true',
  'elif command -v rc-service >/dev/null 2>&1; then',
  '  rc-service sshd status >/dev/null 2>&1 || { rc-service sshd start >/dev/null 2>&1; eval "$SSH_UP"; }',
  '  rc-service sshd reload >/dev/null 2>&1 || true',
  'elif [ "$(uname -s)" = FreeBSD ]; then',
  '  service sshd status >/dev/null 2>&1 || { service sshd start >/dev/null 2>&1; eval "$SSH_UP"; }',
  '  service sshd reload >/dev/null 2>&1 || true',
  'fi',
].join('\n');

/** Safe mode, after: SSH must still accept logins. */
const POSTCHECK = [
  tr('echo "== Проверка доступа после обновления"', 'echo "== Post-update access check"'),
  RESTORE_SSH,
  'echo "__POSTCHECK_OK__"',
].join('\n');

/** Snapshot of / before updating (needs "$b"); records it in "$b/fs-snapshot". */
const FS_SNAPSHOT = [
  tr('echo "== Снимок файловой системы"', 'echo "== Filesystem snapshot"'),
  FS_DETECT,
  'ts=$(basename "$b")',
  'case "$sk" in',
  'snapper)',
  tr(
    '  n=$(snapper -c root create -c number --description "ServerMonitor: перед обновлением" --print-number) && echo "snapper $n" > "$b/fs-snapshot" && echo "snapper: снимок №$n" ;;',
    '  n=$(snapper -c root create -c number --description "ServerMonitor: before update" --print-number) && echo "snapper $n" > "$b/fs-snapshot" && echo "snapper: snapshot #$n" ;;',
  ),
  'btrfs)',
  '  d=/.servermonitor-snapshots; mkdir -p "$d"',
  tr(
    '  btrfs subvolume snapshot -r / "$d/$ts" >/dev/null && echo "btrfs $d/$ts" > "$b/fs-snapshot" && echo "Btrfs: снимок $d/$ts"',
    '  btrfs subvolume snapshot -r / "$d/$ts" >/dev/null && echo "btrfs $d/$ts" > "$b/fs-snapshot" && echo "Btrfs: snapshot $d/$ts"',
  ),
  '  ls -1d "$d"/2* 2>/dev/null | sort -r | tail -n +3 | while read -r o; do btrfs subvolume delete "$o" >/dev/null 2>&1; done ;;',
  'zfs)',
  tr(
    '  zfs snapshot "$src@servermonitor-$ts" && echo "zfs $src@servermonitor-$ts" > "$b/fs-snapshot" && echo "ZFS: снимок $src@servermonitor-$ts"',
    '  zfs snapshot "$src@servermonitor-$ts" && echo "zfs $src@servermonitor-$ts" > "$b/fs-snapshot" && echo "ZFS: snapshot $src@servermonitor-$ts"',
  ),
  '  zfs list -H -t snapshot -o name -s creation 2>/dev/null | grep -F "$src@servermonitor-" | sort -r | tail -n +3 | while read -r o; do zfs destroy "$o"; done ;;',
  'bectl)',
  '  n="sm-$ts"',
  tr(
    '  bectl create "$n" && echo "bectl $n" > "$b/fs-snapshot" && echo "ZFS: среда загрузки $n"',
    '  bectl create "$n" && echo "bectl $n" > "$b/fs-snapshot" && echo "ZFS: boot environment $n"',
  ),
  "  bectl list -H 2>/dev/null | awk '{print $1}' | grep '^sm-2' | sort -r | tail -n +3 | while read -r o; do bectl destroy -o \"$o\" >/dev/null 2>&1; done ;;",
  'lvm)',
  '  vg=${lv%/*}',
  '  lvremove -f "$vg/sm-pre-update" >/dev/null 2>&1 || true',
  '  free=$(vgs --noheadings --units m --nosuffix -o vg_free "$vg" 2>/dev/null | tr -d \' \' | cut -d. -f1)',
  '  if [ "${free:-0}" -ge 1024 ]; then',
  '    sz=$(( free * 8 / 10 )); [ "$sz" -gt 10240 ] && sz=10240',
  tr(
    '    lvcreate -s -n sm-pre-update -L "${sz}m" "$lv" >/dev/null && echo "lvm $vg/sm-pre-update" > "$b/fs-snapshot" && echo "LVM: снимок $vg/sm-pre-update (${sz} МБ под изменения)"',
    '    lvcreate -s -n sm-pre-update -L "${sz}m" "$lv" >/dev/null && echo "lvm $vg/sm-pre-update" > "$b/fs-snapshot" && echo "LVM: snapshot $vg/sm-pre-update (${sz} MB for changes)"',
  ),
  tr(
    '  else echo "LVM: в группе $vg нет свободного места для снимка"; fi ;;',
    '  else echo "LVM: no free space in group $vg for a snapshot"; fi ;;',
  ),
  tr(
    '*) echo "снимки не поддерживаются: нет snapper, Btrfs, ZFS или LVM" ;;',
    '*) echo "snapshots not supported: no snapper, Btrfs, ZFS or LVM" ;;',
  ),
  'esac',
].join('\n');

/** Removes an LVM snapshot (it slows writes while it exists). */
export function removeLvmSnapshot(server: Server, ref: string) {
  if (!/^[\w.+-]+\/sm-pre-update$/.test(ref))
    throw new Error(tr('Некорректный снимок', 'Invalid snapshot'));
  return logged(server, tr(`Удалён LVM-снимок ${ref}`, `Deleted LVM snapshot ${ref}`), async () => {
    const r = await runShell(server, `lvremove -f ${ref} 2>&1 && echo __OK__`, { root: true });
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        r.stdout.trim() || tr('Не удалось удалить снимок', 'Could not delete the snapshot'),
      );
  });
}

/** How to roll the whole filesystem back by hand (needs a reboot). */
export function fsRollbackHint(s: FsSnapshot) {
  switch (s.kind) {
    case 'snapper':
      return {
        text: tr(
          'Откат всей системы через snapper, затем перезагрузка:',
          'Roll back the whole system with snapper, then reboot:',
        ),
        cmd: `snapper rollback ${s.ref} && reboot`,
      };
    case 'lvm':
      return {
        text: tr(
          'Откат тома LVM к снимку (применится при перезагрузке):',
          'Roll the LVM volume back to the snapshot (applied on reboot):',
        ),
        cmd: `lvconvert --merge ${s.ref} && reboot`,
      };
    case 'zfs':
      return {
        text: tr(
          'Откат набора данных ZFS (лучше из консоли восстановления):',
          'Roll back the ZFS dataset (best from a recovery console):',
        ),
        cmd: `zfs rollback -r ${s.ref}`,
      };
    case 'bectl':
      return {
        text: tr(
          'Загрузиться в среду загрузки, сохранённую до обновления:',
          'Boot into the boot environment saved before the update:',
        ),
        cmd: `bectl activate ${s.ref} && shutdown -r now`,
      };
    case 'btrfs':
      return {
        text: tr(
          'Файлы до обновления лежат в снимке только для чтения — оттуда их можно скопировать:',
          'The pre-update files are in a read-only snapshot — you can copy them from there:',
        ),
        cmd: `ls ${s.ref}`,
      };
  }
}

const LATEST = `b=$(ls -1d ${BACKUPS}/2* 2>/dev/null | sort | tail -1)`;

const NO_SECURITY = tr(
  'if [ -z "$pk" ]; then echo "Обновлений безопасности нет"; exit 0; fi',
  'if [ -z "$pk" ]; then echo "No security updates"; exit 0; fi',
);

/**
 * Finishes an interrupted dpkg run, only when there is one: a bare `dpkg --configure -a`
 * fails at once while unattended-upgrades holds the lock (dpkg doesn't wait, apt-get does).
 */
const DPKG_FINISH =
  'if [ -n "$(dpkg --audit 2>/dev/null)" ]; then i=0; until dpkg --configure -a; do i=$((i + 1)); [ $i -lt 60 ] || exit 1; sleep 5; done; fi';

/** Package names as the managers write them: nothing the shell or an option could take. */
const PKG_NAME = /^[A-Za-z0-9_][\w.+:@~-]*$/;

function upgradeSteps(
  pm: Exclude<UpdPm, 'winupdate'>,
  kind: JobKind,
  packages: string[] = [],
): string {
  if (kind === 'upgrade-packages') {
    const pk = packages.join(' ');
    switch (pm) {
      case 'apt':
        return ['apt_update', DPKG_FINISH, `$APT install --only-upgrade --no-remove ${pk}`].join(
          '\n',
        );
      case 'dnf':
        return `dnf -y upgrade ${pk}`;
      case 'yum':
        return `yum -y update ${pk}`;
      case 'zypper':
        return ['zyp refresh', `zyp update --auto-agree-with-licenses ${pk}`].join('\n');
      default:
        return ['pkg update', `pkg upgrade -y ${pk}`].join('\n');
    }
  }
  const all = kind === 'upgrade-all';
  switch (pm) {
    case 'dnf':
      return all ? 'dnf -y upgrade' : 'dnf -y upgrade --security';
    case 'yum':
      return all ? 'yum -y update' : 'yum -y update --security';
    case 'zypper':
      return [
        'zyp refresh',
        all
          ? // Tumbleweed/Slowroll are rolling: `dup` is the supported way to update.
            '. /etc/os-release; case "$ID" in *tumbleweed*|*slowroll*|*microos*) zyp dup --auto-agree-with-licenses ;; *) zyp update --auto-agree-with-licenses ;; esac'
          : 'zyp patch --category security --auto-agree-with-licenses',
      ].join('\n');
    case 'pacman':
      return [
        'pacman -Sy --noconfirm',
        // An outdated keyring makes the upgrade fail on signatures: update it first.
        'if pacman -Qq archlinux-keyring >/dev/null 2>&1; then pacman -S --noconfirm --needed archlinux-keyring; fi',
        'pacman -Su --noconfirm',
        `[ ! -f ${PACMAN_CACHE} ] || : > ${PACMAN_CACHE}`,
      ].join('\n');
    case 'apk':
      return ['apk update', 'apk upgrade'].join('\n');
    case 'pkg':
      if (kind === 'base-update')
        return [
          "echo \"freebsd-version: $(freebsd-version -ku | tr '\\n' ' ')\"",
          'freebsd-update --not-running-from-cron fetch',
          // 2 = nothing to install.
          'rc=0; freebsd-update --not-running-from-cron install || rc=$?',
          tr(
            'if [ $rc -eq 2 ]; then echo "Обновлений базовой системы нет"; rc=0; fi',
            'if [ $rc -eq 2 ]; then echo "No base system updates"; rc=0; fi',
          ),
          '[ $rc -eq 0 ] || exit $rc',
          "echo \"freebsd-version: $(freebsd-version -ku | tr '\\n' ' ')\"",
        ].join('\n');
      if (all) return ['pkg update', 'pkg upgrade -y'].join('\n');
      return [
        'pkg audit -F -q >/dev/null 2>&1 || true',
        'pk=; for x in $(pkg audit -q 2>/dev/null || true); do n=$(pkg query %n "$x" 2>/dev/null) && pk="$pk $n"; done',
        NO_SECURITY,
        tr('echo "Пакеты:$pk"', 'echo "Packages:$pk"'),
        'pkg update',
        'pkg upgrade -y $pk',
      ].join('\n');
    default:
      return all
        ? ['apt_update', DPKG_FINISH, '$APT upgrade --with-new-pkgs'].join('\n')
        : [
            'apt_update',
            DPKG_FINISH,
            // Packages on hold stay out: naming one makes apt refuse the whole list.
            "hd=$(apt-mark showhold 2>/dev/null | tr '\\n' ' ')",
            'pk=$(apt list --upgradable 2>/dev/null | awk -v hd=" $hd" -v na="$(dpkg --print-architecture)" \'{split($1, a, "/"); n = a[1] ($3 == na || $3 == "all" ? "" : ":" $3)} a[2] ~ /-security/ && !index(hd, " " n " ") {printf "%s ", n}\')',
            NO_SECURITY,
            tr('echo "Пакеты: $pk"', 'echo "Packages: $pk"'),
            '$APT install --only-upgrade --no-remove $pk',
          ].join('\n');
  }
}

function refreshSteps(pm: Exclude<UpdPm, 'winupdate'>) {
  switch (pm) {
    case 'apt':
      return 'apt_update';
    case 'dnf':
      return 'dnf -y makecache --refresh';
    case 'yum':
      return 'yum -y makecache';
    case 'zypper':
      return 'zyp refresh';
    case 'apk':
      return 'apk update';
    case 'pkg':
      return ['pkg update -f', 'pkg audit -F -q >/dev/null 2>&1 || true'].join('\n');
    case 'pacman':
      // checkupdates syncs into a temp db: no partial-upgrade risk for the system.
      return [
        `C=${PACMAN_CACHE}`,
        'if command -v checkupdates >/dev/null 2>&1; then',
        '  rc=0; checkupdates > "$C.tmp" || rc=$?',
        '  if [ $rc -eq 0 ] || [ $rc -eq 2 ]; then mv "$C.tmp" "$C"; cat "$C"; else rm -f "$C.tmp"; exit $rc; fi',
        'else pacman -Sy --noconfirm; fi',
      ].join('\n');
  }
}

/** apt: $changed = "name:arch=old-version" of what differs from the copy in "$b". */
const APT_CHANGED =
  "changed=$(dpkg-query -W -f='${Package}:${Architecture}=${Version}\\n' | awk -F= 'NR==FNR {old[$1]=$2; next} ($1 in old) && old[$1] != $2 {print $1 \"=\" old[$1]}' \"$b/packages.txt\" - | tr '\\n' ' ')";

/** apt: which of the old versions the repositories still have ("B") and which not ("M"). */
export const ROLLBACK_PLAN = [
  'export LC_ALL=C',
  `b=$(ls -1d ${BACKUPS}/2* 2>/dev/null | sort | tail -1)`,
  '[ -f "$b/packages.txt" ] || { echo __PLAN__; exit 0; }',
  APT_CHANGED,
  'for p in $changed; do if apt-cache show "$p" 2>/dev/null | grep -q "^Package:"; then echo "B $p"; else echo "M $p"; fi; done',
  'echo __PLAN__',
].join('\n');

export type RollbackPlan = { back: string[]; gone: string[] };

export function parseRollbackPlan(stdout: string): RollbackPlan {
  if (!stdout.includes('__PLAN__'))
    throw new Error(
      tr('Не удалось проверить резервную копию', 'Could not check the backup on the server'),
    );
  const of = (mark: string) =>
    stdout
      .split(/\r?\n/)
      .filter((l) => l.startsWith(mark))
      .map((l) => l.slice(2).split(/[:=]/)[0]);
  return { back: of('B '), gone: of('M ') };
}

export async function rollbackPlan(server: Server) {
  return parseRollbackPlan((await runShell(server, ROLLBACK_PLAN, { root: true })).stdout);
}

/** apt: freezes a package at its version, or lets it update again. */
export function setHold(server: Server, name: string, hold: boolean) {
  if (!PKG_NAME.test(name)) throw new Error(tr('Некорректное имя пакета', 'Invalid package name'));
  return logged(
    server,
    hold
      ? tr(`Пакет ${name} заморожен`, `${name} on hold`)
      : tr(`Пакет ${name} разморожен`, `${name} off hold`),
    async () => {
      const r = await runShell(
        server,
        `e=$(apt-mark ${hold ? 'hold' : 'unhold'} ${name} 2>&1) && echo __OK__ || printf '%s\\n' "$e"`,
        { root: true },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(r.stdout.trim() || tr('Не получилось', 'Didn’t work'));
    },
  );
}

function rollbackSteps(pm: Exclude<UpdPm, 'winupdate'>) {
  if (pm === 'dnf' || pm === 'yum') {
    return [
      'id=$(cat "$b/dnf-history-id" 2>/dev/null)',
      tr(
        `if [ -z "$id" ]; then echo "В копии нет номера транзакции ${pm}"; exit 1; fi`,
        `if [ -z "$id" ]; then echo "The backup has no ${pm} transaction ID"; exit 1; fi`,
      ),
      `${pm} -y history rollback "$id"`,
    ].join('\n');
  }
  return [
    APT_CHANGED,
    tr(
      'if [ -z "$changed" ]; then echo "Версии пакетов не менялись — откатывать нечего"; exit 0; fi',
      'if [ -z "$changed" ]; then echo "Package versions have not changed — nothing to roll back"; exit 0; fi',
    ),
    // Only what the repositories still have: one missing version makes apt refuse them all.
    'have=; fail=; for p in $changed; do if apt-cache show "$p" 2>/dev/null | grep -q "^Package:"; then have="$have $p"; else fail="$fail $p"; fi; done',
    tr(
      'if [ -z "$have" ]; then echo "прежних версий уже нет в репозитории"; echo "__ROLLBACK_PARTIAL__$fail"; exit 1; fi',
      'if [ -z "$have" ]; then echo "the old versions are no longer in the repository"; echo "__ROLLBACK_PARTIAL__$fail"; exit 1; fi',
    ),
    tr('echo "Возвращаю:$have"', 'echo "Restoring:$have"'),
    'if ! $APT install --allow-downgrades --no-remove $have; then',
    tr(
      '  echo "вместе не вышло — пробую по одному"',
      '  echo "not all at once — trying one by one"',
    ),
    '  back=0',
    '  for p in $have; do if $APT install --allow-downgrades --no-remove "$p" >/dev/null 2>&1; then back=$((back + 1)); else fail="$fail $p"; fi; done',
    tr(
      '  if [ $back -eq 0 ]; then echo "ни один пакет вернуть не удалось"; echo "__ROLLBACK_PARTIAL__$fail"; exit 1; fi',
      '  if [ $back -eq 0 ]; then echo "none of the packages could be rolled back"; echo "__ROLLBACK_PARTIAL__$fail"; exit 1; fi',
    ),
    'fi',
    'if [ -n "$fail" ]; then echo "__ROLLBACK_PARTIAL__$fail"; fi',
  ].join('\n');
}

export function jobScript(
  pm: Exclude<UpdPm, 'winupdate'>,
  kind: JobKind,
  safe: boolean,
  packages?: string[],
) {
  const env = pmEnv(pm);
  if (kind === 'refresh')
    return [env, waitForPm(pm), 'set -e', refreshSteps(pm), `touch ${CHECKED}`].join('\n');
  if (kind === 'rollback') {
    return [
      env,
      LATEST,
      tr(
        'if [ -z "$b" ]; then echo "Резервной копии нет"; exit 1; fi',
        'if [ -z "$b" ]; then echo "No backup"; exit 1; fi',
      ),
      tr(
        'echo "Откат к состоянию до $(basename "$b")"',
        'echo "Rolling back to the state before $(basename "$b")"',
      ),
      '( set -e',
      rollbackSteps(pm),
      ')',
      'rc=$?',
      // Failed: the copy stays on offer, the cause may be gone by the next try.
      '[ $rc -ne 0 ] || touch "$b/rolled-back"',
      POSTCHECK,
      'exit $rc',
    ].join('\n');
  }
  if (!safe) return [env, waitForPm(pm), 'set -e', upgradeSteps(pm, kind, packages)].join('\n');
  return [
    env,
    // Not `( … ) || …`: set -e is ignored inside a subshell on the left of ||.
    '( set -e',
    PREFLIGHT,
    ')',
    'rc=$?; if [ $rc -ne 0 ]; then exit $rc; fi',
    waitForPm(pm),
    '( set -e',
    snapshot(pm, kind),
    ')',
    tr(
      'if [ $? -ne 0 ]; then echo "__PREFLIGHT__ Не удалось сделать резервную копию"; exit 10; fi',
      'if [ $? -ne 0 ]; then echo "__PREFLIGHT__ Could not make a backup"; exit 10; fi',
    ),
    LATEST,
    // A filesystem snapshot is a bonus: no snapshot never stops the update.
    '(',
    FS_SNAPSHOT,
    tr(') || echo "снимок файловой системы не сделан"', ') || echo "filesystem snapshot not made"'),
    tr('echo "== Обновление"', 'echo "== Update"'),
    '( set -e',
    upgradeSteps(pm, kind, packages),
    ')',
    'rc=$?',
    POSTCHECK,
    'exit $rc',
  ].join('\n');
}

/** Detached runner: records the pid, the runtime marks and the outcome. */
function runnerScript(kind: JobKind) {
  return [
    `echo $$ > ${DIR}/job.pid`,
    RUN_DIR,
    `rm -f "$M/${JOB_DONE_NAME}"`,
    // "$M/servermonitor-job" (readable by anyone, gone after reboot) lets the
    // metrics poll of any user see that a job runs: "<kind> <pid>".
    `(umask 022; echo "${kind} $$" > "$M/${JOB_MARK_NAME}") 2>/dev/null`,
    `sh ${DIR}/job.sh > ${DIR}/job.log 2>&1`,
    'rc=$?',
    `echo $rc > ${DIR}/job.exit`,
    // When it ends, the done mark keeps the outcome and whether a reboot is needed.
    `rb=0; ${REBOOT_FULL} && rb=1`,
    `(umask 022; echo "${kind} $rc $(date +%s) $rb" > "$M/${JOB_DONE_NAME}") 2>/dev/null`,
    `rm -f "$M/${JOB_MARK_NAME}"`,
  ].join('\n');
}

/** Starts a job unless one is running. Returns false if one already is. */
async function startJobRaw(
  server: Server,
  pm: UpdPm,
  kind: JobKind,
  opts: { safe?: boolean; packages?: string[] } = {},
) {
  if (pm === 'winupdate') {
    if (kind === 'rollback' || kind === 'base-update' || kind === 'upgrade-packages')
      throw new Error(tr('Недоступно для Windows Update', 'Not available for Windows Update'));
    await writeWinFile(server, 'job.ps1.new', winJobScript(kind));
    const r = await runShell(server, psCommand(winStartScript(kind)), { root: true });
    if (r.stdout.includes('__BUSY__')) return false;
    if (!r.stdout.includes('__STARTED__'))
      throw new Error(
        (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') ||
          tr('Не запустилось', 'Did not start'),
      );
    return true;
  }
  if (kind === 'rollback' && !canRollback(pm))
    throw new Error(
      tr(
        'Откат недоступен для этого менеджера пакетов',
        'Rollback isn’t available for this package manager',
      ),
    );
  if (kind === 'upgrade-security' && !hasSecurityChannel(pm))
    throw new Error(
      tr(
        `В ${PM_NAME[pm]} нет отдельных обновлений безопасности`,
        `${PM_NAME[pm]} has no separate security updates`,
      ),
    );
  if (kind === 'base-update' && pm !== 'pkg')
    throw new Error(tr('Только для FreeBSD', 'FreeBSD only'));
  if (kind === 'upgrade-packages') {
    if (!canPick(pm))
      throw new Error(
        tr(
          `${PM_NAME[pm]} обновляет систему только целиком`,
          `${PM_NAME[pm]} only updates the system as a whole`,
        ),
      );
    if (!opts.packages?.length || !opts.packages.every((x) => PKG_NAME.test(x)))
      throw new Error(tr('Некорректное имя пакета', 'Invalid package name'));
  }
  const script = jobScript(pm, kind, opts.safe ?? true, opts.packages);
  const command = [
    'set -e',
    `d=${DIR}`,
    'mkdir -p "$d"; chmod 700 "$d"',
    'if [ -f "$d/job.pid" ] && [ ! -f "$d/job.exit" ] && kill -0 "$(cat "$d/job.pid")" 2>/dev/null; then echo __BUSY__; exit 0; fi',
    'rm -f "$d/job.exit" "$d/job.log" "$d/job.pid"',
    `printf '%s' ${kind} > "$d/job.kind"`,
    'date +%s > "$d/job.start"',
    'cat > "$d/job.sh" <<\'__SM_JOB__\'',
    script,
    '__SM_JOB__',
    'cat > "$d/run.sh" <<\'__SM_RUN__\'',
    runnerScript(kind),
    '__SM_RUN__',
    // setsid where there is one (Linux, BusyBox); FreeBSD: nohup is enough.
    'SS=; command -v setsid >/dev/null 2>&1 && SS=setsid',
    '$SS nohup sh "$d/run.sh" > /dev/null 2>&1 < /dev/null &',
    'echo __STARTED__',
  ].join('\n');
  const r = await runShell(server, command, { root: true });
  if (r.stdout.includes('__BUSY__')) return false;
  if (!r.stdout.includes('__STARTED__'))
    throw new Error(
      (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') ||
        tr('Не запустилось', 'Did not start'),
    );
  return true;
}

export type JobStatus = {
  kind: JobKind;
  startedAt: number;
  /** When it finished, if known. */
  endedAt?: number;
  running: boolean;
  /** Exit code when finished; null while running; -1 if the job vanished. */
  exit: number | null;
  log: string;
  reboot: boolean;
  /** Safe mode refused to start: the reason. */
  preflight?: string;
  sshRestored: boolean;
  /** Repositories that didn't answer: apt only warns and goes on with old lists. */
  repoErrors?: string[];
  /** Rollback: packages whose old version wasn't available. */
  partial?: string[];
};

export const STATUS_COMMAND = [
  MTIME_FN,
  `d=${DIR}`,
  '[ -f "$d/job.kind" ] || { echo __NOJOB__; exit 0; }',
  'echo "kind=$(cat "$d/job.kind")"',
  'echo "start=$(cat "$d/job.start" 2>/dev/null)"',
  'if [ -f "$d/job.exit" ]; then echo "exit=$(cat "$d/job.exit")"; elif [ -f "$d/job.pid" ] && kill -0 "$(cat "$d/job.pid")" 2>/dev/null; then echo running=1; else sleep 1; if [ -f "$d/job.exit" ]; then echo "exit=$(cat "$d/job.exit")"; elif [ -f "$d/job.pid" ] || [ $(( $(date +%s) - $(cat "$d/job.start" 2>/dev/null || echo 0) )) -gt 15 ]; then echo exit=lost; else echo running=1; fi; fi',
  '[ -f "$d/job.exit" ] && echo "end=$(mt "$d/job.exit")"',
  'sed -n "s/^Err:[0-9]* */repo_err=/p" "$d/job.log" 2>/dev/null | sort -u | head -3',
  RUN_DIR,
  `{ ${REBOOT_FAST} || { [ -f "$d/job.exit" ] && grep -q ' 1$' "$M/${JOB_DONE_NAME}" 2>/dev/null; }; } && echo reboot=1`,
  'grep -hE "^(__PREFLIGHT__|__SSH_RESTORED__|__ROLLBACK_PARTIAL__)" "$d/job.log" 2>/dev/null',
  'echo __LOG__',
  'tail -c 6000 "$d/job.log" 2>/dev/null',
].join('\n');

export function statusCommand(p?: ServerPlatform | null) {
  return isWindows(p ?? undefined) ? psCommand(WIN_STATUS) : STATUS_COMMAND;
}

export function parseStatus(stdout: string): JobStatus | null {
  if (stdout.includes('__NOJOB__')) return null;
  const i = stdout.indexOf('__LOG__');
  if (i < 0) return null;
  const head = stdout.slice(0, i).replace(/\r/g, '');
  const get = (k: string) => head.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim();
  const kind = get('kind') as JobKind | undefined;
  if (!kind || !(kind in JOB_LABEL)) return null;
  const exitRaw = get('exit');
  const repoErrors = [...head.matchAll(/^repo_err=(.+)$/gm)].map((m) => m[1].trim());
  const partial = head.match(/^__ROLLBACK_PARTIAL__(.*)$/m)?.[1];
  return {
    kind,
    startedAt: Number(get('start')) * 1000 || 0,
    endedAt: Number(get('end')) * 1000 || undefined,
    running: get('running') === '1',
    exit: exitRaw == null ? null : exitRaw === 'lost' ? -1 : Number(exitRaw),
    log: stdout
      .slice(i + 7)
      .replace(/^(\r?\n)?\uFEFF/, '$1')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/^__[A-Z_]+__.*$/gm, '')
      .replace(/\n{2,}/g, '\n')
      .replace(/^\n/, ''),
    reboot: get('reboot') === '1',
    preflight: head.match(/^__PREFLIGHT__ (.*)$/m)?.[1]?.trim(),
    sshRestored: /^__SSH_RESTORED__/m.test(head),
    repoErrors: repoErrors.length ? repoErrors : undefined,
    partial: partial ? partial.trim().split(/\s+/) : undefined,
  };
}

export async function jobStatus(server: Server) {
  const p = await ensurePlatform(server);
  const r = await runShell(server, statusCommand(p), { root: true });
  return parseStatus(r.stdout);
}

/** Waits for the running job to finish (polling), up to `timeoutMs`. */
export async function waitForJob(server: Server, timeoutMs = 45 * 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(4000);
    try {
      const st = await jobStatus(server);
      if (st && !st.running) return st;
    } catch {
      // transient: keep waiting
    }
  }
  return null;
}

// ---------- access check ----------

/** A brand-new connection with the saved login: proves the app still gets in. */
export async function verifyLogin(server: Server) {
  const s = getServer(server.id) ?? server;
  const conn = await connectTo(s, await loadSecret(s.id));
  try {
    // `echo` is a builtin in sh, cmd.exe and PowerShell alike.
    const r = await conn.exec('echo __LOGIN_OK__');
    if (!r.stdout.includes('__LOGIN_OK__'))
      throw new Error(tr('Сервер не ответил', 'The server did not respond'));
  } finally {
    await conn.disconnect().catch(() => {});
  }
}

/**
 * After a safe-mode job: log in anew; if that fails, restore /etc/ssh from
 * the latest copy over the still-open connection and try again.
 * Returns a note for the user, or throws if access is still broken.
 */
export async function ensureAccess(server: Server): Promise<string | null> {
  try {
    await verifyLogin(server);
    return null;
  } catch {
    // The phone's network may have blinked: only a second failure in a row counts.
    await sleep(4000);
  }
  try {
    await verifyLogin(server);
    return null;
  } catch (first) {
    if (isWindows(platformOf(server))) {
      throw new Error(
        tr(
          `После обновления приложение не может войти заново (${first instanceof Error ? first.message : String(first)}). Проверьте службу OpenSSH через консоль хостинга.`,
          `After the update the app cannot log in again (${first instanceof Error ? first.message : String(first)}). Check the OpenSSH service from your hosting console.`,
        ),
      );
    }
    const fix = await runShell(server, [LATEST, RESTORE_SSH].join('\n'), { root: true }).catch(
      () => null,
    );
    try {
      await verifyLogin(server);
      // Nothing had to be restored: the first tries failed for another reason.
      if (!fix?.stdout.includes('__SSH_RESTORED__')) return null;
      return tr(
        'После обновления не удавалось войти по SSH — настройки SSH восстановлены из резервной копии, вход снова работает.',
        'SSH login failed after the update — SSH settings were restored from the backup and login works again.',
      );
    } catch (e) {
      throw new Error(
        tr(
          `После обновления приложение не может войти заново (${e instanceof Error ? e.message : String(e)}). Текущее подключение ещё открыто — не закрывайте приложение и попробуйте «Откатить», либо проверьте сервер через консоль хостинга.`,
          `After the update the app cannot log in again (${e instanceof Error ? e.message : String(e)}). The current connection is still open — keep the app open and try Roll back, or check the server from your hosting console.`,
        ),
      );
    }
  }
}

// ---------- several servers ----------

export type BulkResult = {
  server: Server;
  state: 'ok' | 'skipped' | 'error' | 'running';
  message: string;
  reboot?: boolean;
};

export async function eachLimited<T>(items: T[], fn: (item: T) => Promise<void>, limit = 3) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

export async function upgradeMany(
  servers: Server[],
  kind: 'upgrade-security' | 'upgrade-all',
  opts: { safe: boolean; onProgress?: (done: number, total: number) => void },
): Promise<BulkResult[]> {
  const list = servers.filter((s) => s.host !== 'demo');
  const results: BulkResult[] = [];
  const push = (r: BulkResult) => {
    results.push(r);
    opts.onProgress?.(results.length, list.length);
  };
  await eachLimited(list, async (server) => {
    try {
      const plat = await ensurePlatform(server);
      const fetchInfo = async () =>
        parseUpdates((await runShell(server, listCommand(plat), { root: true })).stdout);
      let info = await fetchInfo();
      const pm = info.pm;
      if (!pm)
        return push({
          server,
          state: 'skipped',
          message: tr('неизвестный менеджер пакетов', 'unknown package manager'),
        });
      if (kind === 'upgrade-security' && !hasSecurityChannel(pm))
        return push({
          server,
          state: 'skipped',
          message: tr(
            `в ${PM_NAME[pm]} нет отдельных обновлений безопасности — используйте «все»`,
            `${PM_NAME[pm]} has no separate security updates — use “all”`,
          ),
          reboot: info.reboot,
        });
      // Windows Update keeps no local list until the first search: search now.
      if (info.neverChecked) {
        if (await startJob(server, pm, 'refresh')) await waitForJob(server, 20 * 60_000);
        info = await fetchInfo();
      }
      const n = kind === 'upgrade-all' ? upgradable(info).length : securityUpdates(info).length;
      if (!n)
        return push({
          server,
          state: 'skipped',
          message: tr(
            'нечего обновлять (по последней проверке)',
            'nothing to update (as of last check)',
          ),
          reboot: info.reboot,
        });
      const safe = opts.safe && hasSafeMode(pm);
      if (!(await startJob(server, pm, kind, { safe })))
        return push({
          server,
          state: 'skipped',
          message: tr('там уже идёт операция с пакетами', 'a package operation is already running'),
        });
      const st = await waitForJob(server, pm === 'winupdate' ? 120 * 60_000 : undefined);
      if (!st)
        return push({
          server,
          state: 'running',
          message: tr('всё ещё обновляется на сервере', 'still updating on the server'),
        });
      if (st.preflight)
        return push({
          server,
          state: 'skipped',
          message: tr(`не начато: ${st.preflight}`, `not started: ${st.preflight}`),
        });
      const note = safe ? await ensureAccess(server) : null;
      if (st.exit !== 0)
        return push({
          server,
          state: 'error',
          message:
            tr(`ошибка (код ${st.exit})`, `error (code ${st.exit})`) + (note ? `. ${note}` : ''),
          reboot: st.reboot,
        });
      push({
        server,
        state: 'ok',
        message: `${n} ${pm === 'winupdate' ? pl(n, 'обновление', 'обновления', 'обновлений', 'update', 'updates') : pl(n, 'пакет', 'пакета', 'пакетов', 'package', 'packages')}${st.sshRestored || note ? tr(', SSH восстановлен из копии', ', SSH restored from backup') : ''}`,
        reboot: st.reboot,
      });
    } catch (e) {
      push({ server, state: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  });
  return results;
}

export function describeBulk(results: BulkResult[]) {
  const icon = { ok: '✅', skipped: '➖', error: '⚠️', running: '⏳' } as const;
  return results
    .map(
      (r) =>
        `${icon[r.state]} ${r.server.name}: ${r.message}${r.reboot ? tr(' · нужна перезагрузка', ' · reboot required') : ''}`,
    )
    .join('\n');
}

// ---------- reboot ----------

/** Something that changes on every boot: Linux boot id, FreeBSD boot time. */
const BOOT_ID = 'cat /proc/sys/kernel/random/boot_id 2>/dev/null || sysctl -n kern.boottime';
const WIN_BOOT_ID =
  "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')";

const bootIdCommand = (p?: ServerPlatform | null) =>
  isWindows(p ?? undefined) ? psCommand(WIN_BOOT_ID) : BOOT_ID;

/** Checks that SSH will come back after a reboot. Returns problems found. */
export const REBOOT_PREFLIGHT = [
  SSHD,
  'p=""',
  tr(
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then p="$p|В конфиге sshd ошибка (sshd -t) — после перезагрузки SSH может не запуститься"; fi',
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then p="$p|The sshd config has an error (sshd -t) — SSH may not start after a reboot"; fi',
  ),
  tr(
    'NOBOOT="Служба SSH не включена в автозапуск — после перезагрузки она не запустится"',
    'NOBOOT="The SSH service is not enabled at boot — it will not start after a reboot"',
  ),
  'if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
  '  en=0; for u in ssh.service sshd.service ssh.socket sshd.socket; do [ "$(systemctl is-enabled $u 2>/dev/null)" = enabled ] && en=1; done',
  '  [ $en = 1 ] || p="$p|$NOBOOT"',
  'elif command -v rc-update >/dev/null 2>&1; then',
  '  rc-update show 2>/dev/null | grep -qE "^[[:space:]]*sshd[[:space:]]" || p="$p|$NOBOOT"',
  'elif [ "$(uname -s)" = FreeBSD ]; then',
  '  case "$(sysrc -n sshd_enable 2>/dev/null)" in [Yy][Ee][Ss]) ;; *) p="$p|$NOBOOT" ;; esac',
  'fi',
  'if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then',
  '  port=$("$S" -T 2>/dev/null | awk \'$1=="port"{print $2; exit}\'); port=${port:-22}',
  tr(
    '  ufw status 2>/dev/null | grep -Eiq "^($port(/tcp)?|OpenSSH)[[:space:]].*ALLOW" || p="$p|Файрвол ufw не разрешает порт SSH $port — после перезагрузки доступа может не быть"',
    '  ufw status 2>/dev/null | grep -Eiq "^($port(/tcp)?|OpenSSH)[[:space:]].*ALLOW" || p="$p|The ufw firewall does not allow SSH port $port — you may lose access after a reboot"',
  ),
  'fi',
  tr(
    `if [ -f ${DIR}/job.pid ] && [ ! -f ${DIR}/job.exit ] && kill -0 "$(cat ${DIR}/job.pid)" 2>/dev/null; then p="$p|Сейчас идёт обновление пакетов — перезагрузка его прервёт"; fi`,
    `if [ -f ${DIR}/job.pid ] && [ ! -f ${DIR}/job.exit ] && kill -0 "$(cat ${DIR}/job.pid)" 2>/dev/null; then p="$p|A package update is running — a reboot will interrupt it"; fi`,
  ),
  'for x in apt-get dpkg dnf yum rpm zypper pacman apk pkg pkg-static freebsd-update; do pgrep -x $x >/dev/null 2>&1 && { busy=$x; break; }; done',
  tr(
    'if [ -n "$busy" ]; then p="$p|Сейчас работает менеджер пакетов ($busy)"; fi',
    'if [ -n "$busy" ]; then p="$p|The package manager ($busy) is running"; fi',
  ),
  'echo "__RB__$p"',
].join('\n');

const WIN_REBOOT_PREFLIGHT = String.raw`${WIN_HEAD}
$p = @()
$pf = Join-Path $d 'job.pid'
if ((Test-Path $pf) -and -not (Test-Path (Join-Path $d 'job.exit'))) {
  $j = ([string](Get-Content $pf -Raw)).Trim()
  if ($j -and (Get-Process -Id $j -ErrorAction SilentlyContinue)) { $p += ${psq(tr('Сейчас идёт установка обновлений — перезагрузка её прервёт', 'Updates are being installed — a reboot will interrupt it'))} }
}
$svc = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
if ($svc -and $svc.StartMode -ne 'Auto') { $p += ${psq(tr('Служба OpenSSH (sshd) не запускается автоматически — после перезагрузки доступа не будет', 'The OpenSSH service (sshd) does not start automatically — you will lose access after a reboot'))} }
'__RB__' + ($p -join '|')`;

export function parseRebootPreflight(stdout: string) {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('__RB__'));
  if (line == null)
    throw new Error(
      tr(
        'Не удалось проверить сервер перед перезагрузкой',
        'Could not check the server before rebooting',
      ),
    );
  return line.slice(6).split('|').filter(Boolean);
}

export async function rebootPreflight(server: Server) {
  const p = await ensurePlatform(server);
  const cmd = isWindows(p ?? undefined) ? psCommand(WIN_REBOOT_PREFLIGHT) : REBOOT_PREFLIGHT;
  return parseRebootPreflight((await runShell(server, cmd, { root: true })).stdout);
}

/** Reboots in a couple of seconds, detached from the SSH session. */
const REBOOT_UNIX =
  'SS=; command -v setsid >/dev/null 2>&1 && SS=setsid; $SS nohup sh -c \'sleep 2; if [ "$(uname -s)" = FreeBSD ]; then shutdown -r now; else systemctl reboot || reboot; fi\' > /dev/null 2>&1 < /dev/null & echo __REBOOTING__';
const REBOOT_WIN = "shutdown.exe /r /t 5 /c 'ServerMonitor'; '__REBOOTING__'";

/**
 * Reboots the server and waits until it is back (a new boot id). The app's
 * connection is closed first so the next command reconnects.
 */
async function rebootAndWaitRaw(
  server: Server,
  onProgress?: (text: string) => void,
  timeoutMs = 6 * 60_000,
) {
  const progress = (text: string) => {
    setRebooting(server.id, text);
    onProgress?.(text);
  };
  progress(tr('Отправляю команду…', 'Sending the command…'));
  // No «server down» / «container down» pushes while it boots.
  await muteForReboot(server);
  try {
    const plat = await ensurePlatform(server);
    const win = isWindows(plat ?? undefined);
    const bootId = bootIdCommand(plat);
    const before = (await runShell(server, bootId)).stdout.trim();
    const r = await runShell(server, win ? psCommand(REBOOT_WIN) : REBOOT_UNIX, { root: true });
    if (!r.stdout.includes('__REBOOTING__'))
      throw new Error(r.stderr.trim() || tr('Не удалось перезагрузить', 'Could not reboot'));
    closeServer(server.id);
    progress(tr('Перезагружается…', 'Rebooting…'));
    const started = Date.now();
    await sleep(15_000);
    while (Date.now() - started < timeoutMs) {
      const s = getServer(server.id) ?? server;
      try {
        const now = (await runShell(s, bootId)).stdout.trim();
        if (now && now !== before) return Math.round((Date.now() - started) / 1000);
      } catch {
        // still down
      }
      const secs = Math.round((Date.now() - started) / 1000);
      progress(
        tr(
          `Жду, пока сервер вернётся… ${secs} с`,
          `Waiting for the server to come back… ${secs} s`,
        ),
      );
      await sleep(5_000);
    }
    throw new Error(
      tr(
        `Сервер не вернулся за ${Math.round(timeoutMs / 60_000)} минут. Проверьте его в панели хостинга.`,
        `The server did not come back within ${Math.round(timeoutMs / 60_000)} minutes. Check it in your hosting panel.`,
      ),
    );
  } finally {
    setRebooting(server.id, null);
    // Everything on screen polled a dead server: poll again right away
    // (skipping the offline backoff) and reload agent/shell screens.
    refreshServer(server.id).catch(() => {});
    agentChanged(server.id);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- journalled entry points ----------

export function startJob(
  server: Server,
  pm: UpdPm,
  kind: JobKind,
  opts: { safe?: boolean; packages?: string[] } = {},
) {
  const title =
    kind === 'upgrade-packages' && opts.packages?.length
      ? tr(`Обновление ${opts.packages.join(', ')}`, `Upgrade ${opts.packages.join(', ')}`)
      : JOB_LABEL[kind];
  return logged(server, title, () => startJobRaw(server, pm, kind, opts));
}

export function rebootAndWait(
  server: Server,
  onProgress?: (text: string) => void,
  timeoutMs?: number,
) {
  // Windows installs updates while it restarts: give it longer.
  const limit = timeoutMs ?? (isWindows(platformOf(server)) ? 20 * 60_000 : 6 * 60_000);
  return logged(server, tr('Перезагрузка сервера', 'Server reboot'), () =>
    rebootAndWaitRaw(server, onProgress, limit),
  );
}
