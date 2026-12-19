import fs from 'fs';
import path from 'path';

import {
  composeProjectDir,
  composeScript,
  riskyDatabase,
  parseCompose,
  parseInspect,
  parseNetworks,
  parseState,
  parseUpdates,
  type ComposeProject,
} from '@/lib/docker-tools';

const fixture = (f: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'docker-tools', f), 'utf8');

// ---------- install state ----------

describe('parseState', () => {
  test('real: docker:cli container (alpine) talking to Docker 29', () => {
    const s = parseState(`os=alpine 3.25.1 like=
docker=1
service=
server=29.10.1
client=29.10.2
compose=5.8.1
compose_v1=1
__STATE_OK__
`);
    expect(s).toEqual({
      os: 'alpine 3.25.1',
      osLike: '',
      installed: true,
      running: true,
      serverVersion: '29.10.1',
      compose: '5.8.1',
      composeV1: true,
      distroPackage: false,
      ufw: false,
      podman: false,
    });
  });

  test('real: no docker on debian:12 and rockylinux:9', () => {
    expect(parseState('os=debian 12 like=\n__STATE_OK__\n')).toMatchObject({
      os: 'debian 12',
      osLike: '',
      installed: false,
      running: false,
      serverVersion: null,
      compose: null,
    });
    expect(parseState('os=rocky 9.9 like=rhel centos fedora\n__STATE_OK__\n')).toMatchObject({
      os: 'rocky 9.9',
      osLike: 'rhel centos fedora',
    });
  });

  test('distro docker.io, daemon stopped, ufw, podman (hand-written lines of STATE_COMMAND)', () => {
    const s = parseState(`os=ubuntu 24.04 like=debian
docker=1
service=inactive
client=26.1.3
distro=1
ufw=1
podman=1
__STATE_OK__`);
    expect(s).toMatchObject({
      os: 'ubuntu 24.04',
      osLike: 'debian',
      installed: true,
      running: false,
      serverVersion: null,
      distroPackage: true,
      ufw: true,
      podman: true,
    });
  });

  test('no /etc/os-release: empty os', () => {
    expect(parseState('os=  like=\n__STATE_OK__').os).toBe('');
  });

  test('Windows (PowerShell, CRLF; hand-written in WIN_STATE_COMMAND format)', () => {
    const s = parseState(
      'os=windows 10.0.20348.0 like=\r\ndocker=1\r\nservice=active\r\nserver=27.3.1\r\nclient=27.3.1\r\ncompose=2.29.7\r\n__STATE_OK__\r\n',
    );
    expect(s).toMatchObject({
      os: 'windows 10.0.20348.0',
      installed: true,
      running: true,
      serverVersion: '27.3.1',
      compose: '2.29.7',
    });
  });

  test('no marker: throws', () => {
    expect(() => parseState('')).toThrow('Сервер не ответил');
    expect(() => parseState('os=debian 12 like=\ndocker=1\n')).toThrow('Сервер не ответил');
  });
});

// ---------- compose ----------

// Real COMPOSE_COMMAND output for a project started from Docker Desktop on Windows
// (config path shortened to C:\srv\smt-b-stack): compose ls JSON + labelled containers.
const COMPOSE_REAL = `[{"Name":"smt-b-stack","Status":"running(2)","ConfigFiles":"C:\\\\srv\\\\smt-b-stack\\\\compose.yml"}]
__LS__
smt-b-stack\tdb\tsmt-b-stack-db-1\trunning\tredis:7-alpine\tC:\\srv\\smt-b-stack\\compose.yml
smt-b-stack\tweb\tsmt-b-stack-web-1\trunning\talpine:3\tC:\\srv\\smt-b-stack\\compose.yml
__COMPOSE_OK__
`;

