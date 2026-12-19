/**
 * Insurance against locking yourself out. Before a risky change the server saves everything a
 * login depends on (SSH, firewalls, users, keys, the network) and starts a timer. The app then
 * logs in anew: if it gets in, the timer is called off; if not, the server puts everything back
 * by itself, without the app, the connection or the hosting panel.
 */
import { useSyncExternalStore } from 'react';

import { runShell, shq } from './agent';
import { tr } from './i18n';
import { isLinuxish, platformOf } from './platform';
import { loadSecret } from './secrets';
import { getServer, type Server } from './servers';
import { connectTo } from './ssh/connection-manager';

type Insurance = { token: string; until: number };

export const GUARD_DIR = '/var/lib/servermonitor/access';

/** What a login depends on. Lists are kept with the files, so that added ones go away again. */
const FILES =
  'etc/ssh etc/ufw etc/default/ufw etc/firewalld etc/nftables.conf etc/iptables etc/sysconfig/iptables etc/hosts.allow etc/hosts.deny etc/pam.d etc/security etc/passwd etc/shadow etc/group etc/gshadow etc/sudoers etc/sudoers.d etc/shells etc/nologin run/nologin etc/systemd/system/ssh.socket.d etc/systemd/system/ssh.service.d etc/systemd/system/sshd.service.d';
/** Of these an added file alone may shut the door. */
const WHOLE =
  'etc/ssh/sshd_config.d etc/ufw etc/nologin run/nologin etc/systemd/system/ssh.socket.d';

const COMMON = String.raw`export LC_ALL=C; PATH=$PATH:/usr/local/sbin:/usr/sbin:/sbin; export PATH
SSHU="ssh.socket sshd.socket ssh.service sshd.service dropbear.service"
NETU="NetworkManager.service systemd-networkd.service networking.service network.service dhcpcd.service connman.service tailscaled.service zerotier-one.service netbird.service"
FWU="ufw.service firewalld.service nftables.service iptables.service ip6tables.service netfilter-persistent.service shorewall.service"
sd() { [ -d /run/systemd/system ]; }
plain() { sed -e '/^#/d' -e 's/\[[0-9]*:[0-9]*\]//g' -e 's/packets [0-9]* bytes [0-9]*//g' "$@"; }
# nftables tables nobody else looks after: iptables keeps its own, Docker and firewalld too.
tables() {
  nft list tables 2>/dev/null | while read -r _ fam name _; do
    case "$name" in docker*|firewalld) continue;; filter|nat|mangle|raw|security) case "$fam" in ip|ip6) iptables --version 2>/dev/null | grep -q nf_tables && continue;; esac;; esac
    echo "$fam $name"
  done
}`;

const SAVE = String.raw`tar -cpf "$D/files.tar" -C / $(cd / && for f in $FILES; do [ -e "$f" ] && echo "$f"; done) 2>/dev/null
[ -s "$D/files.tar" ] || { echo __NOGUARD__; rm -rf "$D"; exit 0; }
(cd / && find $WHOLE ! -type d 2>/dev/null) > "$D/whole"
H=$(awk -F: -v u="$U" '$1 == u { print $6 }' /etc/passwd)
echo "$H" > "$D/home"
[ -n "$H" ] && [ -d "$H" ] && {
  ls -ldn "$H" | awk '{ print $3 ":" $4 }' > "$D/homeown"
  { stat -c %a "$H" 2>/dev/null || stat -f %Lp "$H"; } > "$D/homemode" 2>/dev/null
  [ -d "$H/.ssh" ] && tar -cpf "$D/keys.tar" -C "$H" .ssh 2>/dev/null
}
if sd; then
  for u in $SSHU $NETU $FWU $(systemctl list-units --all --plain --no-legend --no-pager 'wg-quick@*' 'openvpn*' 'ifup@*' 2>/dev/null | awk '{ print $1 }'); do
    e=$(systemctl is-enabled "$u" 2>/dev/null); [ -n "$e" ] && [ "$e" != not-found ] && echo "$u $(systemctl is-active "$u" 2>/dev/null) $e"
  done > "$D/units"
elif command -v rc-service >/dev/null 2>&1; then
  for u in sshd dropbear networking ufw iptables ip6tables nftables firewalld; do
    [ -e "/etc/init.d/$u" ] && { rc-service "$u" status >/dev/null 2>&1 && echo "$u active" || echo "$u inactive"; }
  done > "$D/rc"
fi
command -v iptables-save >/dev/null 2>&1 && iptables-save > "$D/v4" 2>/dev/null
command -v ip6tables-save >/dev/null 2>&1 && ip6tables-save > "$D/v6" 2>/dev/null
if command -v nft >/dev/null 2>&1; then
  tables > "$D/tables"
  while read -r fam name; do nft list table "$fam" "$name" > "$D/nft.$fam.$name" 2>/dev/null; done < "$D/tables"
fi
if command -v ip >/dev/null 2>&1; then
  ip -4 route show default > "$D/route4" 2>/dev/null; ip -6 route show default > "$D/route6" 2>/dev/null
  for i in $(cat "$D/route4" "$D/route6" | sed -n 's/.* dev \([^ ]*\).*/\1/p' | sort -u); do
    echo "$i"; ip -o addr show dev "$i" scope global 2>/dev/null | awk '{ print $4 }' > "$D/addr.$i"
  done > "$D/ifaces"
fi`;

