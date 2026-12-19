/**
 * Blocked addresses. What the app blocks is kept in a list on the server and dropped before
 * everything else (nftables, else the raw table of iptables), so it also covers Docker's ports,
 * does not touch the rules of ufw or firewalld and is put back at boot. The list shows what
 * fail2ban and the firewall block too, and unblocking lifts all of it.
 * Windows: rules of its firewall.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { unbanCommand, validIp } from './fail2ban';
import { tr } from './i18n';
import { isWindows, platformOf, psCommand, type ServerPlatform } from './platform';
import type { Server } from './servers';

const DIR = '/etc/servermonitor';

export type Blocked = {
  ip: string;
  /** Who blocks it: our list, a firewall rule, fail2ban (for a while). */
  by: 'app' | 'firewall' | 'fail2ban';
  /** Blocked at, ms. */
  at?: number;
  /** fail2ban lifts the ban itself at this time, ms. */
  until?: number;
  /** fail2ban's jail. */
  jail?: string;
};

export type BlockedList = {
  list: Blocked[];
  /** Our list isn't in force: something has cleared the rules. */
  off: boolean;
};

/** Applies the list ($1 = its folder). Also run at boot. */
export const BLOCK_SCRIPT = String.raw`#!/bin/sh
# Managed by ServerMonitor: drops everything that comes from the addresses in "blocked".
PATH=$PATH:/usr/sbin:/sbin:/usr/local/sbin; export PATH
D="$1"; [ -n "$D" ] || D=${DIR}
v4=$(awk '$1 ~ /^[0-9.]+$/ { print $1 }' "$D/blocked" 2>/dev/null)
v6=$(awk '$1 ~ /:/ { print $1 }' "$D/blocked" 2>/dev/null)
commas() { echo $* | tr ' ' ','; }
if command -v nft >/dev/null 2>&1 && nft list tables >/dev/null 2>&1; then
  {
    echo 'table inet servermonitor'
    echo 'delete table inet servermonitor'
    if [ -n "$v4$v6" ]; then
      echo 'table inet servermonitor {'
      echo 'chain prerouting {'
      echo 'type filter hook prerouting priority -300; policy accept;'
      if [ -n "$v4" ]; then echo "ip saddr { $(commas $v4) } drop"; fi
      if [ -n "$v6" ]; then echo "ip6 saddr { $(commas $v6) } drop"; fi
      echo '}'
      echo '}'
    fi
  } | nft -f - && exit 0
fi
command -v iptables >/dev/null 2>&1 || { echo __NOFW__; exit 3; }
rc=0
for x in iptables ip6tables; do
  if [ $x = iptables ]; then list=$v4; else list=$v6; fi
  if ! $x -w -t raw -N SM-BLOCK 2>/dev/null && ! $x -w -t raw -F SM-BLOCK 2>/dev/null; then
    [ -z "$list" ] || rc=1
    continue
  fi
  $x -w -t raw -C PREROUTING -j SM-BLOCK 2>/dev/null || $x -w -t raw -I PREROUTING -j SM-BLOCK || rc=1
  for ip in $list; do $x -w -t raw -A SM-BLOCK -s $ip -j DROP || rc=1; done
done
exit $rc
`;

/** Runs a script at boot, after the firewalls; prints boot=0 when there is no way to. */
export function atBootCommand(name: string, script: string, description: string) {
  const unit = `[Unit]
Description=${description}
After=nftables.service iptables.service netfilter-persistent.service ufw.service firewalld.service docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh ${script}

[Install]
WantedBy=multi-user.target
`;
  return `if [ -d /run/systemd/system ]; then
  U=/etc/systemd/system/${name}.service
  printf '%s' ${shq(unit)} > $U && systemctl daemon-reload && systemctl enable ${name}.service >/dev/null 2>&1 || echo boot=0
elif [ -d /etc/local.d ] && command -v rc-update >/dev/null 2>&1; then
  printf '#!/bin/sh\\nsh ${script}\\n' > /etc/local.d/${name}.start && chmod 755 /etc/local.d/${name}.start
  rc-update add local default >/dev/null 2>&1 || true
else echo boot=0; fi`;
}

