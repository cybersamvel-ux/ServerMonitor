/**
 * fail2ban over plain shell: status, install with a whitelist written
 * before the service ever starts, whitelist edits, unban, settings.
 * The app manages /etc/fail2ban/jail.local; an existing one is backed up first.
 */
import { shq } from './agent';
import type { ShellResult } from './shell-query';
import { tr } from './i18n';
import { installScript, svc, svcActive, svcEnabled, type PkgSpec } from './os-packages';
import type { ServerPlatform } from './platform';

const JAIL = '/etc/fail2ban/jail.local';
const MARK = '# Managed by ServerMonitor';
export const DEFAULT_IGNORE = ['127.0.0.1/8', '::1'];

export type Jail = {
  name: string;
  currentlyFailed: number;
  totalFailed: number;
  currentlyBanned: number;
  totalBanned: number;
  banned: string[];
};

export type Fail2ban =
  | { installed: false }
  | {
      installed: true;
      active: boolean;
      enabled: boolean;
      whitelist: string[];
      managed: boolean;
      bantime?: string;
      maxretry?: string;
      jails: Jail[];
    };

/** Settings of sshd's jail put together from all the files, whether it runs or not. */
export const EFFECTIVE_COMMAND = `fail2ban-client -d 2>/dev/null | grep -E "^\\['set', 'sshd', '(addignoreip|maxretry|bantime)',"`;

export function parseEffective(stdout: string) {
  const get = (k: string) =>
    stdout.match(new RegExp(`^\\['set', 'sshd', '${k}', (.*)\\]\\s*$`, 'm'))?.[1];
  const ignore = get('addignoreip');
  return {
    ignore: ignore == null ? undefined : [...ignore.matchAll(/'([^']+)'/g)].map((m) => m[1]),
    maxretry: get('maxretry')?.replace(/'/g, ''),
    bantime: get('bantime')?.replace(/'/g, ''),
  };
}

/** Status with the server's init (systemd, OpenRC…); the daemon answering ping counts as running. */
export function statusCommand(p?: ServerPlatform) {
  return [
    'if ! command -v fail2ban-client >/dev/null 2>&1; then echo __NOT_INSTALLED__; exit 0; fi',
    `if ${svcActive(p, 'fail2ban')} || fail2ban-client ping >/dev/null 2>&1; then echo "__ACTIVE__ active"; else echo "__ACTIVE__ inactive"; fi`,
    `if ${svcEnabled(p, 'fail2ban')}; then echo "__ENABLED__ enabled"; else echo "__ENABLED__ disabled"; fi`,
    `echo __CONF__; [ -f ${JAIL} ] && grep -E '^[[:space:]]*(ignoreip|bantime|maxretry)[[:space:]]*=|^${MARK}' ${JAIL}`,
    EFFECTIVE_COMMAND,
    'echo __JAILS__',
    'for j in $(fail2ban-client status 2>/dev/null | sed -n "s/.*Jail list:[[:space:]]*//p" | tr "," " "); do echo "__JAIL__ $j"; fail2ban-client status "$j" 2>/dev/null; done',
    'true',
  ].join('\n');
}

/** Before the platform is known: systemd, as before. */
export const STATUS_COMMAND = statusCommand();

/** The SSH client's address as the server sees it (run without sudo: sudo drops SSH_CLIENT). */
export const CLIENT_IP_COMMAND = 'echo "${SSH_CLIENT%% *}"';

export function parseClientIp(r: ShellResult) {
  return r.stdout.trim() || null;
}

const num = (s: string, label: string) => {
  const m = s.match(new RegExp(`${label}:\\s*(\\d+)`));
  return m ? Number(m[1]) : 0;
};

export function parseStatus(r: ShellResult): Fail2ban {
  const out = r.stdout;
  if (out.includes('__NOT_INSTALLED__')) return { installed: false };
  const active = /__ACTIVE__ active/.test(out);
  const enabled = /__ENABLED__ enabled/.test(out);
  const conf = out.split('__CONF__')[1]?.split('__JAILS__')[0] ?? '';
  const get = (k: string) => conf.match(new RegExp(`^\\s*${k}\\s*=\\s*(.*)$`, 'm'))?.[1].trim();
  const eff = parseEffective(conf);
  const whitelist = (eff.ignore ?? (get('ignoreip') ?? '').split(/[\s,]+/)).filter(
    (x) => x && !DEFAULT_IGNORE.includes(x),
  );
  const jails: Jail[] = [];
  for (const block of out.split('__JAIL__ ').slice(1)) {
    const name = block.split('\n')[0].trim();
    const list = block.match(/Banned IP list:\s*(.*)/)?.[1].trim() ?? '';
    jails.push({
      name,
      currentlyFailed: num(block, 'Currently failed'),
      totalFailed: num(block, 'Total failed'),
      currentlyBanned: num(block, 'Currently banned'),
      totalBanned: num(block, 'Total banned'),
      banned: list ? list.split(/\s+/) : [],
    });
  }
  return {
    installed: true,
    active,
    enabled,
    whitelist,
    managed: conf.includes(MARK),
    bantime: eff.bantime ?? get('bantime'),
    maxretry: eff.maxretry ?? get('maxretry'),
    jails,
  };
}

/** IPv4 / IPv6 address, optionally with a /prefix. */
export function validIp(s: string) {
  const v = s.trim();
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2})?$/.test(v)) {
    const [ip, pfx] = v.split('/');
    return ip.split('.').every((o) => Number(o) <= 255) && (pfx == null || Number(pfx) <= 32);
  }
  const m = v.match(/^([0-9a-f:]+)(?:\/(\d{1,3}))?$/i);
  if (!m || (m[2] != null && Number(m[2]) > 128)) return false;
  // IPv6: up to 8 groups of 1–4 hex digits, "::" at most once and only to shorten.
  const ip = m[1];
  const dbl = ip.split('::').length - 1;
  if (dbl > 1) return false;
  const groups = ip.split(':');
  if (dbl === 0) return groups.length === 8 && groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g));
  const [l, r] = ip.split('::');
  const parts = [l, r].flatMap((x) => (x ? x.split(':') : []));
  return parts.length <= 7 && parts.every((g) => /^[0-9a-f]{1,4}$/i.test(g));
}

