/**
 * Editing a config file on the server: the new text is written next to the
 * file, a dated backup is kept, the program's own checker runs (nginx -t,
 * sshd -t, visudo -c…) and a failed check puts the old file back. Applying
 * (reload) is a separate step; for sshd the app logs in anew and rolls
 * back if it can't.
 */
import { isAccessPath, withAccess } from './access-guard';
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { isWindowsPath, psq } from './os-packages';
import { psCommand } from './platform';
import { RELOAD_SSHD, verifyLogin } from './security';
import { getServer, type Server } from './servers';

export type Checker = {
  /** What validates the file, for the UI. */
  label: string;
  /** Shell run after the new file is in place ($F); non-zero = invalid. */
  check?: string;
  /** Checks the candidate ($N) before it replaces the file. */
  precheck?: string;
  reloadLabel?: string;
  reload?: string;
  sshd?: boolean;
  /** Never saved past a failed check: a broken file would lock everyone out. */
  strict?: boolean;
  /** Extra warning shown above the editor. */
  warning?: string;
};

const has = (bin: string, cmd: string) =>
  `if command -v ${bin} >/dev/null 2>&1; then ${cmd}; else echo __SKIP__; fi`;

/** Reload with whatever init the server has (systemd, OpenRC, FreeBSD rc.d, sysv). */
const reloadSvc = (name: string) =>
  `if [ -d /run/systemd/system ]; then systemctl reload ${name}; elif command -v rc-service >/dev/null 2>&1; then rc-service ${name} reload; elif [ "$(uname -s)" = FreeBSD ]; then service ${name} onereload; else service ${name} reload; fi`;

/** Debian's apache2ctl, everyone else's apachectl. */
const APACHE_TEST =
  'if command -v apache2ctl >/dev/null 2>&1; then apache2ctl configtest; else apachectl configtest; fi';

/** "Same file" stamp (of the file behind a link): GNU/BusyBox stat, then BSD stat. */
const STAT = (f: string) =>
  `stat -L -c '%Y %s' -- ${f} 2>/dev/null || stat -L -f '%m %z' -- ${f} 2>/dev/null || echo none`;