/** Prints every blocked address, one per line, with who blocks it. */
const LIST = String.raw`echo "tz=$(date +%z)"
[ -f ${DIR}/blocked ] && sed 's/^/O /' ${DIR}/blocked
if [ -s ${DIR}/blocked ] && ! nft list table inet servermonitor >/dev/null 2>&1 && ! iptables -w -t raw -C PREROUTING -j SM-BLOCK 2>/dev/null; then echo off=1; fi
if command -v fail2ban-client >/dev/null 2>&1; then
  for j in $(fail2ban-client status 2>/dev/null | sed -n 's/.*Jail list:[[:space:]]*//p' | tr ',' ' '); do
    b=$(fail2ban-client get "$j" banip --with-time 2>/dev/null | grep ' = ' | head -1000)
    if [ -n "$b" ]; then echo "$b" | sed "s/^/J $j /"
    else fail2ban-client status "$j" 2>/dev/null | sed -n 's/.*Banned IP list:[[:space:]]*//p' | tr ' ' '\n' | awk -v j="$j" 'NF { print "J", j, $1 }' | head -1000; fi
  done
fi
command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | awk '/^Anywhere/ && / (DENY|REJECT) / && !/ OUT / { sub(/ *#.*/, ""); sub(/ \(v6\)$/, ""); print "R", $NF }'
command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --list-rich-rules 2>/dev/null | grep -v 'port ' | grep -E '(drop|reject)' | sed -n 's/.*source address="\([^"]*\)".*/R \1/p'
for x in iptables ip6tables; do command -v $x >/dev/null 2>&1 && $x -w -S INPUT 2>/dev/null | awk '$3 == "-s" && $5 == "-j" && ($6 == "DROP" || $6 == "REJECT") { print "R", $4 }'; done
echo __BLOCKED_OK__`;

const WIN_LIST = `Get-NetFirewallRule -DisplayName 'ServerMonitor: block *' -ErrorAction SilentlyContinue | ForEach-Object { 'O ' + ($_.DisplayName -replace '^ServerMonitor: block ', '') }
'__BLOCKED_OK__'`;

export const blockedCommand = (p?: ServerPlatform) =>
  isWindows(p) ? psCommand(WIN_LIST) : `export LC_ALL=C\n${LIST}`;

/** "2026-12-19 05:10:37" in the server's zone ("+0300") → ms. */
function serverTime(s: string, zone: string): number | undefined {
  const ms = Date.parse(`${s.replace(' ', 'T')}${zone.slice(0, 3)}:${zone.slice(3)}`);
  return Number.isFinite(ms) ? ms : undefined;
}

export function parseBlocked(r: { stdout: string; stderr?: string }): BlockedList {
  const out = r.stdout.replace(/\r/g, '');
  if (!out.includes('__BLOCKED_OK__'))
    throw new Error(
      tr('Сервер не вернул список блокировок', 'The server returned no list of blocked addresses'),
    );
  const zone = out.match(/^tz=([+-]\d{4})$/m)?.[1] ?? '+0000';
  const all = new Map<string, Blocked>();
  const rank = { app: 0, firewall: 1, fail2ban: 2 };
  const add = (b: Blocked) => {
    if (!validIp(b.ip)) return;
    const prev = all.get(b.ip);
    if (!prev || rank[b.by] < rank[prev.by]) all.set(b.ip, b);
  };
  for (const line of out.split('\n')) {
    const p = line.trim().split(/\s+/);
    // A rule for one address may be written as a subnet of one.
    const ip = (s = '') => s.replace(/^([^:]+)\/32$/, '$1').replace(/\/128$/, '');
    if (p[0] === 'O') add({ ip: ip(p[1]), by: 'app', at: Number(p[2]) * 1000 || undefined });
    else if (p[0] === 'R') add({ ip: ip(p[1]), by: 'firewall' });
    else if (p[0] === 'J' && p.length >= 3) {
      const m = line.match(/(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) \+ (-?\d+) =/);
      const at = m ? serverTime(m[1], zone) : undefined;
      const sec = Number(m?.[2] ?? -1);
      add({
        ip: ip(p[2]),
        by: 'fail2ban',
        jail: p[1],
        at,
        until: at && sec > 0 ? at + sec * 1000 : undefined,
      });
    }
  }
  return {
    list: [...all.values()].sort(
      (a, b) => rank[a.by] - rank[b.by] || (b.at ?? 0) - (a.at ?? 0) || a.ip.localeCompare(b.ip),
    ),
    off: /^off=1$/m.test(out),
  };
}