function jailFile(whitelist: string[], sshPort: number, bantime: string, maxretry: string) {
  const ignore = [...DEFAULT_IGNORE, ...whitelist].join(' ');
  return [
    MARK,
    '[DEFAULT]',
    `ignoreip = ${ignore}`,
    `bantime = ${bantime}`,
    'findtime = 10m',
    `maxretry = ${maxretry}`,
    'backend = __BACKEND__',
    '',
    '[sshd]',
    'enabled = true',
    `port = ${sshPort}`,
  ];
}

/** fail2ban by distro (EPEL on RHEL clones); the journal backend needs the systemd bindings. */
const F2B_PKG: PkgSpec = {
  apt: 'fail2ban',
  dnf: 'fail2ban',
  yum: 'fail2ban',
  apk: 'fail2ban',
  pacman: 'fail2ban',
  zypper: 'fail2ban',
  pkg: 'py311-fail2ban',
};
const SYSTEMD_BINDINGS: PkgSpec = {
  apt: 'python3-systemd',
  dnf: 'python3-systemd',
  yum: 'python3-systemd',
  pacman: 'python-systemd',
  zypper: 'python3-systemd',
};

/**
 * Writes the whitelist first, then installs and starts fail2ban.
 * An existing jail.local that isn't ours is kept as jail.local.bak-<time>.
 * sshd's log: auth.log / secure when they exist, else the journal (systemd),
 * else /var/log/messages (Alpine's BusyBox syslog).
 */
export function installCommand(whitelist: string[], sshPort: number, p?: ServerPlatform) {
  const lines = jailFile(whitelist, sshPort, '1h', '5');
  return [
    'set -e',
    'mkdir -p /etc/fail2ban',
    `if [ -f ${JAIL} ] && ! grep -q ${shq(MARK)} ${JAIL}; then cp ${JAIL} ${JAIL}.bak-$(date +%s); fi`,
    'LP=',
    'if [ -f /var/log/auth.log ] || [ -f /var/log/secure ]; then B=auto; elif [ -d /run/systemd/system ]; then B=systemd; else B=auto; LP=/var/log/messages; fi',
    `printf '%s\\n' ${lines.map(shq).join(' ')} | sed "s/__BACKEND__/$B/" > ${JAIL}`,
    `[ -z "$LP" ] || echo "logpath = $LP" >> ${JAIL}`,
    `${installScript(p, F2B_PKG, { what: 'fail2ban', epel: true })}`,
    `if [ "$B" = systemd ]; then { ${installScript(p, SYSTEMD_BINDINGS, { what: 'python-systemd' })}; } >/dev/null 2>&1 || true; fi`,
    `{ ${svc(p, 'enable', 'fail2ban')}; } >/dev/null 2>&1 || true`,
    svc(p, 'restart', 'fail2ban'),
    'sleep 2',
    `${svcActive(p, 'fail2ban')} || fail2ban-client ping`,
  ].join('\n');
}

