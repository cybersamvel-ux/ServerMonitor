/**
 * Services (systemd, OpenRC, FreeBSD rc.d, Windows; the agent maps every
 * init onto systemd's active/sub words): state, labels, which ones are
 * routine system plumbing.
 */
import { serviceRisk, withAccess } from './access-guard';
import { logged } from './action-log';
import { runShell } from './agent';
import { tr } from './i18n';
import type { ServerPlatform } from './platform';
import type { Server } from './servers';

export type Service = { name: string; active: string; sub: string; description: string };
export type ServiceKind = 'running' | 'done' | 'failed' | 'starting' | 'stopped';

/** Plumbing every Linux box has; hidden unless asked for. */
export const SYSTEM_SERVICE =
  /^(systemd-|getty@|serial-getty@|user@|user-runtime-dir@|dbus|polkit|udisks|multipathd|ModemManager|networkd-dispatcher|unattended-upgrades|rsyslog|apport|snapd|lvm2|blk-availability|kmod|setvtrgb|console-|keyboard-|plymouth|finalrd|irqbalance|packagekit|qemu-guest-agent|cloud-|apparmor|e2scrub|fwupd|rtkit|accounts-daemon|thermald|upower|wpa_supplicant|NetworkManager|open-vm-tools|vgauth|grub-|ufw\.|iscsid|open-iscsi|mdmonitor|lxd-|pollinate|motd-news|secureboot|sysstat|atd|ua-|ubuntu-|esm-|hv-|walinuxagent|google-|amazon-|rc-local|emergency|rescue|debug-shell|chrony-wait|acpid|dm-event|dmesg|hwclock|cryptdisks|x11-common)/i;

/** OpenRC (Alpine) and FreeBSD rc.d boot plumbing. */
const RC_SYSTEM =
  /^(sysfs|devfs|procfs|dmesg|hwdrivers|modules|mdev|udev|udev-trigger|udev-settle|udev-postmount|hwclock|bootmisc|hostname|sysctl|syslog|klogd|networking|loopback|localmount|netmount|fsck|root|swap|urandom|seedrng|savecache|killprocs|mount-ro|termencoding|keymaps|machine-id|cgroups|firstboot|local|mtab|binfmt|staticroute|osclock|consolefont|numlock|save-keymaps|save-termencoding|cleanvar|cleartmp|ip6addrctl|devd|syslogd|dumpon|newsyslog|virecover|motd|os-release|ntpdate|growfs|savecore|moused|mixer|adjkerntz|hostid|hostid_save|kldxref|random|rctl|zfs|zvol|zpool|gptboot|bgfsck|ldconfig|msgs|securelevel|utx|accounting|mdconfig|mdconfig2|var|tmp)$/;

/** Windows' own services (running or automatic on every install). */
const WIN_SYSTEM =
  /^(AppIDSvc|Appinfo|AppXSvc|AudioEndpointBuilder|Audiosrv|BFE|BITS|BrokerInfrastructure|CDPSvc|CDPUserSvc|CertPropSvc|ClipSVC|COMSysApp|CoreMessagingRegistrar|CryptSvc|DcomLaunch|DeviceAssociationService|Dhcp|DiagTrack|DispBrokerDesktopSvc|Dnscache|DoSvc|DPS|DsmSvc|DsSvc|DusmSvc|EventLog|EventSystem|FontCache|gpsvc|hidserv|InstallService|iphlpsvc|KeyIso|KPSSVC|LanmanServer|LanmanWorkstation|LicenseManager|lmhosts|LSM|MapsBroker|mpssvc|MSDTC|msiserver|NcbService|Netlogon|netprofm|NgcCtnrSvc|NgcSvc|NlaSvc|nsi|OneSyncSvc|PcaSvc|PlugPlay|Power|ProfSvc|RemoteRegistry|RmSvc|RpcEptMapper|RpcSs|SamSs|Schedule|SecurityHealthService|SEMgrSvc|SENS|Sense|SessionEnv|ShellHWDetection|smphost|Spooler|sppsvc|SstpSvc|StateRepository|StorSvc|SysMain|SystemEventsBroker|TabletInputService|TermService|Themes|TimeBrokerSvc|TokenBroker|TrkWks|TrustedInstaller|UALSVC|UmRdpService|UserManager|UsoSvc|VaultSvc|vds|vm\w+|W32Time|WaaSMedicSvc|Wcmsvc|WdiServiceHost|WdiSystemHost|WdNisSvc|Wecsvc|WerSvc|WinDefend|WinHttpAutoProxySvc|Winmgmt|WinRM|WpnService|WpnUserService|WSearch|wuauserv|cbdhsvc|camsvc|edgeupdate\w*|gupdate\w*|MicrosoftEdgeElevationService|tiledatamodelsvc|embeddedmode|webthreatdefsvc|webthreatdefusersvc|WSAIFabricSvc|whesvc|InventorySvc|Ssh-agent|AzureAttestService|WindowsAzureGuestAgent|RdAgent|GCArcService|AmazonSSMAgent|AWSLiteAgent|LSMS?)(_[0-9a-f]+)?$/i;

