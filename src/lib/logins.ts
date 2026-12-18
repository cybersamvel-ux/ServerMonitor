/**
 * Who logged in over SSH: current sessions, successful logins and failed
 * attempts for the last 7 days, aggregated on the server (a brute-forced
 * server has hundreds of thousands of log lines), and blocking an address.
 * Logs: journald, else auth.log (Debian, FreeBSD), secure (RHEL), messages
 * (Alpine). Windows: the OpenSSH/Operational event log, aggregated on the phone.
 */
import { runShell, shq } from './agent';
import { isWindows, platformOf, psCommand, type ServerPlatform } from './platform';
import { validIp } from './fail2ban';
import type { Server } from './servers';
import { logged } from './action-log';
import { tr } from './i18n';

export type Session = { user: string; tty: string; since: string; from: string };

export type Login = {
  user: string;
  ip: string;
  /** publickey, password, keyboard-interactive… */
  method: string;
  /** Key fingerprint (SHA256:…) for key logins. */
  fingerprint?: string;
  /** Comment of the matching authorized_keys line. */
  keyName?: string;
  count: number;
  first: number; // ms, 0 when unknown
  last: number;
};

export type Attacker = {
  ip: string;
  attempts: number;
  attempts24: number;
  last: number;
  users: string[];
  /** The address also logged in successfully. */
  loggedIn: boolean;
};

export type Logins = {
  /** The address the app connects from. */
  me: string;
  sessions: Session[];
  logins: Login[];
  attackers: Attacker[];
  /** Distinct addresses with failed attempts (attackers holds the top 40). */
  attackerCount: number;
  failed24: number;
  failed7: number;
  /** Where the log came from; file logs have no reliable time. */
  source: 'journal' | 'file' | 'none';
  passwordAuth: boolean | null;
  fail2ban: boolean;
  /** Seconds the app looked back. */
  since: number;
};

const AWK = String.raw`
function fromip(   j) { for (j = 2; j < NF; j++) if ($j == "from") return $(j + 1); return "" }
{
  ts = int($1)
  for (i = 2; i <= NF; i++) {
    if ($i == "Accepted") {
      fp = ($NF ~ /^SHA256:/) ? $NF : "-"
      k = $(i + 3) " " $(i + 5) " " $(i + 1) " " fp
      c[k]++; if (ts > la[k]) la[k] = ts; if (!(k in fa) || ts < fa[k]) fa[k] = ts
      ok[$(i + 5)] = 1
      next
    }
    if ($i == "Failed" && $(i + 2) == "for") {
      if ($(i + 1) == "publickey") next
      if ($(i + 3) == "invalid") { u = $(i + 5) } else { u = $(i + 3) }
      ip = fromip(); if (ip == "") next
      n1[ip]++; if (ts > now - 86400) d1[ip]++
      seen(ip, u, ts); next
    }
    if ($i == "Invalid" && $(i + 1) == "user") {
      u = ($(i + 2) == "from") ? "?" : $(i + 2)
      ip = fromip(); if (ip == "") next
      n2[ip]++; if (ts > now - 86400) d2[ip]++
      seen(ip, u, ts); next
    }
    if ($i == "authenticating" && $(i + 1) == "user" && $NF == "[preauth]") {
      u = $(i + 2); ip = $(i + 3)
      n2[ip]++; if (ts > now - 86400) d2[ip]++
      seen(ip, u, ts); next
    }
  }
}
function seen(ip, u, ts) {
  if (ts > lf[ip]) lf[ip] = ts
  if (index(" " us[ip] " ", " " u " ") == 0 && nu[ip] < 6) { us[ip] = us[ip] (us[ip] == "" ? "" : " ") u; nu[ip]++ }
  all[ip] = 1
}
END {
  for (k in c) print "A", k, c[k], fa[k], la[k]
  t24 = 0; t7 = 0; n = 0
  for (ip in all) {
    a = (n1[ip] > n2[ip]) ? n1[ip] : n2[ip]
    b = (d1[ip] > d2[ip]) ? d1[ip] : d2[ip]
    t7 += a; t24 += b; n++
    print "F", ip, a + 0, b + 0, lf[ip] + 0, (ip in ok) ? 1 : 0, us[ip]
  }
  print "T", t24, t7, n
}`;

const SINCE_DAYS = 7;

/**
 * Prefixes each syslog line with its unix time and keeps the last days.
 * No mktime (mawk and BusyBox awk lack it): days from the civil date.
 */
