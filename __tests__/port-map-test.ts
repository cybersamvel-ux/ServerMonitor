import fs from 'fs';
import path from 'path';

import {
  domainsByPort,
  freePort,
  innerHost,
  isSensitive,
  localTargetPort,
  maybeWeb,
  parsePortMap,
  portExposure,
  portOwner,
  portService,
  sitesOn,
  ufwBypassed,
} from '@/lib/port-map';
import { withOwnRules } from '@/lib/iptables';
import type { WebInfo } from '@/lib/webserver';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'port-map', name), 'utf8');

// Real PORT_MAP_COMMAND output: debian:12 with nginx, python on 127.0.0.1:3000 and a UDP
// socket, plus one of our Traefik routes; alpine:3 (BusyBox netstat) with nginx and python.
const DEBIAN = fixture('debian-ss.txt');
const ALPINE = fixture('alpine-netstat.txt');

describe('parsePortMap', () => {
  test('ss: merges IPv4/IPv6, keeps UDP, reads Traefik routes', () => {
    const m = parsePortMap(DEBIAN);
    expect(m.ports.map((p) => `${p.proto}:${p.port}`)).toEqual(['tcp:80', 'tcp:3000', 'udp:5353']);
    const web = m.ports[0];
    expect(web.addresses).toEqual(['0.0.0.0', '::']);
    expect(web.local).toBe(false);
    expect(web.process).toBe('nginx');
    expect(m.ports[1].local).toBe(true);
    expect(m.traefik).toEqual([{ domain: 'api.example.com', port: 3000 }]);
  });

  test('busybox netstat', () => {
    const m = parsePortMap(ALPINE);
    expect(m.ports.map((p) => [p.port, p.process, p.pid])).toEqual([
      [80, 'nginx', 21],
      [8080, 'python3', 31],
    ]);
  });

  test('units, our projects and docker-published ports', () => {
    const m = parsePortMap(
      [
        'L\ttcp\t0.0.0.0:22\tsshd\t801\tssh.service',
        'L\ttcp\t127.0.0.1:4000\tnode\t900\tsm-app-shop.service',
        'L\ttcp\t0.0.0.0:8080\tdocker-proxy\t1200\tdocker.service',
        'L\ttcp\t127.0.0.1:9000\tphp-fpm\t50\tdocker-abc.scope',
        'D\tgrafana\t0.0.0.0:8080->3000/tcp, [::]:8080->3000/tcp',
        'D\tdns\t0.0.0.0:53->53/udp',
        'D\tnothing\t',
        '__PORTMAP_OK__',
      ].join('\r\n'),
    );
    const by = (port: number) => m.ports.find((p) => p.port === port)!;
    expect(by(22).unit).toBe('ssh.service');
    expect(by(4000).app).toBe('shop');
    expect(portOwner(by(4000))).toMatch(/shop/);
    expect(by(8080).container).toBe('grafana');
    expect(portOwner(by(8080))).toMatch(/grafana/);
    expect(by(9000).unit).toBeUndefined();
    // Published without a docker-proxy listener still shows up.
    expect(by(53)).toMatchObject({ proto: 'udp', container: 'dns', local: false });
  });

  test('no marker: error', () => {
    expect(() => parsePortMap('L\ttcp\t0.0.0.0:80\tnginx\t1\t')).toThrow();
  });
});

describe('localTargetPort', () => {
  test.each([
    ['http://127.0.0.1:3000', 3000],
    ['http://127.0.0.1:3000/', 3000],
    ['http://localhost:8080/api/', 8080],
    ['127.0.0.1:5173', 5173],
    ['localhost:4000', 4000],
    [':9000', 9000],
    ['http://[::1]:7000', 7000],
    ['http://backend:3000', null],
    ['http://10.0.0.5:3000', null],
    ['unix:/run/app.sock', null],
  ])('%s', (t, port) => expect(localTargetPort(t)).toBe(port));
});

test('domainsByPort: enabled sites and Traefik routes', () => {
  const web = {
    servers: [],
    certbot: false,
    pm: null,
    sites: [
      {
        file: '/etc/nginx/conf.d/a.conf',
        kind: 'nginx',
        mode: 'confd',
        enabled: true,
        names: ['a.com', 'www.a.com'],
        listen: ['80'],
        ssl: false,
        roots: [],
        proxies: ['http://127.0.0.1:3000'],
      },
      {
        file: '/etc/nginx/conf.d/off.conf',
        kind: 'nginx',
        mode: 'confd',
        enabled: false,
        names: ['off.com'],
        listen: ['80'],
        ssl: false,
        roots: [],
        proxies: ['http://127.0.0.1:3000'],
      },
      {
        file: '/etc/caddy/Caddyfile',
        kind: 'caddy',
        mode: 'fixed',
        enabled: true,
        names: ['b.com'],
        listen: [],
        ssl: true,
        roots: [],
        proxies: ['localhost:4000 localhost:4001'],
      },
    ],
  } as WebInfo;
  const m = domainsByPort(web, [{ domain: 'c.com', port: 3000 }]);
  expect(m.get(3000)).toEqual(['a.com', 'www.a.com', 'c.com']);
  expect(m.get(4000)).toEqual(['b.com']);
});

test('portExposure', () => {
  const base = {
    proto: 'tcp' as const,
    port: 8080,
    addresses: ['0.0.0.0'],
    local: false,
    process: 'node',
    pid: 1,
  };
  expect(portExposure({ ...base, local: true }, null)).toBe('local');
  expect(portExposure(base, null)).toBe('open');
  const fw = {
    backend: 'ufw',
    active: true,
    defaultIncoming: 'deny',
    rules: [],
  } as never;
  expect(portExposure(base, fw)).toBe('blocked');
  expect(portExposure({ ...base, container: 'x', published: true }, fw)).toBe('docker');
});