/** Puts back only what differs; whatever fails, the rest is still done. */
const UNDO = String.raw`#!/bin/sh
# ServerMonitor: access insurance. Restores what a login to this server depends on.
D=$1; [ -s "$D/files.tar" ] || exit 1
${COMMON}
H=$(cat "$D/home")
for f in $(cd / && find $WHOLE ! -type d 2>/dev/null); do
  grep -qxF "$f" "$D/whole" || rm -f "/$f"
done
tar -xpf "$D/files.tar" -C / 2>/dev/null
if [ -n "$H" ] && [ -s "$D/homemode" ]; then
  mkdir -p "$H"; chown "$(cat "$D/homeown")" "$H"; chmod "$(cat "$D/homemode")" "$H"
  [ -s "$D/keys.tar" ] && tar -xpf "$D/keys.tar" -C "$H" 2>/dev/null
fi
[ -f "$D/more.sh" ] && sh "$D/more.sh"
command -v restorecon >/dev/null 2>&1 && restorecon -R /etc/ssh /etc/passwd /etc/shadow /etc/group /etc/gshadow /etc/sudoers /etc/sudoers.d /etc/pam.d /etc/security "$H/.ssh" >/dev/null 2>&1
if [ -s "$D/ifaces" ]; then
  while read -r i; do
    ip link set "$i" up 2>/dev/null
    while read -r a; do ip -o addr show dev "$i" | grep -qF " $a " || ip addr add "$a" dev "$i" 2>/dev/null; done < "$D/addr.$i"
  done < "$D/ifaces"
  # shellcheck disable=SC2086
  while read -r r; do ip -4 route show default | grep -q . || ip -4 route replace $r 2>/dev/null; done < "$D/route4"
  while read -r r; do ip -6 route show default | grep -q . || ip -6 route replace $r 2>/dev/null; done < "$D/route6"
fi
if [ -f "$D/units" ]; then
  systemctl daemon-reload
  while read -r u a e; do
    ne=$(systemctl is-enabled "$u" 2>/dev/null)
    if [ "$ne" != "$e" ]; then
      case "$ne" in masked*) systemctl unmask "$u";; esac
      case "$e" in enabled*) systemctl enable "$u";; disabled) systemctl disable "$u";; esac
    fi
    na=$(systemctl is-active "$u" 2>/dev/null)
    if [ "$a" = active ] && [ "$na" != active ]; then systemctl reset-failed "$u"; systemctl start "$u"
    elif [ "$a" != active ] && [ "$na" = active ]; then case " $FWU " in *" $u "*) systemctl stop "$u";; esac; fi
  done < "$D/units" >/dev/null 2>&1
elif [ -f "$D/rc" ]; then
  while read -r u a; do
    if [ "$a" = active ]; then rc-service "$u" status >/dev/null 2>&1 || rc-service "$u" start
    else case "$u" in ufw|iptables|ip6tables|nftables|firewalld) rc-service "$u" status >/dev/null 2>&1 && rc-service "$u" stop;; esac; fi
  done < "$D/rc" >/dev/null 2>&1
fi
rules() { # $1 = saved file, $2 = iptables or ip6tables
  [ -f "$1" ] || return
  [ "$(plain "$1")" = "$($2-save 2>/dev/null | plain)" ] && return
  now=$($2-save 2>/dev/null)
  # A table that wasn't there yet is not in the file: it would stay as it is now.
  for t in filter raw mangle; do
    grep -q "^\*$t" "$1" && continue
    printf '%s\n' "$now" | grep -q "^\*$t" || continue
    echo "*$t"; for c in $($2 -w -t $t -S 2>/dev/null | sed -n 's/^-P \([A-Z]*\) .*/\1/p'); do echo ":$c ACCEPT [0:0]"; done; echo COMMIT
  done > "$1.more"
  cat "$1" "$1.more" | $2-restore -w 5 2>/dev/null || cat "$1" "$1.more" | $2-restore
}
rules "$D/v4" iptables; rules "$D/v6" ip6tables
if [ -f "$D/tables" ]; then
  tables > "$D/tables.now"
  while read -r fam name; do grep -qxF "$fam $name" "$D/tables" || nft delete table "$fam" "$name"; done < "$D/tables.now"
  while read -r fam name; do
    f="$D/nft.$fam.$name"; [ "$(plain "$f")" = "$(nft list table "$fam" "$name" 2>/dev/null | plain)" ] && continue
    nft delete table "$fam" "$name" 2>/dev/null; nft -f "$f"
  done < "$D/tables"
fi
S=$(command -v sshd || echo /usr/sbin/sshd)
if [ ! -x "$S" ] || "$S" -t; then
  if sd; then for u in $SSHU; do grep -q "^$u active" "$D/units" && systemctl restart "$u"; done
  elif command -v rc-service >/dev/null 2>&1; then rc-service sshd restart || rc-service dropbear restart
  else service ssh restart || service sshd restart; fi
fi
exit 0
`;

