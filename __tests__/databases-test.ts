import fs from 'fs';
import path from 'path';

import {
  ADMINER_PORT,
  createDbScript,
  DB_COMMAND,
  dumpSource,
  restoreScript,
  uninstallScript,
  type Db,
  DUMPS_DIR,
  panelTitle,
  parseDatabases,
  parseDbConfigs,
  parseDbPanels,
  parseDbPrecheck,
  parseDumps,
} from '@/lib/databases';

// Real: DB_COMMAND in debian:12 with PostgreSQL 15 (db "shop"), MariaDB 10.11 (db "app") and Redis 7
// (keys in db0 and db2), started by hand (no systemd). NOTE: run with the host-PostgreSQL check
// patched to `ls /usr/lib/postgresql/*/bin/postgres` — the original check never matches on Debian
// (see the last test in this file).
const DEBIAN = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'databases', 'debian-host.txt'),
  'utf8',
);

// Hand-written from psql / mysql / redis-cli error texts: Docker containers that refuse the login,
// a stopped one, and Mongo.
const DOCKER = `== DB postgres docker active pg-main
error| error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: FATAL:  role "postgres" does not exist
== DB mysql docker active my db
ERROR 1045 (28000): Access denied for user 'root'@'localhost' (using password: YES)
== DB redis docker active cache
NOAUTH Authentication required.
== DB redis docker inactive old-cache
== DB mongo docker active mongo
version|7.0.14
conn|3
max|838863
size|admin|102400
size|shop|8192000
size|local|73728
__DB_OK__
`;

describe('parseDatabases', () => {
  const dbs = parseDatabases(DEBIAN);

  test('real Debian: three host databases in order', () => {
    expect(dbs.map((d) => [d.kind, d.where, d.name, d.active])).toEqual([
      ['postgres', 'host', 'postgresql', true],
      ['mysql', 'host', 'mariadb', true],
      ['redis', 'host', 'redis-server', true],
    ]);
    for (const d of dbs) expect(d.error).toBeUndefined();
  });

  test('real Debian: PostgreSQL', () => {
    expect(dbs[0]).toEqual({
      kind: 'postgres',
      where: 'host',
      name: 'postgresql',
      active: true,
      version: '15.20',
      conns: 1,
      maxConns: 100,
      sizes: [
        { name: 'shop', bytes: 9526631 },
        { name: 'postgres', bytes: 7708007 },
      ],
    });
  });

  test('real Debian: MariaDB — system schemas hidden, version labelled', () => {
    expect(dbs[1]).toMatchObject({
      version: 'MariaDB 10.11.19',
      conns: 1,
      maxConns: 151,
      sizes: [{ name: 'app', bytes: 16384 }],
    });
  });

  test('real Debian: Redis', () => {
    expect(dbs[2]).toEqual({
      kind: 'redis',
      where: 'host',
      name: 'redis-server',
      active: true,
      version: '7.0.15',
      conns: 1,
      maxConns: 10000,
      memory: 991072,
      maxMemory: 0,
      role: 'master',
      keys: 3,
      sizes: [],
    });
  });

  test('docker: errors, names with spaces, stopped container, Mongo system dbs hidden', () => {
    const d = parseDatabases(DOCKER);
    expect(d.map((x) => [x.kind, x.where, x.name, x.active])).toEqual([
      ['postgres', 'docker', 'pg-main', true],
      ['mysql', 'docker', 'my db', true],
      ['redis', 'docker', 'cache', true],
      ['redis', 'docker', 'old-cache', false],
      ['mongo', 'docker', 'mongo', true],
    ]);
    expect(d[0].error).toMatch(/role "postgres" does not exist/);
    expect(d[1].error).toBe("Access denied for user 'root'@'localhost' (using password: YES)");
    expect(d[2].error).toBeTruthy();
    expect(d[3].error).toBeUndefined();
    expect(d[4]).toMatchObject({
      version: '7.0.14',
      conns: 3,
      maxConns: 838863,
      sizes: [{ name: 'shop', bytes: 8192000 }],
    });
  });

  test('redis "Connection refused" and valkey', () => {
    const d = parseDatabases(
      '== DB redis host active valkey\nvalkey_version:8.0.1\nCould not connect to Valkey at 127.0.0.1:6379: Connection refused\n__DB_OK__',
    );
    expect(d[0].version).toBe('8.0.1');
    expect(d[0].error).toBeTruthy();
  });

  test('CRLF gives the same result', () => {
    expect(parseDatabases(DEBIAN.replace(/\n/g, '\r\n'))).toEqual(dbs);
    expect(parseDatabases(DOCKER.replace(/\n/g, '\r\n'))).toEqual(parseDatabases(DOCKER));
  });

  test('no databases, and no marker', () => {
    expect(parseDatabases('__DB_OK__\n')).toEqual([]);
    expect(() => parseDatabases('')).toThrow(/\S/);
    expect(() => parseDatabases('== DB redis host active redis-server\n')).toThrow(/\S/);
  });

  // Was a bug (fixed) (command, not parser): on Debian/Ubuntu host PostgreSQL is never listed. The check
  // `ls /usr/lib/postgresql/*/bin/postgres /usr/pgsql-*/bin/postgres ...` exits 2 when any of the
  // globs matches nothing, and `postgres` is not in PATH there. Verified in debian:12 with postgresql 15.
  test('DB_COMMAND host-PostgreSQL check does not depend on every glob matching', () => {
    expect(DB_COMMAND).not.toMatch(
      /\|\| ls \/usr\/lib\/postgresql\/\*\/bin\/postgres \/usr\/pgsql-\*\/bin\/postgres [^;]*>\/dev\/null 2>&1; \}/,
    );
  });
});

