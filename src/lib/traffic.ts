/**
 * Network traffic from /proc/net/dev (FreeBSD: netstat -ib; Windows:
 * Get-NetAdapterStatistics) and established connections from `ss`
 * (sockstat, netstat, Get-NetTCPConnection).
 */
import { KNOWN_PORTS } from './firewall';
import { isEn, tr } from './i18n';
import { isWindows, psCommand, type ServerPlatform } from './platform';

/** Decimal comma in Russian, point in English. */
const dec = (s: string) => (isEn ? s : s.replace('.', ','));

export type Iface = { name: string; rx: number; tx: number };
export type Conn = { local: string; localPort: number; peer: string; peerIp: string };
export type Rate = { rx: number; tx: number }; // bytes/s
export type TrafficSample = {
  at: number;
  ifaces: Iface[];
  /** Speed per interface, measured over ~1 s inside one command. */
  rates: Record<string, Rate>;
  conns: Conn[] | null;
  /** Ports the server listens on, with the program's name when known; null = unknown. */
  listen: Map<number, string> | null;
  /** Interfaces whose traffic is already counted elsewhere (bridge/bond ports, VLANs). */
  nested: string[];
};

/** "port program" of every listening TCP socket. */
const LISTEN = String.raw`if command -v ss >/dev/null 2>&1; then
ss -Htlnp 2>/dev/null | awk '{ p = $4; sub(/.*:/, "", p); n = ""; if (index($0, "users:((\"")) { n = $0; sub(/.*users:\(\("/, "", n); sub(/".*/, "", n) } print p, n }'
elif command -v sockstat >/dev/null 2>&1; then sockstat -46l -P tcp 2>/dev/null | awk 'NR > 1 { p = $6; sub(/.*:/, "", p); print p, $2 }'
elif command -v netstat >/dev/null 2>&1; then netstat -tlnp 2>/dev/null | awk '$6 == "LISTEN" { p = $4; sub(/.*:/, "", p); n = $7; sub(/^[0-9]*\//, "", n); print p, n }'
fi | sort -u`;

/**
 * Reads the counters twice, a second apart, so every answer carries a
 * speed of its own — no state between polls needed.
 */
export const TRAFFIC_COMMAND = [
  // FreeBSD has no /proc: the link rows of netstat -ib, in /proc/net/dev's shape.
  'dev() { if [ -r /proc/net/dev ]; then cat /proc/net/dev; else netstat -ibn -f link 2>/dev/null | awk \'NR > 1 && !seen[$1]++ { print $1 ": " $(NF-4) " 0 0 0 0 0 0 0 " $(NF-1) }\'; fi; }',
  // Recv-Q Send-Q Local Peer
  'conns() { if command -v ss >/dev/null 2>&1; then ss -Htn state established 2>/dev/null || echo __NOSS__; ' +
    "elif command -v sockstat >/dev/null 2>&1; then sockstat -46c -P tcp 2>/dev/null | awk 'NR > 1 { print 0, 0, $6, $7 }'; " +
    'elif command -v netstat >/dev/null 2>&1; then netstat -tn 2>/dev/null | awk \'$6 == "ESTABLISHED" { print 0, 0, $4, $5 }\'; ' +
    'else echo __NOSS__; fi; }',
  'echo "__T1__ $(date +%s%N)"',
  'dev',
  'sleep 1',
  'echo "__T2__ $(date +%s%N)"',
  'dev',
  // Ports of a bridge or bond and VLANs on top of an interface carry traffic already
  // counted on the bridge/bond/parent: summing them would double the speed.
  'echo __SLAVES__',
  'for d in /sys/class/net/*; do [ -e "$d/master" ] && echo "${d##*/}"; done 2>/dev/null',
  "[ -r /proc/net/vlan/config ] && awk -F'|' 'NR > 2 { gsub(/ /, \"\", $1); print $1 }' /proc/net/vlan/config",
  'echo __SS__',
  'conns',
  'echo __LISTEN__',
  LISTEN,
].join('\n');

