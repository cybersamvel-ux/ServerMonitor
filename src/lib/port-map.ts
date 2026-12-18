import { exposure, type Exposure, type Firewall, type Port } from './firewall';
import { tr } from './i18n';
import type { WebInfo } from './webserver';

/**
 * Port map: every listening TCP/UDP socket with what is behind it (process, systemd
 * unit, container, one of our projects) and which sites send traffic to it.
 *
 * Lines:  L proto local-address process pid unit
 *         D container ports-column            (docker ps)
 *         T domain port                       (our Traefik routes)
 */
export const PORT_MAP_COMMAND = String.raw`export LC_ALL=C
unit_of() { [ -n "$1" ] && [ -r "/proc/$1/cgroup" ] && sed -n 's#.*/\([^/]*\.\(service\|scope\)\)$#\1#p' "/proc/$1/cgroup" | tail -n 1; }
if command -v ss >/dev/null 2>&1; then
  ss -Hlntup 2>/dev/null | while read -r proto st rq sq local peer proc; do
    pid=$(printf '%s' "$proc" | sed -n 's/.*pid=\([0-9]*\).*/\1/p')
    name=$(printf '%s' "$proc" | sed -n 's/^users:(("\([^"]*\)".*/\1/p')
    printf 'L\t%s\t%s\t%s\t%s\t%s\n' "$proto" "$local" "$name" "$pid" "$(unit_of "$pid")"
  done
else
  netstat -lntup 2>/dev/null | awk '$1 ~ /^(tcp|udp)/ { pp = "-/-"; for (i = 6; i <= NF; i++) if ($i ~ /^[0-9]+\//) { pp = $i; break } split(pp, a, "/"); sub(/:$/, "", a[2]); print $1, $4, a[2], a[1] }' | while read -r proto local name pid; do
    [ "$pid" = "-" ] && pid=""
    printf 'L\t%s\t%s\t%s\t%s\t%s\n' "$proto" "$local" "$name" "$pid" "$(unit_of "$pid")"
  done
fi
if command -v docker >/dev/null 2>&1; then
  docker ps --format '{{.Names}}	{{.Ports}}' 2>/dev/null | sed 's/^/D	/'
fi
for f in /opt/traefik/dynamic/sm-*.yml; do
  [ -f "$f" ] || continue
  sed -n 's/^# ServerMonitor: \([^ ]*\) -> .*:\([0-9][0-9]*\).*$/T	\1	\2/p' "$f" | head -n 1
done
echo __PORTMAP_OK__`;

export type MappedPort = {
  proto: 'tcp' | 'udp';
  port: number;
  /** Every address it listens on (IPv4 and IPv6 merge into one row). */
  addresses: string[];
  /** Only on loopback: unreachable from outside. */
  local: boolean;
  process: string;
  pid: number;
  /** systemd unit, e.g. "nginx.service"; "docker-….scope" is not kept. */
  unit?: string;
  /** Container that publishes it. */
  container?: string;
  /** One of our projects (sm-app-NAME.service). */
  app?: string;
};

export type PortMapData = { ports: MappedPort[]; traefik: { domain: string; port: number }[] };

const isLoopback = (a: string) => a === '::1' || a.startsWith('127.') || a === 'localhost';

/** "0.0.0.0:80", "[::]:80", "*:80", "127.0.0.1%lo:53" → address, port. */
function splitAddr(s: string): { addr: string; port: number } | null {
  const m = s.match(/^(.*)[:.](\d+)$/);
  if (!m) return null;
  const addr = m[1]
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .replace(/^\*$/, '0.0.0.0');
  return { addr, port: Number(m[2]) };
}

/** "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp" → published host ports. */
function publishedPorts(col: string): { addr: string; port: number; proto: string }[] {
  const out: { addr: string; port: number; proto: string }[] = [];
  for (const part of col.split(/,\s*/)) {
    const m = part.trim().match(/^(.*):(\d+)(?:-(\d+))?->\d+(?:-\d+)?\/(tcp|udp)$/);
    if (!m) continue;
    const from = Number(m[2]);
    const to = m[3] ? Number(m[3]) : from;
    for (let p = from; p <= to && p - from < 200; p++)
      out.push({ addr: m[1].replace(/^\[|\]$/g, ''), port: p, proto: m[4] });
  }
  return out;
}

