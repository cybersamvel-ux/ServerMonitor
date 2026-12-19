/**
 * Processes over plain SSH: current CPU (from two /proc samples a second
 * apart, like top), memory, owner, the systemd/OpenRC service or Docker
 * container a process belongs to; ending one (TERM, then KILL).
 * FreeBSD: ps (no /proc). Windows: PowerShell, two CPU-time samples.
 */
import { runShell, shq } from './agent';
import type { Server } from './servers';
import { withAccess } from './access-guard';
import { logged } from './action-log';
import { tr } from './i18n';
import {
  isFreeBSD,
  isWindows,
  platformOf,
  psCommand,
  serviceCommand,
  type ServerPlatform,
} from './platform';

export type Proc = {
  pid: number;
  ppid: number;
  user: string;
  /** % of one core, like top (can exceed 100 for multi-threaded). */
  cpu: number;
  rss: number; // bytes
  memPct: number;
  /** Seconds since start. */
  age: number;
  state: string;
  name: string;
  args: string;
  kernel: boolean;
  unit?: string;
  container?: string;
  /** Docker id, when Docker knows the container. */
  cid?: string;
  /** The app's own SSH session. */
  mine?: boolean;
};

export type ProcList = {
  procs: Proc[];
  cores: number;
  memTotal: number;
  /** Memory in use as the system counts it (the sum over processes counts shared pages twice). */
  memUsed?: number;
  /** % of the whole machine. */
  cpuTotal: number;
};

