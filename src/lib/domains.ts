/**
 * Domains: where DNS points (DNS-over-HTTPS from the phone, Cloudflare) and
 * when the registration ends (RDAP via rdap.org from the phone; registries
 * without RDAP, like .ru, through `whois` on the server).
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { installScript, type PkgSpec } from './os-packages';
import { ensurePlatform, isWindows, psCommand, type ServerPlatform } from './platform';
import type { Server } from './servers';
import { loadItem, saveItem } from './storage';
import { tr } from './i18n';

// Public suffixes with a second level people register under.
const TWO_LEVEL = new Set([
  'co.uk',
  'org.uk',
  'me.uk',
  'ltd.uk',
  'com.ru',
  'net.ru',
  'org.ru',
  'pp.ru',
  'msk.ru',
  'spb.ru',
  'com.ua',
  'kiev.ua',
  'org.ua',
  'pp.ua',
  'in.ua',
  'com.by',
  'com.kz',
  'org.kz',
  'co.il',
  'com.au',
  'net.au',
  'org.au',
  'com.br',
  'com.tr',
  'co.jp',
  'co.nz',
  'co.za',
  'com.cn',
  'com.mx',
  'com.ar',
  'co.in',
  'eu.org',
  'com.pl',
  'com.de',
]);

/** "a.b.example.co.uk" → "example.co.uk". */
export function registrable(host: string) {
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  return TWO_LEVEL.has(last2) ? parts.slice(-3).join('.') : last2;
}

export const isIp = (s: string) =>
  /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || /^[0-9a-f:]+:[0-9a-f:]*$/i.test(s);

async function fetchJson<T>(url: string, ms = 8000, headers: Record<string, string> = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, {
      headers: { accept: 'application/json', ...headers },
      signal: ctl.signal,
    });
    if (!r.ok) return { status: r.status, data: null as T | null };
    return { status: r.status, data: (await r.json()) as T };
  } finally {
    clearTimeout(t);
  }
}

const TYPES = { A: 1, AAAA: 28, CNAME: 5, NS: 2, MX: 15 } as const;
export type DnsType = keyof typeof TYPES;

/** DNS-over-HTTPS (Cloudflare 1.1.1.1). null = query failed. */
export async function dns(name: string, type: DnsType): Promise<string[] | null> {
  try {
    const { data } = await fetchJson<{ Status: number; Answer?: { type: number; data: string }[] }>(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
      6000,
      { accept: 'application/dns-json' },
    );
    if (!data) return null;
    if (data.Status === 3) return []; // NXDOMAIN
    return (data.Answer ?? [])
      .filter((a) => a.type === TYPES[type])
      .map((a) => a.data.replace(/\.$/, ''));
  } catch {
    return null;
  }
}

export type DnsView = {
  a: string[];
  aaaa: string[];
  cname: string[];
  /** Points at this server's addresses: true/false; null = can't tell. */
  here: boolean | null;
  failed: boolean;
};

export async function lookup(name: string, serverIps: string[]): Promise<DnsView> {
  const [a, aaaa, cname] = await Promise.all([
    dns(name, 'A'),
    dns(name, 'AAAA'),
    dns(name, 'CNAME'),
  ]);
  const v: DnsView = {
    a: a ?? [],
    aaaa: aaaa ?? [],
    cname: cname ?? [],
    here: null,
    failed: a === null && aaaa === null,
  };
  const all = [...v.a, ...v.aaaa];
  if (all.length && serverIps.length) v.here = all.some((ip) => serverIps.includes(ip));
  return v;
}

export type Registration = {
  expires: number | null;
  registrar?: string;
  source: 'rdap' | 'whois';
};

type Rdap = {
  events?: { eventAction: string; eventDate: string }[];
  entities?: { roles?: string[]; vcardArray?: [string, [string, object, string, string][]] }[];
};

/** RDAP through rdap.org (it redirects to the registry). null = no RDAP for this zone. */
export async function rdap(domain: string): Promise<Registration | null> {
  try {
    const { data } = await fetchJson<Rdap>(
      `https://rdap.org/domain/${encodeURIComponent(domain)}`,
      10000,
      {
        accept: 'application/rdap+json, application/json',
      },
    );
    if (!data) return null;
    const exp = data.events?.find((e) => e.eventAction === 'expiration')?.eventDate;
    const reg = data.entities?.find((e) => e.roles?.includes('registrar'));
    const fn = reg?.vcardArray?.[1]?.find((f) => f[0] === 'fn')?.[3];
    return { expires: exp ? Date.parse(exp) || null : null, registrar: fn, source: 'rdap' };
  } catch {
    return null;
  }
}

