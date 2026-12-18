/**
 * PostgreSQL, MySQL/MariaDB and Redis on the server and in Docker containers:
 * running or not, version, connections, size of each database, Redis memory.
 * Read-only queries; logs in as the local superuser the way the packages set
 * it up (postgres via su, MySQL root by socket or debian.cnf, Redis requirepass).
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { installScript, LISTEN_ADDRS, svc, type PkgSpec } from './os-packages';
import { ensurePlatform } from './platform';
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

const MONGO_JS = `var s=db.adminCommand({serverStatus:1});print('version|'+s.version);print('conn|'+s.connections.current);print('max|'+(s.connections.current+s.connections.available));db.adminCommand({listDatabases:1}).databases.forEach(function(d){print('size|'+d.name+'|'+d.sizeOnDisk)})`;

const REDIS_KEYS =
  "grep -aE '^(redis_version|valkey_version|connected_clients|used_memory|maxmemory|maxclients|db[0-9]+|role):|NOAUTH|WRONGPASS|ERR|refused' | tr -d '\\r'";

export const DB_COMMAND = [
  'export LC_ALL=C',
  `cat > /tmp/sm-pg.$$ <<'SMSQL'\n${PG_SQL}\nSMSQL`,
  `cat > /tmp/sm-my.$$ <<'SMSQL'\n${MY_SQL}\nSMSQL`,
  `cat > /tmp/sm-mg.$$ <<'SMSQL'\n${MONGO_JS}\nSMSQL`,
  'chmod 644 /tmp/sm-pg.$$ /tmp/sm-my.$$ /tmp/sm-mg.$$',
  // Service state with any init: systemd, else the process itself (OpenRC, sysv, runit).
  'svc_up() { if [ -d /run/systemd/system ]; then systemctl is-active --quiet "$1"; else pgrep -x "$2" >/dev/null 2>&1; fi; }',
  // The init script / unit name that exists here.
  'svc_name() { for u in "$@"; do if [ -d /run/systemd/system ]; then systemctl cat "$u" >/dev/null 2>&1 && { echo "$u"; return; }; elif [ -x "/etc/init.d/$u" ] || [ -d "/etc/sv/$u" ]; then echo "$u"; return; fi; done; echo "$1"; }',
  // PostgreSQL on the host
  'if command -v psql >/dev/null 2>&1 && id postgres >/dev/null 2>&1 && { command -v postgres >/dev/null 2>&1 || ls /usr/lib/postgresql/*/bin/postgres /usr/pgsql-*/bin/postgres /usr/libexec/postgresql*/postgres /usr/lib/postgresql*/bin/postgres 2>/dev/null | grep -q .; }; then',
  '  svc=$(svc_name postgresql); st=inactive; { svc_up "$svc" postgres || pgrep -x postgres >/dev/null 2>&1; } && st=active',
  '  echo "== DB postgres host $st $svc"',
  '  [ "$st" = active ] && timeout 15 su postgres -s /bin/sh -c "cd / && psql -AtX -q" < /tmp/sm-pg.$$ 2>&1 | head -n 80 | sed "s/^psql:/error|/"',
  'fi',
  // MySQL / MariaDB on the host
  'if command -v mysqld >/dev/null 2>&1 || command -v mariadbd >/dev/null 2>&1 || [ -x /usr/sbin/mysqld ] || [ -x /usr/sbin/mariadbd ]; then',
  '  svc=$(svc_name mariadb mysql mysqld); st=inactive',
  '  { svc_up "$svc" mariadbd || pgrep -x mysqld >/dev/null 2>&1 || pgrep -x mariadbd >/dev/null 2>&1; } && st=active',
  '  echo "== DB mysql host $st $svc"',
  '  if [ "$st" = active ]; then',
  '    M=$(command -v mariadb || command -v mysql)',
  '    if timeout 8 $M -NB -e "select 1" >/dev/null 2>&1; then timeout 15 $M -NB < /tmp/sm-my.$$ 2>&1',
  '    elif [ -r /etc/mysql/debian.cnf ] && timeout 8 $M --defaults-file=/etc/mysql/debian.cnf -NB -e "select 1" >/dev/null 2>&1; then timeout 15 $M --defaults-file=/etc/mysql/debian.cnf -NB < /tmp/sm-my.$$ 2>&1',
  `    else echo "error|${tr('нет доступа: root по сокету не пускает', 'access denied: root login via socket is refused')}"; fi | head -n 80`,
  '  fi',
  'fi',
  // Redis / Valkey on the host
  'if command -v redis-server >/dev/null 2>&1 || command -v valkey-server >/dev/null 2>&1; then',
  '  svc=$(svc_name redis-server redis valkey-server valkey); st=inactive',
  '  { svc_up "$svc" redis-server || pgrep -x redis-server >/dev/null 2>&1 || pgrep -x valkey-server >/dev/null 2>&1; } && st=active',
  '  echo "== DB redis host $st $svc"',
  '  if [ "$st" = active ]; then',
  '    C=$(command -v redis-cli || command -v valkey-cli)',
  "    pw=$(grep -hsE \"^[[:space:]]*requirepass[[:space:]]\" /etc/redis/redis.conf /etc/redis.conf /etc/valkey/valkey.conf 2>/dev/null | head -n 1 | awk '{print $2}' | tr -d '\"')",
  `    if [ -n "$pw" ]; then REDISCLI_AUTH="$pw" timeout 10 $C info 2>&1; else timeout 10 $C info 2>&1; fi | ${REDIS_KEYS}`,
  '  fi',
  'fi',
  // MongoDB on the host
  'if command -v mongod >/dev/null 2>&1; then',
  '  svc=$(svc_name mongod mongodb); st=inactive',
  '  { svc_up "$svc" mongod || pgrep -x mongod >/dev/null 2>&1; } && st=active',
  '  echo "== DB mongo host $st $svc"',
  '  if [ "$st" = active ]; then M=$(command -v mongosh || command -v mongo); [ -n "$M" ] && timeout 15 $M --quiet --eval "$(cat /tmp/sm-mg.$$)" 2>&1 | grep -E "^(version|conn|max|size)\\||rror|uthenticat" | head -n 80; fi',
  'fi',
  // Databases in Docker (stopped containers too)
  'if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then',
  "  docker ps -a --format '{{.Names}} {{.Image}} {{.State}}' 2>/dev/null | head -n 60 | while read -r name image state; do",
  '    case "$image" in *exporter*|*pgadmin*|*commander*|*adminer*|*phpmyadmin*|*insight*|*pgbouncer*|*backup*|*express*|*compass*) continue;; esac',
  '    st=inactive; [ "$state" = running ] && st=active',
  '    case "$image" in',
  '      *postgres*|*postgis*|*timescale*|*pgvector*) kind=postgres;;',
  '      *mysql*|*mariadb*|*percona*) kind=mysql;;',
  '      *redis*|*valkey*|*keydb*) kind=redis;;',
  '      *mongo*) kind=mongo;;',
  '      *) continue;;',
  '    esac',
  '    echo "== DB $kind docker $st $name"',
  '    [ "$st" = active ] || continue',
  '    case "$kind" in',
  '      postgres)',
  '        timeout 15 docker exec -i "$name" sh -c \'psql -AtX -q -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"\' < /tmp/sm-pg.$$ 2>&1 | head -n 80 | sed "s/^psql:/error|/";;',
  '      mysql)',
  '        timeout 15 docker exec -i "$name" sh -c \'B=$(command -v mariadb || command -v mysql); P="${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; if [ -n "$P" ]; then MYSQL_PWD="$P" $B -uroot -NB; else $B -uroot -NB; fi\' < /tmp/sm-my.$$ 2>&1 | head -n 80;;',
  '      redis)',
  // Password: REDIS_PASSWORD, or `--requirepass` in the server's command line.
  `        timeout 10 docker exec "$name" sh -c 'C=$(command -v redis-cli || command -v valkey-cli || command -v keydb-cli); P="$REDIS_PASSWORD"; [ -z "$P" ] && P=$(tr "\\0" " " < /proc/1/cmdline | sed -n "s/.*--requirepass \\([^ ]*\\).*/\\1/p"); if [ -n "$P" ]; then REDISCLI_AUTH="$P" $C info; else $C info; fi' 2>&1 | ${REDIS_KEYS};;`,
  '      mongo)',
  `        timeout 15 docker exec -i "$name" sh -c 'M=$(command -v mongosh || command -v mongo); if [ -n "$MONGO_INITDB_ROOT_USERNAME" ]; then $M --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "$(cat)"; else $M --quiet --eval "$(cat)"; fi' < /tmp/sm-mg.$$ 2>&1 | grep -E "^(version|conn|max|size)\\||rror|uthenticat" | head -n 80;;`,
  '    esac',
  '  done',
  'fi',
  'rm -f /tmp/sm-pg.$$ /tmp/sm-my.$$ /tmp/sm-mg.$$',
  'echo __DB_OK__',
].join('\n');