export const PROC_COMMAND = String.raw`export LC_ALL=C
HZ=$(getconf CLK_TCK 2>/dev/null || echo 100)
D=$(mktemp -d) || exit 1
A=$D/p
cpus() { grep -m1 '^cpu ' /proc/stat; }
C1=$(cpus); cat /proc/[0-9]*/stat > $A.1 2>/dev/null; sleep 1; C2=$(cpus); cat /proc/[0-9]*/stat > $A.2 2>/dev/null
N=$(grep -c '^cpu[0-9]' /proc/stat); [ "$N" -gt 0 ] 2>/dev/null || N=1
echo "cores=$N mem=$(awk '/^MemTotal:/{print $2}' /proc/meminfo) hz=$HZ"
echo "self=$$"
awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2; h = 1 } /^(MemFree|Buffers|Cached):/ { f += $2 } END { printf "used=%d\n", t - (h ? a : f) }' /proc/meminfo
# Ticks that really passed between the samples: on a busy server the second is longer.
set -- $(printf '%s\n%s\n' "$C1" "$C2" | awk -v n="$N" -v hz="$HZ" '{ s = 0; for (i = 2; i <= 9; i++) s += $i; id = $5 + $6; if (NR == 1) { a = s; b = id } else { t = s - a; if (t > 0) printf "%.1f %.1f", t / n, 100 * (t - id + b) / t; else print hz, "" } }')
TK=$1; [ -n "$2" ] && echo "busy=$2"
# pid ppid state ticks starttime <tab> name. The name sits in parentheses and may hold
# spaces or ")" ("Web Content", "tmux: server"): it ends at the last ")".
awk 'FNR == 1 { f++ } { c = substr($0, index($0, "(") + 1); match(c, /\)[^)]*$/); nm = substr(c, 1, RSTART - 1);
  split(substr(c, RSTART + 2), a, " "); p = $1 + 0;
  if (f == 1) { t[p] = a[12] + a[13]; next }
  d = (p in t) ? a[12] + a[13] - t[p] : 0; if (d < 0) d = 0;
  gsub(/\t/, " ", nm); print p, a[2], a[1], d, a[20] "\t" nm }' $A.1 $A.2 > $A.cpu
UP=$(cut -d" " -f1 /proc/uptime)
ps -eo pid=,user:32=,rss=,args= 2>/dev/null | awk '{ $1 = $1; print }' > $A.ps
if [ ! -s $A.ps ]; then
  # No procps (busybox): the same columns straight from /proc.
  for f in /proc/[0-9]*/cmdline; do p=${'$'}{f#/proc/}; printf '%s ' "${'$'}{p%/cmdline}"; tr '\0' ' ' < "$f" 2>/dev/null; echo; done > $A.cmd
  awk 'FILENAME == "/etc/passwd" { split($0, x, ":"); un[x[3]] = x[1]; next }
    FILENAME == CMD { p = $1; $1 = ""; sub(/^ +/, ""); cmd[p] = $0; next }
    FNR == 1 { out(); split(FILENAME, x, "/"); pid = x[3]; nm = ""; uid = ""; rss = 0 }
    $1 == "Name:" { nm = $2 } $1 == "Uid:" { uid = $2 } $1 == "VmRSS:" { rss = $2 }
    function out() { if (pid != "") print pid, (uid in un) ? un[uid] : uid, rss, cmd[pid] }
    END { out() }' CMD=$A.cmd /etc/passwd $A.cmd /proc/[0-9]*/status > $A.ps 2>/dev/null
fi
awk -v hz="$HZ" -v up="$UP" -v tk="${'$'}{TK:-$HZ}" 'NR == FNR { split($0, z, "\t"); split(z[1], a, " "); p = a[1]; cpu[p] = a[4] * 100 / tk; pp[p] = a[2]; st[p] = a[3]; age[p] = int(up - a[5] / hz); cm[p] = z[2]; next }
  ($1 in cpu) { pid = $1; user = $2; rss = $3; $1 = ""; $2 = ""; $3 = ""; sub(/^ +/, ""); args = substr($0, 1, 300); gsub(/\t/, " ", args);
    printf "P\t%d\t%d\t%s\t%.1f\t%d\t%d\t%s\t%s\t%s\n", pid, pp[pid], user, cpu[pid], rss * 1024, age[pid], st[pid], cm[pid], args }' $A.cpu $A.ps > $A.out
# The service / container of every process.
grep -H . /proc/[0-9]*/cgroup 2>/dev/null | awk '{
  split($0, x, "/"); p = x[3]; r = substr($0, index($0, "/cgroup:") + 8); seen[p] = 1
  if (r ~ /user@/) next
  q = r; while (match(q, /[A-Za-z0-9@._-]+\.service/)) { u[p] = substr(q, RSTART, RLENGTH); q = substr(q, RSTART + RLENGTH) }
  if (!(p in u) && match(r, /openrc\.[A-Za-z0-9@._-]+/)) u[p] = substr(r, RSTART + 7, RLENGTH - 7)
  q = r; while (match(q, /(docker[-\/]|containerd[-\/]|libpod-|crio-)[0-9a-f]+/)) { m = substr(q, RSTART, RLENGTH); q = substr(q, RSTART + RLENGTH); sub(/^[a-z]*[-\/]/, "", m); if (length(m) >= 12) c[p] = substr(m, 1, 12) }
} END { for (p in seen) if ((p in u) || (p in c)) printf "U\t%s\t%s\t%s\n", p, u[p], c[p] }'
if [ -n "$(command -v docker)" ]; then docker ps --format '{{.ID}} {{.Names}}' 2>/dev/null | sed 's/^/C /'; fi
cat $A.out
rm -rf "$D"
echo __PS_OK__`;

/** FreeBSD: no /proc; ps gives %CPU (decaying average, like top) and elapsed time. */
export const BSD_PROC_COMMAND = String.raw`export LC_ALL=C
echo "cores=$(sysctl -n hw.ncpu 2>/dev/null || echo 1) mem=$(sysctl -n hw.physmem 2>/dev/null | awk '{ printf "%d", $1 / 1024 }') hz=100"
ps -axww -o pid=,ppid=,user=,%cpu=,rss=,etime=,state=,comm=,args= 2>/dev/null | awk '
  function secs(t,  d, n, a, i, s) { d = 0; i = index(t, "-"); if (i) { d = substr(t, 1, i - 1); t = substr(t, i + 1) }
    n = split(t, a, ":"); s = 0; for (i = 1; i <= n; i++) s = s * 60 + a[i]; return d * 86400 + s }
  { pid = $1; ppid = $2; user = $3; cpu = $4; rss = $5; age = secs($6); st = $7; comm = $8;
    if (comm == "idle" && ppid == 0) next;
    $1 = ""; $2 = ""; $3 = ""; $4 = ""; $5 = ""; $6 = ""; $7 = ""; $8 = ""; sub(/^ +/, "");
    printf "P\t%d\t%d\t%s\t%.1f\t%d\t%d\t%s\t%s\t%s\n", pid, ppid, user, cpu, rss * 1024, age, st, comm, substr($0, 1, 300) }'
echo __PS_OK__`;

