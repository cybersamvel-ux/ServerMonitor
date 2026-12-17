/**
 * Moving SSH to another port without losing access:
 *  1. add the new port next to the current ones (sshd drop-in, ssh.socket
 *     on newer Ubuntu, SELinux label) and open it in the firewall;
 *  2. log in on the new port with a fresh connection — on failure undo all;
 *  3. switch the app to the new port, drop the old ones, log in again —
 *     on failure put the old ports back;
 *  4. close the old port in the firewall and point fail2ban at the new one.
 * Works with any init (reload via RELOAD_SSHD), without the sshd_config.d
 * drop-in (FreeBSD, older distros: a marked block at the top of
 * sshd_config), and without ss (sockstat on FreeBSD, netstat on BusyBox).
 * pf/ipfw on FreeBSD aren't touched: the app only warns.
 */
import { logged } from './action-log';
import { runShell } from './agent';
import { loadSecret } from './secrets';
import { RELOAD_SSHD } from './security';
import { getServer, updateServer, type Server } from './servers';
import { closeServer, connectTo } from './ssh/connection-manager';
import { tr } from './i18n';

const F = '/etc/ssh/sshd_config.d/00-servermonitor-port.conf';
const MAIN = '/etc/ssh/sshd_config';
const SOCK = '/etc/systemd/system/ssh.socket.d/00-servermonitor-port.conf';

const DROPIN_RE = `grep -Eiq "^[[:space:]]*Include[[:space:]].*sshd_config\\.d" ${MAIN} 2>/dev/null`;

/** Shell function: is something listening on TCP port $1 (ss, sockstat or netstat)? */
const LISTENING_FN = [
  'listening() {',
  '  if command -v ss >/dev/null 2>&1; then ss -ltn 2>/dev/null | awk -v p=":$1" \'NR > 1 && substr($4, length($4) - length(p) + 1) == p { f = 1 } END { exit !f }\'',
  '  elif command -v sockstat >/dev/null 2>&1; then sockstat -46l -P tcp -p "$1" 2>/dev/null | awk \'NR > 1 { f = 1 } END { exit !f }\'',
  '  else netstat -ltn 2>/dev/null | awk -v p="$1" \'{ n = split($4, a, /[:.]/); if (a[n] == p) f = 1 } END { exit !f }\'; fi',
  '}',
].join('\n');

const NAP = 'sleep 0.5 2>/dev/null || sleep 1';

/** Reads the current ports, the firewall and how sshd is started. */
export const PORT_INFO_COMMAND = [
  'export LC_ALL=C',
  'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
  'echo "ports=$("$S" -T 2>/dev/null | awk \'$1 == "port" { print $2 }\' | sort -un | tr "\\n" " ")"',
  `${DROPIN_RE} && echo dropin=1`,
  `[ -f ${F} ] && echo own=1`,
  'systemctl is-active -q ssh.socket 2>/dev/null && echo socket=1',
  'if [ "$(ufw status 2>/dev/null | head -1 | awk \'{print $2}\')" = active ]; then echo fw=ufw; elif [ "$(systemctl is-active firewalld 2>/dev/null)" = active ]; then echo fw=firewalld; elif pfctl -s info 2>/dev/null | grep -q "Status: Enabled"; then echo fw=pf; elif [ "$(sysctl -n net.inet.ip.fw.enable 2>/dev/null)" = 1 ]; then echo fw=ipfw; elif [ "$(iptables -S INPUT 2>/dev/null | grep -c \'^-A INPUT\')" -gt 0 ] || iptables -S INPUT 2>/dev/null | grep -q "^-P INPUT DROP"; then echo fw=iptables; else echo fw=none; fi',
  'command -v getenforce >/dev/null 2>&1 && echo "selinux=$(getenforce 2>/dev/null)"',
  'command -v fail2ban-client >/dev/null 2>&1 && echo f2b=1',
  'echo __PORT_OK__',
].join('\n');

export type PortInfo = {
  ports: number[];
  dropin: boolean;
  own: boolean;
  socket: boolean;
  /** pf / ipfw (FreeBSD): detected, but the app doesn't change their rules. */
  firewall: 'ufw' | 'firewalld' | 'iptables' | 'pf' | 'ipfw' | 'none';
  selinux: boolean;
  fail2ban: boolean;
};

