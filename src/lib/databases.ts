/**
 * PostgreSQL, MySQL/MariaDB and Redis on the server and in Docker containers:
 * running or not, version, connections, size of each database, Redis memory.
 * Read-only queries; logs in as the local superuser the way the packages set
 * it up (postgres via su, MySQL root by socket or debian.cnf, Redis requirepass).
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { runJob, type JobProgress } from './jobs';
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
SELECT 'size', s.schema_name, IFNULL(SUM(t.data_length+t.index_length),0) FROM information_schema.schemata s LEFT JOIN information_schema.tables t ON t.table_schema=s.schema_name GROUP BY s.schema_name;`;

const MONGO_JS = `var s=db.adminCommand({serverStatus:1});print('version|'+s.version);print('conn|'+s.connections.current);print('max|'+(s.connections.current+s.connections.available));db.adminCommand({listDatabases:1}).databases.forEach(function(d){print('size|'+d.name+'|'+d.sizeOnDisk)})`;

const REDIS_KEYS =
  "grep -aE '^(redis_version|valkey_version|connected_clients|used_memory|maxmemory|maxclients|db[0-9]+|role):|NOAUTH|WRONGPASS|ERR|refused' | tr -d '\\r'";

// ---------- getting in ----------

/**
 * Sets up the login inside a container from what the official and Bitnami images are given:
 * PostgreSQL: U; MySQL: B (client), D (dump), A (login options); MongoDB: M and "$@".
 */
const DOCKER_LOGIN = {
  postgres: `U="\${POSTGRES_USER:-\${POSTGRESQL_USERNAME:-postgres}}"; export PGPASSWORD="\${POSTGRES_PASSWORD:-$POSTGRESQL_PASSWORD}" PGCONNECT_TIMEOUT=10; `,
  mysql:
    'B=$(command -v mariadb || command -v mysql); D=$(command -v mariadb-dump || command -v mysqldump); A=-uroot; ' +
    'P="${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"; S="${MYSQL_ROOT_PASSWORD_FILE:-$MARIADB_ROOT_PASSWORD_FILE}"; [ -z "$P" ] && [ -r "$S" ] && P=$(cat "$S"); [ -n "$P" ] && export MYSQL_PWD="$P"; ' +
    // root has a random password or isn't let in: the application's own user.
    'N="${MYSQL_USER:-$MARIADB_USER}"; [ -n "$N" ] && ! $B $A -e "select 1" </dev/null >/dev/null 2>&1 && { A="-u$N"; export MYSQL_PWD="${MYSQL_PASSWORD:-$MARIADB_PASSWORD}"; }; ',
  mongo:
    'M=$(command -v mongosh || command -v mongo); U="$MONGO_INITDB_ROOT_USERNAME"; P="$MONGO_INITDB_ROOT_PASSWORD"; ' +
    '[ -z "$U" ] && [ -r "$MONGO_INITDB_ROOT_USERNAME_FILE" ] && U=$(cat "$MONGO_INITDB_ROOT_USERNAME_FILE"); [ -z "$P" ] && [ -r "$MONGO_INITDB_ROOT_PASSWORD_FILE" ] && P=$(cat "$MONGO_INITDB_ROOT_PASSWORD_FILE"); ' +
    'set --; [ -n "$U" ] && set -- -u "$U" -p "$P" --authenticationDatabase admin; ',
  redis:
    'C=$(command -v redis-cli || command -v valkey-cli || command -v keydb-cli); P="${REDIS_PASSWORD:-${REDISCLI_AUTH:-$SM_PW}}"; ' +
    '[ -z "$P" ] && P=$(cat /usr/local/etc/redis/redis.conf /etc/redis/redis.conf /etc/redis.conf /data/redis.conf 2>/dev/null | sed -n "s/^[[:space:]]*requirepass[[:space:]]*//p" | tail -n 1 | tr -d "\\042\\015"); [ -n "$P" ] && export REDISCLI_AUTH="$P"; ',
};

const HOST_LOGIN = {
  mysql:
    'B=$(command -v mariadb || command -v mysql); D=$(command -v mariadb-dump || command -v mysqldump); A=; ' +
    '$B -e "select 1" </dev/null >/dev/null 2>&1 || { [ -r /etc/mysql/debian.cnf ] && A=--defaults-file=/etc/mysql/debian.cnf; }; ',
  mongo: 'M=$(command -v mongosh || command -v mongo); set --; ',
  redis:
    'C=$(command -v redis-cli || command -v valkey-cli); P=$(cat /etc/redis/redis.conf /etc/redis.conf /etc/valkey/valkey.conf 2>/dev/null | sed -n "s/^[[:space:]]*requirepass[[:space:]]*//p" | head -n 1 | tr -d "\\042\\015"); [ -n "$P" ] && export REDISCLI_AUTH="$P"; ',
};

