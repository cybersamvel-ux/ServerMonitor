/**
 * Installing and running server software on whatever system the server has:
 * package names per package manager, services through the right init
 * (serviceCommand), and shell checks for "is it running / enabled". When the
 * platform isn't known yet, the snippets detect the tools at run time.
 */
import { tr } from './i18n';
import { distroFamily, serviceCommand, type ServerPlatform } from './platform';

export type Pm = 'apt' | 'dnf' | 'yum' | 'apk' | 'pacman' | 'zypper' | 'pkg';

/**
 * Packages per manager. A string is installed as is; an array lists
 * alternatives tried in order (names that differ between releases);
 * null means the software isn't packaged there.
 */
export type PkgSpec = Partial<Record<Pm, string | string[] | null>>;

/** Detection order: same as platform.ts (apt-get last: some RPM systems carry it). */
const PM_BINARIES: [Pm, string][] = [
  ['apk', 'apk'],
  ['pacman', 'pacman'],
  ['zypper', 'zypper'],
  ['dnf', 'dnf'],
  ['yum', 'yum'],
  ['apt', 'apt-get'],
  ['pkg', 'pkg'],
];

function pmInstall(pm: Pm, pkgs: string): string {
  switch (pm) {
    case 'apt':
      return `{ DEBIAN_FRONTEND=noninteractive apt-get install -y -q ${pkgs} </dev/null || { apt-get update -q </dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -q ${pkgs} </dev/null; }; }`;
    case 'dnf':
      return `dnf install -y -q ${pkgs} </dev/null`;
    case 'yum':
      return `yum install -y -q ${pkgs} </dev/null`;
    case 'apk':
      return `{ apk add --no-cache ${pkgs} || { apk update && apk add --no-cache ${pkgs}; }; }`;
    case 'pacman':
      return `{ pacman -S --noconfirm --needed ${pkgs} </dev/null || pacman -Sy --noconfirm --needed ${pkgs} </dev/null; }`;
    case 'zypper':
      return `zypper --non-interactive --quiet install --no-recommends ${pkgs} </dev/null`;
    case 'pkg':
      return `env ASSUME_ALWAYS_YES=yes pkg install -y ${pkgs} </dev/null`;
  }
}

/** EPEL on RHEL clones (not Fedora): fail2ban, ufw, certbot and friends live there. */
function epelFirst(pm: 'dnf' | 'yum') {
  return (
    `{ [ -f /etc/fedora-release ] || rpm -q epel-release >/dev/null 2>&1 || ${pm} install -y -q epel-release </dev/null >/dev/null 2>&1 || ` +
    `{ v=$(. /etc/os-release; echo "\${VERSION_ID%%.*}"); ${pm} install -y -q "https://dl.fedoraproject.org/pub/epel/epel-release-latest-$v.noarch.rpm" </dev/null >/dev/null 2>&1; } || true; }`
  );
}

function branch(pm: Pm, spec: PkgSpec, what: string, epel: boolean) {
  const v = spec[pm];
  if (v === null || v === undefined)
    return `echo "${tr(`${what}: нет в репозиториях этой системы`, `${what} is not packaged for this system`)}" >&2; false`;
  const alts = (Array.isArray(v) ? v : [v]).map((p) => pmInstall(pm, p));
  const body = alts.length === 1 ? alts[0] : `{ ${alts.join(' || ')}; }`;
  return epel && (pm === 'dnf' || pm === 'yum') ? `${epelFirst(pm)}; ${body}` : body;
}

/**
 * Shell snippet installing `spec` with the server's package manager; fails
 * (non-zero) when nothing could be installed. Known platform: that manager
 * only; unknown: whichever is found.
 */
export function installScript(
  p: ServerPlatform | undefined,
  spec: PkgSpec,
  opts: { what: string; epel?: boolean },
) {
  const known = PM_BINARIES.find(([pm]) => pm === p?.pm);
  if (known) return branch(known[0], spec, opts.what, !!opts.epel);
  const parts = PM_BINARIES.map(
    ([pm, bin], i) =>
      `${i ? 'elif' : 'if'} command -v ${bin} >/dev/null 2>&1; then ${branch(pm, spec, opts.what, !!opts.epel)}`,
  );
  return `${parts.join('\n')}\nelse echo "${tr('Не найден пакетный менеджер', 'No package manager found')}" >&2; false; fi`;
}

/** True when the platform's package manager has the software (unknown platform: maybe). */
export function packaged(p: ServerPlatform | undefined, spec: PkgSpec) {
  if (!p?.pm) return true;
  const v = spec[p.pm as Pm];
  return v !== null && v !== undefined;
}

// ---------- services ----------

type SvcAction = 'start' | 'stop' | 'restart' | 'reload' | 'enable' | 'disable' | 'enable-now';

/** The init is known when the platform is: otherwise ask the server at run time. */
const initKnown = (p?: ServerPlatform) => !!p && p.init !== 'unknown' && p.init !== 'windows';