/** Prints "__ARMED__ token", or why there is no insurance. */
export function armCommand(user: string, seconds: number, dir = GUARD_DIR, undo = '') {
  return [
    '[ "$(uname -s)" = Linux ] && command -v tar >/dev/null 2>&1 || { echo __NOGUARD__; exit 0; }',
    COMMON,
    `D=${dir}; U=${shq(user)}; umask 077`,
    `FILES=${shq(FILES)}; WHOLE=${shq(WHOLE)}`,
    'now=$(date +%s)',
    // Only one at a time: the second one would save what the first has already changed.
    'if [ -f "$D/wait" ] && read -r t end < "$D/wait" && [ "${end:-0}" -gt "$((now - 20))" ]; then echo "__BUSY__ $((end - now)) $t"; exit 0; fi',
    'rm -rf "$D"; mkdir -p "$D" || { echo __NOGUARD__; exit 0; }',
    SAVE,
    `{ echo '#!/bin/sh'; echo "WHOLE='$WHOLE'"; printf '%s' ${shq(UNDO)}; } > "$D/undo.sh"`,
    ...(undo ? [`printf '%s\\n' ${shq(undo)} > "$D/more.sh"`] : []),
    `T="$now-$$"; echo "$T $((now + ${seconds}))" > "$D/wait"`,
    // The folder goes with it: there are password hashes and host keys inside.
    `printf '%s' ${shq(
      'D=$1; sleep $3; t=; [ -f "$D/wait" ] && read -r t _ < "$D/wait"; [ "$t" = "$2" ] || exit 0\nsh "$D/undo.sh" "$D" > /var/log/servermonitor-access.log 2>&1\nt=; [ -f "$D/wait" ] && read -r t _ < "$D/wait"; [ "$t" = "$2" ] && rm -rf "$D"\n',
    )} > "$D/timer.sh"`,
    // A unit of its own outlives the SSH session and a restart of SSH.
    `if ! { sd && command -v systemd-run >/dev/null 2>&1 && systemd-run --quiet --collect --unit="sm-access-$T" sh "$D/timer.sh" "$D" "$T" ${seconds} >/dev/null 2>&1; }; then`,
    '  SS=; command -v setsid >/dev/null 2>&1 && SS=setsid',
    `  $SS nohup sh "$D/timer.sh" "$D" "$T" ${seconds} >/dev/null 2>&1 </dev/null &`,
    'fi',
    'echo "__ARMED__ $T"',
  ].join('\n');
}

const mine = (token: string, dir: string) =>
  `D=${dir}; t=; [ -f "$D/wait" ] && read -r t _ < "$D/wait"; [ "$t" = ${shq(token)} ] || { echo __GONE__; exit 0; }`;
export const keepCommand = (token: string, dir = GUARD_DIR) =>
  `${mine(token, dir)}\nrm -rf "$D"; echo __KEPT__`;