/** `--requirepass` of a container: Redis hides it from its own process line. */
const requirepass = (name: string) =>
  `"$(docker inspect -f '{{range .Args}}{{.}} {{end}}' ${name} 2>/dev/null | tr '\\n' ' ' | sed -n 's/.*--requirepass  *\\([^ ]*\\).*/\\1/p')"`;

/** Runs `inner` in the container (`name`: a shell word), logged in. Its stdin goes through. */
const inDocker = (kind: DbKind, name: string, inner: string) =>
  `docker exec -i ${kind === 'redis' ? `-e SM_PW=${requirepass(name)} ` : ''}${name} sh -c ${shq(DOCKER_LOGIN[kind] + inner)}`;

/** Runs `inner` where the database is, logged in as its administrator. */
export function inDb(db: Pick<Db, 'kind' | 'where' | 'name'>, inner: string) {
  if (db.where === 'docker') return inDocker(db.kind, shq(db.name), inner);
  return db.kind === 'postgres'
    ? `su postgres -s /bin/sh -c ${shq(`cd /; U=postgres; ${inner}`)}`
    : `( ${HOST_LOGIN[db.kind]}${inner} )`;
}

// The server program of a database, in a list of processes or in a container's command.
const DB_SERVERS =
  '(postgres|mysqld|mysqld_safe|mariadbd|redis-server|valkey-server|keydb-server|mongod|mongos)';