const SYSLOG_TIME = String.raw`
function days_from_civil(y, m, d,   era, yoe, doy, doe) {
  y -= (m <= 2); era = int((y >= 0 ? y : y - 399) / 400); yoe = y - era * 400
  doy = int((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
  doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
  return era * 146097 + doe - 719468
}
function off(z,   s) { s = (substr(z, 1, 1) == "-") ? -1 : 1; gsub(/[^0-9]/, "", z); return s * (substr(z, 1, 2) * 3600 + substr(z, 3, 2) * 60) }
BEGIN { split("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec", mn, " "); for (i = 1; i <= 12; i++) mi[mn[i]] = i; lo = off(tz) }
{
  t = 0
  if ($1 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T/) {
    y = substr($1, 1, 4); m = substr($1, 6, 2); d = substr($1, 9, 2)
    t = days_from_civil(y + 0, m + 0, d + 0) * 86400 + substr($1, 12, 2) * 3600 + substr($1, 15, 2) * 60 + substr($1, 18, 2)
    z = substr($1, 20); sub(/^\.[0-9]+/, "", z)
    t -= (z == "Z" || z == "") ? 0 : off(z)
    $1 = ""
  } else if ($1 in mi) {
    split($3, h, ":")
    t = days_from_civil(yr + 0, mi[$1], $2 + 0) * 86400 + h[1] * 3600 + h[2] * 60 + h[3] - lo
    # Last year's lines (December, read in January).
    if (t > now + 86400) t = days_from_civil(yr - 1, mi[$1], $2 + 0) * 86400 + h[1] * 3600 + h[2] * 60 + h[3] - lo
    $1 = ""; $2 = ""; $3 = ""
  }
  if (t > 0 && t < now - days * 86400) next
  sub(/^ +/, "")
  print t, $0
}`;

export const LOGINS_COMMAND = [
  'export LC_ALL=C',
  // sudo drops SSH_CLIENT: take it from the nearest ancestor that still has it.
  'me=${SSH_CLIENT%% *}',
  'if [ -z "$me" ] && [ -r /proc/$$/stat ]; then p=$$; for i in 1 2 3 4 5 6 7 8; do p=$(sed \'s/.*) [A-Za-z] //\' /proc/$p/stat 2>/dev/null | cut -d" " -f1); [ -n "$p" ] && [ "$p" -gt 1 ] || break; c=$( (tr "\\0" "\\n" < /proc/$p/environ) 2>/dev/null | sed -n "s/^SSH_CLIENT=//p"); [ -n "$c" ] && { me=${c%% *}; break; }; done; fi',
  'echo "me=$me"',
  "who 2>/dev/null | sed 's/^/W /'",
  'L=/tmp/sm-auth.$$',
  'PAT="Accepted |Failed |Invalid user |authenticating user .*preauth"',
  // OpenSSH 9.8+ logs from sshd-session; several _COMM= matches are OR-ed.
  `journalctl --since "${SINCE_DAYS} days ago" -o short-unix --no-pager _COMM=sshd _COMM=sshd-session _COMM=sshd-auth 2>/dev/null | grep -E "$PAT" > $L`,
  'if [ -s $L ]; then echo src=journal; else',
  // Syslog files: their dates ("Dec 17 22:00:01" in local time, or ISO 8601) → unix time.
  `  cat /var/log/auth.log.1 /var/log/auth.log.0 /var/log/auth.log /var/log/secure.1 /var/log/secure /var/log/messages.1 /var/log/messages.0 /var/log/messages 2>/dev/null | grep -E "sshd.*($PAT)" | awk -v now="$(date +%s)" -v tz="$(date +%z)" -v yr="$(date +%Y)" -v days=${SINCE_DAYS} '${SYSLOG_TIME.replace(/'/g, `'\\''`)}' > $L`,
  '  [ -s $L ] && echo src=file || echo src=none',
  'fi',
  `awk -v now="$(date +%s)" '${AWK.replace(/'/g, `'\\''`)}' $L > $L.out 2>/dev/null`,
  'grep "^[AT] " $L.out; grep "^F " $L.out | sort -k3 -rn | head -40',
  'rm -f $L $L.out',
  'for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do [ -f "$f" ] && ssh-keygen -lf "$f" 2>/dev/null | awk \'{c = ""; for (i = 3; i < NF; i++) c = c (c == "" ? "" : " ") $i; print "K", $2, c}\'; done',
  "S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd); \"$S\" -T 2>/dev/null | grep -i '^passwordauthentication ' | sed 's/^/P /'",
  'fail2ban-client ping >/dev/null 2>&1 && echo f2b=1',
  'echo __LOGINS_OK__',
].join('\n');

/**
 * Windows: the last week of OpenSSH events as "L <unix> <message>" lines
 * (newest 10000; the phone aggregates them like the awk above), key
 * fingerprints from both authorized_keys locations, the password setting.
 */