describe('parseCompose', () => {
  test('real: one project, two services', () => {
    expect(parseCompose(COMPOSE_REAL)).toEqual([
      {
        name: 'smt-b-stack',
        status: 'running(2)',
        running: 2,
        total: 2,
        files: ['C:\\srv\\smt-b-stack\\compose.yml'],
        services: [
          { name: 'db', container: 'smt-b-stack-db-1', state: 'running', image: 'redis:7-alpine' },
          { name: 'web', container: 'smt-b-stack-web-1', state: 'running', image: 'alpine:3' },
        ],
      },
    ]);
  });

  test('Linux paths, override file, stopped project and one known only by labels', () => {
    // compose ls JSON in the real format, paths/projects hand-written
    const out = `[{"Name":"shop","Status":"exited(1), running(1)","ConfigFiles":"/opt/stacks/shop/compose.yml,/opt/stacks/shop/compose.override.yml"},{"Name":"old","Status":"exited(1)","ConfigFiles":"/srv/old/docker-compose.yml"}]
__LS__
shop\tdb\tshop-db-1\texited\tpostgres:17-alpine\t/opt/stacks/shop/compose.yml,/opt/stacks/shop/compose.override.yml
shop\tapp\tshop-app-1\trunning\tghcr.io/acme/shop:1.4\t/opt/stacks/shop/compose.yml,/opt/stacks/shop/compose.override.yml
legacy\tweb\tlegacy_web_1\trunning\tnginx:1.27\t/root/legacy/docker-compose.yml
__COMPOSE_OK__`;
    const p = parseCompose(out);
    expect(p.map((x) => [x.name, x.status, x.running, x.total])).toEqual([
      ['legacy', '', 1, 1],
      ['old', 'exited(1)', 0, 0],
      ['shop', 'exited(1), running(1)', 1, 2],
    ]);
    expect(p[0].files).toEqual(['/root/legacy/docker-compose.yml']);
    expect(p[2].files).toEqual([
      '/opt/stacks/shop/compose.yml',
      '/opt/stacks/shop/compose.override.yml',
    ]);
    expect(p[2].services.map((s) => s.name)).toEqual(['app', 'db']);
  });

  test('old compose without --format json: projects from labels', () => {
    const out = `Usage:  docker compose ls [OPTIONS]
unknown flag: --format
__LS__
blog\twp\tblog_wp_1\trunning\twordpress:6\t/home/u/blog/docker-compose.yml
__COMPOSE_OK__`;
    expect(parseCompose(out)).toEqual([
      {
        name: 'blog',
        status: '',
        running: 1,
        total: 1,
        files: ['/home/u/blog/docker-compose.yml'],
        services: [{ name: 'wp', container: 'blog_wp_1', state: 'running', image: 'wordpress:6' }],
      },
    ]);
  });

  test('no projects', () => {
    expect(parseCompose('[]\n__LS__\n__COMPOSE_OK__\n')).toEqual([]);
  });

  test('no marker: throws', () => {
    expect(() => parseCompose('')).toThrow('Сервер не вернул проекты Compose');
    expect(() => parseCompose(COMPOSE_REAL.replace('__COMPOSE_OK__', ''))).toThrow(
      'Сервер не вернул проекты Compose',
    );
  });

  test('CRLF', () => {
    expect(parseCompose(COMPOSE_REAL.replace(/\n/g, '\r\n'))).toEqual(parseCompose(COMPOSE_REAL));
  });
});

describe('composeProjectDir', () => {
  const p = (files: string[]): ComposeProject => ({
    name: 'x',
    status: '',
    running: 0,
    total: 0,
    files,
    services: [],
  });
  test('only the folders the app made itself', () => {
    expect(composeProjectDir(p(['/opt/stacks/shop/compose.yml']))).toBe('/opt/stacks/shop');
    expect(composeProjectDir(p(['/home/u/blog/docker-compose.yml']))).toBeNull();
    expect(composeProjectDir(p(['/opt/compose.yml']))).toBeNull();
    expect(composeProjectDir(p(['/home/u/docker-compose.yml']))).toBeNull();
    expect(composeProjectDir(p(['/var/www/compose.yml']))).toBeNull();
    expect(composeProjectDir(p(['/root/compose.yml']))).toBeNull();
    expect(composeProjectDir(p(['/srv/my app/compose.yml']))).toBeNull();
    expect(composeProjectDir(p(['C:\\srv\\smt-b-stack\\compose.yml']))).toBeNull();
    expect(composeProjectDir(p([]))).toBeNull();
  });
});

// ---------- image updates ----------

// Real UPDATES_COMMAND output (Docker 29 with the containerd image store, curl to
// Docker Hub), users trimmed to this suite's containers. The debian:12 block is
// hand-edited: its remote digest was changed to show an available update.
const UPDATES = `== alpine:3
local=alpine@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
remote=sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
users=smt-b-pinned|| smt-b-ok|| smt-b-stack-web-1|smt-b-stack|web smt-b-app||
== deacde40308b
local=alpine@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
remote=pinned
users=smt-b-pinned|| smt-b-ok|| smt-b-stack-web-1|smt-b-stack|web smt-b-app||
== debian:12
local=debian@sha256:1d04200c2ece1d4d75a2a6f8e11ebce7d86a2ae28b34bb2c9cbb3ee9f4953e75
remote=sha256:0000000000000000000000000000000000000000000000000000000000000000
users=smt-b-deb||
== redis:7-alpine
local=redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
remote=sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
users=smt-b-stack-db-1|smt-b-stack|db smt-b-redis||
== smt-b-local:1
local=smt-b-local@sha256:5683b9272cc810725fab2788bc6ae22405c6b8f8a6f60a8425d9d26c522ab647
remote=local
users=smt-b-built||
__UPD_OK__
`;