/** Windows: the same sections; names lose spaces so they parse like Unix ones. */
const WIN_TRAFFIC = String.raw`[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
function dev { Get-NetAdapterStatistics | ForEach-Object { ($_.Name -replace '[\s:]', '_') + ': ' + $_.ReceivedBytes + ' 0 0 0 0 0 0 0 ' + $_.SentBytes } }
'__T1__ ' + ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() * 1000000)
dev
Start-Sleep -Seconds 1
'__T2__ ' + ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() * 1000000)
dev
'__SS__'
Get-NetTCPConnection -State Established | Where-Object { $_.RemoteAddress -ne '127.0.0.1' -and $_.RemoteAddress -ne '::1' } | ForEach-Object { '0 0 ' + $_.LocalAddress + ':' + $_.LocalPort + ' ' + $_.RemoteAddress + ':' + $_.RemotePort }
'__LISTEN__'
$names = @{}
Get-Process | ForEach-Object { $names[[int]$_.Id] = $_.ProcessName }
Get-NetTCPConnection -State Listen | ForEach-Object { "$($_.LocalPort) $($names[[int]$_.OwningProcess])" } | Sort-Object -Unique`;

/** The traffic command for this server's OS (unknown → Unix). */
export function trafficCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_TRAFFIC) : TRAFFIC_COMMAND;
}

function splitHostPort(s: string): [string, number] {
  const i = s.lastIndexOf(':');
  const host = s
    .slice(0, i)
    .replace(/^\[|\]$/g, '')
    .replace(/^::ffff:/, '');
  return [host, Number(s.slice(i + 1))];
}

function parseDev(text: string): Iface[] {
  const ifaces: Iface[] = [];
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m) continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9) continue;
    ifaces.push({ name: m[1], rx: f[0], tx: f[8] });
  }
  return ifaces;
}

/** Nanoseconds from `date +%s%N`; busybox prints a literal N, then it's whole seconds. */
function stamp(line: string | undefined) {
  const v = line?.trim() ?? '';
  if (/^\d{16,}$/.test(v)) return Number(v) / 1e9;
  const sec = v.match(/^(\d+)/);
  return sec ? Number(sec[1]) : NaN;
}

export function parseTraffic(r: { stdout: string }): TrafficSample {
  const [devAll, sockets = ''] = r.stdout.split('__SS__');
  const [ss, listening = ''] = sockets.split('__LISTEN__');
  const [devs, slaves = ''] = devAll.split('__SLAVES__');
  const nested = slaves
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[\w.@-]+$/.test(l));
  const [, first = '', second = ''] = devs.split(/__T[12]__/);
  const t1 = stamp(first.split('\n')[0]);
  const t2 = stamp(second.split('\n')[0]);
  const dt = t2 > t1 && t2 - t1 < 10 ? t2 - t1 : 1;
  const a = parseDev(first);
  const ifaces = parseDev(second);
  const rates: Record<string, Rate> = {};
  for (const i of ifaces) {
    const p = a.find((x) => x.name === i.name);
    if (p)
      rates[i.name] = { rx: Math.max(0, (i.rx - p.rx) / dt), tx: Math.max(0, (i.tx - p.tx) / dt) };
  }
  let conns: Conn[] | null = [];
  if (ss.includes('__NOSS__')) conns = null;
  else {
    for (const line of ss.replace(/\r/g, '').trim().split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f.length < 4) continue;
      const [lh, lp] = splitHostPort(f[2]);
      const [ph] = splitHostPort(f[3]);
      conns.push({ local: lh, localPort: lp, peer: f[3], peerIp: ph });
    }
  }
  const listen = new Map<number, string>();
  for (const line of listening.replace(/\r/g, '').split('\n')) {
    const m = line.trim().match(/^(\d+)\s*(.*)$/);
    if (m) listen.set(Number(m[1]), m[2] || listen.get(Number(m[1])) || '');
  }
  return { at: Date.now(), ifaces, rates, conns, nested, listen: listen.size ? listen : null };
}

const peerPort = (c: Conn) => splitHostPort(c.peer)[1];
const isLoopback = (ip: string) => ip.startsWith('127.') || ip === '::1';

export type ServiceConns = { port: number; name: string; count: number };
export type PeerConns = {
  ip: string;
  count: number;
  /** What the address is connected to on this server. */
  uses: string[];
  /** What this server has opened there. */
  opened: string[];
};