export type DbKind = 'postgres' | 'mysql' | 'redis' | 'mongo';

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

const SYSTEM_SCHEMAS = new Set([
  'information_schema',
  'performance_schema',
  'sys',
  'mysql',
  'admin',
  'config',
  'local',
]);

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
    else if (
      /^ERROR|denied|FATAL|could not connect|Can't connect|MongoServerError|Authentication failed|requires authentication/i.test(
        line,
      )
    )
      cur.error ??= line.replace(/^ERROR \d+ \([\w\d]+\)( at line \d+)?: /, '').slice(0, 200);
  }
  for (const d of out) d.sizes.sort((a, b) => b.bytes - a.bytes);
  return out;
}

export const DB_NAMES: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL / MariaDB',
  redis: 'Redis',
  mongo: 'MongoDB',
};

export function restartDb(server: Server, db: Db) {
  if (!/^[\w@.:-]+$/.test(db.name)) throw new Error(tr('Некорректное имя', 'Invalid name'));
  return logged(
    server,
    tr(`Перезапуск ${DB_NAMES[db.kind]} (${db.name})`, `Restart ${DB_NAMES[db.kind]} (${db.name})`),
    async () => {
      const p = (await ensurePlatform(server)) ?? undefined;
      const cmd =
        db.where === 'docker'
          ? `docker restart ${shq(db.name)} >/dev/null 2>&1 && echo __OK__`
          : `{ ${svc(p, 'restart', db.name)}; } 2>&1 && echo __OK__`;
      const r = await runShell(server, cmd, { root: true });
      if (!r.stdout.includes('__OK__'))
        throw new Error(
          (r.stdout + r.stderr).trim().split('\n').slice(-3).join('\n') ||
            tr('Не перезапущен', 'Not restarted'),
        );
    },
  );
}