export const DB_COMMAND = [
  'export LC_ALL=C',
  'T=$(mktemp -d) || exit 1',
  `cat > $T/pg <<'SMSQL'\n${PG_SQL}\nSMSQL`,
  `cat > $T/my <<'SMSQL'\n${MY_SQL}\nSMSQL`,
  `cat > $T/mg <<'SMSQL'\n${MONGO_JS}\nSMSQL`,
  // Service state with any init: systemd, else the process itself (OpenRC, sysv, runit).
  'svc_up() { if [ -d /run/systemd/system ]; then systemctl is-active --quiet "$1"; else pgrep -x "$2" >/dev/null 2>&1; fi; }',
  // The init script / unit name that exists here.
  'svc_name() { for u in "$@"; do if [ -d /run/systemd/system ]; then systemctl cat "$u" >/dev/null 2>&1 && { echo "$u"; return; }; elif [ -x "/etc/init.d/$u" ] || [ -d "/etc/sv/$u" ]; then echo "$u"; return; fi; done; echo "$1"; }',
  // PostgreSQL on the host
  'if command -v psql >/dev/null 2>&1 && id postgres >/dev/null 2>&1 && { command -v postgres >/dev/null 2>&1 || ls /usr/lib/postgresql/*/bin/postgres /usr/pgsql-*/bin/postgres /usr/libexec/postgresql*/postgres /usr/lib/postgresql*/bin/postgres 2>/dev/null | grep -q .; }; then',
  '  svc=$(svc_name postgresql); st=inactive; { svc_up "$svc" postgres || pgrep -x postgres >/dev/null 2>&1; } && st=active',
  '  echo "== DB postgres host $st $svc"',
  '  [ "$st" = active ] && timeout 15 su postgres -s /bin/sh -c "cd / && psql -wAtX -q" < $T/pg 2>&1 | head -n 80 | sed "s/^psql:/error|/"',
  'fi',
  // MySQL / MariaDB on the host
  'if command -v mysqld >/dev/null 2>&1 || command -v mariadbd >/dev/null 2>&1 || [ -x /usr/sbin/mysqld ] || [ -x /usr/sbin/mariadbd ]; then',
  '  svc=$(svc_name mariadb mysql mysqld); st=inactive',
  '  { svc_up "$svc" mariadbd || pgrep -x mysqld >/dev/null 2>&1 || pgrep -x mariadbd >/dev/null 2>&1; } && st=active',
  '  echo "== DB mysql host $st $svc"',
  '  if [ "$st" = active ]; then',
  '    M=$(command -v mariadb || command -v mysql)',
  '    if timeout 8 $M -NB -e "select 1" >/dev/null 2>&1; then timeout 15 $M -NB < $T/my 2>&1',
  '    elif [ -r /etc/mysql/debian.cnf ] && timeout 8 $M --defaults-file=/etc/mysql/debian.cnf -NB -e "select 1" >/dev/null 2>&1; then timeout 15 $M --defaults-file=/etc/mysql/debian.cnf -NB < $T/my 2>&1',
  `    else echo "error|${tr('нет доступа: root по сокету не пускает', 'access denied: root login via socket is refused')}"; fi | head -n 80`,
  '  fi',
  'fi',
  // Redis / Valkey on the host
  'if command -v redis-server >/dev/null 2>&1 || command -v valkey-server >/dev/null 2>&1; then',
  '  svc=$(svc_name redis-server redis valkey-server valkey); st=inactive',
  '  { svc_up "$svc" redis-server || pgrep -x redis-server >/dev/null 2>&1 || pgrep -x valkey-server >/dev/null 2>&1; } && st=active',
  '  echo "== DB redis host $st $svc"',
  '  if [ "$st" = active ]; then',
  `    ( ${HOST_LOGIN.redis}timeout 10 $C info 2>&1 ) | ${REDIS_KEYS}`,
  '  fi',
  'fi',
  // MongoDB on the host
  'if command -v mongod >/dev/null 2>&1; then',
  '  svc=$(svc_name mongod mongodb); st=inactive',
  '  { svc_up "$svc" mongod || pgrep -x mongod >/dev/null 2>&1; } && st=active',
  '  echo "== DB mongo host $st $svc"',
  '  if [ "$st" = active ]; then M=$(command -v mongosh || command -v mongo); [ -n "$M" ] && timeout 15 $M --quiet --eval "$(cat $T/mg)" 2>&1 | grep -E "^(version|conn|max|size)\\||rror|uthenticat" | head -n 80; fi',
  'fi',
  // Databases in Docker (stopped containers too)
  'if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then',
  "  docker ps -a --format '{{.Names}} {{.Image}} {{.State}}' 2>/dev/null | head -n 60 | while read -r name image state; do",
  '    img=${image##*/}; case "$img" in *exporter*|*pgadmin*|*commander*|*adminer*|*phpmyadmin*|*insight*|*pgbouncer*|*backup*|*express*|*compass*) continue;; esac',
  '    st=inactive; [ "$state" = running ] && st=active',
  '    case "$image" in',
  '      *postgres*|*postgis*|*timescale*|*pgvector*) kind=postgres;;',
  '      *mysql*|*mariadb*|*percona*) kind=mysql;;',
  '      *redis*|*valkey*|*keydb*) kind=redis;;',
  '      *mongo*) kind=mongo;;',
  '      *) continue;;',
  '    esac',
  // A database's image also runs backup scripts and one-off helpers: those aren't databases.
  `    cmd=$(docker inspect -f '{{.Path}} {{range .Args}}{{.}} {{end}}' "$name" 2>/dev/null | tr '\\n' ' ')`,
  `    srv=$(printf %s "$cmd" | sed -E 's#^([^ ]*/)?(ba|a|da)?sh -e?c ##' | grep -cE '(^|exec |&& |; |entrypoint[A-Za-z_.-]*(\\.sh)? |-- )([^ ]*/)?(${DB_SERVERS}|run\\.sh)( |$)')`,
  '    if [ "$st" = active ]; then',
  '      ps=$(docker top "$name" -eo pid,args 2>/dev/null || docker top "$name" 2>/dev/null)',
  `      [ "$srv" = 0 ] && [ -n "$ps" ] && ! echo "$ps" | grep -qE '(^|[ /])${DB_SERVERS}([: ]|$)' && continue`,
  '    elif [ "$srv" = 0 ]; then',
  '      case "$cmd" in sh\\ *|bash\\ *|*/sh\\ *|*/bash\\ *|*backup*|*dump*) continue;; esac',
  '    fi',
  '    echo "== DB $kind docker $st $name"',
  '    [ "$st" = active ] || continue',
  '    case "$kind" in',
  '      postgres)',
  `        timeout 15 ${inDocker('postgres', '"$name"', 'psql -wAtX -q -U "$U" -d "${POSTGRES_DB:-${POSTGRESQL_DATABASE:-postgres}}"')} < $T/pg 2>&1 | head -n 80 | sed "s/^psql:/error|/";;`,
  '      mysql)',
  `        timeout 15 ${inDocker('mysql', '"$name"', '$B $A -NB')} < $T/my 2>&1 | head -n 80;;`,
  '      redis)',
  `        timeout 10 ${inDocker('redis', '"$name"', '$C info')} </dev/null 2>&1 | ${REDIS_KEYS};;`,
  '      mongo)',
  `        timeout 15 ${inDocker('mongo', '"$name"', '$M --quiet "$@" --eval "$(cat)"')} < $T/mg 2>&1 | grep -E "^(version|conn|max|size)\\||rror|uthenticat" | head -n 80;;`,
  '    esac',
  '  done',
  'fi',
  'rm -f $T/pg $T/my $T/mg; rmdir $T',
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

/** Per kind: "admin" is MongoDB's own, but anybody's database elsewhere. */
const SYSTEM_SCHEMAS: Record<DbKind, string[]> = {
  postgres: [],
  mysql: ['information_schema', 'performance_schema', 'sys', 'mysql'],
  mongo: ['admin', 'config', 'local'],
  redis: [],
};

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
    else if (k === 'size' && f[1] && !SYSTEM_SCHEMAS[cur.kind].includes(f[1]))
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

const RE_DBNAME = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,62}$/;

