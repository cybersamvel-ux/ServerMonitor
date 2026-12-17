/**
 * PostgreSQL, MySQL/MariaDB and Redis on the server and in Docker containers:
 * running or not, version, connections, size of each database, Redis memory.
 * Read-only queries; logs in as the local superuser the way the packages set
 * it up (postgres via su, MySQL root by socket or debian.cnf, Redis requirepass).
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import type { Server } from './servers';
import { tr } from './i18n';

const PG_SQL = `select 'version|'||current_setting('server_version');
select 'conn|'||count(*) from pg_stat_activity where backend_type='client backend';
select 'max|'||current_setting('max_connections');
select 'size|'||datname||'|'||pg_database_size(datname) from pg_database where not datistemplate order by 1;`;

const MY_SQL = `SELECT 'version', VERSION();
SHOW GLOBAL STATUS LIKE 'Threads_connected';
SHOW VARIABLES LIKE 'max_connections';
SELECT 'size', table_schema, IFNULL(SUM(data_length+index_length),0) FROM information_schema.tables GROUP BY table_schema;`;

const REDIS_KEYS =
  "grep -aE '^(redis_version|valkey_version|connected_clients|used_memory|maxmemory|maxclients|db[0-9]+|role):|NOAUTH|WRONGPASS|ERR|refused' | tr -d '\\r'";

export const DB_COMMAND = [
  'export LC_ALL=C',
  `cat > /tmp/sm-pg.$$ <<'SMSQL'\n${PG_SQL}\nSMSQL`,
  `cat > /tmp/sm-my.$$ <<'SMSQL'\n${MY_SQL}\nSMSQL`,
  'chmod 644 /tmp/sm-pg.$$ /tmp/sm-my.$$',
  // PostgreSQL on the host
  'if command -v psql >/dev/null 2>&1 && id postgres >/dev/null 2>&1 && { command -v postgres >/dev/null 2>&1 || ls /usr/lib/postgresql/*/bin/postgres /usr/pgsql-*/bin/postgres >/dev/null 2>&1; }; then',
  '  st=$(systemctl is-active postgresql 2>/dev/null); pgrep -x postgres >/dev/null 2>&1 && st=active',
  '  echo "== DB postgres host ${st:-unknown} postgresql"',
  '  [ "$st" = active ] && timeout 15 su postgres -s /bin/sh -c "cd / && psql -AtX -q" < /tmp/sm-pg.$$ 2>&1 | head -n 80 | sed "s/^psql:/error|/"',
  'fi',
  // MySQL / MariaDB on the host
  'if command -v mysqld >/dev/null 2>&1 || command -v mariadbd >/dev/null 2>&1 || [ -x /usr/sbin/mysqld ] || [ -x /usr/sbin/mariadbd ]; then',
  '  svc=mysql; for u in mariadb mysql mysqld; do [ "$(systemctl is-active $u 2>/dev/null)" = active ] && { svc=$u; break; }; done',
  '  st=$(systemctl is-active $svc 2>/dev/null)',
  '  echo "== DB mysql host ${st:-unknown} $svc"',
  '  if [ "$st" = active ]; then',
  '    M=$(command -v mariadb || command -v mysql)',
  '    if timeout 8 $M -NB -e "select 1" >/dev/null 2>&1; then timeout 15 $M -NB < /tmp/sm-my.$$ 2>&1',
  '    elif [ -r /etc/mysql/debian.cnf ] && timeout 8 $M --defaults-file=/etc/mysql/debian.cnf -NB -e "select 1" >/dev/null 2>&1; then timeout 15 $M --defaults-file=/etc/mysql/debian.cnf -NB < /tmp/sm-my.$$ 2>&1',
  `    else echo "error|${tr('нет доступа: root по сокету не пускает', 'access denied: root login via socket is refused')}"; fi | head -n 80`,
  '  fi',
  'fi',
  // Redis / Valkey on the host
  'if command -v redis-server >/dev/null 2>&1 || command -v valkey-server >/dev/null 2>&1; then',
  '  svc=redis-server; for u in redis-server redis valkey-server valkey; do [ "$(systemctl is-active $u 2>/dev/null)" = active ] && { svc=$u; break; }; done',
  '  st=$(systemctl is-active $svc 2>/dev/null)',
  '  echo "== DB redis host ${st:-unknown} $svc"',
  '  if [ "$st" = active ]; then',
  '    C=$(command -v redis-cli || command -v valkey-cli)',
  "    pw=$(grep -hsE \"^[[:space:]]*requirepass[[:space:]]\" /etc/redis/redis.conf /etc/redis.conf /etc/valkey/valkey.conf 2>/dev/null | head -n 1 | awk '{print $2}' | tr -d '\"')",
  `    if [ -n "$pw" ]; then REDISCLI_AUTH="$pw" timeout 10 $C info 2>&1; else timeout 10 $C info 2>&1; fi | ${REDIS_KEYS}`,
  '  fi',
  'fi',
  // Databases in Docker
  'if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then',
  "  docker ps --format '{{.Names}} {{.Image}}' 2>/dev/null | head -n 40 | while read -r name image; do",
  '    case "$image" in *exporter*|*pgadmin*|*commander*|*adminer*|*phpmyadmin*|*insight*|*pgbouncer*|*backup*) continue;; esac',
  '    case "$image" in',
  '      *postgres*|*postgis*|*timescale*|*pgvector*)',
  '        echo "== DB postgres docker active $name"',
  '        timeout 15 docker exec -i "$name" sh -c \'psql -AtX -q -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"\' < /tmp/sm-pg.$$ 2>&1 | head -n 80 | sed "s/^psql:/error|/";;',
  '      *mysql*|*mariadb*|*percona*)',
  '        echo "== DB mysql docker active $name"',
  '        timeout 15 docker exec -i "$name" sh -c \'B=$(command -v mariadb || command -v mysql); P="${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; if [ -n "$P" ]; then MYSQL_PWD="$P" $B -uroot -NB; else $B -uroot -NB; fi\' < /tmp/sm-my.$$ 2>&1 | head -n 80;;',
  '      *redis*|*valkey*|*keydb*)',
  '        echo "== DB redis docker active $name"',
  `        timeout 10 docker exec "$name" sh -c 'C=$(command -v redis-cli || command -v valkey-cli || command -v keydb-cli); if [ -n "$REDIS_PASSWORD" ]; then REDISCLI_AUTH="$REDIS_PASSWORD" $C info; else $C info; fi' 2>&1 | ${REDIS_KEYS};;`,
  '    esac',
  '  done',
  'fi',
  'rm -f /tmp/sm-pg.$$ /tmp/sm-my.$$',
  'echo __DB_OK__',
].join('\n');

