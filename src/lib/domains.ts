/**
 * Domains: where DNS points (DNS-over-HTTPS from the phone) and when the registration ends:
 * RDAP of the registry itself, found in IANA's list (rdap.org in between allows about ten
 * requests a minute); registries without RDAP, like .ru, are asked over whois from the server.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { installScript, type PkgSpec } from './os-packages';
import { ensurePlatform, isWindows, psCommand, type ServerPlatform } from './platform';
import type { Server } from './servers';
import { loadItem, saveItem } from './storage';
import { tr } from './i18n';
import { inAnySubnet } from './ip';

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

/** Names given out by a service: the part under them is not a registration of one's own. */
const SHARED =
  /(^|\.)(sslip\.io|nip\.io|xip\.io|traefik\.me|duckdns\.org|ddns\.net|hopto\.org|zapto\.org|sytes\.net|no-ip\.org|dynu\.net|freemyip\.com|myftp\.org|eu\.org|github\.io|gitlab\.io|vercel\.app|netlify\.app|pages\.dev|workers\.dev|herokuapp\.com|onrender\.com|fly\.dev|web\.app|firebaseapp\.com|ngrok\.io|ngrok\.app|ngrok-free\.app|trycloudflare\.com|keenetic\.(pro|link|name)|asuscomm\.com|synology\.me|myds\.me|hstgr\.cloud|your-server\.de|contaboserver\.net|twc1\.net|amazonaws\.com)$/;

export const isSharedZone = (host: string) => SHARED.test(host);