export const DUMP_EXT: Record<DbKind, string> = {
  postgres: 'dump',
  mysql: 'sql.gz',
  mongo: 'archive.gz',
  redis: 'rdb',
};

/** The shell command that writes the dump of `dbName` to stdout. */
export function dumpBody(db: Db, dbName: string): string {
  switch (db.kind) {
    case 'postgres':
      return inDb(db, `pg_dump -w -U "$U" -Fc ${dbName}`);
    case 'mysql':
      // gzip on the server's side: no uncompressed copy on the disk. The dump's own result counts.
      return `{ ${inDb(
        db,
        'O=; $D --help 2>/dev/null | grep -q set-gtid-purged && O=--set-gtid-purged=OFF; ' +
          `$D $A $O --single-transaction --routines --events --hex-blob --no-tablespaces ${dbName}`,
      )}; echo $? > "$F.rc"; } | gzip -c; [ "$(cat "$F.rc")" = 0 ]`;
    case 'mongo':
      return inDb(db, `mongodump "$@" --archive --gzip --db ${dbName}`);
    case 'redis':
      return inDb(db, 'R=$(mktemp); $C --rdb "$R" >&2 && cat "$R"; rc=$?; rm -f "$R"; exit $rc');
  }
}

/** Is the file in "$1" a whole dump. */
export const DUMP_OK: Record<DbKind, string> = {
  postgres: '[ "$(head -c 5 "$1")" = PGDMP ]',
  mysql: 'gzip -t "$1" 2>/dev/null && gunzip -c "$1" | tail -c 300 | grep -q "Dump completed"',
  mongo: 'gzip -t "$1" 2>/dev/null || [ -s "$1" ]',
  redis: 'case "$(head -c 6 "$1")" in REDIS*|VALKEY*) true;; *) false;; esac',
};

export const dumpTag = (db: Pick<Db, 'where' | 'name'>) =>
  `${db.where}-${db.name.replace(/[^\w.-]/g, '_')}-`;

/** Dumps one database; ends with "__FILE__path", or fails leaving nothing behind. */
function dumpScript(db: Db, dbName: string): string {
  const name = db.kind === 'redis' ? 'all' : dbName;
  if (!RE_DBNAME.test(name))
    throw new Error(
      tr(
        `Имя базы ${name} с необычными символами — сделайте дамп вручную`,
        `The database name ${name} has unusual characters — dump it by hand`,
      ),
    );
  if (!/^[\w@.:-]+$/.test(db.name)) throw new Error(tr('Некорректное имя', 'Invalid name'));
  const size = db.kind === 'redis' ? db.memory : db.sizes.find((x) => x.name === name)?.bytes;
  const kb = Math.ceil((size ?? 0) / 1024);
  return [
    'umask 077',
    `mkdir -p ${DUMPS_DIR} && chmod 700 ${DUMPS_DIR} || exit 1`,
    `A=$(df -Pk ${DUMPS_DIR} | awk 'NR==2 {print $4}')`,
    // A full disk would bring the database itself down.
    `[ "\${A:-0}" -gt ${kb} ] || { echo "${tr('Не хватит места на диске', 'Not enough disk space')}: $((\${A:-0} / 1024)) MB < ${Math.ceil(kb / 1024)} MB"; exit 1; }`,
    `F="${DUMPS_DIR}/${dumpTag(db)}${name}-$(date +%Y%m%d-%H%M%S).${DUMP_EXT[db.kind]}"`,
    `ok() { ${DUMP_OK[db.kind]}; }`,
    // Written aside: a file under its real name is always a whole dump.
    `if ( ${dumpBody(db, name)} ) > "$F.part" 2>"$F.err" && ok "$F.part" && mv "$F.part" "$F"; then rm -f "$F.err" "$F.rc"; echo "__FILE__$F"`,
    `else tail -n 5 "$F.err"; rm -f "$F.part" "$F.err" "$F.rc"; echo "${tr('Дамп не получился', 'The dump failed')}: ${name}"; exit 1; fi`,
  ].join('\n');
}

/**
 * Dumps databases to /var/backups/databases (pg_dump -Fc, mysqldump | gzip,
 * mongodump --archive --gzip, Redis RDB snapshot — the whole instance). Runs on the
 * server by itself: a lost connection doesn't cut it off. One that fails doesn't stop the rest.
 */
export async function dumpDatabases(
  server: Server,
  db: Db,
  names: string[],
  onProgress?: (p: JobProgress) => void,
): Promise<string[]> {
  const r = await runJob(
    server,
    names.length > 1
      ? tr(`Дамп ${DB_NAMES[db.kind]}: все базы`, `Dump ${DB_NAMES[db.kind]}: all databases`)
      : tr(`Дамп ${DB_NAMES[db.kind]} ${names[0]}`, `Dump ${DB_NAMES[db.kind]} ${names[0]}`),
    ['BAD=0', ...names.map((n) => `(\n${dumpScript(db, n)}\n) || BAD=1`), 'exit $BAD'].join('\n'),
    onProgress,
    { maxMinutes: 240 },
  );
  return r.lines.flatMap((l) => l.match(/^__FILE__(\S+)/)?.[1] ?? []);
}