export function parsePortInfo(stdout: string): PortInfo {
  if (!stdout.includes('__PORT_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  const get = (k: string) => stdout.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const fw = get('fw');
  return {
    ports: get('ports')
      .split(/\s+/)
      .map(Number)
      .filter((n) => n > 0),
    dropin: get('dropin') === '1',
    own: get('own') === '1',
    socket: get('socket') === '1',
    firewall:
      fw === 'ufw' || fw === 'firewalld' || fw === 'iptables' || fw === 'pf' || fw === 'ipfw'
        ? fw
        : 'none',
    selinux: /^(enforcing|permissive)$/i.test(get('selinux')),
    fail2ban: get('f2b') === '1',
  };
}

export function validPort(n: number) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

/** Ports better left alone: well-known services and the usual scanner targets. */
export function portWarning(n: number): string | null {
  if (n === 22) return null;
  if (n < 1024)
    return tr(
      'Порты до 1024 обычно заняты системными службами — лучше взять от 1024.',
      'Ports below 1024 are usually used by system services — better pick 1024 or above.',
    );
  if ([2222, 2022, 22222, 8022].includes(n))
    return tr(
      'Этот порт боты проверяют сразу после 22 — от сканирования он почти не спасёт.',
      'Bots check this port right after 22 — it barely helps against scanning.',
    );
  if ([3306, 5432, 6379, 8080, 8443, 27017, 9000, 3000, 5000].includes(n))
    return tr(
      'Этот порт обычно занят другой программой.',
      'This port is usually used by another program.',
    );
  return null;
}

/** A random port in 20000–60999. */
export function randomPort() {
  return 20000 + Math.floor(Math.random() * 41000);
}

// ---------- scripts ----------

const RESTORE = [
  'restore() {',
  `  [ -f ${MAIN}.servermonitor-port-prev ] && mv -f ${MAIN}.servermonitor-port-prev ${MAIN}`,
  `  if [ -f ${F}.servermonitor-prev ]; then mv -f ${F}.servermonitor-prev ${F}; else rm -f ${F}; fi`,
  `  if [ -f ${SOCK}.servermonitor-prev ]; then mv -f ${SOCK}.servermonitor-prev ${SOCK}; elif [ -f ${SOCK}.servermonitor-new ]; then rm -f ${SOCK}; fi`,
  `  rm -f ${SOCK}.servermonitor-new`,
  '  apply_sshd',
  '}',
].join('\n');

/** Makes sshd (or ssh.socket) listen on what the config now says. */
const APPLY = [
  'apply_sshd() {',
  '  if systemctl is-active -q ssh.socket 2>/dev/null || [ -f ' + SOCK + ' ]; then',
  '    systemctl daemon-reload',
  '    systemctl restart ssh.socket',
  '  else',
  `    ${RELOAD_SSHD}`,
  '  fi',
  '}',
].join('\n');

/** Drop-in when sshd reads sshd_config.d, else a marked block at the top of sshd_config. */
const MODE = `if ${DROPIN_RE}; then MODE=dropin; mkdir -p /etc/ssh/sshd_config.d; else MODE=main; fi`;

/** Ports in the sshd drop-in or our block (and ssh.socket when there is no generator for it). */
function writePorts(ports: number[]) {
  const list = ports.join(' ');
  return [
    'if [ "$MODE" = dropin ]; then',
    `  { echo "# ServerMonitor: SSH port"; for p in ${list}; do echo "Port $p"; done; } > ${F}`,
    `  chmod 644 ${F}`,
    'else',
    // At the top: Port isn't allowed inside a Match block at the end.
    `  t=${MAIN}.servermonitor-tmp`,
    `  { echo "# ServerMonitor: SSH port"; for p in ${list}; do echo "Port $p"; done; echo "# ServerMonitor: end"; awk '/^# ServerMonitor: SSH port$/ { skip = 1; next } skip && /^# ServerMonitor: end$/ { skip = 0; next } !skip' ${MAIN}; } > "$t"`,
    `  cat "$t" > ${MAIN}; rm -f "$t"`,
    'fi',
    'if systemctl is-active -q ssh.socket 2>/dev/null && [ ! -x /usr/lib/systemd/system-generators/sshd-socket-generator ] && [ ! -x /lib/systemd/system-generators/sshd-socket-generator ]; then',
    `  mkdir -p ${SOCK.replace(/\/[^/]+$/, '')}`,
    `  [ -f ${SOCK} ] && [ ! -f ${SOCK}.servermonitor-prev ] && cp -p ${SOCK} ${SOCK}.servermonitor-prev`,
    `  [ -f ${SOCK} ] || touch ${SOCK}.servermonitor-new`,
    `  { echo "[Socket]"; echo "ListenStream="; for p in ${list}; do echo "ListenStream=$p"; done; } > ${SOCK}`,
    'fi',
  ].join('\n');
}

const LISTENING = (port: number) =>
  `for i in 1 2 3 4 5 6 7 8 9 10; do listening ${port} && break; ${NAP}; done; listening ${port}`;

function openFirewall(port: number) {
  return [
    'fw=none',
    `if [ "$(ufw status 2>/dev/null | head -1 | awk '{print $2}')" = active ]; then ufw allow ${port}/tcp comment 'SSH (ServerMonitor)' >/dev/null; fw=ufw`,
    `elif [ "$(systemctl is-active firewalld 2>/dev/null)" = active ]; then firewall-cmd -q --permanent --add-port=${port}/tcp && firewall-cmd -q --add-port=${port}/tcp; fw=firewalld`,
    // pf / ipfw rules live in hand-written files: left alone, the login check tells.
    'elif pfctl -s info 2>/dev/null | grep -q "Status: Enabled"; then fw=pf',
    'elif [ "$(sysctl -n net.inet.ip.fw.enable 2>/dev/null)" = 1 ]; then fw=ipfw',
    `elif iptables -S INPUT 2>/dev/null | grep -qE '^-A INPUT|^-P INPUT DROP'; then iptables -C INPUT -p tcp --dport ${port} -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport ${port} -j ACCEPT; ip6tables -C INPUT -p tcp --dport ${port} -j ACCEPT 2>/dev/null || ip6tables -I INPUT -p tcp --dport ${port} -j ACCEPT 2>/dev/null || true; command -v netfilter-persistent >/dev/null 2>&1 && netfilter-persistent save >/dev/null 2>&1; fw=iptables`,
    'fi',
    'echo "fw=$fw"',
  ].join('\n');
}

function closeFirewall(port: number) {
  return [
    `if [ "$(ufw status 2>/dev/null | head -1 | awk '{print $2}')" = active ]; then`,
    `  ufw delete allow ${port}/tcp >/dev/null 2>&1 || true; ufw delete allow ${port} >/dev/null 2>&1 || true`,
    ...(port === 22
      ? [
          '  ufw delete allow OpenSSH >/dev/null 2>&1 || true; ufw delete allow ssh >/dev/null 2>&1 || true',
          '  ufw delete limit OpenSSH >/dev/null 2>&1 || true; ufw delete limit ssh >/dev/null 2>&1 || true; ufw delete limit 22/tcp >/dev/null 2>&1 || true',
        ]
      : []),
    `elif [ "$(systemctl is-active firewalld 2>/dev/null)" = active ]; then`,
    `  firewall-cmd -q --permanent --remove-port=${port}/tcp 2>/dev/null; firewall-cmd -q --remove-port=${port}/tcp 2>/dev/null`,
    ...(port === 22
      ? [
          '  firewall-cmd -q --permanent --remove-service=ssh 2>/dev/null; firewall-cmd -q --remove-service=ssh 2>/dev/null',
        ]
      : []),
    'fi',
    'true',
  ].join('\n');
}

/** Step 1: listen on the old ports and the new one. */
export function addPortCommand(port: number, current: number[], opts: { again?: boolean } = {}) {
  const all = [...new Set([...current, port])];
  return [
    'set -e',
    'export LC_ALL=C',
    'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
    APPLY,
    RESTORE,
    LISTENING_FN,
    MODE,
    // Again = the new port is ours already, only the old ones come back.
    opts.again ? ':' : `if listening ${port}; then echo __BUSY__; exit 0; fi`,
    // SELinux only lets sshd bind labelled ports.
    'if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce)" != Disabled ]; then',
    `  if command -v semanage >/dev/null 2>&1; then semanage port -a -t ssh_port_t -p tcp ${port} 2>/dev/null || semanage port -m -t ssh_port_t -p tcp ${port} 2>/dev/null || true; else echo __SELINUX__; exit 0; fi`,
    'fi',
    `rm -f ${MAIN}.servermonitor-port-prev ${F}.servermonitor-prev ${SOCK}.servermonitor-prev ${SOCK}.servermonitor-new`,
    `cp -p ${MAIN} ${MAIN}.servermonitor-port-prev`,
    `[ -f ${F} ] && cp -p ${F} ${F}.servermonitor-prev || true`,
    // Port lines elsewhere would add up with ours; ours now hold the full list.
    // (awk + cat instead of sed -i: BSD and BusyBox sed differ; cat keeps owner and mode.)
    `t=${MAIN}.servermonitor-tmp; awk '{ if ($0 ~ /^[ \t]*[Pp][Oo][Rr][Tt][ \t]/) print "#servermonitor# " $0; else print }' ${MAIN} > "$t" && cat "$t" > ${MAIN}; rm -f "$t"`,
    writePorts(all),
    'if ! e=$("$S" -t 2>&1); then restore || true; echo "__INVALID__ $e"; exit 0; fi',
    openFirewall(port),
    'apply_sshd || true',
    `if ! { ${LISTENING(port)}; }; then restore || true; echo __NOT_LISTENING__; exit 0; fi`,
    'echo __ADDED__',
  ].join('\n');
}

/** Undo step 1 (the new port didn't work from the phone). */
export function rollbackAddCommand(port: number) {
  return ['export LC_ALL=C', APPLY, RESTORE, 'restore', closeFirewall(port), 'echo __OK__'].join(
    '\n',
  );
}

/** Step 3: only the new port. */
export function finalizeCommand(port: number) {
  return [
    'set -e',
    'export LC_ALL=C',
    'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
    APPLY,
    LISTENING_FN,
    MODE,
    writePorts([port]),
    'if ! e=$("$S" -t 2>&1); then echo "__INVALID__ $e"; exit 0; fi',
    'apply_sshd || true',
    `${LISTENING(port)} || { echo __NOT_LISTENING__; exit 0; }`,
    'echo __FINAL__',
  ].join('\n');
}

/** Step 4: firewall and fail2ban; drop the backups. */
export function cleanupCommand(port: number, oldPorts: number[], closeOld: boolean) {
  return [
    'export LC_ALL=C',
    ...(closeOld ? oldPorts.filter((p) => p !== port).map(closeFirewall) : []),
    'if command -v fail2ban-client >/dev/null 2>&1; then',
    '  for d in /etc/fail2ban/jail.d /usr/local/etc/fail2ban/jail.d; do',
    `    [ -d "$d" ] && printf '%s\\n' '# ServerMonitor: SSH port' '[sshd]' 'port = ${port}' > "$d/zz-servermonitor-sshport.local"`,
    '  done',
    '  fail2ban-client reload >/dev/null 2>&1 || systemctl restart fail2ban >/dev/null 2>&1 || rc-service fail2ban restart >/dev/null 2>&1 || service fail2ban restart >/dev/null 2>&1 || true',
    'fi',
    `rm -f ${MAIN}.servermonitor-port-prev ${F}.servermonitor-prev ${SOCK}.servermonitor-prev ${SOCK}.servermonitor-new`,
    'echo __OK__',
  ].join('\n');
}

// ---------- the whole move ----------

async function loginOn(server: Server, port: number) {
  const conn = await connectTo({ ...server, port }, await loadSecret(server.id));
  try {
    const r = await conn.exec('echo __LOGIN_OK__');
    if (!r.stdout.includes('__LOGIN_OK__'))
      throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  } finally {
    await conn.disconnect().catch(() => {});
  }
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const tail = (r: { stdout: string; stderr: string }) =>
  (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n');

export async function changeSshPort(
  server: Server,
  port: number,
  opts: { closeOld: boolean },
  progress: (text: string) => void,
) {
  return logged(
    server,
    tr(`Порт SSH изменён на ${port}`, `SSH port changed to ${port}`),
    () => move(server, port, opts, progress),
    tr(`было: ${server.port}`, `was: ${server.port}`),
  );
}

async function move(
  server: Server,
  port: number,
  opts: { closeOld: boolean },
  progress: (text: string) => void,
) {
  if (!validPort(port))
    throw new Error(tr('Порт должен быть от 1 до 65535', 'The port must be between 1 and 65535'));
  progress(tr('Читаю настройки SSH…', 'Reading SSH settings…'));
  const info = parsePortInfo((await runShell(server, PORT_INFO_COMMAND, { root: true })).stdout);
  if (info.ports.length === 1 && info.ports[0] === port)
    throw new Error(tr('SSH уже работает на этом порту', 'SSH already runs on this port'));
  const old = info.ports.length ? info.ports : [server.port];

  progress(
    tr(
      `Открываю порт ${port} рядом с ${old.join(', ')}…`,
      `Opening port ${port} next to ${old.join(', ')}…`,
    ),
  );
  const r = await runShell(server, addPortCommand(port, old), { root: true });
  const out = r.stdout;
  if (out.includes('__BUSY__'))
    throw new Error(
      tr(
        `Порт ${port} уже занят другой программой — выберите другой.`,
        `Port ${port} is already used by another program — pick another one.`,
      ),
    );
  if (out.includes('__SELINUX__'))
    throw new Error(
      tr(
        'Включён SELinux, а утилиты semanage нет. Установите policycoreutils-python-utils и повторите.',
        'SELinux is on but semanage isn’t installed. Install policycoreutils-python-utils and try again.',
      ),
    );
  const invalid = out.match(/__INVALID__ (.*)/);
  if (invalid)
    throw new Error(
      tr(
        `sshd отклонил настройку, всё возвращено как было: ${invalid[1]}`,
        `sshd rejected the setting, everything was rolled back: ${invalid[1]}`,
      ),
    );
  if (out.includes('__NOT_LISTENING__'))
    throw new Error(
      tr(
        `sshd не начал слушать порт ${port}, всё возвращено как было.`,
        `sshd didn’t start listening on port ${port}, everything was rolled back.`,
      ),
    );
  if (!out.includes('__ADDED__'))
    throw new Error(tail(r) || tr('Не удалось добавить порт', 'Couldn’t add the port'));

  progress(tr(`Проверяю вход на порт ${port}…`, `Checking login on port ${port}…`));
  try {
    await loginOn(server, port);
  } catch (e) {
    progress(tr('Не получилось — возвращаю как было…', 'That didn’t work — rolling back…'));
    await runShell(server, rollbackAddCommand(port), { root: true }).catch(() => {});
    throw new Error(
      tr(
        `С телефона не получилось войти на порт ${port} (${msg(e)}). Всё возвращено как было. ${pfNote(info, port)}Частая причина — внешний файрвол у хостинга (Security Group, Cloud Firewall): откройте там порт ${port} и повторите.`,
        `Couldn’t log in on port ${port} from the phone (${msg(e)}). Everything was rolled back. ${pfNote(info, port)}A common cause is the hosting provider’s external firewall (Security Group, Cloud Firewall): open port ${port} there and try again.`,
      ),
    );
  }

  // From here the app uses the new port.
  updateServer(server.id, { port });
  closeServer(server.id);
  const s = getServer(server.id) ?? { ...server, port };

  progress(
    tr(
      `Закрываю ${old.length > 1 ? 'старые порты' : `порт ${old[0]}`} в SSH…`,
      `Closing ${old.length > 1 ? 'the old ports' : `port ${old[0]}`} in SSH…`,
    ),
  );
  const f = await runShell(s, finalizeCommand(port), { root: true });
  if (!f.stdout.includes('__FINAL__')) {
    // Both ports still work; leave it so and say so.
    return {
      oldStillOpen: true,
      warning: tr(
        `Старый порт оставлен открытым: ${tail(f)}`,
        `The old port was left open: ${tail(f)}`,
      ),
    };
  }
  try {
    await loginOn(s, port);
  } catch (e) {
    progress(tr('Возвращаю оба порта…', 'Restoring both ports…'));
    await runShell(s, addPortCommand(port, old, { again: true }), { root: true }).catch(() => {});
    return {
      oldStillOpen: true,
      warning: tr(
        `После закрытия старого порта вход не прошёл (${msg(e)}), поэтому SSH слушает оба порта.`,
        `Login failed after closing the old port (${msg(e)}), so SSH listens on both ports.`,
      ),
    };
  }

  progress(
    info.fail2ban
      ? tr('Настраиваю файрвол и fail2ban…', 'Setting up the firewall and fail2ban…')
      : tr('Настраиваю файрвол…', 'Setting up the firewall…'),
  );
  await runShell(s, cleanupCommand(port, old, opts.closeOld), { root: true }).catch(() => {});
  const bsdFw = info.firewall === 'pf' || info.firewall === 'ipfw';
  return {
    oldStillOpen: false,
    warning: bsdFw
      ? tr(
          `Правила ${info.firewall} приложение не меняет: старый порт ${old.join(', ')} в них остался — уберите его вручную.`,
          `The app doesn’t change ${info.firewall} rules: the old port ${old.join(', ')} is still allowed there — remove it by hand.`,
        )
      : (null as string | null),
    firewall: info.firewall,
  };
}

/** pf / ipfw block the new port unless a rule lets it in. */
function pfNote(info: PortInfo, port: number) {
  if (info.firewall !== 'pf' && info.firewall !== 'ipfw') return '';
  return tr(
    `Включён ${info.firewall}: приложение не меняет его правила — разрешите порт ${port} в нём вручную. `,
    `${info.firewall} is on: the app doesn’t change its rules — allow port ${port} in it by hand. `,
  );
}