describe('parseUpdates', () => {
  test('real: current, update, auth; containers with compose project/service', () => {
    const r = parseUpdates(UPDATES);
    expect(r).not.toBe('no-curl');
    const list = r as Exclude<typeof r, 'no-curl'>;
    expect(list.map((i) => [i.image, i.status])).toEqual([
      ['alpine:3', 'current'],
      ['deacde40308b', 'pinned'],
      ['debian:12', 'update'],
      ['redis:7-alpine', 'current'],
      ['smt-b-local:1', 'local'],
    ]);
    expect(list[0].containers).toEqual([
      { name: 'smt-b-pinned', project: undefined, service: undefined },
      { name: 'smt-b-ok', project: undefined, service: undefined },
      { name: 'smt-b-stack-web-1', project: 'smt-b-stack', service: 'web' },
      { name: 'smt-b-app', project: undefined, service: undefined },
    ]);
  });

  test('local, pinned, missing, error and several local digests (hand-written lines)', () => {
    const r = parseUpdates(`== myapp:dev
local=
remote=local
users=dev||
== postgres@sha256:abc
local=postgres@sha256:abc
remote=pinned
users=
== ghcr.io/acme/gone:1
local=ghcr.io/acme/gone@sha256:111
remote=missing
users=g||
== nginx:1.27
local=nginx@sha256:aaa docker.io/library/nginx@sha256:bbb
remote=sha256:bbb
users=web||
== quay.io/x/y:2
local=quay.io/x/y@sha256:222
remote=error
users=
__UPD_OK__`) as Exclude<ReturnType<typeof parseUpdates>, 'no-curl'>;
    expect(r.map((i) => i.status)).toEqual(['local', 'pinned', 'unknown', 'current', 'unknown']);
    expect(r[1].containers).toEqual([]);
  });

  // Was a bug (fixed; fixture re-checked live on Docker 29): a container created from image@sha256:… is listed by `docker ps` as its short image id, so it comes out as "auth" instead of "pinned".
  test('real: container pinned by digest is reported as pinned', () => {
    const r = parseUpdates(UPDATES) as Exclude<ReturnType<typeof parseUpdates>, 'no-curl'>;
    expect(
      r.find((i) => i.containers.some((c) => c.name === 'smt-b-pinned') && i.image !== 'alpine:3')
        ?.status,
    ).toBe('pinned');
  });

  // Was a bug (fixed; fixture re-checked live on Docker 29): a locally built image now has RepoDigests, so it is looked up on Docker Hub and shows "auth" instead of "local".
  test('real: locally built image is reported as local', () => {
    const r = parseUpdates(UPDATES) as Exclude<ReturnType<typeof parseUpdates>, 'no-curl'>;
    expect(r.find((i) => i.image === 'smt-b-local:1')?.status).toBe('local');
  });

  test('no curl, no images, no marker', () => {
    expect(parseUpdates('__NO_CURL__\n')).toBe('no-curl');
    expect(parseUpdates('__UPD_OK__\n')).toEqual([]);
    expect(() => parseUpdates('')).toThrow('Сервер не вернул образы');
    expect(() => parseUpdates(UPDATES.replace('__UPD_OK__', ''))).toThrow(
      'Сервер не вернул образы',
    );
  });

  test('CRLF', () => {
    expect(parseUpdates(UPDATES.replace(/\n/g, '\r\n'))).toEqual(parseUpdates(UPDATES));
  });
});

// ---------- container details ----------

