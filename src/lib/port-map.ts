import {
  exposure,
  isPrivate,
  KNOWN_PORTS,
  otherExposure,
  SENSITIVE,
  type Exposure,
  type Firewall,
  type OtherFirewall,
  type Port,
} from './firewall';
import { tr } from './i18n';
import { OWN_RULES_COMMAND, parseOwnRules, withOwnRules, type OwnRule } from './iptables';
import type { WebInfo } from './webserver';

/**
 * Port map: every listening TCP/UDP socket with what is behind it (process, systemd
 * unit, container, one of our projects) and which sites send traffic to it.
 *
 * Lines:  L proto local-address process pid unit
 *         S local-address service             (systemd sockets)
 *         U count                             (drop rules of others in DOCKER-USER)
 *         D container ports-column id         (docker ps)
 *         R rule                              (the app's own iptables rules)
 *         T domain port                       (our Traefik routes)
 */
export const PORT_MAP_COMMAND = String.raw`export LC_ALL=C
unit_of() { [ -n "$1" ] && [ -r "/proc/$1/cgroup" ] && sed -n 's#.*/\([^/]*\.\(service\|scope\)\)$#\1#p' "/proc/$1/cgroup" | tail -n 1; }
if command -v ss >/dev/null 2>&1; then
  # A server with many workers listens on the same address several times.
  ss -Hlntup 2>/dev/null | awk '{ k = $7; sub(/",pid=.*/, "", k) } !s[$1, $5, k]++' | while read -r proto st rq sq local peer proc; do
    # systemd keeps its end of a socket it handed over: the service is what matters.
    proc=$(printf '%s' "$proc" | sed 's/("systemd",pid=1,fd=[0-9]*),//')
    pid=$(printf '%s' "$proc" | sed -n 's/^users:(("[^"]*",pid=\([0-9]*\).*/\1/p')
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
  docker ps --no-trunc --format '{{.Names}}	{{.Ports}}	{{.ID}}' 2>/dev/null | sed 's/^/D	/'
fi
command -v systemctl >/dev/null 2>&1 && systemctl list-sockets --no-legend --no-pager --full 2>/dev/null | awk '$1 ~ /:[0-9]+$/ { print "S\t" $1 "\t" $3 }'
# Docker's traffic goes past ufw but through this chain: somebody may have limited it here.
n=$(PATH=$PATH:/usr/sbin:/sbin; iptables -S DOCKER-USER 2>/dev/null | grep -cE -- '-j (DROP|REJECT)'); [ "${'$'}{n:-0}" -gt 0 ] && echo "U	$n"
{ ${OWN_RULES_COMMAND}; } | sed 's/^/R	/'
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
  /** Container behind it: it publishes the port or runs in the host's network. */
  container?: string;
  /** Published by Docker: its rules let the traffic in before ufw sees it. */
  published?: boolean;
  /** The port inside the container. */
  inner?: number;
  /** One of our projects (sm-app-NAME.service). */
  app?: string;
};

export type PortMapData = {
  ports: MappedPort[];
  traefik: { domain: string; port: number }[];
  rules: OwnRule[];
  /** Hand-made rules limit what Docker publishes. */
  dockerFiltered: boolean;
};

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

type Published = { addr: string; port: number; inner: number; proto: string; name: string };

/** "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp" → published host ports. */
function publishedPorts(col: string, name: string): Published[] {
  const out: Published[] = [];
  for (const part of col.split(/,\s*/)) {
    const m = part.trim().match(/^(.*):(\d+)(?:-(\d+))?->(\d+)(?:-\d+)?\/(tcp|udp)$/);
    if (!m) continue;
    const from = Number(m[2]);
    const to = m[3] ? Number(m[3]) : from;
    for (let p = from; p <= to && p - from < 200; p++)
      out.push({
        addr: m[1].replace(/^\[|\]$/g, '') || '0.0.0.0',
        port: p,
        inner: Number(m[4]) + p - from,
        proto: m[5],
        name,
      });
  }
  return out;
}

export function parsePortMap(raw: string): PortMapData {
  const stdout = raw.replace(/\r/g, '');
  if (!stdout.includes('__PORTMAP_OK__'))
    throw new Error(tr('Сервер не вернул список портов', 'The server didn’t return the port list'));
  const map = new Map<string, MappedPort>();
  const published: Published[] = [];
  const names = new Map<string, string>();
  const sockets = new Map<string, string>();
  const traefik: { domain: string; port: number }[] = [];
  const lines = stdout.split('\n').map((l) => l.split('\t'));
  for (const f of lines) {
    if (f[0] === 'D' && f[1]) {
      published.push(...publishedPorts(f[2] ?? '', f[1]));
      if (f[3]) names.set(f[3].trim(), f[1]);
    } else if (f[0] === 'S' && f[2]) {
      const a = splitAddr(f[1]);
      if (a) sockets.set(String(a.port), f[2]);
    } else if (f[0] === 'T' && f[1] && /^\d+$/.test(f[2] ?? '')) {
      traefik.push({ domain: f[1], port: Number(f[2]) });
    }
  }
  /** One row per port and who holds it: two programs may share a port on different addresses. */
  const add = (p: Omit<MappedPort, 'local' | 'addresses'>, addr: string) => {
    const same = [...map.entries()].filter(([k]) => k.startsWith(`${p.proto}|${p.port}|`));
    const who = p.container ?? p.process;
    const prev = same.find(([, x]) => {
      const w = x.container ?? x.process;
      return w === who || !w || !who;
    })?.[1];
    if (!prev) {
      map.set(`${p.proto}|${p.port}|${who}`, { ...p, addresses: [addr], local: isLoopback(addr) });
      return;
    }
    if (!prev.addresses.includes(addr)) prev.addresses.push(addr);
    prev.local = prev.local && isLoopback(addr);
    prev.process ||= p.process;
    prev.pid ||= p.pid;
    prev.unit ??= p.unit;
    prev.app ??= p.app;
    prev.container ??= p.container;
    prev.published ||= p.published;
    prev.inner ??= p.inner;
  };
  const seen = new Set<Published>();
  for (const f of lines) {
    if (f[0] !== 'L') continue;
    const proto = f[1]?.startsWith('udp') ? 'udp' : f[1]?.startsWith('tcp') ? 'tcp' : null;
    const a = splitAddr(f[2] ?? '');
    if (!proto || !a) continue;
    const unitRaw = f[5]?.trim() || '';
    const cid = unitRaw.match(/^(?:docker|cri-containerd)-([0-9a-f]{12,64})\.scope$/)?.[1];
    let process = f[3] ?? '';
    let unit = /\.service$/.test(unitRaw) ? unitRaw : undefined;
    // The service isn't running yet: systemd waits for the first connection.
    if (process === 'systemd') unit = sockets.get(String(a.port)) ?? unit;
    const proxy = /docker-pr/.test(process);
    const here = published.filter((x) => x.port === a.port && x.proto === proto);
    const pub = proxy ? (here.find((x) => x.addr === a.addr) ?? here[0]) : undefined;
    if (pub) {
      seen.add(pub);
      process = 'docker-proxy';
      unit = undefined;
    }
    add(
      {
        proto,
        port: a.port,
        process,
        pid: Number(f[4]) || 0,
        unit,
        app: unit?.match(/^sm-app-(.+)\.service$/)?.[1],
        container: pub?.name ?? (cid ? names.get(cid) : undefined),
        ...(proxy && { published: true }),
        ...(pub && { inner: pub.inner }),
      },
      a.addr,
    );
  }
  // Published without docker-proxy (userland proxy off): no listener, the port still works.
  for (const x of published) {
    if (seen.has(x)) continue;
    add(
      {
        proto: x.proto as 'tcp' | 'udp',
        port: x.port,
        process: 'docker-proxy',
        pid: 0,
        container: x.name,
        published: true,
        inner: x.inner,
      },
      x.addr,
    );
  }
  return {
    ports: [...map.values()].sort((x, y) => x.port - y.port || x.proto.localeCompare(y.proto)),
    traefik,
    dockerFiltered: lines.some((f) => f[0] === 'U'),
    rules: parseOwnRules(
      lines
        .filter((f) => f[0] === 'R')
        .map((f) => f[1] ?? '')
        .join('\n'),
    ),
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

const WEB_SERVER =
  /^(nginx|openresty|caddy|apache2?|httpd|traefik|haproxy|lite(speed|httpd)|lsws|docker-pr)/;

/** Sites a web server's port answers for: they say "listen" or have the usual 80 and 443. */
export function sitesOn(p: MappedPort, web: WebInfo | null): string[] {
  if (p.local || p.proto !== 'tcp' || !WEB_SERVER.test(p.process)) return [];
  const out = new Set<string>();
  for (const s of web?.sites ?? []) {
    if (!s.enabled) continue;
    const listen = s.listen.map((l) => Number(l.match(/\d+$/)?.[0])).filter(Boolean);
    const on = listen.length ? listen.includes(p.port) : p.port === (s.ssl ? 443 : 80);
    if (on) for (const n of s.names) if (/^[^_*:].*\./.test(n)) out.add(n.replace(/:\d+$/, ''));
  }
  return [...out];
}

/**
 * Firewall verdict for a mapped port. `fw`: the agent's ufw status; `other`: a firewall the
 * app doesn't manage; `rules`: the app's own iptables rules, which go before both.
 */
export function portExposure(
  p: MappedPort,
  fw: Firewall | null,
  other: OtherFirewall | null = null,
  rules: OwnRule[] = [],
): Exposure {
  if (p.local) return 'local';
  // The most reachable of its addresses decides.
  const addr =
    p.addresses.find((a) => !isLoopback(a) && !isPrivate(a)) ??
    p.addresses.find((a) => !isLoopback(a)) ??
    p.addresses[0];
  const port: Port = {
    proto: p.proto,
    address: addr,
    port: p.port,
    process: p.published ? 'docker-proxy' : p.process,
    pid: p.pid,
  };
  const base = other ? otherExposure(port, other) : exposure(port, fw).kind;
  return withOwnRules(base, p, rules);
}

/**
 * Docker publishes the port to everyone although ufw has a rule limiting it: the owner
 * believes it is closed.
 */
export const ufwBypassed = (p: MappedPort, kind: Exposure, fw: Firewall | null) =>
  kind === 'docker' &&
  ((x) => !!x.rule && (x.kind === 'blocked' || x.kind === 'restricted'))(
    exposure({ proto: p.proto, port: p.port, address: '0.0.0.0', process: '', pid: 0 }, fw),
  );

/** What should not face the internet: by the port, or by the port inside the container. */
export const isSensitive = (p: MappedPort) =>
  SENSITIVE.has(p.port) || (p.inner != null && SENSITIVE.has(p.inner));

/** What usually works on the port; inside the container, when it's published under another. */
export function portService(p: MappedPort): string | undefined {
  if (p.proto === 'udp' && p.port === 443) return 'HTTP/3';
  const known = (port: number) =>
    p.proto === 'tcp' && KNOWN_PORTS[port] === 'VXLAN' ? undefined : KNOWN_PORTS[port];
  return (p.inner != null && p.inner !== p.port ? known(p.inner) : undefined) ?? known(p.port);
}

const NOT_WEB =
  /^(sshd?|systemd|systemd-resolve|dnsmasq|named|chronyd|ntpd|postgres|postmaster|mysqld|mariadbd|redis-server|valkey-server|mongod|memcached|beam\.smp|turnserver|containerd|master|dovecot|exim4?|smbd|rpcbind)$/;
const NOT_WEB_PORTS = new Set([
  21, 22, 23, 25, 53, 110, 143, 445, 465, 587, 993, 995, 1433, 2049, 3306, 3389, 3478, 4789, 5432,
  5672, 6379, 9042, 11211, 27017,
]);

/** Might a browser open it? */
export const maybeWeb = (p: MappedPort) =>
  p.proto === 'tcp' &&
  !NOT_WEB.test(p.process) &&
  !NOT_WEB_PORTS.has(p.inner ?? p.port) &&
  !NOT_WEB_PORTS.has(p.port);

/** Address to reach it at from the server itself. */
export function innerHost(p: MappedPort): string {
  if (p.addresses.some((a) => a === '0.0.0.0' || a === '::' || a === '127.0.0.1'))
    return '127.0.0.1';
  return p.addresses.find((a) => !a.includes(':')) ?? p.addresses[0];
}

/** Who is behind the port, for the row title. */
export function portOwner(p: MappedPort): string {
  if (p.app) return tr(`проект ${p.app}`, `project ${p.app}`);
  if (p.container) return tr(`контейнер ${p.container}`, `container ${p.container}`);
  if (p.unit) return p.unit.replace(/\.(service|socket)$/, '');
  // No process at all: WireGuard, VXLAN and NFS live in the kernel.
  return p.process || portService(p) || tr('ядро системы', 'system kernel');
}

/** A free TCP port at or above `from` that nothing listens on and no site uses. */
export function freePort(taken: Iterable<number>, from = 3000): number {
  const used = new Set(taken);
  let p = from;
  while (used.has(p) && p < 65535) p++;
  return p;
}
