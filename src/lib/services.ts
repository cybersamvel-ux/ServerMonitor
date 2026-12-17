/**
 * Services (systemd, OpenRC, FreeBSD rc.d, Windows; the agent maps every
 * init onto systemd's active/sub words): state, labels, which ones are
 * routine system plumbing.
 */
import { tr } from './i18n';
import type { ServerPlatform } from './platform';

export type Service = { name: string; active: string; sub: string; description: string };
export type ServiceKind = 'running' | 'done' | 'failed' | 'starting' | 'stopped';

/** Plumbing every Linux box has; hidden unless asked for. */
export const SYSTEM_SERVICE =
  /^(systemd-|getty@|serial-getty@|user@|user-runtime-dir@|dbus|polkit|udisks|multipathd|ModemManager|networkd-dispatcher|unattended-upgrades|rsyslog|apport|snapd|lvm2|blk-availability|kmod|setvtrgb|console-|keyboard-|plymouth|finalrd|irqbalance|packagekit|qemu-guest-agent|cloud-|apparmor|e2scrub|fwupd|rtkit|accounts-daemon|thermald|upower|wpa_supplicant|NetworkManager|open-vm-tools|vgauth|grub-|ufw\.|iscsid|open-iscsi|mdmonitor|lxd-|pollinate|motd-news|secureboot|sysstat|atd|ua-|ubuntu-|esm-|hv-|walinuxagent|google-|amazon-|rc-local|emergency|rescue)/i;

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