describe('parseInspect', () => {
  test('real: alpine container with env, bind + named volume, two networks, IPv4+IPv6 ports', () => {
    const d = parseInspect(fixture('inspect-app.json'));
    expect(d).toMatchObject({
      id: '960a21e84865',
      name: 'smt-b-app',
      image: 'alpine:3',
      created: '2026-12-18T09:05:06.451308455Z',
      started: '2026-12-18T09:05:06.706227677Z',
      restart: 'unless-stopped',
      health: undefined,
      project: undefined,
      service: undefined,
      cmd: 'sleep 86400',
    });
    expect(d.env).toEqual([
      { key: 'DB_PASSWORD', value: 's3cr3t', secret: true },
      { key: 'TZ', value: 'Europe/Moscow', secret: false },
      { key: 'EMPTY', value: '', secret: false },
      {
        key: 'PATH',
        value: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        secret: false,
      },
    ]);
    expect(d.mounts).toEqual([
      { type: 'bind', source: '/tmp', target: '/host-tmp', rw: true, name: undefined },
      {
        type: 'volume',
        source: '/var/lib/docker/volumes/smt-b-data/_data',
        target: '/srv/data',
        rw: false,
        name: 'smt-b-data',
      },
    ]);
    expect(d.ports).toEqual([
      { container: '53/udp', host: '0.0.0.0:18053' },
      { container: '53/udp', host: ':::18053' },
      { container: '80/tcp', host: '0.0.0.0:18080' },
      { container: '80/tcp', host: ':::18080' },
    ]);
    expect(d.networks).toEqual([
      { name: 'smt-b-int', ip: '172.18.0.2' },
      { name: 'smt-b-net', ip: '10.213.7.3' },
    ]);
  });

  test('real: compose container (entrypoint + cmd, exposed but unpublished port)', () => {
    const d = parseInspect(fixture('inspect-compose-db.json'));
    expect(d).toMatchObject({
      id: 'b6ad4522d3c3',
      name: 'smt-b-stack-db-1',
      image: 'redis:7-alpine',
      restart: 'no',
      project: 'smt-b-stack',
      service: 'db',
      cmd: 'docker-entrypoint.sh redis-server',
      ports: [{ container: '6379/tcp', host: '' }],
      networks: [{ name: 'smt-b-stack_default', ip: '172.19.0.2' }],
    });
    expect(d.mounts[0]).toMatchObject({ type: 'volume', target: '/data', rw: true });
    expect(d.mounts[0].name).toMatch(/^[0-9a-f]{64}$/);
  });

  test('real: health status', () => {
    const d = parseInspect(fixture('inspect-unhealthy.json'));
    expect(d.health).toBe('unhealthy');
    expect(d.mounts).toEqual([]);
    expect(d.ports).toEqual([]);
  });

  test('CRLF JSON (PowerShell)', () => {
    const d = parseInspect(fixture('inspect-app.json').replace(/\n/g, '\r\n'));
    expect(d.name).toBe('smt-b-app');
  });

  test('real error for a missing container (docker inspect … 2>&1)', () => {
    expect(() => parseInspect('[]\nerror: no such object: smt-b-nope\n')).toThrow(
      '[]\nerror: no such object: smt-b-nope',
    );
    expect(() => parseInspect('[]\n')).toThrow('Контейнер не найден');
    expect(() => parseInspect('')).toThrow('Не удалось прочитать контейнер');
  });
});

// ---------- networks and published ports ----------

// Real NETWORKS_COMMAND output; the default bridge's member list and the ps part are
// trimmed to this suite's containers.
const NETWORKS = `== bridge\tbridge\t172.17.0.0/16 \tsmt-b-sick smt-b-ok smt-b-paused smt-b-slow smt-b-starting
== host\thost\t\t
== none\tnull\t\t
== smt-b-int\tbridge\t172.18.0.0/16 \tsmt-b-app
== smt-b-net\tbridge\t10.213.7.0/24 \tsmt-b-redis smt-b-app
== smt-b-stack_default\tbridge\t172.19.0.0/16 \tsmt-b-stack-db-1 smt-b-stack-web-1
__NETS__
smt-b-starting\t
smt-b-stack-db-1\t6379/tcp
smt-b-stack-web-1\t
smt-b-app\t0.0.0.0:18053->53/udp, [::]:18053->53/udp, 0.0.0.0:18080->80/tcp, [::]:18080->80/tcp
smt-b-redis\t127.0.0.1:16379->6379/tcp
__NET_OK__
`;

