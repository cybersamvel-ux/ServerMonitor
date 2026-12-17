/**
 * Who logged in over SSH: current sessions, successful logins and failed
 * attempts for the last 7 days, aggregated on the server (a brute-forced
 * server has hundreds of thousands of log lines), and blocking an address.
 */
import { runShell, shq } from './agent';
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

export const LOGINS_COMMAND = [
  'export LC_ALL=C',
  'echo "me=${SSH_CLIENT%% *}"',
  "who 2>/dev/null | sed 's/^/W /'",
  'L=/tmp/sm-auth.$$',
  'PAT="Accepted |Failed |Invalid user |authenticating user .*preauth"',
  // OpenSSH 9.8+ logs from sshd-session; several _COMM= matches are OR-ed.
  `journalctl --since "${SINCE_DAYS} days ago" -o short-unix --no-pager _COMM=sshd _COMM=sshd-session 2>/dev/null | grep -E "$PAT" > $L`,
  'if [ -s $L ]; then echo src=journal; else',
  '  cat /var/log/auth.log.1 /var/log/auth.log /var/log/secure.1 /var/log/secure 2>/dev/null | grep -E "sshd.*($PAT)" | sed "s/^/0 /" > $L',
  '  [ -s $L ] && echo src=file || echo src=none',
  'fi',
  `awk -v now="$(date +%s)" '${AWK.replace(/'/g, `'\\''`)}' $L > $L.out 2>/dev/null`,
  'grep "^[AT] " $L.out; grep "^F " $L.out | sort -k3 -rn | head -40',
  'rm -f $L $L.out',
  'for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do [ -f "$f" ] && ssh-keygen -lf "$f" 2>/dev/null | awk \'{c = ""; for (i = 3; i < NF; i++) c = c (c == "" ? "" : " ") $i; print "K", $2, c}\'; done',
  "sshd -T 2>/dev/null | grep -i '^passwordauthentication ' | sed 's/^/P /'",
  'fail2ban-client ping >/dev/null 2>&1 && echo f2b=1',
  'echo __LOGINS_OK__',
].join('\n');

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
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    const p = line.split(/\s+/);
    if (line.startsWith('me=')) r.me = line.slice(3);
    else if (line.startsWith('src=')) r.source = line.slice(4) as Logins['source'];
    else if (line === 'f2b=1') r.fail2ban = true;
    else if (p[0] === 'P') r.passwordAuth = p[2]?.toLowerCase() === 'yes';
    else if (p[0] === 'K' && p[1]?.startsWith('SHA256:')) keys.set(p[1], p.slice(2).join(' '));
    else if (p[0] === 'W' && p.length >= 4) {
      // "user tty 2026-12-17 10:00 (1.2.3.4)"
      const from = line.match(/\(([^)]*)\)\s*$/)?.[1] ?? '';
      r.sessions.push({ user: p[1], tty: p[2], since: `${p[3]} ${p[4] ?? ''}`.trim(), from });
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

export type BlockMethod = 'fail2ban' | 'ufw' | 'firewalld' | 'iptables';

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
  const v6 = addr.includes(':');
  const q = shq(addr);
  const cmd = [
    `if fail2ban-client status sshd >/dev/null 2>&1; then fail2ban-client set sshd banip ${q} >/dev/null && echo __BLOCKED__fail2ban; exit 0; fi`,
    `if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then ufw insert 1 deny from ${q} to any comment ServerMonitor >/dev/null && echo __BLOCKED__ufw; exit 0; fi`,
    `if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd --permanent --add-rich-rule='rule family="${v6 ? 'ipv6' : 'ipv4'}" source address="${addr}" drop' >/dev/null && firewall-cmd --reload >/dev/null && echo __BLOCKED__firewalld; exit 0; fi`,
    `${v6 ? 'ip6tables' : 'iptables'} -I INPUT -s ${q} -j DROP && echo __BLOCKED__iptables`,
  ].join('\n');
  const r = await runShell(server, cmd, { root: true });
  const m = r.stdout.match(/__BLOCKED__(\w+)/);
  if (!m)
    throw new Error(
      `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-3).join('\n') ||
        tr('Не удалось заблокировать', 'Couldn’t block'),
    );
  return m[1] as BlockMethod;
}

/** Ends a login session by its terminal (pts/3). */
async function endSessionRaw(server: Server, tty: string) {
  if (!/^(pts\/\d+|tty\d+)$/.test(tty))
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
