/** Understanding ufw rules and listening ports for the firewall screen. */
import { tr } from './i18n';
import { inSubnet } from './ip';

export type Port = { proto: string; address: string; port: number; process: string; pid: number };
export type FwRule = {
  num: number;
  to: string;
  action: string;
  from: string;
  v6: boolean;
  comment?: string;
  /** How "ufw show added" prints it (while ufw is off). */
  spec?: string;
};
export type Firewall = {
  backend: 'ufw' | 'none';
  active: boolean;
  defaultIncoming: string;
  defaultOutgoing: string;
  rules: FwRule[];
};

export const KNOWN_PORTS: Record<number, string> = {
  21: 'FTP',
  22: 'SSH',
  23: 'Telnet',
  25: 'SMTP',
  53: 'DNS',
  80: 'HTTP',
  110: 'POP3',
  143: 'IMAP',
  323: 'chrony',
  443: 'HTTPS',
  445: 'SMB',
  465: 'SMTPS',
  587: 'SMTP',
  993: 'IMAPS',
  995: 'POP3S',
  1194: 'OpenVPN',
  1433: 'MS SQL',
  2019: 'Caddy API',
  2049: 'NFS',
  2375: 'Docker API',
  2376: 'Docker API',
  2379: 'etcd',
  3000: tr('веб-приложение', 'web app'),
  3306: 'MySQL',
  3389: 'RDP',
  3478: 'TURN/STUN',
  4789: 'VXLAN',
  5353: 'mDNS',
  5432: 'PostgreSQL',
  5672: 'RabbitMQ',
  5984: 'CouchDB',
  6379: 'Redis',
  8080: 'HTTP',
  8443: 'HTTPS',
  9000: tr('веб-приложение', 'web app'),
  8472: 'VXLAN',
  9042: 'Cassandra',
  9090: 'Prometheus',
  9200: 'Elasticsearch',
  11211: 'Memcached',
  27017: 'MongoDB',
  51820: 'WireGuard',
};

/** Services that should rarely face the internet. */
export const SENSITIVE = new Set([
  23, 445, 1433, 2049, 2375, 2376, 2379, 3306, 5432, 5672, 5984, 6379, 9042, 9200, 11211, 27017,
]);

export const isAny = (from: string) => /^Anywhere/i.test(from) || from === '';
export const isLocal = (addr: string) =>
  addr.startsWith('127.') || addr === '::1' || addr === 'localhost';
export const isPublic = (addr: string) =>
  addr === '0.0.0.0' || addr === '::' || addr === '*' || addr === '[::]';

/** Addresses of inner networks (Docker bridges, VPN, the provider's LAN): not the internet. */
export const isPrivate = (addr: string) => {
  const a = addr.toLowerCase().replace(/^::ffff:/, '');
  return (
    /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
      a,
    ) || /^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(a)
  );
};

export type Action = 'allow' | 'deny' | 'reject' | 'limit';

export function ruleAction(r: FwRule): Action {
  const a = r.action.toUpperCase();
  return a.startsWith('ALLOW')
    ? 'allow'
    : a.startsWith('LIMIT')
      ? 'limit'
      : a.startsWith('REJECT')
        ? 'reject'
        : 'deny';
}
export const isOutgoing = (r: FwRule) => /\bOUT\b/i.test(r.action);
/** Neither outgoing nor about traffic passing through the server (FWD). */
export const isIncoming = (r: FwRule) => !/\b(OUT|FWD)\b/i.test(r.action);

export const ACTION_LABEL: Record<Action, string> = {
  allow: tr('разрешить', 'allow'),
  deny: tr('запретить', 'deny'),
  reject: tr('отклонить', 'reject'),
  limit: tr('ограничить', 'limit'),
};

/** "22/tcp", "6000:6010/udp", "80,443/tcp", "22" → ranges and proto; null for app profiles / Anywhere. */
export function parseTo(to: string): { ranges: [number, number][]; proto?: string } | null {
  const m = to.trim().match(/^([\d,:]+)(?:\/(tcp|udp))?$/i);
  if (!m) return null;
  const ranges = m[1]
    .split(',')
    .filter(Boolean)
    .map((p) => {
      const [a, b] = p.split(':').map(Number);
      return [a, b ?? a] as [number, number];
    });
  return { ranges, proto: m[2]?.toLowerCase() };
}