// ---------- dumps ----------

export const DUMPS_DIR = '/var/backups/databases';

const RE_DBNAME = /^[A-Za-z0-9_.-]{1,63}$/;

const DUMP_EXT: Record<DbKind, string> = {
  postgres: 'dump',
  mysql: 'sql.gz',
  mongo: 'archive.gz',
  redis: 'rdb',
};

/** Redis password inside a container: REDIS_PASSWORD or `--requirepass` on its command line. */
const REDIS_PW_DOCKER = `P="$REDIS_PASSWORD"; [ -z "$P" ] && P=$(tr "\\0" " " < /proc/1/cmdline | sed -n "s/.*--requirepass \\([^ ]*\\).*/\\1/p")`;

/** Shell that writes the dump of `dbName` to "$F" (raw, before the checks around it). */
function dumpBody(db: Db, dbName: string): string {
  const n = shq(db.name);
  if (db.where === 'docker')
    switch (db.kind) {
      case 'postgres':
        return `docker exec ${n} sh -c 'pg_dump -U "\${POSTGRES_USER:-postgres}" -Fc ${dbName}' > "$F"`;
      case 'mysql':
        return `docker exec ${n} sh -c 'D=$(command -v mariadb-dump || command -v mysqldump); P="\${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; if [ -n "$P" ]; then MYSQL_PWD="$P" $D -uroot --single-transaction --routines --events ${dbName}; else $D -uroot --single-transaction --routines --events ${dbName}; fi' > "$F.sql" && gzip -f "$F.sql" && mv "$F.sql.gz" "$F"`;
      case 'mongo':
        return `docker exec ${n} sh -c 'if [ -n "$MONGO_INITDB_ROOT_USERNAME" ]; then mongodump -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip --db ${dbName}; else mongodump --archive --gzip --db ${dbName}; fi' > "$F"`;
      case 'redis':
        return `docker exec ${n} sh -c 'C=$(command -v redis-cli || command -v valkey-cli || command -v keydb-cli); ${REDIS_PW_DOCKER}; T=/tmp/sm-dump.rdb; if [ -n "$P" ]; then REDISCLI_AUTH="$P" $C --rdb $T >&2; else $C --rdb $T >&2; fi && cat $T; rc=$?; rm -f $T; exit $rc' > "$F"`;
    }
  switch (db.kind) {
    case 'postgres':
      return `su postgres -s /bin/sh -c "cd / && pg_dump -Fc ${dbName}" > "$F"`;
    case 'mysql':
      return [
        'M=$(command -v mariadb || command -v mysql); D=$(command -v mariadb-dump || command -v mysqldump)',
        'OPT=; $M -NB -e "select 1" >/dev/null 2>&1 || { [ -r /etc/mysql/debian.cnf ] && OPT=--defaults-file=/etc/mysql/debian.cnf; }',
        `$D $OPT --single-transaction --routines --events ${dbName} > "$F.sql" && gzip -f "$F.sql" && mv "$F.sql.gz" "$F"`,
      ].join('\n');
    case 'mongo':
      return `mongodump --archive --gzip --db ${dbName} > "$F"`;
    case 'redis':
      return [
        'C=$(command -v redis-cli || command -v valkey-cli)',
        "pw=$(grep -hsE \"^[[:space:]]*requirepass[[:space:]]\" /etc/redis/redis.conf /etc/redis.conf /etc/valkey/valkey.conf 2>/dev/null | head -n 1 | awk '{print $2}' | tr -d '\"')",
        'if [ -n "$pw" ]; then REDISCLI_AUTH="$pw" $C --rdb "$F"; else $C --rdb "$F"; fi',
      ].join('\n');
  }
}