// ---------- restore ----------

/** Which database a dump was made of, by its name and the databases that are here. */
export function dumpSource(
  file: string,
  dbs: Db[],
): { kind: DbKind | null; db?: Db; name?: string } {
  const kind =
    (Object.keys(DUMP_EXT) as DbKind[]).find((k) => file.endsWith(`.${DUMP_EXT[k]}`)) ?? null;
  // "auto/<server>/<file>": a scheduled one, its folder says where it is from.
  const [, folder, short] = file.match(/^auto\/([^/]+)\/(.+)$/) ?? [];
  const base = (short ?? file).match(/^(.+)-\d{8}-\d{6}\.[a-z.]+$/)?.[1];
  if (!kind || !base) return { kind };
  const db = dbs
    .filter(
      (d) =>
        d.kind === kind && base.startsWith(dumpTag(d)) && (!folder || `${folder}-` === dumpTag(d)),
    )
    .sort((a, b) => b.name.length - a.name.length)[0];
  return db ? { kind, db, name: base.slice(dumpTag(db).length) } : { kind };
}

export const validNewDb = (s: string) => /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(s);

/**
 * An SQL script for `inDb`'s stdin. Not a here-document: dash loses it when the command
 * inside reads /dev/null before.
 */
const sqlIn = (cmd: string, sql: string) => `printf '%s\\n' ${shq(sql)} | ${cmd}`;

/**
 * Puts a dump into a new database, or over an existing one (`into` is there already). The
 * existing one is dumped first; what isn't in the dump stays in it.
 */