/** Routine plumbing of the server's system: hidden unless asked for. */
export function isSystemService(name: string, p?: ServerPlatform) {
  if (p?.family === 'windows') return WIN_SYSTEM.test(name);
  if (p?.init === 'openrc' || p?.init === 'bsdrc')
    return RC_SYSTEM.test(name) || SYSTEM_SERVICE.test(name);
  return SYSTEM_SERVICE.test(name);
}

export function serviceKind(s: Service): ServiceKind {
  if (s.active === 'failed') return 'failed';
  // It keeps falling and systemd keeps starting it: "activating" in systemd's words.
  if (/^auto-restart/.test(s.sub)) return 'failed';
  if (s.active === 'activating' || s.active === 'reloading' || s.active === 'deactivating') {
    return 'starting';
  }
  if (s.active === 'active') return s.sub === 'exited' ? 'done' : 'running';
  return 'stopped';
}

export const SERVICE_STATE: Record<ServiceKind, string> = {
  running: tr('работает', 'running'),
  done: tr('выполнен', 'done'),
  failed: tr('ошибка', 'failed'),
  starting: tr('запускается', 'starting'),
  stopped: tr('остановлен', 'stopped'),
};

export const shortService = (name: string) => name.replace(/\.service$/, '');

// ---------- start at boot ----------

/** Whether the service starts at boot: 'on', 'off', or 'fixed' (static, masked, part of another). */
export type Autostart = 'on' | 'off' | 'fixed';

/**
 * Every installed service and whether it starts at boot — also the stopped,
 * switched-off ones the running list leaves out. "A name state" lines.
 */
export const AUTOSTART_COMMAND = String.raw`export LC_ALL=C
if [ -d /run/systemd/system ]; then
  systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null | awk '$1 !~ /@\.service$/ { print "A", $1, $2 }'
  systemctl list-unit-files --type=socket,timer,path --no-legend --no-pager 2>/dev/null | awk '$2 ~ /^enabled/ { print "W", $1 }'
  echo "UP $(cut -d. -f1 /proc/uptime)"
  systemctl show '*.service' -p Id,LoadState,MemoryCurrent,ActiveEnterTimestampMonotonic,TriggeredBy,ActiveState --no-pager 2>/dev/null |
    awk -F= 'function out() { if (id != "" && load == "loaded") print "I", id, (st == "active" && mem ~ /^[0-9]+$/ && length(mem) < 16 ? mem : "-"), (st == "active" && at > 0 ? int(at / 1000000) : "-"), (by != "" ? by : "-"); id = load = mem = by = st = ""; at = 0 }
      $0 == "" { out(); next } $1 == "Id" { id = $2 } $1 == "LoadState" { load = $2 } $1 == "MemoryCurrent" { mem = $2 } $1 == "ActiveEnterTimestampMonotonic" { at = $2 } $1 == "TriggeredBy" { by = $2 } $1 == "ActiveState" { st = $2 } END { out() }'
  # Without the disk cache, which systemd counts in: cron "took" 170 MB of it.
  cd /sys/fs/cgroup/system.slice 2>/dev/null && grep -H '^anon ' *.service/memory.stat */*.service/memory.stat 2>/dev/null | awk '{ sub(/\/memory\.stat:anon$/, "", $1); sub(/^.*\//, "", $1); print "M", $1, $2 }'
elif command -v rc-update >/dev/null 2>&1; then
  rc-update show -v 2>/dev/null | awk '$2 == "|" { print "A", $1, ($3 != "" ? "enabled" : "disabled") }'
elif [ "$(uname -s)" = FreeBSD ]; then
  e=" $(service -e 2>/dev/null | xargs -n1 basename 2>/dev/null | tr '\n' ' ') "
  for n in $(service -l 2>/dev/null); do case "$e" in *" $n "*) echo "A $n enabled";; *) echo "A $n disabled";; esac; done
fi
echo __AUTO_OK__`;