export function parsePortMap(raw: string): PortMapData {
  const stdout = raw.replace(/\r/g, '');
  if (!stdout.includes('__PORTMAP_OK__'))
    throw new Error(tr('Сервер не вернул список портов', 'The server didn’t return the port list'));
  const map = new Map<string, MappedPort>();
  const containers = new Map<string, string>();
  const traefik: { domain: string; port: number }[] = [];
  const lines = stdout.split('\n');
  for (const line of lines) {
    const f = line.split('\t');
    if (f[0] === 'D' && f[1]) {
      for (const p of publishedPorts(f[2] ?? '')) containers.set(`${p.proto}|${p.port}`, f[1]);
    } else if (f[0] === 'T' && f[1] && /^\d+$/.test(f[2] ?? '')) {
      traefik.push({ domain: f[1], port: Number(f[2]) });
    }
  }
  for (const line of lines) {
    const f = line.split('\t');
    if (f[0] !== 'L') continue;
    const proto = f[1]?.startsWith('udp') ? 'udp' : f[1]?.startsWith('tcp') ? 'tcp' : null;
    const a = splitAddr(f[2] ?? '');
    if (!proto || !a) continue;
    const key = `${proto}|${a.port}`;
    const unitRaw = f[5]?.trim() || '';
    const unit = /\.service$/.test(unitRaw) ? unitRaw : undefined;
    const app = unit?.match(/^sm-app-(.+)\.service$/)?.[1];
    const prev = map.get(key);
    if (prev) {
      if (!prev.addresses.includes(a.addr)) prev.addresses.push(a.addr);
      prev.local = prev.local && isLoopback(a.addr);
      if (!prev.process && f[3]) prev.process = f[3];
      prev.unit ??= unit;
      prev.app ??= app;
      continue;
    }
    map.set(key, {
      proto,
      port: a.port,
      addresses: [a.addr],
      local: isLoopback(a.addr),
      process: f[3] ?? '',
      pid: Number(f[4]) || 0,
      unit,
      app,
      container: containers.get(key),
    });
  }
  // Published without docker-proxy (userland proxy off): no listener, the port still works.
  for (const [key, name] of containers) {
    if (map.has(key)) continue;
    const [proto, port] = key.split('|');
    map.set(key, {
      proto: proto as 'tcp' | 'udp',
      port: Number(port),
      addresses: ['0.0.0.0'],
      local: false,
      process: 'docker',
      pid: 0,
      container: name,
    });
  }
  return {
    ports: [...map.values()].sort((x, y) => x.port - y.port || x.proto.localeCompare(y.proto)),
    traefik,
  };
}

/** Host:port a proxy target points at, when it's this server. "http://127.0.0.1:3000/" → 3000. */
export function localTargetPort(target: string): number | null {
  const t = target.trim().replace(/^(https?|h2c|wss?):\/\//, '');
  const m = t.match(/^(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|::1)?:(\d+)(\/.*)?$/);
  return m ? Number(m[2]) : null;
}

/** Sites (by their names) that proxy to each local port. */
export function domainsByPort(
  web: WebInfo | null,
  traefik: PortMapData['traefik'],
): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const add = (port: number, name: string) => {
    const list = out.get(port) ?? [];
    if (!list.includes(name)) list.push(name);
    out.set(port, list);
  };
  for (const s of web?.sites ?? []) {
    if (!s.enabled) continue;
    for (const p of s.proxies) {
      const port = localTargetPort(p.split(/\s+/)[0]);
      if (port) for (const n of s.names.length ? s.names : [s.file]) add(port, n);
    }
  }
  for (const t of traefik) add(t.port, t.domain);
  return out;
}

/** Firewall verdict for a mapped port (agent's firewall status; none → by address). */
export function portExposure(p: MappedPort, fw: Firewall | null): Exposure {
  if (p.local) return 'local';
  if (p.container && fw?.backend === 'ufw') return 'docker';
  const addr = p.addresses.find((a) => !isLoopback(a)) ?? p.addresses[0];
  const port: Port = {
    proto: p.proto,
    address: addr,
    port: p.port,
    process: p.process,
    pid: p.pid,
  };
  return exposure(port, fw).kind;
}

/** Who is behind the port, for the row title. */
export function portOwner(p: MappedPort): string {
  if (p.app) return tr(`проект ${p.app}`, `project ${p.app}`);
  if (p.container) return tr(`контейнер ${p.container}`, `container ${p.container}`);
  if (p.unit) return p.unit.replace(/\.service$/, '');
  return p.process || tr('неизвестный процесс', 'unknown process');
}

/** A free TCP port at or above `from` that nothing listens on and no site uses. */
export function freePort(taken: Iterable<number>, from = 3000): number {
  const used = new Set(taken);
  let p = from;
  while (used.has(p) && p < 65535) p++;
  return p;
}