export function restoreScript(
  db: Db,
  file: string,
  /** The dumped database's name, when known. */
  from: string | undefined,
  into: string,
  replace: boolean,
): string {
  if (!validDump(file) || !/^[\w@.:-]+$/.test(db.name))
    throw new Error(tr('Некорректный файл', 'Invalid file'));
  if (replace ? !RE_DBNAME.test(into) : !validNewDb(into))
    throw new Error(
      tr(
        'Имя базы: латинские буквы, цифры, _ и -, первой буква',
        'Database name: Latin letters, digits, _ and -, starting with a letter',
      ),
    );
  if (from && !RE_DBNAME.test(from)) from = undefined;
  if (db.kind === 'redis' || (db.kind === 'mongo' && !from))
    throw new Error(tr('Этот дамп приложение не восстановит', 'The app can’t restore this dump'));

  const psql = inDb(db, 'psql -wAtX -q -v ON_ERROR_STOP=1 -U "$U" -d postgres');
  const my = inDb(db, '$B $A -NB');
  let create = '';
  let drop = '';
  let load: (src: string) => string;
  if (db.kind === 'postgres') {
    create = sqlIn(
      psql,
      `select format('create database %I template template0 owner %I encoding %L lc_collate %L lc_ctype %L', '${into}', pg_get_userbyid(datdba), pg_encoding_to_char(encoding), datcollate, datctype) from pg_database where datname = '${from ?? ''}'
union all select format('create database %I template template0', '${into}') where not exists (select 1 from pg_database where datname = '${from ?? ''}') \\gexec`,
    );
    drop = sqlIn(psql, `drop database if exists "${into}";`);
    const run = (opts: string) =>
      inDb(
        db,
        `export PGOPTIONS="-c lock_timeout=60s"; pg_restore -w -U "$U" -1 ${opts} -d ${into}`,
      );
    // In one transaction: a failure leaves everything as it was.
    load = replace
      ? (src) => `${run('--clean --if-exists')} < ${src}`
      : (src) =>
          // A dump from another server: its owners don't exist here.
          `{ ${run('')} < ${src} 2>"$E" || { grep -q 'role .* does not exist' "$E" && echo "${tr('Владельцев таблиц из дампа здесь нет: владельцем будет администратор базы', 'The dump’s table owners don’t exist here: the administrator will own them')}" && ${run('--no-owner --no-privileges')} < ${src}; } || { cat "$E"; false; }; }`;
  } else if (db.kind === 'mysql') {
    create = [
      from
        ? `CS=$(${sqlIn(my, `SELECT CONCAT('CHARACTER SET ', default_character_set_name, ' COLLATE ', default_collation_name) FROM information_schema.schemata WHERE schema_name='${from}';`)})`
        : 'CS="CHARACTER SET utf8mb4"',
      `echo "CREATE DATABASE \\\`${into}\\\` $CS;" | ${my}`,
    ].join('\n');
    drop = sqlIn(my, `DROP DATABASE IF EXISTS \`${into}\`;`);
    // Newer MariaDB dumps start with a line older clients choke on.
    load = (src) =>
      `if gunzip -c ${src} | head -n 1 | grep -q 'sandbox mode'; then N=2; else N=1; fi; gunzip -c ${src} | tail -n +$N | ${inDb(db, `$B $A --max-allowed-packet=1G ${into}`)}`;
  } else {
    const js = (code: string) => inDb(db, `$M --quiet "$@" --eval '${code}'`);
    create = `[ "$(${js(`print(db.getSiblingDB("${into}").getCollectionNames().length)`)} </dev/null | tail -n 1)" = 0 ] || { echo "${tr('База с таким именем уже есть', 'There is a database with this name')}"; false; }`;
    drop = `${js(`db.getSiblingDB("${into}").dropDatabase()`)} </dev/null`;
    load = (src) =>
      `${inDb(db, `mongorestore "$@" --archive --gzip ${replace ? '--drop ' : ''}--nsInclude "${from}.*" --nsFrom "${from}.*" --nsTo "${into}.*"`)} < ${src} > "$E" 2>&1; R=$?; tail -n 3 "$E"; [ $R = 0 ] && ! grep -qE '[1-9][0-9]* document\\(s\\) failed' "$E"`;
  }

  const say = (ru: string, en: string) => `echo "==> ${tr(ru, en)}"`;
  return [
    `S=${DUMPS_DIR}/${file}`,
    `[ -f "$S" ] || { echo "${tr('Файл дампа не найден', 'The dump file was not found')}"; exit 1; }`,
    `ok() { ${DUMP_OK[db.kind]}; }`,
    `ok "$S" || { echo "${tr('Дамп повреждён, базы не тронуты', 'The dump is damaged, no database was touched')}"; exit 1; }`,
    'E=$(mktemp)',
    'trap \'rm -f "$E"\' EXIT',
    ...(replace
      ? [
          say(`Сохраняю текущую ${into}`, `Saving the current ${into}`),
          `O=$(\n${dumpScript(db, into)}\n) || { echo "$O"; echo "${tr('База не тронута', 'The database was not touched')}"; exit 1; }`,
          'OLD=${O##*__FILE__}',
          say(`Восстанавливаю ${into}`, `Restoring ${into}`),
          `if { ${load('"$S"')}; } 2>&1; then echo "__FILE__$OLD"; exit 0; fi`,
          ...(db.kind === 'postgres'
            ? [`echo "${tr('База осталась как была', 'The database is as it was')}"`]
            : [
                say('Не вышло, возвращаю как было', 'Failed, putting it back'),
                `if { ${load('"$OLD"')}; } 2>&1; then echo "${tr('Прежнее содержимое возвращено', 'The previous content is back')}"; else echo "${tr('Вернуть не вышло, прежнее содержимое в файле', 'Could not put it back, the previous content is in')} $OLD"; fi`,
              ]),
          'exit 1',
        ]
      : [
          say(`Создаю базу ${into}`, `Creating the database ${into}`),
          `{ ${create}\n} 2>&1 || { echo "${tr('База не создана', 'The database was not created')}"; exit 1; }`,
          say('Восстанавливаю', 'Restoring'),
          `if { ${load('"$S"')}; } 2>&1; then exit 0; fi`,
          // Only the one made a moment ago.
          `${drop} >/dev/null 2>&1`,
          `echo "${tr('Новая база убрана, остальные не тронуты', 'The new database is removed, the others are untouched')}"`,
          'exit 1',
        ]),
  ].join('\n');
}

export async function restoreDump(
  server: Server,
  db: Db,
  file: string,
  from: string | undefined,
  into: string,
  replace: boolean,
  onProgress?: (p: JobProgress) => void,
): Promise<string | undefined> {
  const r = await runJob(
    server,
    tr(`Восстановление ${into}`, `Restore ${into}`),
    restoreScript(db, file, from, into, replace),
    onProgress,
    { maxMinutes: 240 },
  );
  return r.lines.flatMap((l) => l.match(/^__FILE__(\S+)/)?.[1] ?? [])[0];
}

// ---------- a new database ----------