/** Ports of the usual ufw application profiles ("ufw allow OpenSSH"). */
export const UFW_PROFILES: Record<string, string> = {
  OpenSSH: '22/tcp',
  'Nginx Full': '80,443/tcp',
  'Nginx HTTP': '80/tcp',
  'Nginx HTTPS': '443/tcp',
  Apache: '80/tcp',
  'Apache Full': '80,443/tcp',
  'Apache Secure': '443/tcp',
};

const squeeze = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Interfaces behind which there is no internet. */
const INNER_IFACE =
  /^(lo|docker|br-|veth|virbr|lxc|lxd|incus|wg|tun|tap|tailscale|zt|cni|flannel|cali)/;

/**
 * parseTo for matching: also app profiles, "Anywhere" (all ports), "80/tcp on eth0" and
 * "10.0.0.1 22/tcp" (one of the server's addresses).
 */
export function targetPorts(to: string) {
  let t = squeeze(to.replace(/\(v6\)/g, ''));
  const iface = t.match(/ on (\S+)$/)?.[1];
  if (iface) t = t.slice(0, t.lastIndexOf(' on '));
  const m = t.match(
    /^((?:\d+\.){3}\d+(?:\/\d+)?|[0-9a-f]*:[0-9a-f]*:[0-9a-f:]*(?:\/\d+)?)(?: (.+))?$/i,
  );
  const dest = m?.[1];
  if (m) t = m[2] ?? 'Anywhere';
  const all = t.match(/^Anywhere(?:\/(tcp|udp))?$/i);
  const p = all
    ? { ranges: [[1, 65535]] as [number, number][], proto: all[1]?.toLowerCase() }
    : parseTo(UFW_PROFILES[t] ?? t);
  return p && { ...p, iface, dest, inner: !!iface && INNER_IFACE.test(iface) };
}
/** Human label for a rule target: "22/tcp · SSH", "6000–6010/udp". */
export function describeTo(to: string): { port: string; service?: string; dest?: string } {
  const addr = to.match(/^((?:\d+\.){3}\d+\S*|[0-9a-f]*:[0-9a-f]*:\S*)(?: (.+))?$/i);
  if (addr) return { ...describeTo(addr[2] ?? 'Anywhere'), dest: addr[1] };
  const where = to.match(/ on (\S+)$/);
  if (where) {
    const d = describeTo(to.slice(0, where.index));
    return { ...d, port: `${d.port} · ${where[1]}` };
  }
  if (/^Anywhere$/i.test(to)) return { port: tr('все порты', 'all ports'), service: undefined };
  const p = parseTo(to);
  if (!p) return { port: to, service: undefined };
  const port = p.ranges.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(', ');
  const single = p.ranges.length === 1 && p.ranges[0][0] === p.ranges[0][1] ? p.ranges[0][0] : 0;
  return { port: `${port}${p.proto ? `/${p.proto}` : ''}`, service: KNOWN_PORTS[single] };
}

/** A rule shown once even if ufw keeps an IPv4 and an IPv6 copy. */
export type RuleGroup = {
  key: string;
  to: string;
  from: string;
  action: Action;
  outgoing: boolean;
  /** Traffic passing through the server ("ufw route"). */
  routed: boolean;
  /** As ufw prints it: "ALLOW IN". */
  rawAction: string;
  comment?: string;
  nums: number[];
  v4: boolean;
  v6: boolean;
};

