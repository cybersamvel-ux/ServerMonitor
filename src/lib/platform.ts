/**
 * What kind of system a server is: OS family, distribution, service manager,
 * package manager, login shell. Detected over SSH on first use (works from
 * sh, csh, fish, cmd.exe and PowerShell), kept on the server record, and
 * refreshed weekly. Screens use it to pick commands and to hide what the
 * system doesn't have (see capabilities.ts).
 */
import { exec, setLoginShellWrap } from './ssh/connection-manager';
import { getServer, updateServer, useServer, type Server } from './servers';

export type OsFamily = 'linux' | 'freebsd' | 'windows' | 'darwin';
export type InitSystem =
  'systemd' | 'openrc' | 'runit' | 'sysv' | 'bsdrc' | 'windows' | 'launchd' | 'unknown';
export type PkgManager =
  'apt' | 'dnf' | 'yum' | 'apk' | 'pacman' | 'zypper' | 'pkg' | 'brew' | 'winget' | '';

export type ServerPlatform = {
  family: OsFamily;
  /** os-release ID (ubuntu, debian, alpine, rocky, arch, opensuse-leap, raspbian…), freebsd, windows. */
  distro: string;
  /** VERSION_ID, FreeBSD release, Windows build (10.0.20348). */
  version: string;
  /** os-release ID_LIKE (debian, rhel fedora, suse…). */
  like?: string[];
  /** "Ubuntu 24.04.1 LTS", "Windows Server 2022 Datacenter". */
  pretty: string;
  init: InitSystem;
  pm: PkgManager;
  /** How to become root: sudo, doas, or nothing (root login / Windows admin). */
  sudo?: 'sudo' | 'doas' | '';
  /** Core tools are BusyBox (Alpine): fewer options in ps, du, sed… */
  busybox?: boolean;
  /** amd64, arm64, armv7, armv6, 386. */
  arch: string;
  /** The SSH login shell: commands are wrapped for non-POSIX ones. */
  shell: 'sh' | 'csh' | 'fish' | 'other' | 'cmd' | 'powershell';
  /** Windows: %ProgramData% (the agent lives in <it>\smagent). */
  programData?: string;
  detectedAt: number;
};

const REFRESH_MS = 7 * 86400_000;

/** uname -m → release arch names. */
export function normalizeArch(m: string): string {
  const a = m.trim().toLowerCase();
  if (a === 'x86_64' || a === 'amd64') return 'amd64';
  if (a === 'aarch64' || a === 'arm64') return 'arm64';
  if (a.startsWith('armv7') || a === 'armv8l') return 'armv7';
  if (a.startsWith('armv6')) return 'armv6';
  if (/^i[3-6]86$/.test(a) || a === 'x86') return '386';
  return a;
}

/** PowerShell script → a command line that runs the same from cmd.exe and PowerShell. */
export function psCommand(script: string) {
  // -EncodedCommand takes base64 of UTF-16LE: no quoting rules to get wrong.
  const bytes: number[] = [];
  for (let i = 0; i < script.length; i++) {
    const c = script.charCodeAt(i);
    bytes.push(c & 0xff, c >> 8);
  }
  return `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${bytesToBase64(bytes)}`;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
export function bytesToBase64(bytes: ArrayLike<number>) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[n & 63] : '=';
  }
  return out;
}