const WIN_LOGINS = String.raw`[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
'me=' + ([string]$env:SSH_CLIENT -split ' ')[0]
'src=eventlog'
$ev = Get-WinEvent -FilterHashtable @{ LogName = 'OpenSSH/Operational'; StartTime = (Get-Date).AddDays(-7) } -MaxEvents 10000
foreach ($e in $ev) {
  $m = $e.Message -replace '\s+', ' '
  if ($m -match 'Accepted |Failed |Invalid user |authenticating user .*preauth') { 'L ' + ([DateTimeOffset]$e.TimeCreated).ToUnixTimeSeconds() + ' ' + $m }
}
$kg = Join-Path $env:WINDIR 'System32\OpenSSH\ssh-keygen.exe'
if (-not (Test-Path $kg)) { $kg = 'ssh-keygen.exe' }
$files = @((Join-Path $env:ProgramData 'ssh\administrators_authorized_keys')) + @(Get-ChildItem 'C:\Users\*\.ssh\authorized_keys' | ForEach-Object { $_.FullName })
foreach ($f in $files) { if (Test-Path $f) { & $kg -lf $f 2>$null | ForEach-Object { $p = $_ -split ' '; if ($p.Count -ge 3) { 'K ' + $p[1] + ' ' + (($p[2..($p.Count - 2)]) -join ' ') } } } }
$sshd = Join-Path $env:WINDIR 'System32\OpenSSH\sshd.exe'
if (Test-Path $sshd) { & $sshd -T 2>$null | Where-Object { $_ -match '^passwordauthentication ' } | ForEach-Object { 'P ' + $_ } }
'__LOGINS_OK__'`;

/** The command for this server's OS (unknown → Unix). */
export function loginsCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_LOGINS) : LOGINS_COMMAND;
}

/** The awk aggregation above, for raw "<unix> <message>" lines (Windows). */
export function aggregateLogLines(lines: string[], now: number): string[] {
  const c = new Map<string, number>();
  const fa = new Map<string, number>();
  const la = new Map<string, number>();
  const ok = new Set<string>();
  const n1 = new Map<string, number>();
  const d1 = new Map<string, number>();
  const n2 = new Map<string, number>();
  const d2 = new Map<string, number>();
  const lf = new Map<string, number>();
  const us = new Map<string, string[]>();
  const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const seen = (ip: string, u: string, ts: number) => {
    if (ts > (lf.get(ip) ?? 0)) lf.set(ip, ts);
    const list = us.get(ip) ?? [];
    if (!list.includes(u) && list.length < 6) list.push(u);
    us.set(ip, list);
  };
  for (const line of lines) {
    const f = line.trim().split(/\s+/);
    const ts = Math.trunc(Number(f[0])) || 0;
    const fromip = () => {
      for (let j = 1; j < f.length - 1; j++) if (f[j] === 'from') return f[j + 1];
      return '';
    };
    const last = f[f.length - 1];
    for (let i = 1; i < f.length; i++) {
      if (f[i] === 'Accepted') {
        const fp = /^SHA256:/.test(last) ? last : '-';
        const k = `${f[i + 3]} ${f[i + 5]} ${f[i + 1]} ${fp}`;
        inc(c, k);
        if (ts > (la.get(k) ?? 0)) la.set(k, ts);
        if (!fa.has(k) || ts < fa.get(k)!) fa.set(k, ts);
        ok.add(f[i + 5]);
        break;
      }
      if (f[i] === 'Failed' && f[i + 2] === 'for') {
        if (f[i + 1] === 'publickey') break;
        const u = f[i + 3] === 'invalid' ? f[i + 5] : f[i + 3];
        const ip = fromip();
        if (!ip) break;
        inc(n1, ip);
        if (ts > now - 86400) inc(d1, ip);
        seen(ip, u, ts);
        break;
      }
      if (f[i] === 'Invalid' && f[i + 1] === 'user') {
        const u = f[i + 2] === 'from' ? '?' : f[i + 2];
        const ip = fromip();
        if (!ip) break;
        inc(n2, ip);
        if (ts > now - 86400) inc(d2, ip);
        seen(ip, u, ts);
        break;
      }
      if (f[i] === 'authenticating' && f[i + 1] === 'user' && last === '[preauth]') {
        const ip = f[i + 3];
        inc(n2, ip);
        if (ts > now - 86400) inc(d2, ip);
        seen(ip, f[i + 2], ts);
        break;
      }
    }
  }
  const out: string[] = [];
  for (const [k, n] of c) out.push(`A ${k} ${n} ${fa.get(k) ?? 0} ${la.get(k) ?? 0}`);
  let t24 = 0;
  let t7 = 0;
  const rows: { a: number; line: string }[] = [];
  for (const ip of us.keys()) {
    const a = Math.max(n1.get(ip) ?? 0, n2.get(ip) ?? 0);
    const b = Math.max(d1.get(ip) ?? 0, d2.get(ip) ?? 0);
    t7 += a;
    t24 += b;
    rows.push({
      a,
      line: `F ${ip} ${a} ${b} ${lf.get(ip) ?? 0} ${ok.has(ip) ? 1 : 0} ${(us.get(ip) ?? []).join(' ')}`,
    });
  }
  rows.sort((x, y) => y.a - x.a);
  out.push(...rows.slice(0, 40).map((r) => r.line), `T ${t24} ${t7} ${rows.length}`);
  return out;
}