/** A database with its own user. Nothing that exists is changed. */
export function createDbScript(db: Db, name: string, password: string) {
  if (!validNewDb(name) || !/^[A-Za-z0-9_-]{8,}$/.test(password) || !/^[\w@.:-]+$/.test(db.name))
    throw new Error(
      tr(
        'Имя: латинские буквы, цифры, _ и -, первой буква',
        'Name: Latin letters, digits, _ and -, starting with a letter',
      ),
    );
  if (db.kind === 'postgres') {
    const psql = inDb(db, 'psql -wAtX -q -v ON_ERROR_STOP=1 -U "$U" -d postgres');
    return `{ ${sqlIn(psql, `create role "${name}" login password '${password}';`)}; } 2>&1 || exit 1
{ ${sqlIn(psql, `create database "${name}" owner "${name}";`)}; } 2>&1 || { ${sqlIn(psql, `drop role "${name}";`)}; exit 1; }
echo __OK__`;
  }
  const my = inDb(db, '$B $A -NB');
  // In Docker other containers connect from their own addresses.
  const who = `'${name}'@'${db.where === 'docker' ? '%' : 'localhost'}'`;
  return `{ ${sqlIn(my, `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4;`)}; } 2>&1 || exit 1
{ ${sqlIn(my, `CREATE USER ${who} IDENTIFIED BY '${password}';\nGRANT ALL PRIVILEGES ON \`${name.replace(/_/g, '\\_')}\`.* TO ${who};`)}; } 2>&1 || { ${sqlIn(my, `DROP DATABASE \`${name}\`;`)}; exit 1; }
echo __OK__`;
}

/** Returns the address to connect with. */
export function createDb(server: Server, db: Db, name: string, password: string) {
  const script = createDbScript(db, name, password);
  return logged(
    server,
    tr(`Создана база ${name}`, `Created database ${name}`),
    async () => {
      const r = await runShell(server, script, { root: true });
      if (!r.stdout.includes('__OK__'))
        throw new Error(
          (r.stdout + r.stderr).trim().split('\n').slice(-3).join('\n') ||
            tr('База не создана', 'The database was not created'),
        );
      const host = db.where === 'docker' ? db.name : '127.0.0.1';
      return `${db.kind === 'postgres' ? 'postgresql' : 'mysql'}://${name}:${password}@${host}:${DB_PORTS[db.kind]}/${name}`;
    },
    `${db.where}:${db.name}`,
  );
}

// ---------- dump files ----------

/** A file right in the dumps folder, or a scheduled one in auto/<server>/. */
const validDump = (file: string) =>
  /^(auto\/[\w.-]+\/)?[\w@.:-]+$/.test(file) && !file.split('/').includes('..');

export type DumpFile = { file: string; path: string; kb: number; at: number };

export const DUMPS_COMMAND = `D=${DUMPS_DIR}; [ -d "$D" ] && for f in "$D"/* "$D"/auto/*/*; do case "$f" in *.part|*.err|*.rc) continue;; esac; [ -f "$f" ] && printf '%s\\t%s\\t%s\\n' "\${f#$D/}" "$(du -k "$f" | cut -f1)" "$(date -r "$f" +%s 2>/dev/null || stat -c %Y "$f")"; done; echo __DUMPS_OK__`;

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
  if (!validDump(file)) throw new Error(tr('Некорректный файл', 'Invalid file'));
  return logged(server, tr(`Удалён дамп ${file}`, `Deleted dump ${file}`), async () => {
    const r = await runShell(server, `rm -f ${DUMPS_DIR}/${file}`, { root: true });
    if (r.exitCode !== 0)
      throw new Error(r.stderr.trim() || tr('Файл не удалён', 'The file wasn’t deleted'));
  });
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
# Debian's package listens on 127.0.0.1 by itself, the others on every address.
for d in /etc/my.cnf.d /usr/local/etc/mysql/conf.d; do [ -d "$d" ] && ! grep -rqsE '^[[:space:]]*bind[-_]address' "$d" /etc/my.cnf && printf '[mysqld]\\nbind-address=127.0.0.1\\n' > "$d/zz-servermonitor.cnf"; done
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

const DB_PROCESS: Record<InstallableDb, string> = {
  postgres: 'postgres',
  mysql: 'mariadbd|mysqld',
  redis: 'redis-server|valkey-server',
};