/**
 * Windows: CPU from two TotalProcessorTime samples a second apart, owner
 * (elevated sessions), command line and parent from Win32_Process, and the
 * service a process runs (when it hosts exactly one). Same lines as on Unix.
 */
const WIN_PROC_SCRIPT = String.raw`[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$T = [char]9
$inv = [Globalization.CultureInfo]::InvariantCulture
$t1 = @{}; foreach ($p in Get-Process) { $t1[$p.Id] = $p.TotalProcessorTime.TotalSeconds }
$sw = [Diagnostics.Stopwatch]::StartNew(); Start-Sleep -Milliseconds 1000
$el = $sw.Elapsed.TotalSeconds
$ps = Get-Process
$own = @{}; try { foreach ($p in (Get-Process -IncludeUserName -ErrorAction Stop)) { $own[$p.Id] = $p.UserName } } catch {}
$wp = @{}; foreach ($c in (Get-CimInstance Win32_Process)) { $wp[[int]$c.ProcessId] = $c }
$svc = @{}; foreach ($s in (Get-CimInstance Win32_Service -Filter 'ProcessId > 0')) { $k = [int]$s.ProcessId; if ($svc.ContainsKey($k)) { $svc[$k] = '' } else { $svc[$k] = $s.Name } }
$cs = Get-CimInstance Win32_ComputerSystem
'cores=' + [Environment]::ProcessorCount + ' mem=' + [math]::Floor($cs.TotalPhysicalMemory / 1024) + ' hz=100'
$now = Get-Date
$sys = @('System', 'Registry', 'Memory Compression', 'Secure System', 'Idle')
foreach ($p in $ps) {
  if ($p.Id -eq 0) { continue }
  $c = $wp[$p.Id]
  $cpu = 0.0
  if ($t1.ContainsKey($p.Id) -and $el -gt 0) { $cpu = ($p.TotalProcessorTime.TotalSeconds - $t1[$p.Id]) * 100 / $el; if ($cpu -lt 0) { $cpu = 0.0 } }
  $age = 0; if ($p.StartTime) { $age = [int64]($now - $p.StartTime).TotalSeconds }
  $u = [string]$own[$p.Id]; $u = $u -replace '^.*\', ''
  $cl = ''; if ($c -and $c.CommandLine) { $cl = [string]$c.CommandLine } elseif ($p.Path) { $cl = [string]$p.Path } else { $cl = $p.ProcessName }
  if ($p.Id -eq 4 -or $sys -contains $p.ProcessName) { $cl = '[' + $p.ProcessName + ']' }
  $cl = $cl -replace '[	
]', ' '; if ($cl.Length -gt 300) { $cl = $cl.Substring(0, 300) }
  $pp = 0; if ($c) { $pp = [int]$c.ParentProcessId }
  (@('P', $p.Id, $pp, $u, ([math]::Round($cpu, 1)).ToString($inv), [int64]$p.WorkingSet64, $age, 'S', $p.ProcessName, $cl) -join $T)
  if ($svc[$p.Id]) { (@('U', $p.Id, $svc[$p.Id], '') -join $T) }
}
'__PS_OK__'`;

/** The process-list command for this server's OS (unknown → Linux). */
export function procCommand(p?: ServerPlatform) {
  if (isWindows(p)) return psCommand(WIN_PROC_SCRIPT);
  if (isFreeBSD(p)) return BSD_PROC_COMMAND;
  return PROC_COMMAND;
}