export function checkerFor(path: string): Checker | null {
  // Windows files: no checkers (they're all Unix tools).
  if (isWindowsPath(path)) return null;
  const name = path.split('/').pop() ?? '';
  if (/^\/(usr\/local\/)?etc\/nginx\//.test(path))
    return {
      label: 'nginx -t',
      check: has('nginx', 'nginx -t'),
      reloadLabel: tr('Перезагрузить nginx', 'Reload nginx'),
      reload: `{ ${reloadSvc('nginx')}; } || nginx -s reload`,
    };
  if (/^\/etc\/ssh\/sshd_config(\.d\/.*)?$/.test(path))
    return {
      label: 'sshd -t',
      check: '"$(command -v sshd || echo /usr/sbin/sshd)" -t',
      reloadLabel: tr('Применить настройки SSH', 'Apply SSH settings'),
      reload: RELOAD_SSHD,
      sshd: true,
      strict: true,
      warning: tr(
        'Ошибка в настройках SSH может закрыть доступ к серверу. После применения приложение войдёт заново и вернёт старый файл, если не получится.',
        'A mistake in SSH settings can lock you out of the server. After applying, the app signs in again and restores the old file if that fails.',
      ),
    };
  // /etc/apache2: Debian, Alpine and openSUSE (service apache2); /etc/httpd: RHEL, Arch; FreeBSD apache24.
  const apache = path.match(/^\/(?:etc\/(apache2|httpd)|usr\/local\/etc\/(apache24))\//);
  if (apache)
    return {
      label: 'apachectl configtest',
      check: APACHE_TEST,
      reloadLabel: tr('Перезагрузить Apache', 'Reload Apache'),
      reload: reloadSvc(apache[1] ?? apache[2]),
    };
  const caddy = path.match(/^\/(usr\/local\/)?etc\/caddy\//);
  if (caddy)
    return {
      label: 'caddy validate',
      check: has(
        'caddy',
        `caddy validate --config /${caddy[1] ?? ''}etc/caddy/Caddyfile --adapter caddyfile`,
      ),
      reloadLabel: tr('Перезагрузить Caddy', 'Reload Caddy'),
      reload: reloadSvc('caddy'),
    };
  // PostgreSQL: pg_reload_conf() re-reads both files with no downtime.
  if (/\/(postgresql\.conf|pg_hba\.conf)$/.test(path))
    return {
      label: 'PostgreSQL',
      reloadLabel: tr('Применить (без перезапуска)', 'Apply (no restart)'),
      reload: `su postgres -s /bin/sh -c "cd / && psql -AtXq -c 'select pg_reload_conf()'" | grep -q t && su postgres -s /bin/sh -c "cd / && psql -AtXq -c 'select count(*) from pg_hba_file_rules where error is not null'" 2>/dev/null | grep -qx 0`,
      warning: tr(
        'Большинство настроек применяются без перезапуска. listen_addresses, port, shared_buffers и max_connections — только после перезапуска базы (экран «Базы данных» → база → «Перезапустить»).',
        'Most settings apply without a restart. listen_addresses, port, shared_buffers and max_connections need a database restart (Databases → the database → Restart).',
      ),
    };
  // MySQL / MariaDB, Redis, MongoDB: settings apply on a restart.
  const dbRestart = (names: string) =>
    `sm_rs() { for u in ${names}; do if [ -d /run/systemd/system ]; then systemctl cat "$u" >/dev/null 2>&1 && { systemctl restart "$u"; return $?; }; elif command -v rc-service >/dev/null 2>&1; then [ -x "/etc/init.d/$u" ] && { rc-service "$u" restart; return $?; }; elif [ -x "/usr/local/etc/rc.d/$u" ]; then service "$u" restart; return $?; elif [ -x "/etc/init.d/$u" ]; then "/etc/init.d/$u" restart; return $?; fi; done; return 1; }; sm_rs`;
  if (/^\/(usr\/local\/)?etc\/(mysql\/|my\.cnf)/.test(path))
    return {
      label: 'MySQL / MariaDB',
      reloadLabel: tr('Перезапустить базу', 'Restart the database'),
      reload: dbRestart('mariadb mysql mysqld mysql-server'),
      warning: tr(
        'Настройки применяются перезапуском базы: подключения оборвутся на несколько секунд. Если в файле ошибка, база не запустится — тогда верните прошлую версию.',
        'Settings apply on a database restart: connections drop for a few seconds. With an error in the file the database won’t start — then restore the previous version.',
      ),
    };
  if (/^\/(usr\/local\/)?etc\/(redis\/|redis\.conf|valkey\/)/.test(path))
    return {
      label: 'Redis',
      reloadLabel: tr('Перезапустить Redis', 'Restart Redis'),
      reload: dbRestart('redis-server redis valkey'),
      warning: tr(
        'Настройки применяются перезапуском Redis. Данные в памяти сохранятся, только если включено сохранение на диск (save / appendonly).',
        'Settings apply on a Redis restart. In-memory data survives only if persistence is on (save / appendonly).',
      ),
    };
  if (/^\/(etc\/mongod\.conf|usr\/local\/etc\/mongodb\.conf)$/.test(path))
    return {
      label: 'MongoDB',
      reloadLabel: tr('Перезапустить MongoDB', 'Restart MongoDB'),
      reload: dbRestart('mongod mongodb'),
    };
  // Our Caddy container: /opt/caddy is mounted as /etc/caddy.
  if (/^\/opt\/caddy\//.test(path))
    return {
      label: 'caddy validate (Docker)',
      check:
        'docker exec sm-caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile',
      reloadLabel: tr('Перезагрузить Caddy', 'Reload Caddy'),
      reload: 'docker exec sm-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile',
    };
  // Our Traefik container: routes in dynamic/ are picked up live; traefik.yml needs a restart.
  if (/^\/opt\/traefik\/dynamic\//.test(path))
    return {
      label: 'Traefik',
      warning: tr(
        'Traefik подхватывает маршруты из этой папки сам, через пару секунд после сохранения. Ошибку покажет журнал контейнера sm-traefik.',
        'Traefik picks up routes from this folder by itself a few seconds after saving. Errors show up in the sm-traefik container log.',
      ),
    };
  if (path === '/opt/traefik/traefik.yml')
    return {
      label: 'Traefik',
      reloadLabel: tr('Перезапустить Traefik', 'Restart Traefik'),
      reload:
        'docker restart sm-traefik >/dev/null && sleep 2 && docker ps --format "{{.Names}}" | grep -qx sm-traefik',
      warning: tr(
        'Основные настройки Traefik применяются перезапуском контейнера — сайты пропадут на пару секунд.',
        'Traefik’s main settings apply on a container restart — sites go down for a couple of seconds.',
      ),
    };
  if (/^\/etc\/haproxy\//.test(path))
    return {
      label: 'haproxy -c',
      check: has('haproxy', 'haproxy -c -f /etc/haproxy/haproxy.cfg'),
      reloadLabel: tr('Перезагрузить HAProxy', 'Reload HAProxy'),
      reload: reloadSvc('haproxy'),
    };
  if (/^\/(usr\/local\/)?etc\/sudoers(\.d\/.*)?$/.test(path))
    return {
      label: 'visudo -c',
      precheck: 'visudo -cf "$N"',
      strict: true,
      check: 'visudo -c',
      warning: tr(
        'Ошибка в sudoers может отнять sudo у всех. Файл проверяется до замены.',
        'A mistake in sudoers can take sudo away from everyone. The file is checked before it is replaced.',
      ),
    };
  if (/^\/etc\/fail2ban\//.test(path))
    return {
      label: 'fail2ban-client -t',
      check: has('fail2ban-client', 'fail2ban-client -t'),
      reloadLabel: tr('Перезагрузить fail2ban', 'Reload fail2ban'),
      reload: 'fail2ban-client reload',
    };
  if (/^\/etc\/postfix\//.test(path))
    return {
      label: 'postfix check',
      check: has('postfix', 'postfix check'),
      reloadLabel: tr('Перезагрузить Postfix', 'Reload Postfix'),
      reload: 'postfix reload',
    };
  if (path === '/etc/fstab')
    return {
      label: 'findmnt --verify',
      check: has('findmnt', 'findmnt --verify --tab-file "$F"'),
      warning: tr(
        'Ошибка в fstab может помешать серверу загрузиться. Файл проверяется после сохранения.',
        'A mistake in fstab can keep the server from booting. The file is checked after saving.',
      ),
    };
  if (/^(docker-)?compose\.ya?ml$/.test(name))
    return {
      label: 'docker compose config',
      check: has('docker', 'docker compose -f "$F" config -q'),
      reloadLabel: tr('Пересоздать изменённые контейнеры', 'Recreate changed containers'),
      reload: 'cd "$(dirname "$F")" && docker compose -f "$F" up -d 2>&1 | tail -n 20',
    };
  if (path === '/etc/docker/daemon.json')
    return {
      label: 'dockerd --validate',
      check:
        'if dockerd --help 2>&1 | grep -q -- --validate; then dockerd --validate --config-file "$F"; elif command -v python3 >/dev/null 2>&1; then python3 -m json.tool "$F" >/dev/null; else echo __SKIP__; fi',
      warning: tr(
        'Настройки применятся после перезапуска Docker. При нём остановятся все контейнеры, поэтому приложение само его не перезапускает.',
        'Settings apply after Docker restarts. That stops every container, so the app doesn’t restart it by itself.',
      ),
    };
  const fpm = path.match(/^\/etc\/php\/([\d.]+)\/fpm\//)?.[1];
  if (fpm || /^\/etc\/(php-fpm\.d\/|php-fpm\.conf$)/.test(path))
    return {
      label: 'php-fpm -t',
      check: has(`php-fpm${fpm ?? ''}`, `php-fpm${fpm ?? ''} -t`),
      reloadLabel: tr('Перезагрузить PHP-FPM', 'Reload PHP-FPM'),
      reload: reloadSvc(fpm ? `php${fpm}-fpm` : 'php-fpm'),
    };
  if (/^\/etc\/sysctl(\.conf|\.d\/.+\.conf)$/.test(path))
    return {
      label: 'sysctl',
      reloadLabel: tr('Применить сейчас', 'Apply now'),
      reload: 'sysctl -p "$F"',
    };
  if (/^\/etc\/netplan\/.+\.ya?ml$/.test(path))
    return {
      label: 'netplan generate',
      check: has('netplan', 'netplan generate'),
      strict: true,
      warning: tr(
        'Ошибка в настройках сети может отрезать сервер. Приложение их только сохранит и проверит, применить можно командой netplan try в терминале: она сама вернёт старые, если связь пропадёт.',
        'A mistake in network settings can cut the server off. The app only saves and checks them; apply with netplan try in the terminal: it goes back by itself if the connection is lost.',
      ),
    };
  if (/\.json$/.test(name))
    return {
      label: tr('проверка JSON', 'JSON check'),
      check:
        'if command -v python3 >/dev/null 2>&1; then python3 -m json.tool "$F" >/dev/null; elif command -v jq >/dev/null 2>&1; then jq empty "$F"; else echo __SKIP__; fi',
    };
  if (/^\/etc\/systemd\/system\/.+\.(service|timer|socket|mount|path)$/.test(path))
    return {
      label: 'systemd',
      reloadLabel: tr('Перечитать юниты (daemon-reload)', 'Reload units (daemon-reload)'),
      reload: 'systemctl daemon-reload',
    };
  return null;
}

/** Common config files, offered when they exist. */
export const COMMON_CONFIGS = [
  '/etc/nginx/nginx.conf',
  '/etc/nginx/sites-available',
  '/etc/nginx/conf.d',
  '/etc/nginx/http.d',
  '/usr/local/etc/nginx/nginx.conf',
  '/etc/ssh/sshd_config',
  '/etc/caddy/Caddyfile',
  '/etc/apache2/sites-available',
  '/etc/apache2/conf.d',
  '/etc/apache2/vhosts.d',
  '/etc/httpd/conf.d',
  '/usr/local/etc/apache24/httpd.conf',
  '/etc/fail2ban/jail.local',
  '/etc/hosts',
  '/etc/fstab',
  '/etc/crontab',
  '/etc/environment',
  '/etc/rc.conf',
  '/opt/caddy/Caddyfile',
  '/opt/traefik/traefik.yml',
  '/opt/traefik/dynamic',
  '/etc/haproxy/haproxy.cfg',
  '/etc/php/*/fpm/php.ini',
  '/etc/php/*/fpm/pool.d',
  '/etc/mysql/my.cnf',
  '/etc/mysql/mariadb.conf.d',
  '/etc/mysql/mysql.conf.d',
  '/etc/my.cnf',
  '/etc/postgresql/*/*/postgresql.conf',
  '/etc/postgresql/*/*/pg_hba.conf',
  '/etc/redis/redis.conf',
  '/etc/mongod.conf',
  '/etc/postfix/main.cf',
  '/etc/docker/daemon.json',
  '/etc/fail2ban/jail.d',
  '/etc/sysctl.conf',
  '/etc/sysctl.d',
  '/etc/netplan',
  '/etc/cron.d',
  '/etc/logrotate.d',
  '/etc/systemd/system',
];

/** A line of the configs list: a file or a folder, and the container it is mounted into. */
export type ConfigEntry = { path: string; dir: boolean; container?: string };

export const EXISTING_COMMAND = `for f in ${COMMON_CONFIGS.join(' ')}; do if [ -d "$f" ]; then echo "D|$f"; elif [ -e "$f" ]; then echo "F|$f"; fi; done; echo __OK__`;

/** Single files mounted into running containers: their configs, wherever they are kept. */
const MOUNTS =
  'command -v docker >/dev/null 2>&1 && docker ps -q 2>/dev/null | xargs docker inspect -f \'{{$c := .}}{{range .Mounts}}{{if eq .Type "bind"}}{{printf "%s|%s|%s|%s\\n" $c.Name $c.Config.Image .Source .Destination}}{{end}}{{end}}\' 2>/dev/null';

export const CONTAINER_CONFIGS_COMMAND = `${MOUNTS} | while IFS='|' read -r n i s d; do [ -f "$s" ] || continue; case "$s" in /etc/localtime|/etc/timezone|/etc/hosts|/etc/hostname|/etc/resolv.conf|/etc/passwd|/etc/group|*.pem|*.key|*.crt|*.sock|*.log|/var/lib/*) continue;; esac; echo "C|$n|$s"; done; echo __OK__`;

export function parseConfigs(stdout: string): ConfigEntry[] {
  const out = new Map<string, ConfigEntry>();
  for (const raw of stdout.split('\n')) {
    const [kind, a, b] = raw.trim().split('|');
    if ((kind === 'D' || kind === 'F') && a?.startsWith('/'))
      out.set(a, { path: a, dir: kind === 'D' });
    else if (kind === 'C' && b?.startsWith('/') && !out.has(b))
      out.set(b, { path: b, dir: false, container: a.replace(/^\//, '') });
  }
  return [...out.values()];
}

/** Where a file is seen by a running container. `exact`: the file itself is mounted. */
export type ContainerUse = { name: string; image: string; inside: string; exact: boolean };

export function parseUses(path: string, stdout: string): ContainerUse[] {
  const out: ContainerUse[] = [];
  for (const raw of stdout.split('\n')) {
    const [name, image, src, dest] = raw.trim().split('|');
    if (!src || !dest || src === '/') continue;
    if (src === path) out.push({ name: name.replace(/^\//, ''), image, inside: dest, exact: true });
    else if (path.startsWith(`${src}/`))
      out.push({
        name: name.replace(/^\//, ''),
        image,
        inside: dest.replace(/\/$/, '') + path.slice(src.length),
        exact: false,
      });
  }
  return out;
}

export async function containerUses(server: Server, path: string) {
  if (isWindowsPath(path) || server.host === 'demo') return [];
  const r = await runShell(
    server,
    `f=${shq(path)}; [ ! -L "$f" ] || f=$(readlink -f -- "$f"); echo "REAL|$f"; ${MOUNTS}; true`,
    { root: true },
  );
  const real = r.stdout.match(/^REAL\|(.+)$/m)?.[1].trim() || path;
  return parseUses(real, r.stdout);
}

/** Checks and reloads a config that a container reads, with the container's own program. */
export function containerChecker(uses: ContainerUse[]): Checker | null {
  for (const u of uses) {
    const n = shq(u.name);
    // A file once replaced rather than rewritten is a different one for the container: it
    // keeps the old text until a restart.
    const same = `[ "$(docker cp ${n}:${shq(u.inside)} - 2>/dev/null | tar -xOf - 2>/dev/null | cksum)" = "$(cksum < "$F")" ]`;
    const restart = `{ docker restart ${n} >/dev/null && sleep 3 && [ "$(docker inspect -f '{{.State.Running}}' ${n})" = true ] || { docker logs --tail 15 ${n} 2>&1; false; }; }`;
    if (/(^|\/)caddy/i.test(u.image) || u.inside === '/etc/caddy/Caddyfile') {
      if (!/Caddyfile$/.test(u.inside)) continue;
      const c = `--config ${shq(u.inside)} --adapter caddyfile`;
      return {
        label: `caddy validate (${u.name})`,
        check: `if ${same}; then docker exec ${n} caddy validate ${c}; else docker exec -i ${n} caddy validate --config /dev/stdin --adapter caddyfile < "$F"; fi`,
        reloadLabel: tr(`Перезагрузить Caddy (${u.name})`, `Reload Caddy (${u.name})`),
        reload: `if ${same}; then docker exec ${n} caddy reload ${c}; else ${restart}; fi`,
      };
    }
    if (/^\/etc\/nginx\//.test(u.inside))
      return {
        label: `nginx -t (${u.name})`,
        check: `if ${same}; then docker exec ${n} nginx -t; else echo __SKIP__; fi`,
        reloadLabel: tr(`Перезагрузить nginx (${u.name})`, `Reload nginx (${u.name})`),
        reload: `if ${same}; then docker exec ${n} nginx -s reload; else ${restart}; fi`,
      };
    // Scripts and a database's first-start files aren't settings of a running program.
    if (u.exact && !/\.(sh|sql)$/.test(u.inside) && !u.inside.includes('/docker-entrypoint'))
      return {
        label: `Docker: ${u.name}`,
        reloadLabel: tr(`Перезапустить ${u.name}`, `Restart ${u.name}`),
        reload: restart,
        warning: tr(
          `Этот файл читает контейнер ${u.name}. Настройки применятся после его перезапуска, он займёт несколько секунд.`,
          `Container ${u.name} reads this file. Settings apply after it restarts, which takes a few seconds.`,
        ),
      };
  }
  return null;
}

/** Windows: last write (unix seconds) and size, or none. */
const WIN_STAMP = (f: string) =>
  `$i = Get-Item -LiteralPath ${f} -ErrorAction SilentlyContinue; if ($i) { '{0} {1}' -f ([DateTimeOffset]$i.LastWriteTimeUtc).ToUnixTimeSeconds(), $i.Length } else { 'none' }`;

export async function fileStamp(server: Server, root: boolean, path: string) {
  const cmd = isWindowsPath(path) ? psCommand(WIN_STAMP(psq(path))) : STAT(shq(path));
  const r = await runShell(server, cmd, { root });
  return r.stdout.trim();
}

const B64_ARG = 90_000;

/**
 * The saving itself. The file is rewritten in place, not replaced: it keeps its owner, rights
 * and links, and a container it is mounted into sees the new text (after a replacement it
 * would keep the old one until a restart).
 */
export function saveScript(
  path: string,
  stamp: string,
  source: string,
  side: string,
  c: Checker | null,
) {
  return [
    'export LC_ALL=C',
    side || `${locate(path)}\numask 077; mkdir -p "$BD" && chmod 700 "$BD"`,
    'B="$BD/$ST.$(date +%Y%m%d-%H%M%S)-$$"; N="$BD/.new-$$"',
    `trap 'rm -f "$N" "$S"' EXIT`,
    `cur=$(${STAT('"$F"')})`,
    `[ "$cur" = ${shq(stamp)} ] || { echo __CHANGED__; exit 0; }`,
    'if [ -e "$F" ]; then cp -p -- "$F" "$B" && cp -p -- "$F" "$N" || { echo __NOWRITE__; exit 0; }; else B=; fi',
    `${source} || { rm -f "$B"; echo __NOWRITE__; exit 0; }`,
    // Back to how it was: in place too.
    'back() { if [ -n "$B" ]; then cat -- "$B" > "$F"; rm -f "$B"; else rm -f "$F"; fi; }',
    c?.precheck
      ? `if ! out=$(${c.precheck} 2>&1); then rm -f "$B"; echo __PRECHECK__; printf '%s\\n' "$out" | tail -n 25; exit 0; fi`
      : '',
    c?.precheck
      ? // Read by every sudo: must never be seen half-written.
        'cp -p -- "$N" "$F.sm-new" && mv -f -- "$F.sm-new" "$F" || { rm -f "$F.sm-new" "$B"; echo __NOWRITE__; exit 0; }'
      : 'umask 022; if ! cat -- "$N" > "$F"; then back 2>/dev/null; echo __NOWRITE__; exit 0; fi',
    c?.check
      ? `if ! out=$( { ${c.check}; } 2>&1); then back; { ${c.check}; } >/dev/null 2>&1 || echo __WASBROKEN__; echo __CHECKFAIL__; printf '%s\\n' "$out" | tail -n 25; exit 0; fi`
      : 'out=',
    // Keep the last 10 backups of this file.
    'if [ -n "$B" ]; then ls -1t "$BD/$ST".[0-9]*-[0-9]* 2>/dev/null | tail -n +11 | while IFS= read -r o; do rm -f -- "$o"; done; fi',
    'echo "__SAVED__ $B"',
    `printf '%s\\n' "$out" | tail -n 15`,
  ]
    .filter(Boolean)
    .join('\n');
}

export type SaveResult = { backup: string | null; checkOutput: string; skipped?: boolean };

/** $F: the file itself, also when the path is a link; $BD, $ST: where its old versions are. */
const locate = (path: string) =>
  [
    `F=${shq(path)}`,
    'if [ -L "$F" ]; then R=$(readlink -f -- "$F" 2>/dev/null); [ -z "$R" ] || F=$R; fi',
    // Outside config dirs: nginx's sites-enabled/* or similar would load a copy.
    'if [ "$(id -u)" = 0 ]; then BD=/var/backups/servermonitor; else BD="$HOME/.servermonitor-backups"; fi',
    'ST=$(printf %s "$F" | sed \'s|^/||; s|/|__|g\')',
  ].join('\n');

export type Backup = { file: string; at: string; size: number };

/** Earlier versions of a file, newest first. */
export async function listBackups(server: Server, root: boolean, path: string): Promise<Backup[]> {
  if (isWindowsPath(path)) return [];
  const r = await runShell(
    server,
    `${locate(path)}\nfor b in "$BD/$ST".[0-9]*-[0-9]*; do [ -f "$b" ] && echo "B|$(wc -c < "$b" | tr -d ' ')|$b"; done; true`,
    { root },
  );
  return parseBackups(r.stdout);
}

export function parseBackups(stdout: string): Backup[] {
  return [...stdout.matchAll(/^B\|(\d+)\|(.+\.(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-\d+)\r?$/gm)]
    .map((m) => ({
      file: m[2],
      size: Number(m[1]),
      at: `${m[5]}.${m[4]}.${m[3]} ${m[6]}:${m[7]}`,
      key: m[2].slice(m[2].lastIndexOf('.') + 1),
    }))
    .sort((a, b) => b.key.localeCompare(a.key))
    .map(({ file, size, at }) => ({ file, size, at }));
}

/** Puts an earlier version back as it was (after a reload that failed). */
export function restoreBackup(server: Server, root: boolean, path: string, backup: string) {
  return logged(server, tr(`Возвращён файл ${path}`, `Restored file ${path}`), async () => {
    const r = await runShell(
      server,
      `${locate(path)}\ncat -- ${shq(backup)} > "$F" && echo __OK__`,
      { root },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(r.stderr.trim() || tr('Не удалось вернуть файл', 'Couldn’t restore'));
  });
}

async function saveRaw(
  server: Server,
  root: boolean,
  path: string,
  text: string,
  stamp: string,
  c: Checker | null,
): Promise<SaveResult> {
  if (isWindowsPath(path)) return saveWindows(server, root, path, text, stamp);
  const b64 = base64Encode(text);
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  // Large files: the base64 goes in pieces into a side file first.
  const side = `${locate(path)}\numask 077; mkdir -p "$BD" && chmod 700 "$BD"; S="$BD/.b64-${tag}"`;
  let source: string;
  if (b64.length <= B64_ARG) source = `printf %s ${shq(b64)} | base64 -d > "$N"`;
  else {
    for (let i = 0; i < b64.length; i += B64_ARG) {
      const r = await runShell(
        server,
        `${side}\nprintf %s ${shq(b64.slice(i, i + B64_ARG))} >> "$S" && echo __OK__`,
        { root },
      );
      if (!r.stdout.includes('__OK__')) {
        await runShell(server, `${side}\nrm -f "$S"`, { root }).catch(() => {});
        throw new Error(r.stderr.trim() || tr('Ошибка записи', 'Write error'));
      }
    }
    source = 'base64 -d "$S" > "$N"';
  }
  const script = saveScript(path, stamp, source, side, c);
  const r = await runShell(server, script, { root });
  const out = r.stdout;
  const after = (tag: string) => out.slice(out.indexOf(tag) + tag.length).trim();
  if (out.includes('__CHANGED__'))
    throw new Error(
      tr(
        'Файл изменился на сервере, пока вы его редактировали. Откройте его заново.',
        'The file changed on the server while you were editing it. Open it again.',
      ),
    );
  if (out.includes('__NOWRITE__'))
    throw new Error(
      r.stderr.trim().split('\n').pop() || tr('Нет прав на запись', 'No write permission'),
    );
  if (out.includes('__PRECHECK__'))
    throw new CheckError(
      tr(
        `${c?.label} нашёл ошибку — файл не заменён:\n\n${after('__PRECHECK__')}`,
        `${c?.label} found an error — the file was not replaced:\n\n${after('__PRECHECK__')}`,
      ),
    );
  if (out.includes('__CHECKFAIL__'))
    throw new CheckError(
      tr(
        `${c?.label} нашёл ошибку — старый файл возвращён:\n\n${after('__CHECKFAIL__')}`,
        `${c?.label} found an error — the old file was restored:\n\n${after('__CHECKFAIL__')}`,
      ) +
        (out.includes('__WASBROKEN__')
          ? tr(
              '\n\nСтарая версия тоже не проходит проверку: ошибка была и до вашей правки.',
              '\n\nThe old version fails the check too: the error was there before your edit.',
            )
          : ''),
      !c?.strict,
    );
  const m = out.match(/__SAVED__ ?(.*)\n?([\s\S]*)$/);
  if (!m)
    throw new Error(
      (r.stderr || out).trim().split('\n').slice(-2).join('\n') ||
        tr('Не сохранилось', 'Not saved'),
    );
  return {
    backup: m[1].trim() || null,
    checkOutput: m[2].replace('__SKIP__', '').trim(),
    skipped: m[2].includes('__SKIP__'),
  };
}

/**
 * cmd.exe takes 8191 characters per command line; -EncodedCommand makes
 * the script ~2.7× longer, so big files go over in pieces to a side file.
 */
const WIN_B64_CHUNK = 2400;

async function saveWindows(
  server: Server,
  root: boolean,
  path: string,
  text: string,
  stamp: string,
): Promise<SaveResult> {
  const b64 = base64Encode(text);
  const F = psq(path);
  const side = psq(`${path}.sm-b64`);
  let source: string;
  // The save script itself is ~1.3 KB: only small files ride along inline.
  if (b64.length <= 800) source = `'${b64}'`;
  else {
    await runShell(server, psCommand(`Set-Content -LiteralPath ${side} -Value '' -NoNewline`), {
      root,
    });
    for (let i = 0; i < b64.length; i += WIN_B64_CHUNK) {
      const r = await runShell(
        server,
        psCommand(
          `Add-Content -LiteralPath ${side} -Value '${b64.slice(i, i + WIN_B64_CHUNK)}' -NoNewline -ErrorAction Stop; '__OK__'`,
        ),
        { root },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(r.stderr.trim() || tr('Ошибка записи', 'Write error'));
    }
    source = `(Get-Content -LiteralPath ${side} -Raw)`;
  }
  const script = [
    `$F = ${F}`,
    `$cur = & { ${WIN_STAMP('$F')} }`,
    `if ($cur -ne ${psq(stamp)}) { Remove-Item -LiteralPath ${side} -ErrorAction SilentlyContinue; '__CHANGED__'; exit }`,
    "$BD = Join-Path $env:ProgramData 'servermonitor\\backups'",
    'New-Item -ItemType Directory -Force -Path $BD | Out-Null',
    "$stem = ($F -replace '[:\\\\/]+', '__')",
    "$B = ''",
    "if (Test-Path -LiteralPath $F) { $B = Join-Path $BD ($stem + '.' + (Get-Date -Format 'yyyyMMdd-HHmmss')); try { Copy-Item -LiteralPath $F -Destination $B -ErrorAction Stop } catch { '__NOWRITE__'; $_.Exception.Message; exit } }",
    `try { [IO.File]::WriteAllBytes($F, [Convert]::FromBase64String(${source})) } catch { '__NOWRITE__'; $_.Exception.Message; exit }`,
    `Remove-Item -LiteralPath ${side} -ErrorAction SilentlyContinue`,
    // Keep the last 10 backups of this file.
    "Get-ChildItem -LiteralPath $BD -Filter ($stem + '.*') | Sort-Object LastWriteTime -Descending | Select-Object -Skip 10 | Remove-Item -ErrorAction SilentlyContinue",
    '"__SAVED__ $B"',
  ].join('\n');
  const r = await runShell(server, psCommand(script), { root });
  const out = r.stdout.replace(/\r/g, '');
  if (out.includes('__CHANGED__'))
    throw new Error(
      tr(
        'Файл изменился на сервере, пока вы его редактировали. Откройте его заново.',
        'The file changed on the server while you were editing it. Open it again.',
      ),
    );
  if (out.includes('__NOWRITE__'))
    throw new Error(
      out.split('__NOWRITE__')[1]?.trim().split('\n')[0] ||
        tr('Нет прав на запись', 'No write permission'),
    );
  const m = out.match(/__SAVED__ ?(.*)/);
  if (!m)
    throw new Error(
      (r.stderr || out).trim().split('\n').slice(-2).join('\n') ||
        tr('Не сохранилось', 'Not saved'),
    );
  return { backup: m[1].trim() || null, checkOutput: '' };
}

export class CheckError extends Error {
  constructor(
    message: string,
    /** The user may save it anyway. */
    readonly canForce = false,
  ) {
    super(message);
  }
}

export function saveFile(
  server: Server,
  root: boolean,
  path: string,
  text: string,
  stamp: string,
  checker: Checker | null,
  /** Saved although the check fails (it is run by the program on its next start). */
  force = false,
) {
  if (force && checker && !checker.strict) checker = { ...checker, check: undefined };
  const go = () => saveRaw(server, root, path, text, stamp, checker);
  // Keys, PAM, users: these work at once. SSH's own settings wait for the reload below.
  return logged(server, tr(`Изменён файл ${path}`, `Edited file ${path}`), () =>
    isAccessPath(path, server) && !checker?.sshd ? withAccess(server, go, { soft: !root }) : go(),
  );
}

/** Runs the reload; for sshd proves a new login works, else restores the backup. */
export function applyFile(server: Server, path: string, c: Checker, backup: string | null) {
  const work = async () => {
    const r = await runShell(
      server,
      `${locate(path)}\n{ ${c.reload}; } > /tmp/sm-rl.$$ 2>&1; rc=$?; tail -n 20 /tmp/sm-rl.$$; rm -f /tmp/sm-rl.$$; echo "__RC__ $rc"`,
      {
        root: true,
      },
    );
    const out = r.stdout.replace(/__RC__.*$/s, '').trim();
    if (!c.sshd) {
      // A reload that failed (service didn't come back, config rejected) is an error, not "Applied".
      if (!/__RC__ 0\b/.test(r.stdout))
        throw new Error(
          out ||
            tr('Не применилось — посмотрите журнал сервиса', 'Not applied — check the service log'),
        );
      return out;
    }
    try {
      await verifyLogin(getServer(server.id) ?? server);
      return '';
    } catch (e) {
      if (backup)
        await runShell(
          server,
          `${locate(path)}\ncat -- ${shq(backup)} > "$F"\n${RELOAD_SSHD}\necho __OK__`,
          {
            root: true,
          },
        ).catch(() => {});
      throw new Error(
        tr(
          `После применения приложение не смогло войти заново (${e instanceof Error ? e.message : String(e)}), поэтому старый файл возвращён.`,
          `After applying, the app couldn’t sign in again (${e instanceof Error ? e.message : String(e)}), so the old file was restored.`,
        ),
      );
    }
  };
  // The new file is already there: should the app die on the way, the server needs the old one.
  const undo = backup ? `${locate(path)}\ncat -- ${shq(backup)} > "$F"` : undefined;
  return logged(server, `${c.reloadLabel ?? tr('Применено', 'Applied')}: ${path}`, () =>
    c.sshd ? withAccess(server, work, { undo }) : work(),
  );
}