export function parseLogins(stdout: string): Logins {
  if (!stdout.includes('__LOGINS_OK__'))
    throw new Error(tr('Сервер не вернул журнал входов', 'The server returned no login log'));
  const r: Logins = {
    me: '',
    sessions: [],
    logins: [],
    attackers: [],
    attackerCount: 0,
    failed24: 0,
    failed7: 0,
    source: 'none',
    passwordAuth: null,
    fail2ban: false,
    since: SINCE_DAYS * 86400,
  };
  const keys = new Map<string, string>();
  const ms = (s: string | undefined) => (Number(s) || 0) * 1000;
  let all = stdout.split('\n').map((l) => l.trim());
  const events = all.filter((l) => l.startsWith('L ')).map((l) => l.slice(2));
  if (events.length)
    all = [
      ...all.filter((l) => !l.startsWith('L ')),
      ...aggregateLogLines(events, Date.now() / 1000),
    ];
  for (const line of all) {
    const p = line.split(/\s+/);
    if (line.startsWith('me=')) r.me = line.slice(3);
    else if (line.startsWith('src='))
      r.source = (line.slice(4) === 'eventlog' ? 'journal' : line.slice(4)) as Logins['source'];
    else if (line === 'f2b=1') r.fail2ban = true;
    else if (p[0] === 'P') r.passwordAuth = p[2]?.toLowerCase() === 'yes';
    else if (p[0] === 'K' && p[1]?.startsWith('SHA256:')) keys.set(p[1], p.slice(2).join(' '));
    else if (p[0] === 'W' && p.length >= 4 && !(p[1] === 'USER' && p[2] === 'TTY')) {
      // "user tty 2026-12-17 10:00 (1.2.3.4)"
      const from = line.match(/\(([^)]*)\)\s*$/)?.[1] ?? '';
      // The time is "2026-12-17 10:00" or, in the C locale, "Dec 18 09:06".
      const time = p.slice(3).filter((x) => !x.startsWith('('));
      const since = (
        /^[A-Za-z]{3}$/.test(time[0] ?? '') ? time.slice(0, 3) : time.slice(0, 2)
      ).join(' ');
      r.sessions.push({ user: p[1], tty: p[2], since, from });
    } else if (p[0] === 'A' && p.length >= 8) {
      r.logins.push({
        user: p[1],
        ip: p[2],
        method: p[3],
        fingerprint: p[4] !== '-' ? p[4] : undefined,
        count: Number(p[5]) || 0,
        first: ms(p[6]),
        last: ms(p[7]),
      });
    } else if (p[0] === 'F' && p.length >= 6) {
      r.attackers.push({
        ip: p[1],
        attempts: Number(p[2]) || 0,
        attempts24: Number(p[3]) || 0,
        last: ms(p[4]),
        loggedIn: p[5] === '1',
        users: p.slice(6),
      });
    } else if (p[0] === 'T') {
      r.failed24 = Number(p[1]) || 0;
      r.failed7 = Number(p[2]) || 0;
      r.attackerCount = Number(p[3]) || 0;
    }
  }
  for (const l of r.logins) if (l.fingerprint) l.keyName = keys.get(l.fingerprint);
  r.logins.sort((a, b) => b.last - a.last || b.count - a.count);
  r.attackers.sort((a, b) => b.attempts - a.attempts);
  return r;
}

export const METHOD_LABEL: Record<string, string> = {
  publickey: tr('ключ', 'key'),
  password: tr('пароль', 'password'),
  'keyboard-interactive/pam': tr('пароль', 'password'),
  'keyboard-interactive': tr('пароль', 'password'),
  hostbased: 'hostbased',
};

// ---------- actions ----------

export type BlockMethod = 'fail2ban' | 'ufw' | 'firewalld' | 'iptables' | 'windows';