export function groupRules(rules: FwRule[]): RuleGroup[] {
  const map = new Map<string, RuleGroup>();
  for (const r of rules) {
    const from = isAny(r.from) ? 'Anywhere' : r.from;
    const key = `${r.to}|${from}|${r.action}`;
    const g = map.get(key) ?? {
      key,
      to: r.to,
      from,
      action: ruleAction(r),
      outgoing: isOutgoing(r),
      routed: !isIncoming(r) && !isOutgoing(r),
      rawAction: r.action,
      comment: r.comment,
      nums: [],
      v4: false,
      v6: false,
    };
    g.nums.push(r.num);
    if (r.v6) g.v6 = true;
    else g.v4 = true;
    map.set(key, g);
  }
  return [...map.values()];
}

export type Exposure =
  /** Reachable from anywhere and nothing stops it. */
  | 'open'
  /** An explicit rule lets everyone in. */
  | 'allowed'
  /** Only from the listed addresses. */
  | 'restricted'
  /** Blocked by the firewall. */
  | 'blocked'
  /** Docker publishes it itself, past ufw. */
  | 'docker'
  /** Listens on localhost only. */
  | 'local'
  /** Listens on addresses of inner networks only. */
  | 'private'
  /** nftables/iptables rules exist; whether they let this port in isn't known. */
  | 'filtered';

/** Whether a listening port can be reached from outside, and why. */
export function exposure(p: Port, fw: Firewall | null): { kind: Exposure; rule?: RuleGroup } {
  if (isLocal(p.address)) return { kind: 'local' };
  if (isPrivate(p.address)) return { kind: 'private' };
  if (/docker-proxy/.test(p.process)) return { kind: 'docker' };
  if (!fw || fw.backend !== 'ufw' || !fw.active) return { kind: 'open' };
  const matching = groupRules(fw.rules).filter((g) => {
    if (g.outgoing || g.routed) return false;
    const t = targetPorts(g.to);
    if (!t) return false;
    if (t.proto && t.proto !== p.proto.replace(/6$/, '')) return false;
    if (t.dest && !isPublic(p.address) && t.dest !== p.address) return false;
    return t.ranges.some(([a, b]) => p.port >= a && p.port <= b);
  });
  // ufw applies the first matching rule for each source: a rule for some addresses
  // doesn't decide for everyone else, so read on until a rule for "Anywhere".
  let some: RuleGroup | undefined;
  for (const g of matching) {
    const blocks = g.action === 'deny' || g.action === 'reject';
    const t = targetPorts(g.to)!;
    // Only through Docker, a VPN, or to an inner address: not a rule for the internet.
    const part = t.inner || (!!t.dest && isPublic(p.address));
    if (isAny(g.from) && !part)
      return blocks
        ? { kind: some ? 'restricted' : 'blocked', rule: some ?? g }
        : { kind: 'allowed', rule: g };
    if (!blocks) some ??= g;
  }
  if (/allow/i.test(fw.defaultIncoming)) return { kind: 'open' };
  return some ? { kind: 'restricted', rule: some } : { kind: 'blocked' };
}

/** Would a TCP connection from `ip` to the port get in? Empty `ip`: from anywhere. */
export function admits(fw: Firewall, ip: string, port: number): boolean {
  if (!ip) {
    const { kind } = exposure({ proto: 'tcp', port, address: '0.0.0.0', process: '', pid: 0 }, fw);
    return kind === 'open' || kind === 'allowed';
  }
  if (!fw.active) return true;
  const v6 = ip.includes(':');
  for (const r of fw.rules) {
    if (r.v6 !== v6 || !isIncoming(r)) continue;
    const t = targetPorts(r.to);
    if (!t || t.proto === 'udp' || !t.ranges.some(([a, b]) => port >= a && port <= b)) continue;
    // The server has several addresses and interfaces: count on neither.
    if (t.dest || (t.inner && !isPrivate(ip))) continue;
    if (!isAny(r.from) && !inSubnet(ip, r.from.split(' ')[0])) continue;
    const a = ruleAction(r);
    return a === 'allow' || a === 'limit';
  }
  return /allow/i.test(fw.defaultIncoming);
}