/** whois on the server for zones without RDAP. */
export function whoisCommand(domains: string[]) {
  const safe = domains.filter((d) => /^[a-z0-9.-]+$/i.test(d)).slice(0, 20);
  return [
    'export LC_ALL=C',
    'command -v whois >/dev/null 2>&1 || { echo __NO_WHOIS__; exit 0; }',
    ...safe.map(
      (d) =>
        `echo "== ${d}"; timeout 12 whois ${shq(d)} 2>/dev/null | grep -iE '^[[:space:]]*(paid-till|free-date|registry expiry date|registrar registration expiration date|expiration date|expiry date|expires|expire|renewal date|registrar):' | head -n 6`,
    ),
    'echo __WHOIS_OK__',
  ].join('\n');
}

/** "2026-05-01T21:00:00Z", "2026.05.01", "01-May-2026"… → ms. */
export function parseWhoisDate(s: string): number | null {
  const v = s.trim();
  let m = v.match(/^(\d{4})[-./](\d{2})[-./](\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = v.match(/^(\d{1,2})[-. ]([A-Za-z]{3})[a-z]*[-. ](\d{4})/);
  const months = [
    'jan',
    'feb',
    'mar',
    'apr',
    'may',
    'jun',
    'jul',
    'aug',
    'sep',
    'oct',
    'nov',
    'dec',
  ];
  if (m) {
    const mi = months.indexOf(m[2].toLowerCase());
    if (mi >= 0) return Date.UTC(+m[3], mi, +m[1]);
  }
  m = v.match(/^(\d{2})[./](\d{2})[./](\d{4})/);
  if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1]);
  return null;
}

export function parseWhois(stdout: string): Record<string, Registration> | 'no-whois' {
  stdout = stdout.replace(/\r/g, '');
  if (stdout.includes('__NO_WHOIS__')) return 'no-whois';
  const out: Record<string, Registration> = {};
  let cur = '';
  for (const line of stdout.split('\n')) {
    const h = line.match(/^== (.+)$/);
    if (h) {
      cur = h[1].trim();
      out[cur] = { expires: null, source: 'whois' };
      continue;
    }
    if (!cur) continue;
    const kv = line.match(/^\s*([^:]+):\s*(.+)$/);
    if (!kv) continue;
    const k = kv[1].toLowerCase().trim();
    if (k === 'registrar') {
      out[cur].registrar ??= kv[2].trim();
    } else if (k !== 'free-date' && out[cur].expires == null) {
      out[cur].expires = parseWhoisDate(kv[2]);
    }
  }
  return out;
}

const WHOIS_PKG: PkgSpec = {
  apt: 'whois',
  dnf: 'whois',
  yum: 'whois',
  apk: 'whois',
  pacman: 'whois',
  zypper: 'whois',
  pkg: null,
};

/** whois with the server's package manager (FreeBSD has it built in). */
export function installWhois(server: Server, _pm?: string | null) {
  return logged(server, tr('Установлен whois', 'Installed whois'), async () => {
    const p = (await ensurePlatform(server)) ?? undefined;
    const r = await runShell(
      server,
      `{ ${installScript(p, WHOIS_PKG, { what: 'whois' })}; } >/dev/null 2>&1; command -v whois >/dev/null && echo __OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(tr('Не удалось установить whois', 'Couldn’t install whois'));
  });
}

/** The server's own addresses, to tell whether DNS points here (Linux, BusyBox, FreeBSD). */
export const IPS_COMMAND =
  "hostname -I 2>/dev/null | tr ' ' '\\n'; ip -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1; " +
  'ifconfig 2>/dev/null | awk \'$1=="inet"||$1=="inet6"{print $2}\' | sed \'s/^addr://; s/%.*//\'';

const WIN_IPS =
  "Get-NetIPAddress -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -ne '::1' -and $_.IPAddress -notlike 'fe80*' } | ForEach-Object { $_.IPAddress }";

export function ipsCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_IPS) : IPS_COMMAND;
}

export async function serverIps(server: Server, stdout: string) {
  const ips = new Set(stdout.split(/\s+/).filter((s) => isIp(s)));
  if (isIp(server.host)) ips.add(server.host);
  else if (server.host && server.host !== 'demo') {
    for (const t of ['A', 'AAAA'] as const)
      for (const ip of (await dns(server.host, t)) ?? []) ips.add(ip);
  }
  return [...ips];
}

// Domains the user added by hand, per server.
const KEY = (id: string) => `domains_${id}`;

export async function loadExtraDomains(id: string): Promise<string[]> {
  try {
    const v = JSON.parse((await loadItem(KEY(id))) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function saveExtraDomains(id: string, list: string[]) {
  await saveItem(KEY(id), JSON.stringify([...new Set(list)]));
}

export function daysTo(ms: number, now: number) {
  return Math.floor((ms - now) / 86_400_000);
}
