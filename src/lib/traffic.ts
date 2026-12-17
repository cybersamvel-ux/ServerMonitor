/**
 * Network traffic from /proc/net/dev (FreeBSD: netstat -ib; Windows:
 * Get-NetAdapterStatistics) and established connections from `ss`
 * (sockstat, netstat, Get-NetTCPConnection).
 */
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
  /** Interfaces whose traffic is already counted elsewhere (bridge/bond ports, VLANs). */
  nested: string[];
};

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
Get-NetTCPConnection -State Established | Where-Object { $_.RemoteAddress -ne '127.0.0.1' -and $_.RemoteAddress -ne '::1' } | ForEach-Object { '0 0 ' + $_.LocalAddress + ':' + $_.LocalPort + ' ' + $_.RemoteAddress + ':' + $_.RemotePort }`;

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
  const [devAll, ss = ''] = r.stdout.split('__SS__');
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
  return { at: Date.now(), ifaces, rates, conns, nested };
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