describe('parseNetworks', () => {
  test('real: networks by member count, containers sorted', () => {
    const { networks } = parseNetworks(NETWORKS);
    expect(networks.map((n) => [n.name, n.driver, n.containers.length])).toEqual([
      ['bridge', 'bridge', 5],
      ['smt-b-net', 'bridge', 2],
      ['smt-b-stack_default', 'bridge', 2],
      ['smt-b-int', 'bridge', 1],
      ['host', 'host', 0],
      ['none', 'null', 0],
    ]);
    expect(networks[1]).toEqual({
      name: 'smt-b-net',
      driver: 'bridge',
      subnets: ['10.213.7.0/24'],
      containers: ['smt-b-app', 'smt-b-redis'],
    });
    expect(networks[4].subnets).toEqual([]);
  });

  test('real: published ports, IPv6 duplicates dropped, public first', () => {
    const { published } = parseNetworks(NETWORKS);
    expect(published).toEqual([
      {
        container: 'smt-b-app',
        host: '0.0.0.0',
        port: '18053',
        target: '53',
        proto: 'udp',
        public: true,
      },
      {
        container: 'smt-b-app',
        host: '0.0.0.0',
        port: '18080',
        target: '80',
        proto: 'tcp',
        public: true,
      },
      {
        container: 'smt-b-redis',
        host: '127.0.0.1',
        port: '16379',
        target: '6379',
        proto: 'tcp',
        public: false,
      },
    ]);
  });

  test('IPv6-only and ::1 bindings (hand-written in docker ps format)', () => {
    const { published } = parseNetworks(
      '__NETS__\nv6\t[::]:8443->443/tcp, [::1]:9000->9000/tcp\n__NET_OK__',
    );
    expect(published.map((p) => [p.host, p.port, p.public])).toEqual([
      ['::', '8443', true],
      ['::1', '9000', false],
    ]);
  });

  test('empty, no marker, CRLF', () => {
    expect(parseNetworks('__NETS__\n__NET_OK__')).toEqual({ networks: [], published: [] });
    expect(() => parseNetworks('')).toThrow('Сервер не вернул сети Docker');
    expect(() => parseNetworks(NETWORKS.replace('__NET_OK__', ''))).toThrow(
      'Сервер не вернул сети Docker',
    );
    expect(parseNetworks(NETWORKS.replace(/\n/g, '\r\n'))).toEqual(parseNetworks(NETWORKS));
  });
});

describe('composeScript', () => {
  const p: ComposeProject = {
    name: 'shop',
    status: '',
    running: 1,
    total: 1,
    files: ['/srv/shop/compose.yml'],
    dir: '/srv/shop',
    envFiles: ['/srv/shop/prod.env'],
    services: [],
  };
  test('runs the way the project was started; nobody else’s containers are removed', () => {
    const s = composeScript(p, ['up -d']);
    expect(s).toContain(
      "docker compose -p 'shop' --project-directory '/srv/shop' --env-file '/srv/shop/prod.env' -f '/srv/shop/compose.yml' up -d",
    );
    expect(s).not.toContain('remove-orphans');
  });
  test('two folders under one name are never mixed', () => {
    const r = parseCompose(
      `[]\n__LS__\napp\ta\ta1\trunning\tx\t/x/c.yml\t/x\t\napp\tb\tb1\trunning\tx\t/y/c.yml\t/y\t\n__COMPOSE_OK__`,
    )[0];
    expect(r.mixed).toEqual(['/x', '/y']);
    expect(() => composeScript(r, ['up -d'])).toThrow(/разных папок/);
  });
  test('stop works without the files', () => {
    expect(composeScript(p, ['stop'], false)).toBe("cd /\ndocker compose -p 'shop' stop 2>&1");
  });
  test('folder and env file come from the labels', () => {
    const r = parseCompose(
      `[]\n__LS__\nshop\tapp\tshop-app-1\trunning\tx:1\t/srv/shop/compose.yml\t/srv/shop\t/srv/shop/prod.env\n__COMPOSE_OK__`,
    );
    expect(r[0]).toMatchObject({ dir: '/srv/shop', envFiles: ['/srv/shop/prod.env'] });
  });
});

describe('updates of containers', () => {
  test('pulled, but the container still runs the old image', () => {
    const r = parseUpdates(
      `== nginx:1.27\nlocal=nginx@sha256:aaa\nremote=sha256:aaa\nusers=web|||old|running off||||exited \n__UPD_OK__`,
    ) as Exclude<ReturnType<typeof parseUpdates>, 'no-curl'>;
    expect(r[0].status).toBe('stale');
    expect(r[0].containers).toEqual([
      { name: 'web', project: undefined, service: undefined, old: true },
      { name: 'off', project: undefined, service: undefined, stopped: true },
    ]);
  });
  test('databases without a version in the tag', () => {
    expect(
      ['postgres', 'postgres:latest', 'bitnami/mysql:latest', 'mariadb:lts', 'postgres:alpine'].map(
        riskyDatabase,
      ),
    ).toEqual([true, true, true, true, true]);
    expect(
      ['postgres:16', 'mysql:8.4', 'nginx:latest', 'redis:latest', 'postgres-exporter-x:1'].map(
        riskyDatabase,
      ),
    ).toEqual([false, false, false, false, false]);
  });
  test('a port on 127.0.0.1 doesn’t hide the same port open to everyone', () => {
    const r = parseNetworks(
      '__NETS__\nweb\t127.0.0.1:80->80/tcp, 0.0.0.0:80->80/tcp, [::]:80->80/tcp\n__NET_OK__',
    );
    expect(r.published.map((x) => x.public)).toEqual([true, false]);
  });
});
