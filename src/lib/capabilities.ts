/**
 * What each server screen needs from the system. Screens that can't work
 * on a server's OS are hidden from its dashboard (and explain themselves
 * if opened anyway). An unknown platform counts as Linux, as before
 * detection existed.
 */
import { tr } from './i18n';
import type { ServerPlatform } from './platform';

export type Feature =
  | 'notes'
  | 'syslog'
  | 'traffic'
  | 'sites'
  | 'processes'
  | 'files'
  | 'snippets'
  | 'schedule'
  | 'disk'
  | 'updates'
  | 'ssl'
  | 'webserver'
  | 'domains'
  | 'databases'
  | 'tunnel'
  | 'security'
  | 'users'
  | 'logins'
  | 'docker'
  | 'network'
  | 'firewall'
  | 'services'
  | 'swap'
  | 'report'
  | 'alerts'
  | 'ssh-keys'
  | 'ssh-port'
  | 'two-factor'
  | 'key-login'
  | 'reboot'
  | 'power-off'
  | 'host-key'
  | 'fail2ban'
  | 'disk-health'
  | 'backups'
  | 'git'
  | 'k8s'
  | 'wp'
  | 'panel'
  | 'runtimes'
  | 'apps'
  | 'ports'
  | 'langs'
  | 'terminal';

type Rule = (p: ServerPlatform) => boolean;

const linux: Rule = (p) => p.family === 'linux';
const unix: Rule = (p) => p.family !== 'windows';
const all: Rule = () => true;
const linuxOrBsd: Rule = (p) => p.family === 'linux' || p.family === 'freebsd';
/** Linux with a package manager the app knows how to drive. */
const linuxPm: Rule = (p) =>
  p.family === 'linux' && ['apt', 'dnf', 'yum', 'apk', 'pacman', 'zypper'].includes(p.pm);

const RULES: Record<Feature, Rule> = {
  k8s: linux,
  apps: linux,
  ports: linux,
  langs: linux,
  terminal: all,
  wp: linux,
  panel: linux,
  runtimes: linux,
  notes: all,
  syslog: all,
  traffic: all,
  sites: all,
  processes: all,
  files: all,
  snippets: all,
  schedule: unix,
  disk: unix,
  updates: (p) => linuxPm(p) || p.family === 'freebsd' || p.family === 'windows',
  ssl: linuxPm,
  webserver: (p) => linuxPm(p) || p.family === 'freebsd',
  domains: all,
  databases: linux,
  tunnel: all,
  security: linux,
  users: linuxOrBsd,
  logins: all,
  docker: (p) => p.family === 'linux' || p.family === 'windows',
  network: all,
  firewall: linux,
  services: (p) => ['systemd', 'openrc', 'bsdrc', 'windows'].includes(p.init),
  swap: linux,
  report: all,
  alerts: all,
  'ssh-keys': all,
  'ssh-port': linuxOrBsd,
  'two-factor': (p) => linux(p) && ['apt', 'dnf', 'yum'].includes(p.pm),
  'key-login': all,
  reboot: all,
  'power-off': all,
  'host-key': all,
  fail2ban: linuxPm,
  'disk-health': unix,
  backups: unix,
  git: unix,
};

/** True when the feature works on this server (unknown platform → as Linux). */
export function supports(p: ServerPlatform | undefined, feature: Feature): boolean {
  if (!p) return true;
  return RULES[feature](p);
}

/** One line for a screen opened on a system it doesn't support. */
export function unsupportedText(p: ServerPlatform | undefined) {
  const name = p?.pretty ?? tr('этой системе', 'this system');
  return tr(`Недоступно на ${name}`, `Not available on ${name}`);
}