/**
 * Blocks an address: fail2ban's sshd jail (for its ban time) when it runs,
 * else a ufw / firewalld rule, else iptables (until reboot).
 */
async function blockIpRaw(server: Server, ip: string, me: string): Promise<BlockMethod> {
  const addr = ip.trim();
  if (!validIp(addr) || addr.includes('/'))
    throw new Error(tr('Некорректный адрес', 'Invalid address'));
  if (addr === me)
    throw new Error(
      tr(
        'Это адрес, с которого сейчас подключено приложение',
        'This is the address the app is connected from right now',
      ),
    );
  // Never lock the app out: check its own address even if the caller didn't know it.
  if (!me && !isWindows(platformOf(server))) {
    const mine = parseMyAddress((await runShell(server, MY_ADDRESS_COMMAND)).stdout);
    if (mine && mine === addr)
      throw new Error(
        tr(
          'Это адрес, с которого сейчас подключено приложение',
          'This is the address the app is connected from right now',
        ),
      );
  }
  const v6 = addr.includes(':');
  const q = shq(addr);
  if (isWindows(platformOf(server))) {
    const r = await runShell(
      server,
      psCommand(
        `try { New-NetFirewallRule -DisplayName 'ServerMonitor: block ${addr}' -Direction Inbound -RemoteAddress '${addr}' -Action Block -ErrorAction Stop | Out-Null; '__BLOCKED__windows' } catch { $_.Exception.Message }`,
      ),
    );
    if (!r.stdout.includes('__BLOCKED__windows'))
      throw new Error(
        `${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-3).join('\n') ||
          tr('Не удалось заблокировать', 'Couldn’t block'),
      );
    return 'windows';
  }
  const cmd = [
    `if fail2ban-client status sshd >/dev/null 2>&1; then fail2ban-client set sshd banip ${q} >/dev/null && echo __BLOCKED__fail2ban; exit 0; fi`,
    `if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then ufw insert 1 deny from ${q} to any comment ServerMonitor >/dev/null && echo __BLOCKED__ufw; exit 0; fi`,
    `if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd --permanent --add-rich-rule='rule family="${v6 ? 'ipv6' : 'ipv4'}" source address="${addr}" drop' >/dev/null && firewall-cmd --reload >/dev/null && echo __BLOCKED__firewalld; exit 0; fi`,
    `if command -v ${v6 ? 'ip6tables' : 'iptables'} >/dev/null 2>&1; then ${v6 ? 'ip6tables' : 'iptables'} -I INPUT -s ${q} -j DROP && echo __BLOCKED__iptables; exit 0; fi`,
    'echo __NOFW__',
  ].join('\n');
  const r = await runShell(server, cmd, { root: true });
  const m = r.stdout.match(/__BLOCKED__(\w+)/);
  if (!m && r.stdout.includes('__NOFW__'))
    throw new Error(
      tr(
        'Нет fail2ban, ufw, firewalld или iptables — заблокируйте адрес в своём файрволе (например, pf) вручную.',
        'There’s no fail2ban, ufw, firewalld or iptables — block the address in your firewall (pf, for example) by hand.',
      ),
    );
  if (!m)
    throw new Error(
      `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-3).join('\n') ||
        tr('Не удалось заблокировать', 'Couldn’t block'),
    );
  return m[1] as BlockMethod;
}

/** The address this SSH connection comes from, asked without sudo (sudo drops SSH_CLIENT). */
export const MY_ADDRESS_COMMAND = 'echo "me=${SSH_CLIENT%% *}"';
export const parseMyAddress = (stdout: string) =>
  (stdout.match(/^me=(\S+)/m)?.[1] ?? '').replace(/^::ffff:/, '');

/** Ends a login session by its terminal (pts/3). */
async function endSessionRaw(server: Server, tty: string) {
  if (!/^(pts\/\d+|tty\w+)$/.test(tty))
    throw new Error(tr('Некорректный терминал', 'Invalid terminal'));
  const r = await runShell(server, `pkill -KILL -t ${tty} && echo __OK__`, { root: true });
  if (!r.stdout.includes('__OK__'))
    throw new Error(tr('Сессия уже завершена', 'The session has already ended'));
}

// ---------- journalled entry points ----------

export function endSession(server: Server, tty: string) {
  return logged(server, tr(`Сессия ${tty} завершена`, `Session ${tty} ended`), () =>
    endSessionRaw(server, tty),
  );
}

export function blockIp(server: Server, ip: string, me: string) {
  return logged(server, tr(`Заблокирован ${ip}`, `Blocked ${ip}`), () =>
    blockIpRaw(server, ip, me),
  );
}