/**
 * Dumps one database to /var/backups/databases (pg_dump -Fc, mysqldump | gzip,
 * mongodump --archive --gzip, Redis RDB snapshot — the whole instance).
 */
export function dumpDatabase(server: Server, db: Db, dbName: string) {
  const name = db.kind === 'redis' ? 'all' : dbName;
  if (!RE_DBNAME.test(name))
    throw new Error(
      tr(
        'Имя базы с необычными символами — сделайте дамп вручную',
        'The database name has unusual characters — dump it by hand',
      ),
    );
  if (!/^[\w@.:-]+$/.test(db.name)) throw new Error(tr('Некорректное имя', 'Invalid name'));
  const tag = `${db.where}-${db.name.replace(/[^\w.-]/g, '_')}-${name}`;
  const script = [
    `mkdir -p ${DUMPS_DIR} && chmod 700 ${DUMPS_DIR}`,
    `F="${DUMPS_DIR}/${tag}-$(date +%Y%m%d-%H%M%S).${DUMP_EXT[db.kind]}"`,
    'umask 077',
    `( ${dumpBody(db, name)} ) 2>/tmp/sm-dump.err.$$; RC=$?`,
    'if [ $RC -ne 0 ] || [ ! -s "$F" ]; then tail -n 5 /tmp/sm-dump.err.$$; rm -f "$F" "$F.sql" /tmp/sm-dump.err.$$; exit 1; fi',
    'rm -f /tmp/sm-dump.err.$$',
    'echo "__FILE__$F"',
  ].join('\n');
  return logged(
    server,
    tr(`Дамп ${DB_NAMES[db.kind]} ${name}`, `Dump ${DB_NAMES[db.kind]} ${name}`),
    async () => {
      const r = await runShell(server, script, { root: true });
      const file = r.stdout.match(/__FILE__(\S+)/)?.[1];
      if (!file)
        throw new Error(
          (r.stdout + r.stderr).trim().split('\n').slice(-5).join('\n') ||
            tr('Дамп не получился', 'The dump failed'),
        );
      return file;
    },
    `${db.where}:${db.name}`,
  );
}

export type DumpFile = { file: string; path: string; kb: number; at: number };

export const DUMPS_COMMAND = `D=${DUMPS_DIR}; [ -d "$D" ] && for f in "$D"/*; do [ -f "$f" ] && printf '%s\\t%s\\t%s\\n' "$(basename "$f")" "$(du -k "$f" | cut -f1)" "$(date -r "$f" +%s 2>/dev/null || stat -c %Y "$f")"; done; echo __DUMPS_OK__`;