/** Installs the database from the system packages, initialises it, enables and starts it. */
export async function installDb(
  server: Server,
  kind: InstallableDb,
  onProgress?: (p: JobProgress) => void,
) {
  const p = (await ensurePlatform(server)) ?? undefined;
  const what = INSTALL_DB_TEXT[kind];
  await runJob(
    server,
    tr(`Установка ${what}`, `Install ${what}`),
    `{ ${installScript(p, DB_PKGS[kind], { what, epel: kind === 'redis' })}; } 2>&1 || { echo "${tr(`${what} не установился`, `${what} wasn’t installed`)}"; exit 1; }
${DB_INIT[kind]}
${START_ANY}
i=0; while [ $i -lt 20 ]; do ps -A -o comm= 2>/dev/null | grep -qE '^([^ ]*/)?(${DB_PROCESS[kind]})' && exit 0; sleep 1; i=$((i+1)); done
echo "${tr(`${what} установлен, но не запустился`, `${what} is installed but didn’t start`)}"
[ -d /run/systemd/system ] && journalctl -u "$u" -n 4 --no-pager -o cat 2>/dev/null
exit 1`,
    onProgress,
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

// Not /etc/mysql and /etc/my.cnf.d: they belong to the client package, and without them MariaDB
// can't be installed again.
const DB_DATA: Record<DbKind, string> = {
  postgres: '/var/lib/postgresql /var/lib/pgsql /var/lib/postgres /etc/postgresql /var/db/postgres',
  mysql: '/var/lib/mysql /var/db/mysql /var/log/mysql',
  redis: '/var/lib/redis /etc/redis /var/lib/valkey /etc/valkey /var/db/redis',
  mongo: '/var/lib/mongodb /var/lib/mongo /var/log/mongodb',
};

/** The data goes only after the packages are really gone. */
export function uninstallScript(
  stop: string,
  /** Puts the service back when the packages couldn't be removed. */
  back: string,
  kind: DbKind,
  withData: boolean,
): string {
  const fail = (ru: string, en: string) => `{ echo "${tr(ru, en)}"; exit 1; }`;
  return `RE='${DB_PKG_RE[kind]}'
list() {
  if command -v dpkg-query >/dev/null 2>&1; then dpkg-query -W -f '\${db:Status-Abbrev} \${Package}\\n' 2>/dev/null | awk '$1 ~ /^ii/ {print $2}'
  elif command -v rpm >/dev/null 2>&1; then rpm -qa --qf '%{NAME}\\n'
  elif command -v apk >/dev/null 2>&1; then apk info 2>/dev/null
  elif command -v pacman >/dev/null 2>&1; then pacman -Qq
  elif command -v pkg >/dev/null 2>&1; then pkg query '%n'; fi | grep -E "$RE"
}
L=$(list)
[ -n "$L" ] || ${fail('Пакеты базы не нашлись: возможно, она поставлена не из репозитория системы. Ничего не удалено.', 'No packages of this database found: maybe it wasn’t installed from the system repositories. Nothing was removed.')}
{ ${stop}; } >/dev/null 2>&1
if command -v dpkg-query >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=60 ${withData ? 'purge' : 'remove'} -y -qq $L </dev/null 2>&1 | tail -n 4
elif command -v dnf >/dev/null 2>&1; then dnf remove -y -q $L 2>&1 | tail -n 4
elif command -v yum >/dev/null 2>&1; then yum remove -y -q $L 2>&1 | tail -n 4
elif command -v zypper >/dev/null 2>&1; then zypper -n rm $L 2>&1 | tail -n 4
elif command -v apk >/dev/null 2>&1; then apk del -q $L 2>&1 | tail -n 4
elif command -v pacman >/dev/null 2>&1; then pacman -R --noconfirm $L 2>&1 | tail -n 4
elif command -v pkg >/dev/null 2>&1; then pkg delete -y $L 2>&1 | tail -n 4; fi
[ -z "$(list)" ] || { { ${back}; } >/dev/null 2>&1; echo "${tr('Пакеты не удалились, база и данные на месте.', 'The packages weren’t removed, the database and its data are in place.')}"; exit 1; }
${withData ? `rm -rf ${DB_DATA[kind]}` : ''}
exit 0`;
}

/** Removes a host database: its packages, and with `withData` everything in it. */
export async function uninstallDb(server: Server, db: Db, withData: boolean) {
  if (db.where !== 'host' || !/^[\w@.:-]+$/.test(db.name)) throw new Error('bad db');
  const p = (await ensurePlatform(server)) ?? undefined;
  await runJob(
    server,
    tr(`Удаление ${DB_NAMES[db.kind]}`, `Remove ${DB_NAMES[db.kind]}`),
    uninstallScript(svc(p, 'stop', db.name), svc(p, 'start', db.name), db.kind, withData),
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
  return runJob(
    server,
    tr('Запуск Adminer', 'Start Adminer'),
    `command -v docker >/dev/null 2>&1 || { echo "${tr('Нужен Docker — установите его в разделе «Docker»', 'Docker is needed — install it in the Docker section')}"; exit 1; }
docker image inspect adminer >/dev/null 2>&1 || docker pull -q adminer 2>&1 || exit 1
docker rm -f ${SM_ADMINER} >/dev/null 2>&1
docker run -d --name ${SM_ADMINER} --restart unless-stopped --network host adminer php -S 127.0.0.1:${ADMINER_PORT} -t /var/www/html 2>&1 >/dev/null || exit 1
sleep 2
docker ps --format '{{.Names}}' | grep -qx ${SM_ADMINER} || { docker logs --tail 5 ${SM_ADMINER} 2>&1; exit 1; }`,
  );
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
{ command -v postgres || ls /usr/lib/postgresql/*/bin/postgres /usr/pgsql-*/bin/postgres /usr/libexec/postgresql*/postgres; } 2>/dev/null | grep -q . && echo pkg=postgres
{ command -v mariadbd || command -v mysqld || ls /usr/sbin/mariadbd /usr/sbin/mysqld; } 2>/dev/null | grep -q . && echo pkg=mysql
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
