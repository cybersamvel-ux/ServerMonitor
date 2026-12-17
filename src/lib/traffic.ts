/** Network traffic from /proc/net/dev and established connections from `ss`. */
import type { ShellResult } from './shell-query';

export type Iface = { name: string; rx: number; tx: number };
export type Conn = { local: string; localPort: number; peer: string; peerIp: string };
export type TrafficSample = { at: number; ifaces: Iface[]; conns: Conn[] | null };

export const TRAFFIC_COMMAND = [
  'cat /proc/net/dev',
  'echo __SS__',
  // Recv-Q Send-Q Local Peer
  '(ss -Htn state established 2>/dev/null || echo __NOSS__)',
].join('; ');

function splitHostPort(s: string): [string, number] {
  const i = s.lastIndexOf(':');
  const host = s
    .slice(0, i)
    .replace(/^\[|\]$/g, '')
    .replace(/^::ffff:/, '');
  return [host, Number(s.slice(i + 1))];
}

export function parseTraffic(r: ShellResult): TrafficSample {
  const [dev, ss = ''] = r.stdout.split('__SS__');
  const ifaces: Iface[] = [];
  for (const line of dev.split('\n')) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m) continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9) continue;
    ifaces.push({ name: m[1], rx: f[0], tx: f[8] });
  }
  let conns: Conn[] | null = [];
  if (ss.includes('__NOSS__')) conns = null;
  else {
    for (const line of ss.trim().split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f.length < 4) continue;
      const [lh, lp] = splitHostPort(f[2]);
      const [ph] = splitHostPort(f[3]);
      conns.push({ local: lh, localPort: lp, peer: f[3], peerIp: ph });
    }
  }
  return { at: Date.now(), ifaces, conns };
}

/** Interfaces worth showing: no loopback and no per-container veth pairs. */
export const isMainIface = (n: string) => n !== 'lo' && !/^veth/.test(n);
export const isVirtual = (n: string) =>
  /^(docker|br-|virbr|cni|flannel|cali|tun|tap|wg|tailscale)/.test(n);

export const isPrivateIp = (ip: string) =>
  /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fe80:|fc|fd)/i.test(ip);

/** "12,5 МБ/с" style speed. */
export function formatRate(bytesPerSec: number) {
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} Б/с`;
  const units = ['КБ/с', 'МБ/с', 'ГБ/с'];
  let v = bytesPerSec / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0).replace('.', ',')} ${units[i]}`;
}

/** Megabits, the unit hosting plans use. */
export function formatMbit(bytesPerSec: number) {
  const mbit = (bytesPerSec * 8) / 1_000_000;
  return `${mbit < 10 ? mbit.toFixed(1).replace('.', ',') : Math.round(mbit)} Мбит/с`;
}