export function parseDumps(stdout: string): DumpFile[] {
  if (!stdout.includes('__DUMPS_OK__')) return [];
  return stdout
    .split('\n')
    .map((l) => l.replace(/\r$/, '').split('\t'))
    .filter((f) => f.length === 3 && f[0])
    .map((f) => ({
      file: f[0],
      path: `${DUMPS_DIR}/${f[0]}`,
      kb: Number(f[1]) || 0,
      at: (Number(f[2]) || 0) * 1000,
    }))
    .sort((a, b) => b.at - a.at);
}

export function deleteDump(server: Server, file: string) {
  if (!/^[\w@.:-]+$/.test(file)) throw new Error(tr('Некорректный файл', 'Invalid file'));
  return logged(server, tr(`Удалён дамп ${file}`, `Deleted dump ${file}`), () =>
    runShell(server, `rm -f ${DUMPS_DIR}/${file}`, { root: true }),
  );
}

// ---------- configs ----------

/** Config files that exist: "kind\tpath". */
export const DB_CONFIGS_COMMAND = String.raw`for f in /etc/postgresql/*/main/postgresql.conf /etc/postgresql/*/main/pg_hba.conf /var/lib/pgsql/data/postgresql.conf /var/lib/pgsql/data/pg_hba.conf /var/lib/pgsql/*/data/postgresql.conf /var/lib/pgsql/*/data/pg_hba.conf /var/lib/postgres/data/postgresql.conf /var/lib/postgres/data/pg_hba.conf /var/lib/postgresql/*/data/postgresql.conf /var/lib/postgresql/*/data/pg_hba.conf /var/db/postgres/data*/postgresql.conf /var/db/postgres/data*/pg_hba.conf; do [ -f "$f" ] && printf 'postgres\t%s\n' "$f"; done
for f in /etc/mysql/my.cnf /etc/mysql/mariadb.conf.d/50-server.cnf /etc/mysql/mysql.conf.d/mysqld.cnf /etc/my.cnf /etc/my.cnf.d/mariadb-server.cnf /etc/my.cnf.d/server.cnf /etc/my.cnf.d/mysql-server.cnf /usr/local/etc/mysql/my.cnf; do [ -f "$f" ] && printf 'mysql\t%s\n' "$f"; done
for f in /etc/redis/redis.conf /etc/redis.conf /etc/valkey/valkey.conf /usr/local/etc/redis.conf; do [ -f "$f" ] && printf 'redis\t%s\n' "$f"; done
for f in /etc/mongod.conf /usr/local/etc/mongodb.conf; do [ -f "$f" ] && printf 'mongo\t%s\n' "$f"; done
echo __DBCONF_OK__`;