/** Puts the script in place and has it run at boot; prints boot=0 when there is no way to. */
const INSTALL = `printf '%s' ${shq(BLOCK_SCRIPT)} > ${DIR}/block.sh`;
const AT_BOOT = atBootCommand(
  'servermonitor-block',
  `${DIR}/block.sh`,
  'Addresses blocked in ServerMonitor',
);

/** Takes one address out of our list. */
const FORGET = `awk -v ip="$ip" '$1 != ip' ${DIR}/blocked > ${DIR}/blocked.new && cat ${DIR}/blocked.new > ${DIR}/blocked; rm -f ${DIR}/blocked.new`;

export function blockCommand(ip: string) {
  return [
    'export LC_ALL=C',
    `umask 077; mkdir -p ${DIR}; touch ${DIR}/blocked`,
    INSTALL,
    `ip=${shq(ip)}`,
    `awk -v ip="$ip" '$1 == ip { f = 1 } END { exit !f }' ${DIR}/blocked || echo "$ip $(date +%s)" >> ${DIR}/blocked`,
    // Nothing half-done: an address that can't be dropped doesn't stay in the list.
    `if ! sh ${DIR}/block.sh; then ${FORGET}; sh ${DIR}/block.sh >/dev/null 2>&1; exit 0; fi`,
    AT_BOOT,
    // Whoever is in from there is thrown out, not left hanging.
    `for t in $(who 2>/dev/null | awk -v ip="($ip)" '$NF == ip { print $2 }'); do pkill -KILL -t "$t"; done`,
    `if command -v loginctl >/dev/null 2>&1; then for s in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{ print $1 }'); do [ "$(loginctl show-session "$s" -p RemoteHost 2>/dev/null)" = "RemoteHost=$ip" ] && loginctl terminate-session "$s" 2>/dev/null; done; fi`,
    'echo __BLOCKED__',
  ].join('\n');
}

/** Lifts every block of these addresses, then lists what is still blocked. */
export function unblockCommand(ips: string[]) {
  return [
    'export LC_ALL=C',
    `for ip in ${ips.map(shq).join(' ')}; do`,
    `[ -f ${DIR}/blocked ] && { ${FORGET}; }`,
    `command -v fail2ban-client >/dev/null 2>&1 && { ${unbanCommand('__IP__').replaceAll(shq('__IP__'), '"$ip"')}; } >/dev/null 2>&1`,
    'if command -v ufw >/dev/null 2>&1; then for a in deny reject; do for n in 1 2 3; do ufw --force delete $a from "$ip" 2>/dev/null | grep -q "^Rule deleted" || break; done; done; fi',
    `if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd --permanent --list-rich-rules | grep -F "source address=\\"$ip\\"" | grep -v 'port ' | grep -E '(drop|reject)' | while read -r rule; do firewall-cmd --permanent --remove-rich-rule="$rule"; done >/dev/null; firewall-cmd --reload >/dev/null; fi`,
    'case $ip in *:*) x=ip6tables;; *) x=iptables;; esac',
    'for j in DROP REJECT; do for n in 1 2 3; do $x -w -D INPUT -s "$ip" -j $j 2>/dev/null || break; done; done',
    'done',
    `[ -f ${DIR}/block.sh ] && sh ${DIR}/block.sh`,
    LIST,
  ].join('\n');
}

