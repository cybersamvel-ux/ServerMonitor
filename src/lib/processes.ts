/**
 * Processes over plain SSH: current CPU (from two /proc samples a second
 * apart, like top), memory, owner, the systemd/OpenRC service or Docker
 * container a process belongs to; ending one (TERM, then KILL).
 * FreeBSD: ps (no /proc). Windows: PowerShell, two CPU-time samples.
 */
import { runShell, shq } from './agent';
import type { Server } from './servers';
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
};

export type ProcList = {
  procs: Proc[];
  cores: number;
  memTotal: number;
  /** Sum of CPU of all processes, % of the whole machine. */
  cpuTotal: number;
};

export const PROC_COMMAND = String.raw`export LC_ALL=C
HZ=$(getconf CLK_TCK 2>/dev/null || echo 100)
A=/tmp/sm-ps.$$
cat /proc/[0-9]*/stat > $A.1 2>/dev/null; sleep 1; cat /proc/[0-9]*/stat > $A.2 2>/dev/null
echo "cores=$(nproc 2>/dev/null || echo 1) mem=$(awk '/^MemTotal:/{print $2}' /proc/meminfo) hz=$HZ"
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
awk -v hz="$HZ" -v up="$UP" 'NR == FNR { split($0, z, "\t"); split(z[1], a, " "); p = a[1]; cpu[p] = a[4] * 100 / hz; pp[p] = a[2]; st[p] = a[3]; age[p] = int(up - a[5] / hz); cm[p] = z[2]; next }
  ($1 in cpu) { pid = $1; user = $2; rss = $3; $1 = ""; $2 = ""; $3 = ""; sub(/^ +/, ""); args = substr($0, 1, 300); gsub(/\t/, " ", args);
    printf "P\t%d\t%d\t%s\t%.1f\t%d\t%d\t%s\t%s\t%s\n", pid, pp[pid], user, cpu[pid], rss * 1024, age[pid], st[pid], cm[pid], args }' $A.cpu $A.ps > $A.out
# The service / container of the busiest 80 (by CPU and by memory).
{ sort -t"$(printf '\t')" -k5 -rn $A.out | head -60; sort -t"$(printf '\t')" -k6 -rn $A.out | head -40; } | cut -f2 | sort -un | while read -r p; do
  cg=$(cat /proc/$p/cgroup 2>/dev/null | tr '\n' ' ')
  u=$(echo "$cg" | grep -oE '[A-Za-z0-9@._-]+\.service' | tail -1)
  [ -z "$u" ] && u=$(echo "$cg" | grep -oE 'openrc\.[A-Za-z0-9@._-]+' | tail -1 | cut -d. -f2-)
  c=$(echo "$cg" | grep -oE '(docker[-/]|containerd[-/]|libpod-|crio-)[0-9a-f]{12,64}' | grep -oE '[0-9a-f]{12,64}' | tail -1 | cut -c1-12)
  [ -n "$u$c" ] && printf 'U\t%s\t%s\t%s\n' "$p" "$u" "$c"
done
if [ -n "$(command -v docker)" ]; then docker ps --format '{{.ID}} {{.Names}}' 2>/dev/null | sed 's/^/C /'; fi
cat $A.out
rm -f $A.1 $A.2 $A.cpu $A.ps $A.out $A.cmd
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
      const kernel = Number(ppid) === 2 || p === 2 || !args || args.startsWith('[');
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
    if (u?.cid) p.container = names.get(u.cid) ?? u.cid;
    else if (u?.unit && !/^(session-|user@|init\.scope)/.test(u.unit)) p.unit = u.unit;
  }
  const cpuTotal = Math.min(100, procs.reduce((s, p) => s + p.cpu, 0) / cores);
  return { procs, cores, memTotal, cpuTotal };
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

/** Ending these takes the server or the connection down for a while. */
export function riskyReason(p: Proc): string | null {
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
async function endProcessRaw(server: Server, pid: number, force: boolean) {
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
  const cmd = force
    ? `kill -KILL ${pid} 2>&1 || exit 0; ${nap}; kill -0 ${pid} 2>/dev/null && echo __ALIVE__ || echo __GONE__`
    : `kill -TERM ${pid} 2>&1 || exit 0; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 ${pid} 2>/dev/null || { echo __GONE__; exit 0; }; ${nap}; done; echo __ALIVE__`;
  const r = await runShell(server, cmd, { root: true });
  if (r.stdout.includes('__GONE__')) return 'gone';
  if (r.stdout.includes('__ALIVE__')) return 'alive';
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

export function endProcess(server: Server, pid: number, force: boolean) {
  return logged(
    server,
    force
      ? tr('Процесс убит (KILL)', 'Process killed (KILL)')
      : tr('Процесс завершён (TERM)', 'Process ended (TERM)'),
    () => endProcessRaw(server, pid, force),
    `PID ${pid}`,
  );
}

export function restartUnit(server: Server, unit: string) {
  return logged(server, tr(`Перезапуск ${unit}`, `Restart ${unit}`), () =>
    restartUnitRaw(server, unit),
  );
}