export function parseAutostart(stdout: string): Map<string, Autostart> | null {
  if (!stdout.includes('__AUTO_OK__')) return null;
  const m = new Map<string, Autostart>();
  for (const line of stdout.split('\n')) {
    const [a, name, state] = line.trim().split(/\s+/);
    if (a !== 'A' || !name) continue;
    m.set(
      name,
      /^enabled/.test(state ?? '') ? 'on' : /^disabled$/.test(state ?? '') ? 'off' : 'fixed',
    );
  }
  return m;
}

export type ServiceInfo = {
  /** Bytes, with everything it has started and (cgroup v2) without the disk cache. */
  memory?: number;
  /** Seconds since it was started. */
  age?: number;
  /** Enabled sockets and timers that start it, e.g. "ssh.socket". */
  via: string[];
};

export type Installed = { auto: Map<string, Autostart>; info: Map<string, ServiceInfo> };

/** Start at boot plus (systemd) memory, running time and what else starts the service. */
export function parseInstalled(stdout: string): Installed | null {
  const auto = parseAutostart(stdout);
  if (!auto) return null;
  const lines = stdout.split('\n').map((l) => l.trim().split(/\s+/));
  const enabled = new Set(lines.filter((l) => l[0] === 'W').map((l) => l[1]));
  const up = Number(lines.find((l) => l[0] === 'UP')?.[1]) || 0;
  const info = new Map<string, ServiceInfo>();
  const own = new Map(lines.filter((l) => l[0] === 'M').map((l) => [l[1], Number(l[2])]));
  for (const [tag, name, mem, at, ...by] of lines) {
    if (tag !== 'I' || !name) continue;
    const via = by.filter((x) => enabled.has(x));
    info.set(name, {
      memory: own.get(name) || (/^\d+$/.test(mem) ? Number(mem) : undefined),
      age: /^\d+$/.test(at) && up >= Number(at) ? up - Number(at) : undefined,
      via,
    });
    // ssh.service is "disabled" on new Ubuntu and still comes up: its socket starts it.
    if (via.length && auto.get(name) === 'off') auto.set(name, 'fixed');
  }
  return { auto, info };
}

const SVC_NAME = /^[\w@.:-]+$/;

/** Turns start-at-boot on or off; `now` also starts it (on) right away. */
export function autostartCommand(name: string, on: boolean, now = false) {
  if (!SVC_NAME.test(name)) throw new Error(tr('Некорректное имя сервиса', 'Invalid service name'));
  const base = name.replace(/\.service$/, '');
  return [
    'set -e',
    'if [ -d /run/systemd/system ]; then',
    `  systemctl ${on ? 'enable' : 'disable'}${on && now ? ' --now' : ''} ${name} 2>&1`,
    'elif command -v rc-update >/dev/null 2>&1; then',
    on
      ? `  rc-update add ${base} default 2>&1${now ? ` && rc-service ${base} start 2>&1` : ''}`
      : `  for rl in $(rc-update show -v 2>/dev/null | awk -v s=${base} '$1 == s { for (i = 3; i <= NF; i++) print $i }'); do rc-update del ${base} "$rl" 2>&1; done`,
    'elif [ "$(uname -s)" = FreeBSD ]; then',
    `  service ${base} ${on ? 'enable' : 'disable'} 2>&1${on && now ? ` && service ${base} start 2>&1` : ''}`,
    'else echo "unsupported init"; exit 1; fi',
    'echo __OK__',
  ].join('\n');
}

// ---------- one service ----------

const unitName = (name: string) => (/\.[a-z]+$/.test(name) ? name : `${name}.service`);

export type ServiceDetail = {
  pid?: number;
  state?: string;
  sub?: string;
  result?: string;
  exit?: number;
  restarts: number;
  tasks?: number;
  file?: string;
  unitFile?: string;
  canReload: boolean;
  ports: string[];
  log: string[];
};