export function parseDbConfigs(stdout: string): Record<DbKind, string[]> {
  if (!stdout.includes('__DBCONF_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const out: Record<DbKind, string[]> = { postgres: [], mysql: [], redis: [], mongo: [] };
  for (const line of stdout.split('\n')) {
    const [k, f] = line.trim().split('\t');
    if (f && k in out && !out[k as DbKind].includes(f)) out[k as DbKind].push(f);
  }
  return out;
}

// ---------- install / remove ----------

export type InstallableDb = 'postgres' | 'mysql' | 'redis';

const DB_PKGS: Record<InstallableDb, PkgSpec> = {
  postgres: {
    apt: 'postgresql',
    dnf: 'postgresql-server',
    yum: 'postgresql-server',
    apk: 'postgresql',
    pacman: 'postgresql',
    zypper: 'postgresql-server',
    pkg: ['postgresql17-server', 'postgresql16-server', 'postgresql15-server'],
  },
  mysql: {
    apt: 'mariadb-server',
    dnf: 'mariadb-server',
    yum: 'mariadb-server',
    apk: 'mariadb mariadb-client',
    pacman: 'mariadb',
    zypper: 'mariadb',
    pkg: ['mariadb114-server', 'mariadb1011-server', 'mariadb106-server'],
  },
  redis: {
    apt: 'redis-server',
    dnf: ['valkey', 'redis'],
    yum: 'redis',
    apk: ['redis', 'valkey'],
    pacman: ['valkey', 'redis'],
    zypper: ['redis', 'valkey'],
    pkg: ['redis', 'valkey'],
  },
};

/** First-run setup some systems need, then enable+start whichever unit exists. */
const DB_INIT: Record<InstallableDb, string> = {
  postgres: `if command -v postgresql-setup >/dev/null 2>&1; then postgresql-setup --initdb >/dev/null 2>&1 || postgresql-setup initdb >/dev/null 2>&1; fi
if [ -d /var/lib/postgres ] && [ ! -f /var/lib/postgres/data/PG_VERSION ] && command -v initdb >/dev/null 2>&1; then su postgres -s /bin/sh -c "initdb -D /var/lib/postgres/data" >/dev/null 2>&1; fi
[ "$(uname -s)" = FreeBSD ] && { sysrc postgresql_enable=YES >/dev/null; service postgresql oneinitdb >/dev/null 2>&1; }
NAMES="postgresql"`,
  mysql: `if [ ! -d /var/lib/mysql/mysql ] && command -v mariadb-install-db >/dev/null 2>&1; then mariadb-install-db --user=mysql --datadir=/var/lib/mysql >/dev/null 2>&1; fi
[ "$(uname -s)" = FreeBSD ] && sysrc mysql_enable=YES >/dev/null
NAMES="mariadb mysql mysqld mysql-server"`,
  redis: `[ "$(uname -s)" = FreeBSD ] && sysrc redis_enable=YES >/dev/null
NAMES="redis-server redis valkey"`,
};

const START_ANY = `for u in $NAMES; do
  if [ -d /run/systemd/system ]; then systemctl cat "$u" >/dev/null 2>&1 && { systemctl enable --now "$u" >/dev/null 2>&1; break; }
  elif command -v rc-service >/dev/null 2>&1; then [ -x "/etc/init.d/$u" ] && { rc-update add "$u" default >/dev/null 2>&1; rc-service "$u" start >/dev/null 2>&1; break; }
  elif [ -x "/usr/local/etc/rc.d/$u" ]; then service "$u" start >/dev/null 2>&1; break
  elif [ -x "/etc/init.d/$u" ]; then "/etc/init.d/$u" start >/dev/null 2>&1; break; fi
done`;

export const INSTALL_DB_TEXT: Record<InstallableDb, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MariaDB',
  redis: 'Redis',
};

/** Installs the database from the system packages, initialises it, enables and starts it. */
export function installDb(server: Server, kind: InstallableDb) {
  return logged(
    server,
    tr(`Установлен ${INSTALL_DB_TEXT[kind]}`, `Installed ${INSTALL_DB_TEXT[kind]}`),
    async () => {
      const p = (await ensurePlatform(server)) ?? undefined;
      const bin =
        kind === 'postgres'
          ? 'command -v psql'
          : kind === 'mysql'
            ? '{ command -v mariadb || command -v mysql; }'
            : '{ command -v redis-cli || command -v valkey-cli; }';
      const r = await runShell(
        server,
        `{ ${installScript(p, DB_PKGS[kind], { what: INSTALL_DB_TEXT[kind], epel: kind === 'redis' })}; } 2>&1 | tail -n 6
${DB_INIT[kind]}
${START_ANY}
${bin} >/dev/null 2>&1 && echo __OK__`,
        { root: true },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(
          r.stdout.trim().split('\n').slice(-6).join('\n') ||
            tr(
              `${INSTALL_DB_TEXT[kind]} не установился`,
              `${INSTALL_DB_TEXT[kind]} wasn’t installed`,
            ),
        );
    },
  );
}

/** Installed packages of a database (no *-common: client libraries of other apps depend on them). */
const DB_PKG_RE: Record<DbKind, string> = {
  postgres:
    '^postgresql([0-9]+)?(-server|-contrib|-client|-[0-9]+)?$|^postgresql[0-9]+-(server|client|contrib)$',
  mysql:
    '^(mariadb|mysql)([0-9]+)?(-server|-client)(-core)?(-[0-9.]+)?$|^mariadb$|^mysql-community-server$',
  redis: '^(redis|redis-server|redis-tools|valkey|valkey-server|valkey-tools|valkey-compat-redis)$',
  mongo:
    '^mongodb-(org|org-server|org-shell|org-mongos|org-tools|org-database|mongosh|database-tools)$|^mongodb-org$',
};

const DB_DATA: Record<DbKind, string> = {
  postgres: '/var/lib/postgresql /var/lib/pgsql /var/lib/postgres /etc/postgresql /var/db/postgres',
  mysql: '/var/lib/mysql /etc/mysql /etc/my.cnf.d /var/db/mysql /var/log/mysql',
  redis: '/var/lib/redis /etc/redis /var/lib/valkey /etc/valkey /var/db/redis',
  mongo: '/var/lib/mongodb /var/lib/mongo /var/log/mongodb',
};

/**
 * Removes a host database: stops it, removes its packages; with data also the
 * data directory and configs (everything in it is lost).
 */
export function uninstallDb(server: Server, db: Db, withData: boolean) {
  if (db.where !== 'host' || !/^[\w@.:-]+$/.test(db.name)) throw new Error('bad db');
  return logged(
    server,
    tr(`${DB_NAMES[db.kind]} удалён`, `${DB_NAMES[db.kind]} removed`),
    async () => {
      const p = (await ensurePlatform(server)) ?? undefined;
      const cmd = `{ ${svc(p, 'stop', db.name)}; } >/dev/null 2>&1; { ${svc(p, 'disable', db.name)}; } >/dev/null 2>&1
RE='${DB_PKG_RE[db.kind]}'
if command -v dpkg-query >/dev/null 2>&1; then L=$(dpkg-query -W -f '\${db:Status-Abbrev} \${Package}\\n' 2>/dev/null | awk '$1 ~ /^ii/ {print $2}' | grep -E "$RE"); [ -n "$L" ] && DEBIAN_FRONTEND=noninteractive apt-get ${withData ? 'purge' : 'remove'} -y -qq $L >/dev/null 2>&1
elif command -v rpm >/dev/null 2>&1; then L=$(rpm -qa --qf '%{NAME}\\n' | grep -E "$RE"); [ -n "$L" ] && { if command -v dnf >/dev/null 2>&1; then dnf remove -y -q $L; elif command -v yum >/dev/null 2>&1; then yum remove -y -q $L; else zypper -n rm $L; fi; } >/dev/null 2>&1
elif command -v apk >/dev/null 2>&1; then L=$(apk info 2>/dev/null | grep -E "$RE"); [ -n "$L" ] && apk del -q $L
elif command -v pacman >/dev/null 2>&1; then L=$(pacman -Qq | grep -E "$RE"); [ -n "$L" ] && pacman -R --noconfirm $L >/dev/null
elif command -v pkg >/dev/null 2>&1; then L=$(pkg query '%n' | grep -E "$RE"); [ -n "$L" ] && pkg delete -y $L >/dev/null; fi
${withData ? `rm -rf ${DB_DATA[db.kind]}` : ''}
echo "pkgs=$L"
echo __RM_OK__`;
      const r = await runShell(server, cmd, { root: true });
      if (!r.stdout.includes('__RM_OK__'))
        throw new Error(
          r.stdout.trim().split('\n').slice(-3).join('\n') ||
            tr('Не удалось удалить', 'Could not remove'),
        );
      if (/^pkgs=\s*$/m.test(r.stdout))
        throw new Error(
          tr(
            'Пакеты базы не нашлись — возможно, она поставлена не из репозитория системы.',
            'No packages of this database found — maybe it wasn’t installed from the system repositories.',
          ),
        );
    },
  );
}

// ---------- web panel ----------

export const SM_ADMINER = 'sm-adminer';
/** Our Adminer listens on loopback only: reached through the SSH tunnel. */
export const ADMINER_PORT = 8089;

/** Database web panels running in Docker: "name\timage\tport" (the host port, if published). */
export const DB_PANELS_COMMAND = String.raw`command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}	{{.Image}}	{{.Ports}}' 2>/dev/null | grep -iE 'adminer|pgadmin|phpmyadmin|redisinsight|redis-commander|mongo-express|cloudbeaver' | head -n 10
echo __PANELS_OK__`;

export type DbPanel = { name: string; image: string; port: number | null };

export function parseDbPanels(stdout: string): DbPanel[] {
  stdout = stdout.replace(/\r/g, '');
  if (!stdout.includes('__PANELS_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  return stdout
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((x) => x.length >= 2 && x[0])
    .map(([name, image, ports = '']) => ({
      name,
      image,
      port: name === SM_ADMINER ? ADMINER_PORT : Number(ports.match(/:(\d+)->/)?.[1]) || null,
    }));
}

export function panelTitle(p: DbPanel) {
  const i = p.image.toLowerCase();
  if (i.includes('adminer')) return 'Adminer';
  if (i.includes('pgadmin')) return 'pgAdmin';
  if (i.includes('phpmyadmin')) return 'phpMyAdmin';
  if (i.includes('redisinsight')) return 'RedisInsight';
  if (i.includes('redis-commander')) return 'Redis Commander';
  if (i.includes('mongo-express')) return 'mongo-express';
  if (i.includes('cloudbeaver')) return 'CloudBeaver';
  return p.name;
}

/**
 * Adminer in Docker: host network (sees databases on 127.0.0.1), listening on
 * 127.0.0.1 only — nothing opens to the internet.
 */
export function installAdminer(server: Server) {
  return logged(server, tr('Запущен Adminer', 'Started Adminer'), async () => {
    const r = await runShell(
      server,
      `command -v docker >/dev/null 2>&1 || { echo "${tr('Нужен Docker — установите его в разделе «Docker»', 'Docker is needed — install it in the Docker section')}"; exit 1; }
docker rm -f ${SM_ADMINER} >/dev/null 2>&1
docker run -d --name ${SM_ADMINER} --restart unless-stopped --network host adminer php -S 127.0.0.1:${ADMINER_PORT} -t /var/www/html >/dev/null 2>/tmp/sm-ad.$$ || { tail -n 3 /tmp/sm-ad.$$; rm -f /tmp/sm-ad.$$; exit 1; }
rm -f /tmp/sm-ad.$$; sleep 2
docker ps --format '{{.Names}}' | grep -qx ${SM_ADMINER} && echo __OK__ || docker logs --tail 5 ${SM_ADMINER} 2>&1`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(r.stdout.trim() || tr('Adminer не запустился', 'Adminer didn’t start'));
  });
}

export function removeAdminer(server: Server) {
  return logged(server, tr('Удалён Adminer', 'Removed Adminer'), async () => {
    await runShell(server, `docker rm -f ${SM_ADMINER} >/dev/null 2>&1; true`, { root: true });
  });
}

// ---------- before installing: what's already there ----------

/** Standard port of each database. */
export const DB_PORTS: Record<DbKind, number> = {
  postgres: 5432,
  mysql: 3306,
  redis: 6379,
  mongo: 27017,
};

/** Which standard DB ports are taken (and by what), whether Docker works, and DB packages already installed. */
export const DB_PRECHECK_COMMAND = `${LISTEN_ADDRS} 2>/dev/null | grep -oE '[:.](5432|3306|6379|27017)$' | tr -d ':.' | sort -u | sed 's/^/port=/'
for P in 5432 3306 6379 27017; do
  c=$(docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | grep -E ":$P->" | head -n 1 | cut -d' ' -f1)
  [ -n "$c" ] && echo "byctr=$P $c"
done
command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && echo docker=1
command -v psql >/dev/null 2>&1 && echo pkg=postgres
{ command -v mariadb || command -v mysql; } >/dev/null 2>&1 && echo pkg=mysql
{ command -v redis-server || command -v valkey-server; } >/dev/null 2>&1 && echo pkg=redis
command -v mongod >/dev/null 2>&1 && echo pkg=mongo
echo __PRE_OK__`;

export type DbPrecheck = {
  /** Standard ports that are listened on. */
  busy: Set<number>;
  /** Port → container that publishes it. */
  byContainer: Record<number, string>;
  docker: boolean;
  /** Client / server binaries present on the host (also when the service is broken). */
  pkgs: Set<DbKind>;
};

export function parseDbPrecheck(stdout: string): DbPrecheck {
  if (!stdout.includes('__PRE_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const byContainer: Record<number, string> = {};
  for (const m of stdout.matchAll(/^byctr=(\d+) (\S+)/gm)) byContainer[Number(m[1])] = m[2];
  return {
    busy: new Set([...stdout.matchAll(/^port=(\d+)/gm)].map((m) => Number(m[1]))),
    byContainer,
    docker: /^docker=1/m.test(stdout),
    pkgs: new Set([...stdout.matchAll(/^pkg=(\w+)/gm)].map((m) => m[1] as DbKind)),
  };
}