const UNIX_DETECT = [
  'echo "arch=$(uname -m)"',
  'echo "kernel=$(uname -s)"',
  "[ -r /etc/os-release ] && grep -E '^(ID|VERSION_ID|ID_LIKE|PRETTY_NAME)=' /etc/os-release | sed 's/^/os_/'",
  '[ "$(uname -s)" = FreeBSD ] && echo "fbsd=$(freebsd-version 2>/dev/null || uname -r)"',
  'if [ "$(uname -s)" = FreeBSD ]; then echo init=bsdrc; elif [ "$(uname -s)" = Darwin ]; then echo init=launchd; ' +
    'elif [ -d /run/systemd/system ]; then echo init=systemd; ' +
    'elif command -v openrc-run >/dev/null 2>&1 || [ -d /run/openrc ]; then echo init=openrc; ' +
    'elif [ -d /run/runit ] || [ -d /etc/runit ]; then echo init=runit; ' +
    'elif [ -d /etc/init.d ]; then echo init=sysv; else echo init=unknown; fi',
  'for p in apk pacman zypper dnf yum apt-get pkg brew; do if command -v $p >/dev/null 2>&1; then echo "pm=$p"; break; fi; done',
  'if command -v sudo >/dev/null 2>&1; then echo sudo=sudo; elif command -v doas >/dev/null 2>&1; then echo sudo=doas; fi',
  '(readlink /bin/sh 2>/dev/null; ls --help 2>&1 | head -1) | grep -qi busybox && echo busybox=1',
  'true',
].join('; ');

const WIN_DETECT = [
  '$o = Get-CimInstance Win32_OperatingSystem',
  "'caption=' + $o.Caption",
  "'version=' + $o.Version",
  "'arch=' + $env:PROCESSOR_ARCHITECTURE",
  "'programdata=' + [Environment]::GetFolderPath('CommonApplicationData')",
  "if (Get-Command winget -ErrorAction SilentlyContinue) { 'pm=winget' }",
].join('; ');

function kv(out: string) {
  const m: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0)
      m[line.slice(0, i).trim()] = line
        .slice(i + 1)
        .trim()
        .replace(/^"|"$/g, '');
  }
  return m;
}

const POSIX_SHELLS = /(^|\/)(sh|bash|dash|zsh|ksh|mksh|ash|yash|busybox|rbash|loksh|oksh)$/;

/** Runs the detection over the server's shared connection. */
export async function detectPlatform(server: Server): Promise<ServerPlatform> {
  // `uname -s` runs the same in every Unix shell and fails on Windows.
  const u = await exec(server, 'uname -s');
  const sys = u.stdout.trim();
  if (u.exitCode === 0 && /^(Linux|FreeBSD|Darwin)/.test(sys)) {
    const sh = await exec(server, 'echo $SHELL');
    const login = sh.stdout.trim();
    const shell: ServerPlatform['shell'] =
      !login || POSIX_SHELLS.test(login)
        ? 'sh'
        : /csh$/.test(login)
          ? 'csh'
          : /fish$/.test(login)
            ? 'fish'
            : 'other';
    setLoginShellWrap(server.id, shell !== 'sh');
    const r = kv((await exec(server, UNIX_DETECT)).stdout);
    const family: OsFamily =
      r.kernel === 'FreeBSD' ? 'freebsd' : r.kernel === 'Darwin' ? 'darwin' : 'linux';
    const pm = (r.pm === 'apt-get' ? 'apt' : (r.pm ?? '')) as PkgManager;
    return {
      family,
      distro: family === 'linux' ? (r.os_ID ?? 'linux') : family,
      version: family === 'freebsd' ? (r.fbsd ?? '') : (r.os_VERSION_ID ?? ''),
      like: r.os_ID_LIKE ? r.os_ID_LIKE.split(/\s+/) : undefined,
      pretty:
        family === 'freebsd'
          ? `FreeBSD ${r.fbsd ?? ''}`.trim()
          : (r.os_PRETTY_NAME ?? (family === 'darwin' ? 'macOS' : 'Linux')),
      init: (r.init as InitSystem) || 'unknown',
      pm: family === 'linux' && pm === 'pkg' ? '' : pm,
      sudo: (r.sudo as 'sudo' | 'doas' | undefined) ?? '',
      busybox: r.busybox === '1' || undefined,
      arch: normalizeArch(r.arch ?? ''),
      shell,
      detectedAt: Date.now(),
    };
  }
  // Windows (OpenSSH): cmd.exe prints Windows_NT, PowerShell leaves %OS% as is.
  const os = (await exec(server, 'echo %OS%')).stdout.trim();
  const shell = os.includes('Windows_NT') ? 'cmd' : 'powershell';
  const r = kv((await exec(server, psCommand(WIN_DETECT))).stdout);
  if (!r.caption) throw new Error(u.stderr.trim() || 'Unknown system');
  return {
    family: 'windows',
    distro: 'windows',
    version: r.version ?? '',
    pretty: r.caption.replace(/^Microsoft\s+/, ''),
    init: 'windows',
    pm: (r.pm as PkgManager) ?? '',
    sudo: '',
    arch: normalizeArch(r.arch ?? ''),
    shell,
    programData: r.programdata || 'C:\\ProgramData',
    detectedAt: Date.now(),
  };
}