export const undoCommand = (token: string, dir = GUARD_DIR) =>
  `${mine(token, dir)}\nsh "$D/undo.sh" "$D" > /var/log/servermonitor-access.log 2>&1; rm -rf "$D"; echo __UNDONE__`;

/** A brand-new connection with the saved login: proves the app still gets in. */
export async function verifyLogin(server: Server) {
  const conn = await connectTo(server, await loadSecret(server.id));
  try {
    const r = await conn.exec('echo __LOGIN_OK__');
    if (!r.stdout.includes('__LOGIN_OK__'))
      throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  } finally {
    await conn.disconnect().catch(() => {});
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function canLogin(server: Server, tries: number) {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(2500);
    try {
      await verifyLogin(getServer(server.id) ?? server);
      return true;
    } catch {
      // Tried again: the phone's own network may have blinked.
    }
  }
  return false;
}

class BusyError extends Error {
  constructor(
    readonly running: Insurance,
    message: string,
  ) {
    super(message);
  }
}

async function arm(server: Server, seconds: number, undo?: string): Promise<string | null> {
  const p = platformOf(server);
  if (server.host === 'demo' || (p && !isLinuxish(p))) return null;
  const r = await runShell(server, armCommand(server.username, seconds, GUARD_DIR, undo), {
    root: true,
  });
  const busy = r.stdout.match(/__BUSY__ (-?\d+) ([\d-]+)/);
  if (busy) {
    const min = Math.max(1, Math.ceil(Number(busy[1]) / 60));
    throw new BusyError(
      { token: busy[2], until: Date.now() + Math.max(0, Number(busy[1])) * 1000 },
      tr(
        `На сервере уже включена страховка доступа. Подтвердите её в меню терминала или повторите через ${min} мин.`,
        `Access insurance is already on. Confirm it in the terminal’s menu or try again in ${min} min.`,
      ),
    );
  }
  return r.stdout.match(/^__ARMED__ ([\d-]+)$/m)?.[1] ?? null;
}

/**
 * Does the work and proves the app can log in afterwards; otherwise the server goes back to how
 * it was. `seconds`: longer than the work can take.
 */
export async function withAccess<T>(
  server: Server,
  work: () => Promise<T>,
  {
    seconds = 90,
    undo,
    soft = false,
    onUndo,
  }: {
    seconds?: number;
    /** Shell run while restoring, for what had been changed before the insurance. */
    undo?: string;
    /** Without root there is no insurance; the work is still done and the login checked. */
    soft?: boolean;
    /** The server is as it was before: undo what the phone remembers too. */
    onUndo?: () => Promise<unknown>;
  } = {},
): Promise<T> {
  if (server.host === 'demo') return work();
  // The terminal's insurance is on: it covers this change too.
  if (insured(server.id)) {
    if (onUndo)
      throw new Error(
        tr(
          'В терминале включена страховка доступа. Сначала подтвердите её или верните всё как было.',
          'Access insurance is on in the terminal. Confirm it or undo first.',
        ),
      );
    return work();
  }
  const token = await arm(server, seconds, undo).catch((e) => {
    if (!soft || e instanceof BusyError) throw e;
    return null;
  });
  const until = Date.now() + seconds * 1000;
  let failed: { e: unknown } | undefined;
  let result: T | undefined;
  try {
    result = await work();
  } catch (e) {
    failed = { e };
  }
  if (await canLogin(server, 3)) {
    if (token) {
      const r = await runShell(server, keepCommand(token), { root: true });
      if (!r.stdout.includes('__KEPT__')) {
        await onUndo?.();
        throw new Error(REVERTED);
      }
    }
    if (failed) throw failed.e;
    return result as T;
  }
  if (!token)
    throw new Error(
      tr(
        'После изменения приложение не может войти на сервер. Проверьте доступ и сеть телефона.',
        'The app can’t log in to the server after the change. Check the access and the phone’s network.',
      ),
    );
  // The old connection may still be alive; if not, the server does it when the time is up.
  await Promise.race([
    runShell(server, undoCommand(token), { root: true }).catch(() => {}),
    sleep(20_000),
  ]);
  await onUndo?.();
  for (;;) {
    if (await canLogin(server, 1)) throw new Error(REVERTED);
    if (Date.now() > until + 40_000) break;
    await sleep(8000);
  }
  throw new Error(
    tr(
      'Приложение не может войти на сервер. Он уже должен был вернуть прежние настройки сам, проверьте сеть телефона и попробуйте открыть сервер снова.',
      'The app can’t log in. The server should have put the previous settings back by now: check the phone’s network and open the server again.',
    ),
  );
}

const REVERTED = tr(
  'После изменения приложение не смогло войти заново, поэтому сервер вернул всё как было. Доступ сохранён.',
  'The app couldn’t log in again after the change, so the server put everything back. Access is kept.',
);

// ---------- insurance turned on by hand, for the terminal ----------

const on = new Map<string, Insurance>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

const insured = (id: string) => {
  const x = on.get(id);
  return x && x.until > Date.now() ? x : undefined;
};

export function useInsurance(serverId: string) {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => on.get(serverId),
  );
}