describe('parseDumps', () => {
  // Real: DUMPS_COMMAND in debian:12 (dir also has a subdirectory, which is skipped).
  const REAL = `mysql-app-20261218-090000.sql.gz\t4\t1797584400
postgres-shop-20261217-101500.sql.gz\t296\t1797502500
__DUMPS_OK__
`;
  test('real output, newest first', () => {
    expect(parseDumps(REAL)).toEqual([
      {
        file: 'mysql-app-20261218-090000.sql.gz',
        path: `${DUMPS_DIR}/mysql-app-20261218-090000.sql.gz`,
        kb: 4,
        at: 1797584400000,
      },
      {
        file: 'postgres-shop-20261217-101500.sql.gz',
        path: `${DUMPS_DIR}/postgres-shop-20261217-101500.sql.gz`,
        kb: 296,
        at: 1797502500000,
      },
    ]);
  });
  test('no folder / empty / no marker → [], CRLF ok', () => {
    expect(parseDumps('__DUMPS_OK__\n')).toEqual([]);
    expect(parseDumps('')).toEqual([]);
    expect(parseDumps('a.sql.gz\t4\t1\n')).toEqual([]);
    expect(parseDumps(REAL.replace(/\n/g, '\r\n'))).toEqual(parseDumps(REAL));
  });
});

describe('parseDbConfigs', () => {
  // Real: DB_CONFIGS_COMMAND in debian:12.
  const REAL = `postgres\t/etc/postgresql/15/main/postgresql.conf
postgres\t/etc/postgresql/15/main/pg_hba.conf
mysql\t/etc/mysql/my.cnf
mysql\t/etc/mysql/mariadb.conf.d/50-server.cnf
redis\t/etc/redis/redis.conf
__DBCONF_OK__
`;
  test('real output', () => {
    expect(parseDbConfigs(REAL)).toEqual({
      postgres: ['/etc/postgresql/15/main/postgresql.conf', '/etc/postgresql/15/main/pg_hba.conf'],
      mysql: ['/etc/mysql/my.cnf', '/etc/mysql/mariadb.conf.d/50-server.cnf'],
      redis: ['/etc/redis/redis.conf'],
      mongo: [],
    });
  });
  test('duplicates dropped, CRLF, empty, no marker', () => {
    expect(
      parseDbConfigs('mongo\t/etc/mongod.conf\r\nmongo\t/etc/mongod.conf\r\n__DBCONF_OK__\r\n')
        .mongo,
    ).toEqual(['/etc/mongod.conf']);
    expect(parseDbConfigs('__DBCONF_OK__')).toEqual({
      postgres: [],
      mysql: [],
      redis: [],
      mongo: [],
    });
    expect(() => parseDbConfigs('')).toThrow(/\S/);
  });
});

describe('parseDbPanels', () => {
  // Hand-written from `docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}'` (no docker in the test box).
  const OUT = `sm-adminer\tadminer\t
pgadmin\tdpage/pgadmin4:8\t443/tcp, 0.0.0.0:5050->80/tcp, [::]:5050->80/tcp
myadmin\tphpmyadmin:latest\t80/tcp
__PANELS_OK__
`;
  test('ports: ours is fixed, published host port, unpublished → null', () => {
    const p = parseDbPanels(OUT);
    expect(p).toEqual([
      { name: 'sm-adminer', image: 'adminer', port: ADMINER_PORT },
      { name: 'pgadmin', image: 'dpage/pgadmin4:8', port: 5050 },
      { name: 'myadmin', image: 'phpmyadmin:latest', port: null },
    ]);
    expect(p.map(panelTitle)).toEqual(['Adminer', 'pgAdmin', 'phpMyAdmin']);
  });
  test('real: no docker on the server → []; no marker throws', () => {
    expect(parseDbPanels('__PANELS_OK__\n')).toEqual([]);
    expect(() => parseDbPanels('')).toThrow(/\S/);
  });
  // Was a bug (fixed): with CRLF the last column keeps "\r"; for a 2-column line (no ports) the image becomes "adminer\r".
  test('CRLF: image without trailing \\r', () => {
    expect(parseDbPanels('x\tadminer\r\n__PANELS_OK__\r\n')[0].image).toBe('adminer');
  });
});