const inflight = new Map<string, Promise<ServerPlatform | null>>();

/**
 * The server's platform: cached on the record, detected when missing or a
 * week old. Null for the demo server and when detection fails (callers
 * then behave as for Linux, as before).
 */
export function ensurePlatform(server: Server, opts: { refresh?: boolean } = {}) {
  if (server.host === 'demo') return Promise.resolve(DEMO_PLATFORM);
  const cur = getServer(server.id)?.platform ?? server.platform;
  if (cur && !opts.refresh && Date.now() - cur.detectedAt < REFRESH_MS) {
    setLoginShellWrap(server.id, cur.shell !== 'sh' && cur.family !== 'windows');
    return Promise.resolve(cur);
  }
  let p = inflight.get(server.id);
  if (!p) {
    p = detectPlatform(server)
      .then((plat) => {
        updateServer(server.id, { platform: plat });
        return plat;
      })
      .catch(() => cur ?? null)
      .finally(() => inflight.delete(server.id));
    inflight.set(server.id, p);
  }
  return p;
}

export const DEMO_PLATFORM: ServerPlatform = {
  family: 'linux',
  distro: 'ubuntu',
  version: '24.04',
  like: ['debian'],
  pretty: 'Ubuntu 24.04 LTS (demo)',
  init: 'systemd',
  pm: 'apt',
  sudo: 'sudo',
  arch: 'amd64',
  shell: 'sh',
  detectedAt: 0,
};

/** Synchronous: what's known now (undefined until the first detection). */
export function platformOf(server: Server | undefined | null): ServerPlatform | undefined {
  if (!server) return undefined;
  if (server.host === 'demo') return DEMO_PLATFORM;
  return getServer(server.id)?.platform ?? server.platform;
}

/** React: the server's platform, re-rendered when detection finishes. */
export function useServerPlatform(id: string | undefined): ServerPlatform | undefined {
  const s = useServer(id);
  return platformOf(s);
}

export const isWindows = (p?: ServerPlatform) => p?.family === 'windows';
export const isFreeBSD = (p?: ServerPlatform) => p?.family === 'freebsd';
/** Linux or unknown yet (the app's long-standing default). */
export const isLinuxish = (p?: ServerPlatform) => !p || p.family === 'linux';

/** Debian family (apt), RHEL family (dnf/yum), etc., by ID and ID_LIKE. */
export function distroFamily(p?: ServerPlatform): string {
  if (!p) return 'unknown';
  const ids = [p.distro, ...(p.like ?? [])];
  if (ids.some((i) => /debian|ubuntu|raspbian/.test(i))) return 'debian';
  if (ids.some((i) => /rhel|fedora|centos|rocky|alma|ol/.test(i))) return 'rhel';
  if (ids.some((i) => /suse|sles/.test(i))) return 'suse';
  if (ids.some((i) => /arch|manjaro/.test(i))) return 'arch';
  if (ids.includes('alpine')) return 'alpine';
  return p.family;
}

/** Name of the SSH service: "ssh" on Debian/Ubuntu (systemd), "sshd" elsewhere. */
export function sshServiceName(p?: ServerPlatform) {
  return distroFamily(p) === 'debian' && p?.init === 'systemd' ? 'ssh' : 'sshd';
}