/** Everything systemd knows about one service, the ports it listens on and its last messages. */
export function serviceDetailCommand(name: string): string | null {
  if (!SVC_NAME.test(name)) return null;
  const u = unitName(name);
  return `export LC_ALL=C
p=$(systemctl show ${u} -p MainPID,ActiveState,SubState,Result,ExecMainStatus,NRestarts,TasksCurrent,FragmentPath,UnitFileState,CanReload,ControlGroup --no-pager 2>/dev/null)
printf '%s\\n' "$p"
cg=$(printf '%s\\n' "$p" | sed -n 's/^ControlGroup=//p')
if [ -n "$cg" ]; then
  pids=$(cat "/sys/fs/cgroup$cg/cgroup.procs" "/sys/fs/cgroup$cg"/*/cgroup.procs "/sys/fs/cgroup/systemd$cg/cgroup.procs" 2>/dev/null | sort -un | tr '\\n' ' ')
  ss -Hltunp 2>/dev/null | awk -v list="$pids" 'BEGIN { n = split(list, a, " "); for (i = 1; i <= n; i++) own[a[i]] = 1 }
    { r = $0; while (match(r, /pid=[0-9]+/)) { if (substr(r, RSTART + 4, RLENGTH - 4) in own) { print "port=" $1 " " $5; break } r = substr(r, RSTART + RLENGTH) } }' | sort -u | head -40
fi
journalctl -u ${u} -n 12 -o short-iso --no-pager -q 2>/dev/null | cut -c1-400 | sed 's/^/log=/'
echo __SD_OK__`;
}

