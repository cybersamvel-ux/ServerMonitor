/**
 * fail2ban over plain shell: status, install with a whitelist written
 * before the service ever starts, whitelist edits, unban, settings.
 * The app manages /etc/fail2ban/jail.local; an existing one is backed up first.
 */
import { shq } from './agent';
import type { ShellResult } from './shell-query';
import { tr } from './i18n';

const JAIL = '/etc/fail2ban/jail.local';
const MARK = '# Managed by ServerMonitor';
const DEFAULT_IGNORE = ['127.0.0.1/8', '::1'];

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

export const STATUS_COMMAND = [
  'if ! command -v fail2ban-client >/dev/null 2>&1; then echo __NOT_INSTALLED__; exit 0; fi',
  'echo "__ACTIVE__ $(systemctl is-active fail2ban 2>/dev/null)"',
  'echo "__ENABLED__ $(systemctl is-enabled fail2ban 2>/dev/null)"',
  `echo __CONF__; [ -f ${JAIL} ] && grep -E '^\\s*(ignoreip|bantime|maxretry)\\s*=|^${MARK}' ${JAIL}`,
  'echo __JAILS__',
  'for j in $(fail2ban-client status 2>/dev/null | sed -n "s/.*Jail list:[[:space:]]*//p" | tr "," " "); do echo "__JAIL__ $j"; fail2ban-client status "$j" 2>/dev/null; done',
  'true',
].join('; ');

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
  const whitelist = (get('ignoreip') ?? '')
    .split(/[\s,]+/)
    .filter((x) => x && !DEFAULT_IGNORE.includes(x));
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
    bantime: get('bantime'),
    maxretry: get('maxretry'),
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
  return /^[0-9a-f:]+(\/\d{1,3})?$/i.test(v) && v.includes(':');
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

/**
 * Writes the whitelist first, then installs and starts fail2ban.
 * An existing jail.local that isn't ours is kept as jail.local.bak-<time>.
 */
export function installCommand(whitelist: string[], sshPort: number) {
  const lines = jailFile(whitelist, sshPort, '1h', '5');
  return [
    'set -e',
    'mkdir -p /etc/fail2ban',
    `if [ -f ${JAIL} ] && ! grep -q ${shq(MARK)} ${JAIL}; then cp ${JAIL} ${JAIL}.bak-$(date +%s); fi`,
    // Systems without auth.log/secure log sshd only to the journal.
    'if [ -f /var/log/auth.log ] || [ -f /var/log/secure ]; then B=auto; else B=systemd; fi',
    `printf '%s\\n' ${lines.map(shq).join(' ')} | sed "s/__BACKEND__/$B/" > ${JAIL}`,
    'if command -v apt-get >/dev/null 2>&1; then export DEBIAN_FRONTEND=noninteractive; apt-get update -qq </dev/null; apt-get install -y -qq fail2ban </dev/null; apt-get install -y -qq python3-systemd </dev/null || true;',
    'elif command -v dnf >/dev/null 2>&1; then dnf install -y epel-release </dev/null || true; dnf install -y fail2ban </dev/null;',
    'elif command -v yum >/dev/null 2>&1; then yum install -y epel-release </dev/null || true; yum install -y fail2ban </dev/null;',
    `else echo "${tr('Не найден пакетный менеджер (apt, dnf, yum)', 'No package manager found (apt, dnf, yum)')}" >&2; exit 1; fi`,
    'systemctl enable fail2ban >/dev/null 2>&1 || true',
    'systemctl restart fail2ban',
    'sleep 1',
    'systemctl is-active fail2ban',
  ].join('\n');
}

/** Replaces the whitelist in jail.local (creating the file if needed) and reloads. */
export function setWhitelistCommand(whitelist: string[]) {
  const line = `ignoreip = ${[...DEFAULT_IGNORE, ...whitelist].join(' ')}`;
  return [
    'set -e',
    `[ -f ${JAIL} ] || printf '%s\\n' ${shq(MARK)} '[DEFAULT]' > ${JAIL}`,
    `grep -q '^\\[DEFAULT\\]' ${JAIL} || sed -i '1i [DEFAULT]' ${JAIL}`,
    `if grep -qE '^\\s*ignoreip\\s*=' ${JAIL}; then sed -i -E ${shq(`s|^\\s*ignoreip\\s*=.*|${line}|`)} ${JAIL};`,
    `else sed -i ${shq(`/^\\[DEFAULT\\]/a ${line}`)} ${JAIL}; fi`,
    'fail2ban-client reload >/dev/null 2>&1 || systemctl restart fail2ban || true',
  ].join('\n');
}

/** Sets bantime / maxretry in [DEFAULT]. */
export function setOptionCommand(key: 'bantime' | 'maxretry', value: string) {
  const line = `${key} = ${value}`;
  return [
    'set -e',
    `[ -f ${JAIL} ] || printf '%s\\n' ${shq(MARK)} '[DEFAULT]' > ${JAIL}`,
    `grep -q '^\\[DEFAULT\\]' ${JAIL} || sed -i '1i [DEFAULT]' ${JAIL}`,
    `if grep -qE '^\\s*${key}\\s*=' ${JAIL}; then sed -i -E ${shq(`0,/^\\s*${key}\\s*=.*/s||${line}|`)} ${JAIL};`,
    `else sed -i ${shq(`/^\\[DEFAULT\\]/a ${line}`)} ${JAIL}; fi`,
    'fail2ban-client reload >/dev/null 2>&1 || systemctl restart fail2ban || true',
  ].join('\n');
}

export const startCommand = 'systemctl enable fail2ban >/dev/null 2>&1; systemctl start fail2ban';
export const stopCommand =
  'systemctl stop fail2ban; systemctl disable fail2ban >/dev/null 2>&1; true';

export function unbanCommand(ip: string) {
  return `fail2ban-client unban ${shq(ip)} 2>/dev/null || for j in $(fail2ban-client status | sed -n "s/.*Jail list:[[:space:]]*//p" | tr "," " "); do fail2ban-client set "$j" unbanip ${shq(ip)} || true; done`;
}

export const BANTIMES: [string, string][] = [
  ['10m', tr('10 мин', '10 min')],
  ['1h', tr('1 час', '1 hour')],
  ['1d', tr('1 день', '1 day')],
  ['1w', tr('неделя', '1 week')],
];
export const MAXRETRIES = ['3', '5', '10'];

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