/**
 * Shell snippet that restarts (or reloads) a service with whatever init
 * the server has. `name` must be a plain service name.
 */
export function serviceCommand(
  p: ServerPlatform | undefined,
  action: 'start' | 'stop' | 'restart' | 'reload' | 'enable' | 'disable' | 'enable-now',
  name: string,
) {
  const init = p?.init ?? 'systemd';
  switch (init) {
    case 'openrc':
      if (action === 'enable' || action === 'enable-now')
        return `rc-update add ${name} default${action === 'enable-now' ? ` && rc-service ${name} start` : ''}`;
      if (action === 'disable') return `rc-update del ${name} default`;
      return `rc-service ${name} ${action}`;
    case 'bsdrc':
      if (action === 'enable' || action === 'enable-now')
        return `sysrc ${name}_enable=YES${action === 'enable-now' ? ` && service ${name} start` : ''}`;
      if (action === 'disable') return `sysrc ${name}_enable=NO`;
      return `service ${name} ${action}`;
    case 'runit':
      if (action === 'enable' || action === 'enable-now')
        return `ln -sf /etc/sv/${name} /var/service/ 2>/dev/null || ln -sf /etc/sv/${name} /etc/runit/runsvdir/default/`;
      if (action === 'disable')
        return `rm -f /var/service/${name} /etc/runit/runsvdir/default/${name}`;
      return `sv ${action === 'reload' ? 'hup' : action} ${name}`;
    case 'sysv':
      if (action === 'enable' || action === 'enable-now')
        return `(update-rc.d ${name} defaults 2>/dev/null || chkconfig ${name} on)${action === 'enable-now' ? ` && service ${name} start` : ''}`;
      if (action === 'disable')
        return `update-rc.d ${name} disable 2>/dev/null || chkconfig ${name} off`;
      return `service ${name} ${action}`;
    default:
      if (action === 'enable-now') return `systemctl enable --now ${name}`;
      return `systemctl ${action} ${name}`;
  }
}

/**
 * Shell snippet that installs packages non-interactively (names are the same
 * across most distros for the tools the app installs; callers map the rest).
 */
export function installPackagesCommand(p: ServerPlatform | undefined, pkgs: string[]) {
  const list = pkgs.join(' ');
  switch (p?.pm) {
    case 'dnf':
      return `dnf -y install ${list}`;
    case 'yum':
      return `yum -y install ${list}`;
    case 'apk':
      return `apk add --no-cache ${list}`;
    case 'pacman':
      return `pacman -Sy --noconfirm --needed ${list}`;
    case 'zypper':
      return `zypper --non-interactive install ${list}`;
    case 'pkg':
      return `env ASSUME_ALWAYS_YES=yes pkg install -y ${list}`;
    default:
      return `DEBIAN_FRONTEND=noninteractive apt-get install -y ${list} || (apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ${list})`;
  }
}

/** Where the agent binary lives on this server. */
export function agentBinPath(p?: ServerPlatform) {
  if (isWindows(p)) return `${p?.programData || 'C:\\ProgramData'}\\smagent\\smagent.exe`;
  return '/usr/local/bin/smagent';
}

/** The release asset of the agent for this server, or null when there's no build. */
export function agentAsset(p?: ServerPlatform): string | null {
  if (!p) return null;
  const arch = p.arch;
  if (p.family === 'windows')
    return ['amd64', 'arm64'].includes(arch) ? `smagent-windows-${arch}.exe` : null;
  if (p.family === 'freebsd')
    return ['amd64', 'arm64'].includes(arch) ? `smagent-freebsd-${arch}` : null;
  if (p.family === 'linux')
    return ['amd64', 'arm64', 'armv7', 'armv6', '386'].includes(arch)
      ? `smagent-linux-${arch}`
      : null;
  return null;
}

/** For screens: refreshes the platform (e.g. after an OS upgrade). */
export function redetectPlatform(id: string) {
  const s = getServer(id);
  return s ? ensurePlatform(s, { refresh: true }) : Promise.resolve(null);
}