export type DbKind = 'postgres' | 'mysql' | 'redis';

export type Db = {
  kind: DbKind;
  where: 'host' | 'docker';
  /** systemd unit or container name. */
  name: string;
  active: boolean;
  version?: string;
  conns?: number;
  maxConns?: number;
  /** Redis: bytes used and the limit (0 = none). */
  memory?: number;
  maxMemory?: number;
  keys?: number;
  role?: string;
  sizes: { name: string; bytes: number }[];
  error?: string;
};

const SYSTEM_SCHEMAS = new Set(['information_schema', 'performance_schema', 'sys', 'mysql']);

export function parseDatabases(stdout: string): Db[] {
  if (!stdout.includes('__DB_OK__'))
    throw new Error(
      tr('Сервер не вернул данные о базах', 'The server didn’t return database info'),
    );
  const out: Db[] = [];
  let cur: Db | null = null;
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const h = line.match(/^== DB (\w+) (\w+) (\S+) (.+)$/);
    if (h) {
      cur = {
        kind: h[1] as DbKind,
        where: h[2] as Db['where'],
        active: h[3] === 'active',
        name: h[4].trim(),
        sizes: [],
      };
      out.push(cur);
      continue;
    }
    if (!cur || !line.trim() || line === '__DB_OK__') continue;
    if (cur.kind === 'redis') {
      const [k, v = ''] = line.split(/:(.*)/s);
      if (/NOAUTH|WRONGPASS/.test(line))
        cur.error = tr(
          'нужен пароль — его нет в redis.conf или REDIS_PASSWORD',
          'password required — not found in redis.conf or REDIS_PASSWORD',
        );
      else if (/refused/i.test(line))
        cur.error = tr('не принимает подключения', 'refuses connections');
      else if (k === 'redis_version' || k === 'valkey_version') cur.version = v;
      else if (k === 'connected_clients') cur.conns = Number(v);
      else if (k === 'maxclients') cur.maxConns = Number(v);
      else if (k === 'used_memory') cur.memory = Number(v);
      else if (k === 'maxmemory') cur.maxMemory = Number(v);
      else if (k === 'role') cur.role = v;
      else if (/^db\d+$/.test(k))
        cur.keys = (cur.keys ?? 0) + Number(v.match(/keys=(\d+)/)?.[1] ?? 0);
      continue;
    }
    const f = line.split(/\t|\|/);
    const k = f[0].trim();
    if (k === 'version') {
      const v = f[1]?.trim() ?? '';
      const num = v.match(/^[\d.]+/)?.[0] ?? v;
      cur.version = /mariadb/i.test(v) ? `MariaDB ${num}` : num;
    } else if (k === 'conn' || k === 'Threads_connected') cur.conns = Number(f[1]);
    else if (k === 'max' || k === 'max_connections') cur.maxConns = Number(f[1]);
    else if (k === 'size' && f[1] && !SYSTEM_SCHEMAS.has(f[1]))
      cur.sizes.push({ name: f[1], bytes: Number(f[2]) || 0 });
    else if (k === 'error') cur.error = f.slice(1).join(' ').trim();
    else if (/^ERROR|denied|FATAL|could not connect|Can't connect/i.test(line))
      cur.error ??= line.replace(/^ERROR \d+ \([\w\d]+\)( at line \d+)?: /, '').slice(0, 200);
  }
  for (const d of out) d.sizes.sort((a, b) => b.bytes - a.bytes);
  return out;
}

export const DB_NAMES: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL / MariaDB',
  redis: 'Redis',
};

export function restartDb(server: Server, db: Db) {
  if (!/^[\w@.:-]+$/.test(db.name)) throw new Error(tr('Некорректное имя', 'Invalid name'));
  const cmd =
    db.where === 'docker'
      ? `docker restart ${shq(db.name)} >/dev/null 2>&1 && echo __OK__`
      : `systemctl restart ${shq(db.name)} 2>&1 && echo __OK__`;
  return logged(
    server,
    tr(`Перезапуск ${DB_NAMES[db.kind]} (${db.name})`, `Restart ${DB_NAMES[db.kind]} (${db.name})`),
    async () => {
      const r = await runShell(server, cmd, { root: true });
      if (!r.stdout.includes('__OK__'))
        throw new Error(
          (r.stdout + r.stderr).trim().split('\n').slice(-3).join('\n') ||
            tr('Не перезапущен', 'Not restarted'),
        );
    },
  );
}