export function parseServiceDetail(r: { stdout: string }): ServiceDetail {
  if (!r.stdout.includes('__SD_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  const out = r.stdout.replace(/\r/g, '');
  const get = (k: string) => out.match(new RegExp(`^${k}=(.+)$`, 'm'))?.[1].trim() || undefined;
  const num = (k: string) => {
    const v = get(k);
    return v && /^\d{1,15}$/.test(v) ? Number(v) : undefined;
  };
  const ports = new Map<string, boolean>();
  for (const [, proto, addr, port] of out.matchAll(/^port=(\w+) (\S+):(\d+)$/gm)) {
    const key = `${port}${proto === 'udp' ? '/udp' : ''}`;
    const local = /^(127\.|\[::1\]|\[::ffff:127\.)/.test(addr);
    ports.set(key, (ports.get(key) ?? true) && local);
  }
  return {
    pid: num('MainPID') || undefined,
    state: get('ActiveState'),
    sub: get('SubState'),
    result: get('Result'),
    exit: num('ExecMainStatus'),
    restarts: num('NRestarts') ?? 0,
    tasks: num('TasksCurrent'),
    file: get('FragmentPath'),
    unitFile: get('UnitFileState'),
    canReload: get('CanReload') === 'yes',
    ports: [...ports]
      .sort((a, b) => parseInt(a[0], 10) - parseInt(b[0], 10))
      .map(([p, local]) => (local ? `${p} ${tr('(только сам сервер)', '(this server only)')}` : p)),
    log: [...out.matchAll(/^log=(.*)$/gm)].map((m) =>
      // 2026-12-19T08:50:48+0000 host nginx[12]: text → 08:50:48 text (the day with the date).
      m[1].replace(/^\d{4}-(\d\d)-(\d\d)T(\d\d:\d\d:\d\d)\S* \S+ [^:]+: /, '$2.$1 $3  '),
    ),
  };
}

/** Why the service is down, in plain words. */
export function failureText(d: Pick<ServiceDetail, 'result' | 'exit' | 'sub'>): string | null {
  const again = /^auto-restart/.test(d.sub ?? '')
    ? tr(' Система пробует запустить его снова.', ' The system keeps trying to start it.')
    : '';
  switch (d.result) {
    case undefined:
    case 'success':
      return again ? again.trim() : null;
    case 'exit-code':
      return (
        (d.exit === 203
          ? tr(
              'Не нашлась или не запускается его программа.',
              'Its program is missing or can’t be run.',
            )
          : tr(
              `Завершился с ошибкой${d.exit ? `, код ${d.exit}` : ''}.`,
              `Exited with an error${d.exit ? `, code ${d.exit}` : ''}.`,
            )) + again
      );
    case 'oom-kill':
      return (
        tr(
          'Системе не хватило памяти, и она остановила его.',
          'The system ran out of memory and killed it.',
        ) + again
      );
    case 'signal':
    case 'core-dump':
      return tr('Аварийно завершился или был убит.', 'It crashed or was killed.') + again;
    case 'timeout':
    case 'watchdog':
      return tr('Не ответил вовремя.', 'It didn’t respond in time.') + again;
    case 'start-limit-hit':
      return tr(
        'Падал слишком часто, система перестала его запускать.',
        'It kept failing and the system gave up starting it.',
      );
    default:
      return tr(`Причина: ${d.result}.`, `Reason: ${d.result}.`) + again;
  }
}

/** SSH is how the app gets in: never stopped or switched off from here. */
export const isSshService = (name: string) =>
  /^(ssh|sshd|dropbear)(\.service|\.socket)?$/.test(name);

export type ServiceAction = 'start' | 'stop' | 'restart' | 'reload' | 'reset-failed';

/** A restart with a broken config takes the service down: these can check theirs first. */
const CONFIG_TEST: Record<string, string> = {
  nginx: 'nginx -t',
  ssh: '"$(command -v sshd || echo /usr/sbin/sshd)" -t',
  sshd: '"$(command -v sshd || echo /usr/sbin/sshd)" -t',
  apache2: 'apache2ctl configtest',
  httpd: 'apachectl configtest',
  haproxy: 'haproxy -c -q -f /etc/haproxy/haproxy.cfg',
  named: 'named-checkconf',
  bind9: 'named-checkconf',
};

/**
 * systemd: runs the action and makes sure the service is still up a moment later (`systemctl
 * start` reports success even when the program exits right after). `sockets` go along with a
 * stop or a start: a listening socket would bring the stopped service back.
 */
export function serviceActionCommand(name: string, action: ServiceAction, sockets: string[] = []) {
  if (!SVC_NAME.test(name) || sockets.some((x) => !SVC_NAME.test(x)))
    throw new Error(tr('Некорректное имя сервиса', 'Invalid service name'));
  const u = unitName(name);
  const test = CONFIG_TEST[u.replace(/\.service$/, '')];
  const units = action === 'start' || action === 'stop' ? [...sockets, u].join(' ') : u;
  const up = action === 'start' || action === 'restart' || action === 'reload';
  return [
    'export LC_ALL=C',
    ...(test && (action === 'restart' || action === 'reload')
      ? [`if ! e=$(${test} 2>&1); then echo __CONFIG__; printf '%s\\n' "$e" | tail -4; exit 0; fi`]
      : []),
    `logs() { journalctl -u ${u} -n 6 -o cat --no-pager -q 2>/dev/null | cut -c1-300; }`,
    // Gave up after many failures: otherwise refused with "start request repeated too quickly".
    ...(action === 'start' || action === 'restart'
      ? [`systemctl reset-failed ${u} >/dev/null 2>&1`]
      : []),
    `if ! e=$(systemctl ${action} ${units} 2>&1); then echo __FAILED__; printf '%s\\n' "$e" | head -2; logs; exit 0; fi`,
    ...(up
      ? [
          'sleep 2',
          `s=$(systemctl show ${u} -p ActiveState,SubState --no-pager 2>/dev/null)`,
          `case "$s" in *ActiveState=failed*|*SubState=auto-restart*) echo __CRASHED__; logs; exit 0;; esac`,
        ]
      : []),
    'echo __DONE__',
  ].join('\n');
}

export async function serviceAction(
  server: Server,
  name: string,
  action: ServiceAction,
  sockets: string[] = [],
) {
  const n = shortService(name);
  if (action === 'stop' && isSshService(name))
    throw new Error(
      tr(
        'Через SSH приложение подключается к серверу, останавливать его нельзя.',
        'The app connects over SSH, it can’t be stopped.',
      ),
    );
  const title = {
    start: tr(`Запуск ${n}`, `Start ${n}`),
    stop: tr(`Остановка ${n}`, `Stop ${n}`),
    restart: tr(`Перезапуск ${n}`, `Restart ${n}`),
    reload: tr(`Настройки ${n} применены`, `${n} reloaded`),
    'reset-failed': tr(`Ошибка ${n} сброшена`, `${n} failure cleared`),
  }[action];
  const command = serviceActionCommand(name, action, sockets);
  await logged(server, title, async () => {
    const go = () => runShell(server, command, { root: true });
    const r = await (serviceRisk(name, action) ? withAccess(server, go) : go());
    if (r.stdout.includes('__DONE__')) return;
    const why = `${r.stdout}\n${r.stderr}`
      .replace(/__[A-Z]+__/g, '')
      .trim()
      .split('\n')
      .slice(-6)
      .join('\n');
    const head = r.stdout.includes('__CONFIG__')
      ? tr(
          `В настройках ${n} ошибка, поэтому приложение его не тронуло: он работает как раньше.`,
          `The configuration of ${n} has an error, so the app left it alone: it works as before.`,
        )
      : r.stdout.includes('__CRASHED__')
        ? tr(`${n} запустился и сразу упал.`, `${n} started and failed right away.`)
        : '';
    throw new Error([head, why].filter(Boolean).join('\n\n') || tr('Не получилось', 'Didn’t work'));
  });
}