describe('parseDbPrecheck', () => {
  // Real: DB_PRECHECK_COMMAND in debian:12 with all three running, no docker.
  const REAL = 'port=3306\nport=5432\nport=6379\npkg=postgres\npkg=mysql\npkg=redis\n__PRE_OK__\n';
  test('real output', () => {
    const r = parseDbPrecheck(REAL);
    expect([...r.busy]).toEqual([3306, 5432, 6379]);
    expect([...r.pkgs]).toEqual(['postgres', 'mysql', 'redis']);
    expect(r.docker).toBe(false);
    expect(r.byContainer).toEqual({});
  });
  test('docker and containers, CRLF', () => {
    const r = parseDbPrecheck('port=5432\r\nbyctr=5432 pg-main\r\ndocker=1\r\n__PRE_OK__\r\n');
    expect(r.byContainer).toEqual({ 5432: 'pg-main' });
    expect(r.docker).toBe(true);
    expect([...r.busy]).toEqual([5432]);
  });
  test('nothing, and no marker', () => {
    const r = parseDbPrecheck('__PRE_OK__');
    expect(r.busy.size + r.pkgs.size).toBe(0);
    expect(() => parseDbPrecheck('port=5432')).toThrow(/\S/);
  });
});

test('"admin" is hidden only in MongoDB: elsewhere it is somebody’s database', () => {
  const d = parseDatabases(
    '== DB postgres docker active pg\nsize|admin|10\nsize|config|5\n== DB mongo docker active m\nsize|admin|10\nsize|shop|1\n__DB_OK__',
  );
  expect(d.map((x) => x.sizes.map((s) => s.name))).toEqual([['admin', 'config'], ['shop']]);
});

const db = (kind: Db['kind'], where: Db['where'], name: string): Db => ({
  kind,
  where,
  name,
  active: true,
  sizes: [],
});

describe('dumpSource', () => {
  const dbs = [
    db('postgres', 'docker', 'a-chat'),
    db('postgres', 'docker', 'a-chat-postgres-1'),
    db('mysql', 'host', 'mariadb'),
  ];
  test('finds the longest matching server, dashes in names', () => {
    const r = dumpSource('docker-a-chat-postgres-1-my-db-20261219-101500.dump', dbs);
    expect([r.kind, r.db?.name, r.name]).toEqual(['postgres', 'a-chat-postgres-1', 'my-db']);
    expect(dumpSource('host-mariadb-shop-20261219-101500.sql.gz', dbs).name).toBe('shop');
  });
  test('unknown server: only the kind', () => {
    expect(dumpSource('docker-gone-x-20261219-101500.dump', dbs)).toEqual({ kind: 'postgres' });
    expect(dumpSource('notes.txt', dbs)).toEqual({ kind: null });
  });
});

describe('restore', () => {
  const pg = db('postgres', 'docker', 'pg');
  test('the current database is dumped before it is replaced, in one transaction', () => {
    const s = restoreScript(pg, 'x.dump', 'shop', 'shop', true);
    expect(s.indexOf('pg_dump')).toBeGreaterThan(0);
    expect(s.indexOf('pg_dump')).toBeLessThan(s.indexOf('pg_restore'));
    expect(s).toContain('-1 --clean --if-exists');
    expect(s).not.toContain('drop database');
  });
  test('names that could break out are refused; Redis and an unknown Mongo dump too', () => {
    expect(() => restoreScript(pg, 'x.dump', 'shop', 'a"; drop', false)).toThrow(/Имя базы/);
    expect(() => restoreScript(pg, '../x.dump', 'shop', 'a', false)).toThrow();
    expect(() => restoreScript(db('redis', 'host', 'redis'), 'x.rdb', 'all', 'a', false)).toThrow();
    expect(() =>
      restoreScript(db('mongo', 'host', 'mongod'), 'x.archive.gz', undefined, 'a', false),
    ).toThrow();
    expect(() => createDbScript(pg, "a'b", 'Passw0rd12')).toThrow(/Имя/);
  });
});

test('uninstall: data goes only after the packages are gone', () => {
  const s = uninstallScript('STOP', 'START', 'mysql', true);
  expect(s.indexOf('[ -z "$(list)" ]')).toBeLessThan(s.indexOf('rm -rf'));
  expect(s.indexOf('[ -n "$L" ]')).toBeLessThan(s.indexOf('STOP'));
  expect(s).not.toMatch(/rm -rf .*\/etc\/mysql/);
  expect(uninstallScript('STOP', 'START', 'mysql', false)).not.toContain('rm -rf');
});

// Was a bug (fixed): dash drops a here-document given to a group whose inside reads /dev/null,
// so MySQL got no commands and "created" nothing.
test('SQL goes through a pipe, not a here-document', () => {
  const my = db('mysql', 'host', 'mariadb');
  const s =
    createDbScript(my, 'shop', 'Passw0rd12') + restoreScript(my, 'x.sql.gz', 'a', 'b', false);
  expect(s).not.toContain('<<');
});