test('freePort', () => {
  expect(freePort([3000, 3001, 3003])).toBe(3002);
  expect(freePort([], 8000)).toBe(8000);
});

describe('who is really behind a port', () => {
  const id = 'a'.repeat(64);
  const m = parsePortMap(
    [
      `L\tudp\t172.17.0.1:3478\tturnserver\t9\tdocker-${id}.scope`,
      `L\tudp\t203.0.113.5:3478\tturnserver\t9\tdocker-${id}.scope`,
      `L\tudp\t127.0.0.1:3478\tturnserver\t9\tdocker-${id}.scope`,
      'L\ttcp\t172.18.0.1:9000\tagent\t7\tagent.service',
      'L\ttcp\t127.0.0.1:5432\tpostgres\t5\tpostgresql.service',
      'L\ttcp\t203.0.113.5:5432\tdocker-proxy\t6\tdocker.service',
      'L\ttcp\t*:4789\tsystemd\t1\tinit.scope',
      'L\tudp\t0.0.0.0:51820\t\t\t',
      'L\ttcp\t0.0.0.0:80\tnginx\t3\tnginx.service',
      'S\t[::]:22\tssh.service',
      'S\t[::]:4789\tprivate.service',
      `D\tcoturn\t\t${id}`,
      `D\tpg\t203.0.113.5:5432->5432/tcp\t${'b'.repeat(64)}`,
      `D\tredis\t127.0.0.1:16379->6379/tcp\t${'c'.repeat(64)}`,
      `D\tmysql\t0.0.0.0:13306->3306/tcp, [::]:13306->3306/tcp\t${'d'.repeat(64)}`,
      'R\tdeny tcp 13306 -',
      'R\t__RULES_OK__',
      '__PORTMAP_OK__',
    ].join('\n'),
  );
  const at = (port: number) => m.ports.filter((p) => p.port === port);

  test('a container in the host network is named, its public address decides', () => {
    expect(at(3478)).toHaveLength(1);
    expect(at(3478)[0]).toMatchObject({ container: 'coturn', local: false });
    expect(at(3478)[0].published).toBeUndefined();
    expect(portExposure(at(3478)[0], null)).toBe('open');
  });
  test('a Docker bridge address is not the internet', () => {
    expect(portExposure(at(9000)[0], null)).toBe('private');
    expect(innerHost(at(9000)[0])).toBe('172.18.0.1');
  });
  test('two programs on one port stay apart', () => {
    expect(at(5432).map((p) => [portOwner(p), p.local])).toEqual([
      ['postgresql', true],
      ['контейнер pg', false],
    ]);
  });
  test('systemd socket and the kernel', () => {
    expect(portOwner(at(4789)[0])).toBe('private');
    expect(portOwner(at(51820)[0])).toBe('WireGuard');
  });
  test('published on 127.0.0.1 without docker-proxy stays inside', () => {
    expect(at(16379)[0]).toMatchObject({ local: true, container: 'redis', inner: 6379 });
  });
  test('a database under another port, and the own rule that closes it', () => {
    const p = at(13306)[0];
    expect(isSensitive(p)).toBe(true);
    expect(portService(p)).toBe('MySQL');
    expect(maybeWeb(p)).toBe(false);
    expect(portExposure(p, null)).toBe('docker');
    expect(portExposure(p, null, null, m.rules)).toBe('blocked');
  });
  test('sites of a web server', () => {
    const site = { enabled: true, listen: ['80'], ssl: false, names: ['a.com', '_'], proxies: [] };
    const web = { sites: [site, { ...site, listen: [], ssl: true, names: ['b.com'] }] } as never;
    expect(sitesOn(at(80)[0], web)).toEqual(['a.com']);
    expect(sitesOn(at(9000)[0], web)).toEqual([]);
  });
});

test('own rules before the verdict', () => {
  const p = { proto: 'tcp', port: 80 };
  const r = (action: 'allow' | 'deny', from = '', port = '80') =>
    ({ action, proto: 'tcp', port, from }) as const;
  expect(withOwnRules('open', p, [r('deny')])).toBe('blocked');
  expect(withOwnRules('docker', p, [r('allow', '1.2.3.4'), r('deny')])).toBe('restricted');
  expect(withOwnRules('blocked', p, [r('allow')])).toBe('allowed');
  expect(withOwnRules('blocked', p, [r('allow', '1.2.3.4')])).toBe('restricted');
  expect(withOwnRules('open', p, [r('deny', '', '8000:8100')])).toBe('open');
  expect(withOwnRules('local', p, [r('deny')])).toBe('local');
});

test('a ufw rule Docker goes past is called out', () => {
  const p = {
    proto: 'tcp' as const,
    port: 443,
    addresses: ['0.0.0.0'],
    local: false,
    process: 'docker-proxy',
    pid: 1,
    published: true,
  };
  const rule = (num: number, action: string, from: string) => ({
    num,
    to: '443/tcp',
    action,
    from,
    v6: false,
  });
  const fw = (rules: unknown[]) =>
    ({ backend: 'ufw', active: true, defaultIncoming: 'deny', rules }) as never;
  const limited = fw([rule(1, 'ALLOW IN', '10.0.0.0/12'), rule(2, 'REJECT IN', 'Anywhere')]);
  expect(ufwBypassed(p, portExposure(p, limited), limited)).toBe(true);
  expect(ufwBypassed(p, 'blocked', limited)).toBe(false);
  expect(ufwBypassed(p, 'docker', fw([rule(1, 'ALLOW IN', 'Anywhere')]))).toBe(false);
  expect(ufwBypassed(p, 'docker', fw([]))).toBe(false);
});