const RELOAD = (p?: ServerPlatform) =>
  `fail2ban-client reload >/dev/null 2>&1 || { ${svc(p, 'restart', 'fail2ban')}; } || true`;

/** Ensures [DEFAULT] exists in jail.local (portable: no GNU-only sed). */
const ENSURE_DEFAULT = [
  `[ -f ${JAIL} ] || printf '%s\\n' ${shq(MARK)} '[DEFAULT]' > ${JAIL}`,
  `grep -q '^\\[DEFAULT\\]' ${JAIL} || { { echo '[DEFAULT]'; cat ${JAIL}; } > ${JAIL}.sm-tmp && cat ${JAIL}.sm-tmp > ${JAIL}; rm -f ${JAIL}.sm-tmp; }`,
];

/** Replaces the first `key = …` line, or adds it right after [DEFAULT]. */
function setKey(key: string, line: string) {
  return [
    `awk -v k=${shq(key)} -v l=${shq(line)} 'BEGIN { re = "^[[:space:]]*" k "[[:space:]]*=" } !d && $0 ~ re { print l; d = 1; next } { print }' ${JAIL} > ${JAIL}.sm-tmp`,
    `if grep -qE "^[[:space:]]*${key}[[:space:]]*=" ${JAIL}; then cat ${JAIL}.sm-tmp > ${JAIL};`,
    `else awk -v l=${shq(line)} '{ print } !d && /^\\[DEFAULT\\]/ { print l; d = 1 }' ${JAIL} > ${JAIL}.sm-tmp && cat ${JAIL}.sm-tmp > ${JAIL}; fi`,
    `rm -f ${JAIL}.sm-tmp`,
  ];
}

/** Replaces the whitelist in jail.local (creating the file if needed) and reloads. */
export function setWhitelistCommand(whitelist: string[], p?: ServerPlatform) {
  const line = `ignoreip = ${[...DEFAULT_IGNORE, ...whitelist].join(' ')}`;
  return ['set -e', ...ENSURE_DEFAULT, ...setKey('ignoreip', line), RELOAD(p)].join('\n');
}

export const startCommand = (p?: ServerPlatform) =>
  `{ ${svc(p, 'enable', 'fail2ban')}; } >/dev/null 2>&1; ${svc(p, 'start', 'fail2ban')}`;
export const stopCommand = (p?: ServerPlatform) =>
  `${svc(p, 'stop', 'fail2ban')}; { ${svc(p, 'disable', 'fail2ban')}; } >/dev/null 2>&1; true`;

export function unbanCommand(ip: string) {
  return `fail2ban-client unban ${shq(ip)} 2>/dev/null || for j in $(fail2ban-client status | sed -n "s/.*Jail list:[[:space:]]*//p" | tr "," " "); do fail2ban-client set "$j" unbanip ${shq(ip)} || true; done`;
}

const BANTIMES: [string, string][] = [
  ['10m', tr('10 мин', '10 min')],
  ['1h', tr('1 час', '1 hour')],
  ['1d', tr('1 день', '1 day')],
  ['1w', tr('неделя', '1 week')],
];

/** "3600" / "1h" / "-1" → Russian. */
export function bantimeLabel(v?: string) {
  if (!v) return tr('10 мин (по умолчанию)', '10 min (default)');
  if (v === '-1') return tr('навсегда', 'forever');
  const found = BANTIMES.find(([k]) => k === v);
  if (found) return found[1];
  if (/^\d+$/.test(v)) {
    const s = Number(v);
    return s >= 86400
      ? `${Math.round(s / 86400)} ${tr('д', 'd')}`
      : s >= 3600
        ? `${Math.round(s / 3600)} ${tr('ч', 'h')}`
        : `${Math.round(s / 60)} ${tr('мин', 'min')}`;
  }
  return v;
}