export function parseProcs(stdout: string): ProcList {
  if (!stdout.includes('__PS_OK__'))
    throw new Error(
      tr('Сервер не вернул список процессов', 'The server did not return the process list'),
    );
  const head = stdout.match(/cores=(\d+) mem=(\d+) hz=(\d+)/);
  const cores = Number(head?.[1]) || 1;
  const memTotal = (Number(head?.[2]) || 0) * 1024;
  const procs: Proc[] = [];
  const units = new Map<number, { unit?: string; cid?: string }>();
  const names = new Map<string, string>();
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('P\t')) {
      const [, pid, ppid, user, cpu, rss, age, state, comm, ...rest] = line.split('\t');
      const args = rest.join('\t').trim();
      const p = Number(pid);
      // A finished process has no command line either: "[name] <defunct>".
      const kernel =
        Number(ppid) === 2 || p === 2 || (!/^Z/.test(state) && (!args || args.startsWith('[')));
      const bytes = Number(rss) || 0;
      procs.push({
        pid: p,
        ppid: Number(ppid) || 0,
        user,
        cpu: Number(cpu) || 0,
        rss: bytes,
        memPct: memTotal ? (bytes / memTotal) * 100 : 0,
        age: Number(age) || 0,
        state,
        name: comm || args.split(/\s+/)[0]?.split('/').pop() || '?',
        args: args || comm,
        kernel,
      });
    } else if (line.startsWith('U\t')) {
      const [, pid, unit, cid] = line.split('\t').map((x) => x.trim());
      units.set(Number(pid), { unit: unit || undefined, cid: cid || undefined });
    } else if (line.startsWith('C ')) {
      const [, id, name] = line.split(' ');
      if (id && name) names.set(id.slice(0, 12), name);
    }
  }
  for (const p of procs) {
    const u = units.get(p.pid);
    if (u?.cid) {
      p.container = names.get(u.cid) ?? u.cid;
      if (names.has(u.cid)) p.cid = u.cid;
    }
    if (!p.container && u?.unit && !/^(session-|user@|init\.scope)/.test(u.unit)) p.unit = u.unit;
  }
  const busy = stdout.match(/^busy=([\d.]+)/m);
  const used = stdout.match(/^used=(\d+)/m);
  const sum = procs.reduce((s, p) => s + p.cpu, 0) / cores;
  return {
    procs: withoutOwn(procs, Number(stdout.match(/^self=(\d+)/m)?.[1]) || 0),
    cores,
    memTotal,
    memUsed: used ? Number(used[1]) * 1024 : undefined,
    cpuTotal: Math.min(100, busy ? Number(busy[1]) : sum),
  };
}

/** Leaves out the app's own listing script and marks the SSH session it runs in. */
function withoutOwn(procs: Proc[], self: number): Proc[] {
  if (!self) return procs;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const own = new Set([self]);
  let up = byPid.get(byPid.get(self)?.ppid ?? 0);
  while (up && up.pid > 1 && /^(ba|da|a|z|k|fi)?sh$|^(sudo|su|doas|busybox)$/.test(up.name)) {
    own.add(up.pid);
    up = byPid.get(up.ppid);
  }
  for (let n = -1; n !== own.size;) {
    n = own.size;
    for (const p of procs) if (own.has(p.ppid)) own.add(p.pid);
  }
  const session = up && /^(sshd|dropbear)/.test(up.name) ? up.pid : 0;
  return procs
    .filter((p) => !own.has(p.pid))
    .map((p) => (p.pid === session ? { ...p, mine: true } : p));
}

// ---------- how it is shown ----------

const RUNTIME =
  /^(MainThread|node|nodejs|bun|deno|python[\d.]*|ruby[\d.]*|perl|php[\d.]*|java|tsx|ts-node)$/;
const GENERIC = /^(index|main|server|app|start|run|manage|__main__|cli)\.[a-z]+$/i;
const base = (path: string) => path.split('/').filter(Boolean).pop() ?? path;

