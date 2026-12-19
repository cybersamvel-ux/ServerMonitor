import { runShell } from './agent';
import { lookup, serverIps, ipsCommand } from './domains';
import { tr } from './i18n';
import { isWindows, platformOf } from './platform';
import type { Server } from './servers';
import { DISCOVER_SITES_COMMAND, parseFoundSites, type FoundSite } from './site-discovery';
import { eachLimited } from './updates';

/** Several servers at once: addresses, domains, web stack services. */

export type PerServer<T> = { server: Server; data?: T; error?: string };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function forEachServer<T>(
  servers: Server[],
  fn: (s: Server) => Promise<T>,
  onRow: (row: PerServer<T>) => void,
  atOnce = 4,
) {
  await eachLimited(
    servers,
    async (server) => {
      try {
        onRow({ server, data: await fn(server) });
      } catch (e) {
        onRow({ server, error: errText(e) });
      }
    },
    atOnce,
  );
}

export async function fetchIps(server: Server) {
  const r = await runShell(server, ipsCommand(platformOf(server)));
  return serverIps(server, r.stdout);
}

export async function fetchSites(server: Server): Promise<FoundSite[]> {
  if (isWindows(platformOf(server))) return [];
  const r = await runShell(server, DISCOVER_SITES_COMMAND, { root: true });
  return parseFoundSites(r.stdout);
}

/** Which of the servers a domain's DNS points at (by A / AAAA records). */
export async function whereDomainPoints(domain: string, ipsBy: Map<string, string[]>) {
  const all = [...ipsBy.values()].flat();
  const v = await lookup(domain, all);
  const ips = [...v.a, ...v.aaaa];
  const servers = [...ipsBy.entries()]
    .filter(([, list]) => list.some((ip) => ips.includes(ip)))
    .map(([id]) => id);
  return { ips, cname: v.cname, servers, failed: v.failed, cdn: v.cdn };
}

export type ServiceKind = 'nginx' | 'apache' | 'php' | 'mysql' | 'postgres' | 'redis' | 'docker';
export type ServiceAction = 'status' | 'reload' | 'restart' | 'start' | 'stop';

export const SERVICE_KINDS: { kind: ServiceKind; label: string }[] = [
  { kind: 'nginx', label: 'Nginx' },
  { kind: 'apache', label: 'Apache' },
  { kind: 'php', label: 'PHP-FPM' },
  { kind: 'mysql', label: 'MySQL / MariaDB' },
  { kind: 'postgres', label: 'PostgreSQL' },
  { kind: 'redis', label: 'Redis' },
  { kind: 'docker', label: 'Docker' },
];

// Unit name patterns per kind: the server's own names are found with systemctl.
const UNITS: Record<ServiceKind, string> = {
  nginx: 'nginx.service',
  apache: 'apache2.service httpd.service',
  php: "'php*-fpm.service' 'php-fpm*.service'",
  mysql: 'mysql.service mysqld.service mariadb.service',
  postgres: "'postgresql*.service'",
  redis: "'redis*.service'",
  docker: 'docker.service',
};

/**
 * One script for every server: finds the installed units of `kind`, runs the
 * action (nginx -t / apachectl -t first for reload and restart), prints
 * `unit<TAB>state<TAB>message` per unit, or __NONE__.
 */
export function serviceCommand(kind: ServiceKind, action: ServiceAction) {
  const test =
    kind === 'nginx'
      ? 'nginx -t 2>&1 || { echo "__TESTFAIL__"; exit 0; }'
      : kind === 'apache'
        ? '(apachectl -t || apache2ctl -t || httpd -t) 2>&1 || { echo "__TESTFAIL__"; exit 0; }'
        : ':';
  const act =
    action === 'status'
      ? ''
      : `${action === 'reload' || action === 'restart' ? `${test} >/tmp/.sm-test 2>&1 || true; grep -q __TESTFAIL__ /tmp/.sm-test && { tail -n 5 /tmp/.sm-test | tr '\\n' ' '; echo; echo __TESTFAIL__; exit 0; }; ` : ''}for u in $units; do msg=$(systemctl ${action === 'reload' ? 'reload-or-restart' : action} "$u" 2>&1 | tail -n 2 | tr '\\n' ' '); printf '__MSG__%s\\t%s\\n' "$u" "$msg"; done; `;
  return (
    'command -v systemctl >/dev/null 2>&1 || { echo __NOSYSTEMD__; exit 0; }; ' +
    `units=$(systemctl list-unit-files --type=service --no-legend ${UNITS[kind]} 2>/dev/null | awk '{print $1}' | sort -u); ` +
    '[ -n "$units" ] || { echo __NONE__; exit 0; }; ' +
    act +
    'for u in $units; do printf \'__ST__%s\\t%s\\n\' "$u" "$(systemctl is-active "$u" 2>/dev/null)"; done'
  );
}

export type ServiceRow = { unit: string; state: string; message?: string };
export type ServiceResult =
  | { kind: 'none' }
  | { kind: 'nosystemd' }
  | { kind: 'testfail'; output: string }
  | { kind: 'ok'; units: ServiceRow[] };

export function parseServiceOutput(stdout: string): ServiceResult {
  if (stdout.includes('__NOSYSTEMD__')) return { kind: 'nosystemd' };
  if (stdout.includes('__NONE__')) return { kind: 'none' };
  if (stdout.includes('__TESTFAIL__'))
    return {
      kind: 'testfail',
      output: stdout
        .replace(/__TESTFAIL__/g, '')
        .trim()
        .slice(0, 400),
    };
  const msgs = new Map<string, string>();
  const units: ServiceRow[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^__MSG__([^\t]+)\t(.*)$/.exec(line);
    if (m) msgs.set(m[1], m[2].trim());
    const s = /^__ST__([^\t]+)\t(.*)$/.exec(line);
    if (s) units.push({ unit: s[1], state: s[2].trim() || 'unknown' });
  }
  return {
    kind: 'ok',
    units: units.map((u) => ({ ...u, message: msgs.get(u.unit) || undefined })),
  };
}

export function actionLabel(a: ServiceAction) {
  return {
    status: tr('Статус', 'Status'),
    reload: tr('Перечитать', 'Reload'),
    restart: tr('Перезапустить', 'Restart'),
    start: tr('Запустить', 'Start'),
    stop: tr('Остановить', 'Stop'),
  }[a];
}