export const INSURANCE_MINUTES = 10;

export async function insure(server: Server) {
  const seconds = INSURANCE_MINUTES * 60;
  let token: string | null;
  try {
    token = await arm(server, seconds);
  } catch (e) {
    // Turned on before the app was restarted: shown again, to be confirmed or undone.
    if (!(e instanceof BusyError)) throw e;
    on.set(server.id, e.running);
    return changed();
  }
  if (!token)
    throw new Error(
      tr(
        'На этой системе страховка не работает: она есть только для Linux.',
        'Insurance isn’t available on this system: it works on Linux only.',
      ),
    );
  on.set(server.id, { token, until: Date.now() + seconds * 1000 });
  changed();
}

/** Keeps the changes, after making sure a new login works. */
export async function confirmInsurance(server: Server) {
  const x = on.get(server.id);
  if (!x) return;
  if (!(await canLogin(server, 2)))
    throw new Error(
      tr(
        'Новое подключение не проходит, изменения не подтверждены. Исправьте доступ или нажмите «Вернуть».',
        'A new connection fails, so the changes aren’t confirmed. Fix the access or tap “Undo”.',
      ),
    );
  const r = await runShell(server, keepCommand(x.token), { root: true });
  forgetInsurance(server.id);
  if (!r.stdout.includes('__KEPT__')) throw new Error(REVERTED);
}

export async function undoInsured(server: Server) {
  const x = on.get(server.id);
  if (!x) return;
  await runShell(server, undoCommand(x.token), { root: true });
  forgetInsurance(server.id);
}

export function forgetInsurance(serverId: string) {
  if (on.delete(serverId)) changed();
}

// ---------- what is risky ----------

/** The change would shut the app out; `canKeep`: it can be made with SSH left open. */
export class LockoutError extends Error {
  constructor(
    message: string,
    readonly canKeep: boolean,
  ) {
    super(message);
  }
}

const RISKY: RegExp[] = [
  /\b(systemctl|service|rc-service|rc-update|update-rc\.d)\b[^|;&\n]*\b(stop|restart|disable|mask|kill|del|remove|off)\b[^|;&\n]*\b(sshd?|dropbear|network\w*|NetworkManager|systemd-networkd|dhcpcd|wg-quick|tailscaled|openvpn|zerotier-one)\b/i,
  /\b(service|rc-service|\/etc\/init\.d\/)\s*(sshd?|dropbear|network\w*)\s+(stop|restart)\b/i,
  /\b(systemctl|service|rc-service)\b[^|;&\n]*\b(start|restart|reload|enable)\b[^|;&\n]*\b(ufw|firewalld|nftables|iptables|netfilter-persistent)\b/i,
  /\bufw\b[^|;&\n]*\b(enable|reset|default|deny|reject|delete|limit|reload|insert|prepend)\b/i,
  /\bip6?tables(-restore|-legacy|-nft)?\b(?![^|;&\n]*\s(-L|-S|--list|--list-rules|--version)\b)[^|;&\n]*(\s-[PAIDFRX]\b|--(policy|append|insert|delete|flush)|restore|<)/,
  /\bnft\b[^|;&\n]*\b(add|insert|delete|flush|replace|create|-f)\b/,
  /\bfirewall-cmd\b[^|;&\n]*--(add|remove|set|reload|complete-reload|panic-on|change)/,
  /\bip\s+(-\S+\s+)*(link\s+(set|del\w*)|l\s+set)\b/,
  /\bip\s+(-\S+\s+)*(a|addr|address|r|route|rule)\s+(del\w*|flush|replace|change)\b/,
  /\b(ifdown|ifconfig\s+\S+\s+down|netplan\s+(apply|try)|dhclient\s+-r|wg-quick\s+down|tailscale\s+(down|logout|up))\b/,
  /\bnmcli\b[^|;&\n]*\b(down|off|delete|modify|disconnect)\b/,
  /\b(passwd|chpasswd|usermod|userdel|deluser|chage|vipw|gpasswd)\b/,
  /\b(pkill|killall|kill\b[^|;&\n]*pidof)\b[^|;&\n]*\b(sshd?|dropbear|systemd|init)\b/,
  /\b(apt|apt-get|dnf|yum|apk|pacman|zypper)\b[^|;&\n]*\b(remove|purge|autoremove|erase|del|-R\w*|rm)\b[^|;&\n]*\b(openssh\S*|ssh|ssh-server|sudo|dropbear|network\S*|systemd\S*)\b/,
  /(>|\btee\b|\bsed\b[^|;&\n]*-i|\brm\b|\bmv\b|\bcp\b|\bchmod\b|\bchown\b|\btruncate\b)[^|;&\n]*(sshd_config|\/etc\/ssh|\.ssh\b|authorized_keys|\/etc\/(passwd|shadow|group|sudoers|pam\.d|security|hosts\.(deny|allow)|nologin|ufw|nftables|netplan|network|shells))/,
  /\b(chmod|chown)\b[^|;&\n]*\s(\/|\/root|\/etc|\/home|\/home\/\w+|~|\$HOME)\/?\s*($|[|;&\n])/,
];