/** "a.b.example.co.uk" → "example.co.uk". */
export function registrable(host: string) {
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  const two =
    TWO_LEVEL.has(last2) || /^(com|co|net|org|gov|edu|ac|or|ne|nom)\.[a-z]{2}$/.test(last2);
  return two ? parts.slice(-3).join('.') : last2;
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

type DnsJson = { Status: number; Answer?: { type: number; data: string }[] };

const RESOLVERS = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve'];
/** Where the last answer came from: one that is cut off is not waited for every time. */
let resolver = 0;

async function query(name: string, type: DnsType): Promise<DnsJson | null> {
  const first = resolver;
  for (let i = 0; i < RESOLVERS.length; i++) {
    const at = (first + i) % RESOLVERS.length;
    try {
      const { data } = await fetchJson<DnsJson>(
        `${RESOLVERS[at]}?name=${encodeURIComponent(name)}&type=${type}`,
        6000,
        { accept: 'application/dns-json' },
      );
      if (!data) continue;
      resolver = at;
      return data;
    } catch {
      // The next one.
    }
  }
  return null;
}

const answers = (j: DnsJson, type: DnsType) =>
  (j.Answer ?? []).filter((a) => a.type === TYPES[type]).map((a) => a.data.replace(/\.$/, ''));

/** null = no answer; no such name = []. */
export async function dns(name: string, type: DnsType): Promise<string[] | null> {
  const j = await query(name, type);
  return j && (j.Status === 0 || j.Status === 3) ? answers(j, type) : null;
}

// www.cloudflare.com/ips
const CLOUDFLARE =
  '173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32'.split(
    ' ',
  );
export const isCloudflare = (ip: string) => inAnySubnet(ip, CLOUDFLARE);

const PRIVATE =
  '0.0.0.0/8 10.0.0.0/8 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 ::1/128 fc00::/7 fe80::/10'.split(
    ' ',
  );
export const isPublicIp = (ip: string) => isIp(ip) && !inAnySubnet(ip, PRIVATE);

export type DnsView = {
  a: string[];
  aaaa: string[];
  cname: string[];
  /** Points at this server's addresses: true/false; null = can't tell. */
  here: boolean | null;
  /** Nobody could be asked (no network on the phone). */
  failed: boolean;
  /** The domain's own name servers are out of order. */
  broken: boolean;
  /** Behind Cloudflare: the server's address is hidden, so is whether it is this one. */
  cdn: boolean;
  /** Points here, and at these as well. */
  stray: string[];
};

/** What the records mean for a server with addresses `mine`. */
export function judge(a: string[], aaaa: string[], mine: string[]) {
  const all = [...a, ...aaaa];
  const cdn = all.length > 0 && all.every(isCloudflare);
  const some = all.some((ip) => mine.includes(ip));
  const here =
    !all.length || cdn
      ? null
      : some
        ? true
        : // Only its inside address is known (behind NAT): no telling.
          mine.some(isPublicIp)
          ? false
          : null;
  return { cdn, here, stray: some ? all.filter((ip) => !mine.includes(ip)) : [] };
}

export async function lookup(name: string, serverIps: string[]): Promise<DnsView> {
  const [a4, a6] = await Promise.all([query(name, 'A'), query(name, 'AAAA')]);
  const a = a4 ? answers(a4, 'A') : [];
  const aaaa = a6 ? answers(a6, 'AAAA') : [];
  return {
    a,
    aaaa,
    // The answer about addresses has the aliases on the way to them.
    cname: a4 ? answers(a4, 'CNAME') : [],
    failed: !a4 && !a6,
    broken:
      !a.length && !aaaa.length && [a4, a6].some((j) => j && j.Status !== 0 && j.Status !== 3),
    ...judge(a, aaaa, serverIps),
  };
}

export type HostState =
  'here' | 'mixed' | 'cdn' | 'other' | 'none' | 'broken' | 'failed' | 'unknown';

export function hostState(v: DnsView): HostState {
  if (v.failed) return 'failed';
  if (v.broken) return 'broken';
  if (!v.a.length && !v.aaaa.length) return 'none';
  if (v.cdn) return 'cdn';
  if (v.here) return v.stray.length ? 'mixed' : 'here';
  return v.here === false ? 'other' : 'unknown';
}

export type Registration = {
  expires: number | null;
  registrar?: string;
  source: 'rdap' | 'whois';
  /** Registry's word: switched off, about to be deleted, nobody's. */
  state?: 'hold' | 'redemption' | 'free';
};

type Rdap = {
  status?: string[];
  events?: { eventAction: string; eventDate: string }[];
  entities?: { roles?: string[]; vcardArray?: [string, [string, object, string, string][]] }[];
};

const stateOf = (status: string): Registration['state'] =>
  /redemption|pending ?delete/i.test(status)
    ? 'redemption'
    : /(client|server) ?hold|not delegated/i.test(status)
      ? 'hold'
      : undefined;

export function parseRdap(data: Rdap): Registration {
  const exp = data.events?.find((e) => e.eventAction === 'expiration')?.eventDate;
  const reg = data.entities?.find((e) => e.roles?.includes('registrar'));
  const registrar = reg?.vcardArray?.[1]?.find((f) => f[0] === 'fn')?.[3];
  const state = stateOf((data.status ?? []).join(','));
  return {
    expires: exp ? Date.parse(exp) || null : null,
    source: 'rdap',
    ...(typeof registrar === 'string' && registrar && { registrar }),
    ...(state && { state }),
  };
}

// Work, but are not in IANA's list.
const EXTRA_RDAP: Record<string, string> = Object.fromEntries(
  ['io', 'me', 'sh', 'ac'].map((z) => [z, 'https://rdap.identitydigital.services/rdap/']),
);

const IANA_KEY = 'rdap_servers';
const MONTH = 30 * 86_400_000;
let servers: Promise<Record<string, string> | null> | null = null;

/** Zone → address of its registry's RDAP, from IANA; kept for a month. null: not available. */
function rdapServers() {
  servers ??= (async () => {
    const saved = await loadItem(IANA_KEY)
      .then((v) => JSON.parse(v ?? 'null') as { at: number; map: Record<string, string> } | null)
      .catch(() => null);
    if (saved && Date.now() - saved.at < MONTH) return saved.map;
    try {
      const { data } = await fetchJson<{ services: [string[], string[]][] }>(
        'https://data.iana.org/rdap/dns.json',
        10000,
      );
      if (!data) return saved?.map ?? null;
      const map: Record<string, string> = {};
      for (const [zones, urls] of data.services) {
        const url = urls.find((u) => u.startsWith('https:'));
        if (url) for (const z of zones) map[z] = url.replace(/\/?$/, '/');
      }
      await saveItem(IANA_KEY, JSON.stringify({ at: Date.now(), map }));
      return map;
    } catch {
      return saved?.map ?? null;
    }
  })().then((m) => {
    // Tried again next time.
    if (!m) servers = null;
    return m;
  });
  return servers;
}

/** Asks the registry. null = it has no RDAP or didn't answer. */
export async function rdap(domain: string): Promise<Registration | null> {
  const zone = domain.split('.').pop()!;
  const map = await rdapServers();
  const own = map?.[zone] ?? EXTRA_RDAP[zone];
  if (map && !own) return null;
  try {
    const { status, data } = await fetchJson<Rdap>(
      `${own ?? 'https://rdap.org/'}domain/${encodeURIComponent(domain)}`,
      10000,
      { accept: 'application/rdap+json, application/json' },
    );
    if (data) return parseRdap(data);
    return status === 404 && own ? { expires: null, source: 'rdap', state: 'free' } : null;
  } catch {
    return null;
  }
}

/** Zones whose registry is known; the rest is asked through IANA. */
const WHOIS_HOSTS = 'ru|su|xn--p1ai) h=whois.tcinet.ru';

/**
 * whois for zones without RDAP. Needs no package: the protocol is one line over a plain
 * connection, which bash or nc can make.
 */
export function whoisCommand(domains: string[]) {
  const safe = domains.filter((d) => /^[a-z0-9.-]+$/i.test(d)).slice(0, 20);
  return [
    'export LC_ALL=C',
    'T=; command -v timeout >/dev/null 2>&1 && T="timeout 12"',
    'if command -v bash >/dev/null 2>&1; then ask() { $T bash -c \'exec 3<>"/dev/tcp/$0/43" && printf "%s\\r\\n" "$1" >&3 && cat <&3\' "$1" "$2" 2>/dev/null; }',
    // Some registries hang up on a client that closes its side first.
    'elif command -v nc >/dev/null 2>&1; then ask() { { printf "%s\\r\\n" "$2"; sleep 4; } | $T nc "$1" 43 2>/dev/null; }',
    'elif command -v whois >/dev/null 2>&1; then ask() { $T whois -h "$1" "$2" 2>/dev/null; }',
    'else echo __NO_WHOIS__; exit 0; fi',
    'one() {',
    `  case "\${1##*.}" in ${WHOIS_HOSTS};; *) h=$(ask whois.iana.org "\${1##*.}" | tr -d '\\r' | sed -n 's/^whois: *//p' | head -n 1);; esac`,
    '  o=; [ -n "$h" ] && o=$(ask "$h" "$1" | tr -d \'\\r\')',
    `  a=$(printf '%s\\n' "$o" | grep -iE '^[[:space:]]*(domain|domain name|paid-till|registry expiry date|registrar registration expiration date|expiration date|expiration time|expiry date|expires|expire|expires on|renewal date|registrar|current registrar|state|status|domain status)[. ]*:' | cut -c1-200 | head -n 30)`,
    `  printf '%s\\n' "$o" | grep -qiE '^[^a-z]*(no match|not found|no entries found|no data found|no object found|domain not found|nothing found)' && a=__FREE__`,
    `  printf '== %s\\n%s\\n' "$1" "$a"`,
    '}',
    // Side by side: a slow registry doesn't hold up the rest.
    ...safe.map((d) => `one ${shq(d)} &`),
    'wait',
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
  const answered = new Set<string>();
  let cur = '';
  for (const line of stdout.split('\n')) {
    const h = line.match(/^== (.+)$/);
    if (h) {
      cur = h[1].trim();
      out[cur] = { expires: null, source: 'whois' };
      continue;
    }
    if (!cur) continue;
    if (line.trim() === '__FREE__') {
      out[cur].state = 'free';
      continue;
    }
    const kv = line.match(/^\s*([^:]+?)[. ]*:\s*(.+)$/);
    if (!kv) continue;
    const k = kv[1].toLowerCase().trim();
    if (k === 'domain' || k === 'domain name') answered.add(cur);
    else if (k === 'registrar' || k === 'current registrar') {
      out[cur].registrar ??= kv[2].trim();
    } else if (/^(state|status|domain status)$/.test(k)) {
      const s = stateOf(kv[2]);
      if (s && out[cur].state !== 'redemption') out[cur].state = s;
    } else if (k !== 'free-date' && out[cur].expires == null) {
      out[cur].expires = parseWhoisDate(kv[2]);
    }
  }
  // Silence is not the same as a registry that keeps the date to itself.
  for (const [d, r] of Object.entries(out))
    if (!r.expires && !r.registrar && !r.state && !answered.has(d)) delete out[d];
  return out;
}

type SavedReg = Registration & { at: number };
const REG_KEY = 'domain_reg';
const DAY = 86_400_000;
let saves: Promise<unknown> = Promise.resolve();

async function savedRegs(): Promise<Record<string, SavedReg>> {
  try {
    return JSON.parse((await loadItem(REG_KEY)) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

/**
 * When the zones are paid until. What was found out today is not asked again (`force`: in the
 * last ten minutes). `onPart` gets results as they come; null: couldn't find out.
 */
export async function registrations(
  zones: string[],
  opts: {
    server?: Server;
    force?: boolean;
    onPart: (part: Record<string, Registration | null>) => void;
  },
): Promise<{ noWhois: boolean }> {
  const saved = await savedRegs();
  const known = zones.filter((z) => saved[z]);
  if (known.length) opts.onPart(Object.fromEntries(known.map((z) => [z, saved[z]])));
  const age = opts.force ? 600_000 : DAY;
  const ask = zones.filter((z) => !(saved[z] && Date.now() - saved[z].at < age));
  const missing: string[] = [];
  const keep = (part: Record<string, Registration>) => {
    opts.onPart(part);
    saves = saves.then(async () => {
      const all = await savedRegs();
      for (const [z, r] of Object.entries(part)) all[z] = { ...r, at: Date.now() };
      await saveItem(REG_KEY, JSON.stringify(all));
    });
  };
  await each(ask, 6, async (z) => {
    const r = await rdap(z);
    if (r) keep({ [z]: r });
    else missing.push(z);
  });
  if (!missing.length) return { noWhois: false };
  let got: ReturnType<typeof parseWhois> = {};
  if (opts.server)
    got = await runShell(opts.server, whoisCommand(missing)).then(
      (r) => parseWhois(r.stdout),
      () => ({}),
    );
  const noWhois = got === 'no-whois';
  const found = got === 'no-whois' ? {} : got;
  keep(found);
  // An older answer is better than none.
  opts.onPart(
    Object.fromEntries(missing.filter((z) => !found[z]).map((z) => [z, saved[z] ?? null])),
  );
  return { noWhois };
}

/** At most `limit` at a time: a hundred requests at once end in refusals. */
export async function each<T>(items: T[], limit: number, fn: (x: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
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

const REMIND_DAYS = [14, 3];

/** 10 in the morning, so many days before the end; those already past are left out. */
export function reminderTimes(expires: number, now: number) {
  return REMIND_DAYS.map((days) => {
    const at = new Date(expires);
    at.setDate(at.getDate() - days);
    at.setHours(10, 0, 0, 0);
    return { days, at: at.getTime() };
  }).filter((x) => x.at > now);
}