/** "node" → "node api/server.js": which of the many programs of one runtime it is. */
export function procTitle(p: Proc): string {
  const words = p.args.split(/\s+/);
  const exe = base(words[0] ?? '').replace(/:$/, '');
  if (!RUNTIME.test(p.name)) {
    // The kernel cuts names at 15 characters.
    if (p.name.length === 15 && exe.startsWith(p.name)) return exe;
    // "next-server (v15.1.0)" is cut to "next-server (v".
    return p.name.replace(/ \(v[\d.]*$/, '');
  }
  const name = p.name === 'MainThread' ? exe || p.name : p.name;
  if (p.args.startsWith('[')) return name;
  let script = '';
  for (let i = 1; i < words.length && !script; i++) {
    const w = words[i];
    if (w === '-m' || w === '-jar') script = words[i + 1] ?? '';
    else if (/^(-cp|-classpath|--class-path|-r|--require|--import|--loader|-W|-X)$/.test(w)) i++;
    else if (/^(-e|-c|--eval|-p|--print)$/.test(w)) return name;
    else if (w && !w.startsWith('-')) script = w;
  }
  if (!script) return name;
  const parts = script.split('/').filter(Boolean);
  const short = GENERIC.test(parts[parts.length - 1] ?? '')
    ? parts.slice(-2).join('/')
    : base(script);
  return `${name} ${short}`;
}

const SECRET =
  /((?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|auth)[\w-]*(?:=|\s+|:))(?!\/)(\S+)/gi;

/** The command line as shown: passwords in it are hidden (copying gives it whole). */
export const safeArgs = (args: string) =>
  args
    .replace(/(^|\s)(--?[\w-]+(?:=|\s+)\S+|[\w-]+=\S+)/g, (m) => m.replace(SECRET, '$1•••'))
    .replace(/(:\/\/[^\s:/@]*:)[^\s@]+@/g, '$1•••@');

export function stateText(state: string): string | null {
  if (/^Z/.test(state)) return tr('завершился, но не убран', 'finished, not cleaned up');
  if (/^D/.test(state)) return tr('ждёт диск или сеть', 'waiting for disk or network');
  if (/^T/i.test(state)) return tr('приостановлен', 'suspended');
  return null;
}

export type ProcGroup = {
  key: string;
  title: string;
  kind: 'container' | 'unit' | 'other';
  cpu: number;
  rss: number;
  /** Busiest first. */
  procs: Proc[];
};

/** Processes of one container, one service, or (outside of both) of one name. */
export function groupProcs(procs: Proc[], by: 'cpu' | 'mem'): ProcGroup[] {
  const groups = new Map<string, ProcGroup>();
  const weight = (a: { cpu: number; rss: number }, b: { cpu: number; rss: number }) =>
    by === 'cpu' ? b.cpu - a.cpu || b.rss - a.rss : b.rss - a.rss;
  for (const p of procs) {
    const kind = p.container ? 'container' : p.unit ? 'unit' : 'other';
    const title =
      p.container ??
      p.unit?.replace(/\.service$/, '') ??
      (/^sshd/.test(p.name) ? tr('Подключения по SSH', 'SSH connections') : procTitle(p));
    const key = `${kind}:${title}`;
    const g = groups.get(key) ?? { key, title, kind, cpu: 0, rss: 0, procs: [] };
    g.cpu += p.cpu;
    g.rss += p.rss;
    g.procs.push(p);
    groups.set(key, g);
  }
  for (const g of groups.values()) g.procs.sort(weight);
  return [...groups.values()].sort(weight);
}

// ---------- one process ----------

export type ProcDetail = {
  alive: boolean;
  exe?: string;
  cwd?: string;
  ports: string[];
  args?: string;
};

/** Where it was started from, its whole command line and the ports it listens on (Linux). */
export function detailCommand(pid: number) {
  return `export LC_ALL=C; P=/proc/${pid}
[ -d $P ] && echo alive=1
echo "exe=$(readlink $P/exe 2>/dev/null)"
echo "cwd=$(readlink $P/cwd 2>/dev/null)"
echo "args=$(tr '\\0\\n' '  ' < $P/cmdline 2>/dev/null | cut -c1-4000)"
ss -Hltunp 2>/dev/null | grep -F 'pid=${pid},' | awk '{ print "port=" $1 " " $5 }' | sort -u
echo __PD_OK__`;
}

export function parseDetail(r: { stdout: string }): ProcDetail {
  if (!r.stdout.includes('__PD_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  const get = (k: string) =>
    r.stdout.match(new RegExp(`^${k}=(.+)$`, 'm'))?.[1].trim() || undefined;
  const ports = [...r.stdout.matchAll(/^port=(\w+) (\S+):(\d+)$/gm)].map(
    ([, proto, addr, port]) => {
      const local = /^(127\.|\[::1\]|\[::ffff:127\.)/.test(addr);
      return `${port}${proto === 'udp' ? '/udp' : ''}${local ? tr(' (только сам сервер)', ' (this server only)') : ''}`;
    },
  );
  return {
    alive: get('alive') === '1',
    exe: get('exe'),
    cwd: get('cwd'),
    args: get('args'),
    ports: [...new Set(ports)],
  };
}

const WIN_CRITICAL =
  /^(csrss|wininit|winlogon|lsass|services|smss|System|Registry|Secure System|Memory Compression|fontdrvhost|LsaIso)$/i;

/** Processes the app refuses to end: init, the SSH server itself, Windows' core. */
export function protectedReason(p: Proc, plat?: ServerPlatform): string | null {
  if (isWindows(plat)) {
    if (p.pid <= 4 || WIN_CRITICAL.test(p.name))
      return tr(
        'Это системный процесс Windows — без него сервер упадёт',
        'This is a core Windows process — the server crashes without it',
      );
    if (p.name.toLowerCase() === 'sshd' && p.unit === 'sshd')
      return tr(
        'Это SSH-сервер: без него не получится подключиться',
        'This is the SSH server — you could not connect without it',
      );
    return null;
  }
  if (p.pid === 1)
    return tr(
      'Это init — без него сервер остановится',
      'This is init — the server stops without it',
    );
  if (p.kernel) return tr('Это поток ядра', 'This is a kernel thread');
  if (/^Z/.test(p.state))
    return tr(
      'Процесс уже завершился и не занимает память. Запись о нём исчезнет, когда её уберёт родительский процесс или его перезапустят.',
      'It has already finished and uses no memory. The entry goes away once its parent process collects it or is restarted.',
    );
  if (
    p.name === 'sshd' &&
    (p.ppid === 1 || p.unit === 'sshd' || p.unit === 'ssh.service' || p.unit === 'sshd.service')
  )
    return tr(
      'Это SSH-сервер: без него не получится подключиться',
      'This is the SSH server — you could not connect without it',
    );
  return null;
}

/** The server's network, or a VPN the app may come through. */
const NETWORK_PROC =
  /^(NetworkManager|systemd-network|dhclient|dhcpcd|wpa_supplicant|connmand|tailscaled|openvpn|zerotier-one|netbird|charon)/;

/** Ending these takes the server or the connection down for a while. */
export function riskyReason(p: Proc): string | null {
  if (p.mine)
    return tr(
      'Через это подключение работает само приложение: связь оборвётся и восстановится заново.',
      'The app itself works over this connection: it will drop and be opened again.',
    );
  if (NETWORK_PROC.test(p.name) && !p.container)
    return tr(
      'Через него работает сеть сервера или VPN. Если приложение потеряет доступ, сервер постарается вернуть его сам.',
      'The server’s network or VPN runs through it. If the app loses access, the server tries to restore it by itself.',
    );
  if (/^(svchost|spoolsv|WmiPrvSE|MsMpEng|explorer)$/i.test(p.name))
    return tr(
      'Это системный процесс Windows — его завершение может нарушить работу сервера.',
      'This is a Windows system process — ending it may break the server.',
    );
  if (
    /^(systemd|dbus|journald|systemd-|udevd|containerd|dockerd|openrc|supervise-daemon|devd|syslogd)/.test(
      p.name,
    )
  )
    return tr(
      'Это системный процесс — его завершение может нарушить работу сервера.',
      'This is a system process — ending it may break the server.',
    );
  if (/^sshd/.test(p.name))
    return tr(
      'Это SSH-сессия — если она ваша, связь оборвётся.',
      'This is an SSH session — if it is yours, the connection will drop.',
    );
  return null;
}

/**
 * Ends a process: TERM, wait up to 5 s; with `force` KILL right away.
 * Returns 'gone' or 'alive' (still running after TERM).
 */
async function endProcessRaw(server: Server, proc: Proc, force: boolean) {
  const { pid } = proc;
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(tr('Некорректный PID', 'Invalid PID'));
  const plat = platformOf(server);
  if (isWindows(plat)) {
    // Windows has no TERM for arbitrary processes: Stop-Process always ends it at once.
    const r = await runShell(
      server,
      psCommand(
        `$ErrorActionPreference = 'Stop'
if (-not (Get-Process -Id ${pid} -ErrorAction SilentlyContinue)) { '__GONE__'; exit 0 }
try { Stop-Process -Id ${pid} -Force } catch { $_.Exception.Message; exit 1 }
for ($i = 0; $i -lt 6; $i++) { Start-Sleep -Milliseconds 500; if (-not (Get-Process -Id ${pid} -ErrorAction SilentlyContinue)) { '__GONE__'; exit 0 } }
'__ALIVE__'`,
      ),
    );
    if (r.stdout.includes('__GONE__')) return 'gone';
    if (r.stdout.includes('__ALIVE__')) return 'alive';
    throw new Error(
      `${r.stdout}\n${r.stderr}`.trim() ||
        tr('Не удалось завершить процесс', 'Could not end the process'),
    );
  }
  // `sleep 0.5` isn't everywhere (old BusyBox builds): fall back to a whole second.
  const nap = 'sleep 0.5 2>/dev/null || sleep 1';
  const cmd = [
    'export LC_ALL=C',
    // The list is a few seconds old: the PID may belong to something else by now.
    `if [ -r /proc/${pid}/comm ] && [ "$(cat /proc/${pid}/comm)" != ${shq(proc.name)} ]; then echo __OTHER__; exit 0; fi`,
    // A finished process its parent hasn't collected still has a PID.
    `alive() { kill -0 ${pid} 2>/dev/null && ! grep -q '^State:[[:space:]]*Z' /proc/${pid}/status 2>/dev/null; }`,
    `kill -${force ? 'KILL' : 'TERM'} ${pid} 2>&1 || exit 0`,
    `for i in ${force ? '1 2 3 4' : '1 2 3 4 5 6 7 8 9 10'}; do alive || { echo __GONE__; exit 0; }; ${nap}; done`,
    'alive && echo __ALIVE__ || echo __GONE__',
  ].join('\n');
  const r = await runShell(server, cmd, { root: true });
  if (r.stdout.includes('__GONE__')) return 'gone';
  if (r.stdout.includes('__ALIVE__')) return 'alive';
  if (r.stdout.includes('__OTHER__'))
    throw new Error(
      tr(
        'Этого процесса уже нет, под его номером работает другой. Список сейчас обновится.',
        'This process is gone and its number belongs to another one. The list is being refreshed.',
      ),
    );
  if (/No such process/i.test(r.stdout + r.stderr)) return 'gone';
  throw new Error(
    `${r.stdout}\n${r.stderr}`.trim() ||
      tr('Не удалось завершить процесс', 'Could not end the process'),
  );
}

async function restartUnitRaw(server: Server, unit: string) {
  const plat = platformOf(server);
  if (isWindows(plat)) {
    if (!/^[\w@.$ -]+$/.test(unit))
      throw new Error(tr('Некорректное имя сервиса', 'Invalid service name'));
    const name = unit.replace(/'/g, "''");
    const r = await runShell(
      server,
      psCommand(
        `try { Restart-Service -Name '${name}' -Force -ErrorAction Stop; '__OK__' } catch { $_.Exception.Message }`,
      ),
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        r.stdout.trim().split('\n').slice(-3).join('\n') ||
          tr('Сервис не перезапустился', 'The service did not restart'),
      );
    return;
  }
  if (!/^[\w@.-]+$/.test(unit))
    throw new Error(tr('Некорректное имя сервиса', 'Invalid service name'));
  // systemd units come as "x.service"; OpenRC services by plain name.
  const cmd = /\.service$/.test(unit)
    ? `systemctl restart ${shq(unit)}`
    : serviceCommand(plat, 'restart', unit);
  const r = await runShell(server, `${cmd} 2>&1 && echo __OK__`, { root: true });
  if (!r.stdout.includes('__OK__'))
    throw new Error(
      r.stdout.trim().split('\n').slice(-3).join('\n') ||
        tr('Сервис не перезапустился', 'The service did not restart'),
    );
}

/** «3 д», «5 ч», «12 мин». */
export function ageText(sec: number) {
  if (sec >= 86400) return `${Math.floor(sec / 86400)} ${tr('д', 'd')}`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)} ${tr('ч', 'h')}`;
  if (sec >= 60) return `${Math.floor(sec / 60)} ${tr('мин', 'min')}`;
  return `${sec} ${tr('с', 's')}`;
}

// ---------- journalled entry points ----------

export function endProcess(server: Server, p: Proc, force: boolean) {
  return logged(
    server,
    force
      ? tr(`Процесс «${p.name}» остановлен принудительно`, `Process “${p.name}” force-stopped`)
      : tr(`Процесс «${p.name}» завершён`, `Process “${p.name}” ended`),
    () =>
      NETWORK_PROC.test(p.name) && !p.container
        ? withAccess(server, () => endProcessRaw(server, p, force))
        : endProcessRaw(server, p, force),
    `PID ${p.pid}`,
  );
}

export function restartUnit(server: Server, unit: string) {
  return logged(server, tr(`Перезапуск ${unit}`, `Restart ${unit}`), () =>
    restartUnitRaw(server, unit),
  );
}