/** A command that may cut off SSH. Comments don't count. */
export const isRiskyCommand = (command: string) => {
  const text = command.replace(/(^|\s)#.*$/gm, '').replace(/\\\n/g, ' ');
  return RISKY.some((r) => r.test(text));
};

/** Why stopping, starting or switching this service may cost the access; null: it can't. */
export function serviceRisk(name: string, action: string): string | null {
  const n = name.replace(/\.(service|socket)$/, '');
  const off = action === 'stop' || action === 'restart' || action === 'boot-off';
  const up = action === 'start' || action === 'restart' || action === 'boot-on';
  if (
    off &&
    /^(NetworkManager|systemd-networkd|networking|network|netif|dhcpcd|connman|wpa_supplicant|ifup@.*|netplan.*)$/.test(
      n,
    )
  )
    return tr(
      'Это сеть сервера: без неё он станет недоступен, в том числе по SSH.',
      'This is the server’s network: without it the server can’t be reached, not even over SSH.',
    );
  if (
    off &&
    /^(wg-quick@.*|wg-.*|tailscaled|openvpn.*|zerotier-one|netbird|nebula|strongswan.*)$/.test(n)
  )
    return tr(
      'Это VPN. Если приложение подключается через него, доступ пропадёт.',
      'This is a VPN. If the app connects through it, the access is lost.',
    );
  if (
    up &&
    /^(ufw|firewalld|nftables|iptables|ip6tables|netfilter-persistent|shorewall|csf|lfd)$/.test(n)
  )
    return tr(
      'Это файрвол. Если в его правилах не разрешён порт SSH, доступ закроется.',
      'This is a firewall. If its rules don’t allow the SSH port, the access is closed.',
    );
  return null;
}

/** Files and folders a login depends on: keys, the home folder of the app's user, PAM. */
export function isAccessPath(path: string, server: Pick<Server, 'username'>) {
  const p = path.replace(/\/+$/, '') || '/';
  const home = server.username === 'root' ? '/root' : `/home/${server.username}`;
  return (
    p === home ||
    /^\/(root|home\/[^/]+)\/\.ssh(\/|$)/.test(p) ||
    /^\/etc\/(ssh|pam\.d|security|sudoers\.d|ufw|firewalld|iptables)(\/|$)/.test(p) ||
    /^\/etc\/(passwd|shadow|group|gshadow|sudoers|hosts\.allow|hosts\.deny|nologin|shells|nftables\.conf)$/.test(
      p,
    )
  );
}

/** Said in the question before a risky action; empty where there is no insurance. */
export function insuredNote(server: Server | undefined) {
  const p = server && platformOf(server);
  if (!server || (p && !isLinuxish(p))) return '';
  return tr(
    'Страховка: если после этого приложение не сможет войти, сервер сам вернёт всё как было примерно через полторы минуты.',
    'Insurance: if the app can’t log in afterwards, the server puts everything back by itself in about a minute and a half.',
  );
}