/** Who is connected to which service, and where the server itself is connected. */
export function groupConns(s: Pick<TrafficSample, 'conns' | 'listen'>) {
  const conns = (s.conns ?? []).filter((c) => !isLoopback(c.peerIp));
  // Without the list of listening ports the usual range of outgoing ones tells them apart.
  const isIncoming = (c: Conn) => (s.listen ? s.listen.has(c.localPort) : c.localPort < 32768);
  const portName = (port: number) => KNOWN_PORTS[port] ?? s.listen?.get(port) ?? '';
  const services = new Map<number, number>();
  const peers = new Map<string, { count: number; uses: Set<string>; opened: Set<string> }>();
  let incoming = 0;
  for (const c of conns) {
    const p = peers.get(c.peerIp) ?? { count: 0, uses: new Set(), opened: new Set() };
    peers.set(c.peerIp, p);
    p.count++;
    if (isIncoming(c)) {
      incoming++;
      services.set(c.localPort, (services.get(c.localPort) ?? 0) + 1);
      p.uses.add(portName(c.localPort) || String(c.localPort));
    } else p.opened.add(KNOWN_PORTS[peerPort(c)] ?? String(peerPort(c)));
  }
  return {
    total: conns.length,
    incoming,
    outgoing: conns.length - incoming,
    // Equal counts in a fixed order: the list is redrawn every few seconds.
    services: [...services]
      .map(([port, count]): ServiceConns => ({ port, name: portName(port), count }))
      .sort((a, b) => b.count - a.count || a.port - b.port),
    peers: [...peers]
      .map(([ip, p]): PeerConns => ({
        ip,
        count: p.count,
        uses: [...p.uses],
        opened: [...p.opened],
      }))
      .sort((a, b) => b.count - a.count || (a.ip < b.ip ? -1 : 1)),
  };
}

/** Interfaces worth showing: no loopback and no per-container veth pairs. */
export const isMainIface = (n: string) =>
  !/^lo\d*$/.test(n) && !/^veth/.test(n) && !/^Loopback/i.test(n);
export const isVirtual = (n: string) =>
  /^(docker|br-|virbr|cni|flannel|cali|tun|tap|wg|tailscale|bridge|epair|vEthernet|vnet)/i.test(n);

export const isPrivateIp = (ip: string) =>
  /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fe80:|fc|fd)/i.test(ip);

/** "12,5 МБ/с" style speed. */
export function formatRate(bytesPerSec: number) {
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} ${tr('Б/с', 'B/s')}`;
  const units = isEn ? ['KB/s', 'MB/s', 'GB/s'] : ['КБ/с', 'МБ/с', 'ГБ/с'];
  let v = bytesPerSec / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${dec(v.toFixed(v < 10 ? 1 : 0))} ${units[i]}`;
}

/** Megabits, the unit hosting plans use. */
export function formatMbit(bytesPerSec: number) {
  const mbit = (bytesPerSec * 8) / 1_000_000;
  return `${mbit < 10 ? dec(mbit.toFixed(1)) : Math.round(mbit)} ${tr('Мбит/с', 'Mbit/s')}`;
}

/** Bits per second in the unit that fits: an idle server is not «0,0 Мбит/с». */
export function formatSpeed(bytesPerSec: number) {
  const kbit = (bytesPerSec * 8) / 1000;
  if (kbit < 1000) return `${Math.round(kbit)} ${tr('Кбит/с', 'Kbit/s')}`;
  const [v, unit] =
    kbit < 1e6 ? [kbit / 1e3, tr('Мбит/с', 'Mbit/s')] : [kbit / 1e6, tr('Гбит/с', 'Gbit/s')];
  return `${v < 10 ? dec(v.toFixed(1)) : Math.round(v)} ${unit}`;
}

// ---------- billing period ----------

export type DayTotal = { date: string; rx: number; tx: number };

const DAY = 864e5;
const midnight = (iso: string) => new Date(`${iso}T00:00:00`).getTime();

/**
 * Traffic by the end of the period at the pace seen so far; null while less than a day
 * has been counted. `since` (ms): when the agent began to count.
 */
export function forecast(
  o: { used: number; periodStart: string; periodEnd: string; since: number },
  now: number,
) {
  const counted = now - Math.max(midnight(o.periodStart), o.since);
  if (counted < DAY) return null;
  return o.used + (o.used / counted) * Math.max(0, midnight(o.periodEnd) - now);
}

/** The last `n` days up to the newest one; days the agent was off are there with zeroes. */
export function lastDays(days: DayTotal[], n: number): DayTotal[] {
  if (!days.length) return [];
  const known = new Map(days.map((d) => [d.date, d]));
  const out: DayTotal[] = [];
  const d = new Date(`${days[days.length - 1].date}T12:00:00Z`);
  for (; out.length < n; d.setUTCDate(d.getUTCDate() - 1)) {
    const date = d.toISOString().slice(0, 10);
    if (date < days[0].date) break;
    out.unshift(known.get(date) ?? { date, rx: 0, tx: 0 });
  }
  return out;
}