/** One row per port: IPv4 and IPv6 listeners of the same port merge. */
export function uniquePorts(ports: Port[]): Port[] {
  const map = new Map<string, Port>();
  for (const p of ports) {
    const proto = p.proto.replace(/6$/, '');
    const key = `${proto}|${p.port}|${isLocal(p.address) ? 'local' : 'net'}`;
    const prev = map.get(key);
    // Prefer the most exposed address and a known process name.
    if (
      !prev ||
      (isPublic(p.address) && !isPublic(prev.address)) ||
      (isPrivate(prev.address) && !isPrivate(p.address)) ||
      (!prev.process && p.process)
    ) {
      map.set(key, { ...p, proto, process: p.process || prev?.process || '' });
    }
  }
  return [...map.values()].sort((a, b) => a.port - b.port);
}

// ---------- firewalls the app doesn't manage ----------

/** firewalld, or hand-written nftables/iptables rules, where ufw isn't used. */
export type OtherFirewall = {
  kind: 'firewalld' | 'nftables' | 'iptables';
  /** firewalld: what the default zone opens ("22/tcp 80/tcp 8000-8100/udp"). */
  open?: string;
  zone?: string;
};

export const OTHER_FW_COMMAND = [
  'export LC_ALL=C',
  'if [ "$(systemctl is-active firewalld 2>/dev/null)" = active ] || pgrep -x firewalld >/dev/null 2>&1; then',
  '  echo fw=firewalld',
  '  if command -v firewall-cmd >/dev/null 2>&1; then',
  '    echo "zone=$(firewall-cmd --get-default-zone 2>/dev/null)"',
  '    echo "open=$(firewall-cmd --list-ports 2>/dev/null)"',
  // Services ("ssh", "http") are port lists of their own.
  '    for s in $(firewall-cmd --list-services 2>/dev/null); do echo "open=$(firewall-cmd --info-service="$s" 2>/dev/null | awk \'/^ +ports:/ { $1 = ""; print }\')"; done',
  '  fi',
  'elif command -v nft >/dev/null 2>&1 && [ "$(nft list ruleset 2>/dev/null | awk \'/hook input/ { inp = 1; if (/policy drop/) n++ } /^[[:space:]]*}/ { inp = 0 } inp && /^[[:space:]]*(counter( packets [0-9]+ bytes [0-9]+)?[[:space:]]+)?(drop|reject)([[:space:]]|$)/ { n++ } END { print n + 0 }\')" -gt 0 ]; then',
  '  echo fw=nftables',
  "elif command -v iptables >/dev/null 2>&1 && iptables -S INPUT 2>/dev/null | grep -qE '^-P INPUT (DROP|REJECT)|^-A INPUT( -i [^ ]+)? -j (DROP|REJECT)'; then",
  '  echo fw=iptables',
  'fi',
  'echo __FW_OK__',
].join('\n');

export function parseOtherFirewall(stdout: string): OtherFirewall | null {
  const kind = stdout.match(/^fw=(\w+)/m)?.[1];
  if (kind !== 'firewalld' && kind !== 'nftables' && kind !== 'iptables') return null;
  const open = [...stdout.matchAll(/^open=(.*)$/gm)]
    .map((m) => m[1].trim())
    .filter(Boolean)
    .join(' ');
  return { kind, open, zone: stdout.match(/^zone=(\S+)/m)?.[1] };
}

/** "22/tcp 8000-8100/udp" allows this port? */
function firewalldAllows(open: string, port: number, proto: string) {
  return open.split(/\s+/).some((spec) => {
    const [range, pr] = spec.split('/');
    if (!range) return false;
    const [a, b] = range.split('-').map(Number);
    return port >= a && port <= (b || a) && (!pr || pr === proto.replace(/6$/, ''));
  });
}

/** Exposure under firewalld (its zone's ports and services); hand-made rules can't be read. */
export function otherExposure(p: Port, other: OtherFirewall): Exposure {
  if (isLocal(p.address)) return 'local';
  if (isPrivate(p.address)) return 'private';
  if (/docker-proxy/.test(p.process)) return 'docker';
  if (other.kind !== 'firewalld') return 'filtered';
  return firewalldAllows(other.open ?? '', p.port, p.proto) ? 'allowed' : 'blocked';
}
