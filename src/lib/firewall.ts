/** Understanding ufw rules and listening ports for the firewall screen. */
import { tr } from './i18n';

export type Port = { proto: string; address: string; port: number; process: string; pid: number };
export type FwRule = { num: number; to: string; action: string; from: string; v6: boolean };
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
  25: 'SMTP',
  53: 'DNS',
  80: 'HTTP',
  110: 'POP3',
  143: 'IMAP',
  443: 'HTTPS',
  465: 'SMTPS',
  587: 'SMTP',
  993: 'IMAPS',
  995: 'POP3S',
  1194: 'OpenVPN',
  1433: 'MS SQL',
  2375: 'Docker API',
  2376: 'Docker API',
  3000: tr('веб-приложение', 'web app'),
  3306: 'MySQL',
  3389: 'RDP',
  5432: 'PostgreSQL',
  5672: 'RabbitMQ',
  6379: 'Redis',
  8080: 'HTTP',
  8443: 'HTTPS',
  9000: tr('веб-приложение', 'web app'),
  9090: 'Prometheus',
  9200: 'Elasticsearch',
  11211: 'Memcached',
  27017: 'MongoDB',
  51820: 'WireGuard',
};

/** Services that should rarely face the internet. */
export const SENSITIVE = new Set([2375, 2376, 3306, 5432, 6379, 9200, 11211, 27017, 1433, 5672]);

export const isAny = (from: string) => /^Anywhere/i.test(from) || from === '';
export const isLocal = (addr: string) =>
  addr.startsWith('127.') || addr === '::1' || addr === 'localhost';
export const isPublic = (addr: string) =>
  addr === '0.0.0.0' || addr === '::' || addr === '*' || addr === '[::]';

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

/** Human label for a rule target: "22/tcp · SSH", "6000–6010/udp". */
export function describeTo(to: string) {
  const p = parseTo(to);
  if (!p) return { port: to, service: undefined as string | undefined };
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
  | 'local';

/** Whether a listening port can be reached from outside, and why. */
export function exposure(p: Port, fw: Firewall | null): { kind: Exposure; rule?: RuleGroup } {
  if (isLocal(p.address)) return { kind: 'local' };
  if (/docker-proxy/.test(p.process)) return { kind: 'docker' };
  if (!fw || fw.backend !== 'ufw' || !fw.active) return { kind: 'open' };
  const matching = groupRules(fw.rules).filter((g) => {
    if (g.outgoing) return false;
    const t = parseTo(g.to);
    if (!t) return false;
    if (t.proto && t.proto !== p.proto.replace(/6$/, '')) return false;
    return t.ranges.some(([a, b]) => p.port >= a && p.port <= b);
  });
  // ufw applies the first matching rule.
  const first = matching[0];
  if (first) {
    if (first.action === 'deny' || first.action === 'reject')
      return { kind: 'blocked', rule: first };
    return { kind: isAny(first.from) ? 'allowed' : 'restricted', rule: first };
  }
  return { kind: /allow/i.test(fw.defaultIncoming) ? 'open' : 'blocked' };
}

/** One row per port: IPv4 and IPv6 listeners of the same port merge. */
export function uniquePorts(ports: Port[]): Port[] {
  const map = new Map<string, Port>();
  for (const p of ports) {
    const proto = p.proto.replace(/6$/, '');
    const key = `${proto}|${p.port}|${isLocal(p.address) ? 'local' : 'net'}`;
    const prev = map.get(key);
    // Prefer the most exposed address and a known process name.
    if (!prev || (isPublic(p.address) && !isPublic(prev.address)) || (!prev.process && p.process)) {
      map.set(key, { ...p, proto, process: p.process || prev?.process || '' });
    }
  }
  return [...map.values()].sort((a, b) => a.port - b.port);
}