/** start/stop/… a service with the server's init (`name` must be a plain service name). */
export function svc(p: ServerPlatform | undefined, action: SvcAction, name: string) {
  // FreeBSD refuses start/stop/… of a service not enabled in rc.conf unless it's "one…".
  if (p?.init === 'bsdrc' && ['start', 'stop', 'restart', 'reload'].includes(action))
    return `service ${name} one${action}`;
  if (initKnown(p)) return serviceCommand(p, action, name);
  const sd = serviceCommand(undefined, action, name);
  const rc = serviceCommand({ ...(p ?? FALLBACK), init: 'openrc' }, action, name);
  const sysv = serviceCommand({ ...(p ?? FALLBACK), init: 'sysv' }, action, name);
  return `if [ -d /run/systemd/system ]; then ${sd}; elif command -v rc-service >/dev/null 2>&1; then ${rc}; else ${sysv}; fi`;
}

const FALLBACK: ServerPlatform = {
  family: 'linux',
  distro: 'linux',
  version: '',
  pretty: 'Linux',
  init: 'unknown',
  pm: '',
  arch: '',
  shell: 'sh',
  detectedAt: 0,
};

/** Shell condition: the service is running. */
export function svcActive(p: ServerPlatform | undefined, name: string) {
  switch (p && initKnown(p) ? p.init : 'unknown') {
    case 'systemd':
      return `systemctl is-active --quiet ${name}`;
    case 'openrc':
      return `rc-service ${name} status >/dev/null 2>&1`;
    case 'runit':
      return `sv status ${name} 2>/dev/null | grep -q '^run:'`;
    case 'bsdrc':
      return `{ service ${name} status >/dev/null 2>&1 || service ${name} onestatus >/dev/null 2>&1; }`;
    case 'sysv':
      return `service ${name} status >/dev/null 2>&1`;
    default:
      return `{ if [ -d /run/systemd/system ]; then systemctl is-active --quiet ${name}; elif command -v rc-service >/dev/null 2>&1; then rc-service ${name} status >/dev/null 2>&1; else service ${name} status >/dev/null 2>&1; fi; }`;
  }
}

/** Shell condition: the service starts at boot. */
export function svcEnabled(p: ServerPlatform | undefined, name: string) {
  const rc = `rc-update show 2>/dev/null | awk '$1=="${name}"{f=1} END{exit !f}'`;
  switch (p && initKnown(p) ? p.init : 'unknown') {
    case 'systemd':
      return `systemctl is-enabled --quiet ${name}`;
    case 'openrc':
      return rc;
    case 'runit':
      return `{ [ -e /var/service/${name} ] || [ -e /etc/runit/runsvdir/default/${name} ]; }`;
    case 'bsdrc':
      return `service ${name} enabled >/dev/null 2>&1`;
    case 'sysv':
      return `ls /etc/rc[2-5].d/S*${name} >/dev/null 2>&1`;
    default:
      return `{ if [ -d /run/systemd/system ]; then systemctl is-enabled --quiet ${name}; elif command -v rc-update >/dev/null 2>&1; then ${rc}; else ls /etc/rc[2-5].d/S*${name} >/dev/null 2>&1; fi; }`;
  }
}

/** Has the systemd journal (journalctl -u works). Unknown platform: decided on the server. */
export const hasJournal = (p?: ServerPlatform) => !p || p.init === 'systemd';

// ---------- names that differ per distro ----------

/** Apache's service: apache2 (Debian, Alpine, SUSE), httpd (RHEL, Arch), apache24 (FreeBSD). */
export function apacheService(p: ServerPlatform | undefined, kind: 'apache2' | 'httpd') {
  if (kind === 'apache2') return 'apache2';
  const fam = distroFamily(p);
  if (fam === 'freebsd') return 'apache24';
  if (fam === 'alpine' || fam === 'suse' || fam === 'debian') return 'apache2';
  return 'httpd';
}

/** The cron daemon's service name. */
export function cronService(p: ServerPlatform | undefined) {
  switch (distroFamily(p)) {
    case 'rhel':
    case 'alpine':
      return 'crond';
    case 'arch':
      return 'cronie';
    default:
      return 'cron';
  }
}

/** The cron daemon's package (BusyBox crond on Alpine and FreeBSD's cron are built in). */
export const CRON_PKG: PkgSpec = {
  apt: 'cron',
  dnf: 'cronie',
  yum: 'cronie',
  apk: 'busybox-openrc',
  pacman: 'cronie',
  zypper: 'cronie',
  pkg: null,
};

/**
 * Local TCP listen addresses ("0.0.0.0:443", "*:443", "[::]:80"), one per
 * line: ss on Linux, sockstat on FreeBSD, BusyBox netstat as the last resort.
 */
export const LISTEN_ADDRS =
  "{ if command -v ss >/dev/null 2>&1; then ss -ltn 2>/dev/null | awk 'NR>1{print $4}'; " +
  "elif command -v sockstat >/dev/null 2>&1; then sockstat -46l -P tcp 2>/dev/null | awk 'NR>1{print $6}'; " +
  "else netstat -ltn 2>/dev/null | awk '/^tcp/{print $4}'; fi; }";

/** PowerShell single-quoted string. */
export const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** A Windows path (C:\… or C:/…). */
export const isWindowsPath = (s: string) => /^[A-Za-z]:[\\/]/.test(s);