const lastLines = (r: { stdout: string; stderr: string }) =>
  `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-3).join('\n');

/** The address this SSH connection comes from, asked without sudo (sudo drops SSH_CLIENT). */
export const MY_ADDRESS_COMMAND = 'echo "me=${SSH_CLIENT%% *}"';
export const parseMyAddress = (stdout: string) =>
  (stdout.match(/^me=(\S+)/m)?.[1] ?? '').replace(/^::ffff:/, '');

async function blockRaw(server: Server, ip: string, me: string): Promise<{ boot: boolean }> {
  const addr = ip.trim();
  if (!validIp(addr) || addr.includes('/'))
    throw new Error(tr('Некорректный адрес', 'Invalid address'));
  if (/^127\.|^::1$|^0\.0\.0\.0$|^::$/.test(addr))
    throw new Error(
      tr(
        'Это адрес самого сервера, его блокировать нельзя.',
        "This is the server's own address, it can't be blocked.",
      ),
    );
  const win = isWindows(platformOf(server));
  // Never lock the app out: its own address is checked even if the caller didn't know it.
  const mine =
    me || (win ? '' : parseMyAddress((await runShell(server, MY_ADDRESS_COMMAND)).stdout));
  if (mine === addr)
    throw new Error(
      tr(
        'С этого адреса сейчас подключено приложение: вы заблокировали бы сами себя.',
        'The app is connected from this address: you would block yourself.',
      ),
    );
  if (win) {
    const r = await runShell(
      server,
      psCommand(
        `try { New-NetFirewallRule -DisplayName 'ServerMonitor: block ${addr}' -Direction Inbound -RemoteAddress '${addr}' -Action Block -ErrorAction Stop | Out-Null; '__BLOCKED__' } catch { $_.Exception.Message }`,
      ),
    );
    if (!r.stdout.includes('__BLOCKED__'))
      throw new Error(lastLines(r) || tr('Не удалось заблокировать', 'Couldn’t block'));
    return { boot: true };
  }
  const r = await runShell(server, blockCommand(addr), { root: true });
  if (r.stdout.includes('__BLOCKED__')) return { boot: !/^boot=0$/m.test(r.stdout) };
  if (r.stdout.includes('__NOFW__'))
    throw new Error(
      tr(
        'На сервере нет ни nftables, ни iptables: заблокируйте адрес в его файрволе вручную.',
        'The server has neither nftables nor iptables: block the address in its firewall by hand.',
      ),
    );
  throw new Error(lastLines(r) || tr('Не удалось заблокировать', 'Couldn’t block'));
}

async function unblockRaw(server: Server, ips: string[]) {
  const list = ips.filter(validIp);
  if (!list.length) return;
  const r = isWindows(platformOf(server))
    ? await runShell(
        server,
        psCommand(
          `${list.map((ip) => `Remove-NetFirewallRule -DisplayName 'ServerMonitor: block ${ip}' -ErrorAction SilentlyContinue`).join('\n')}\n${WIN_LIST}`,
        ),
      )
    : await runShell(server, unblockCommand(list), { root: true });
  const left = parseBlocked(r).list.filter((b) => list.includes(b.ip));
  if (left.length)
    throw new Error(
      tr(
        `Всё ещё заблокированы: ${left.map((b) => b.ip).join(', ')}`,
        `Still blocked: ${left.map((b) => b.ip).join(', ')}`,
      ),
    );
}

/** Puts our list back in force after something has cleared the rules. */
export async function reapplyBlocked(server: Server) {
  const r = await runShell(
    server,
    `${INSTALL}\nsh ${DIR}/block.sh && { ${AT_BOOT}\necho __BLOCKED__; }`,
    { root: true },
  );
  if (!r.stdout.includes('__BLOCKED__'))
    throw new Error(lastLines(r) || tr('Не удалось включить', "Couldn't turn it on"));
}

export function blockIp(server: Server, ip: string, me: string) {
  return logged(server, tr(`Заблокирован ${ip}`, `Blocked ${ip}`), () => blockRaw(server, ip, me));
}

export function unblockIps(server: Server, ips: string[]) {
  return logged(
    server,
    ips.length === 1
      ? tr(`Разблокирован ${ips[0]}`, `Unblocked ${ips[0]}`)
      : tr(`Разблокировано адресов: ${ips.length}`, `Addresses unblocked: ${ips.length}`),
    () => unblockRaw(server, ips),
  );
}
