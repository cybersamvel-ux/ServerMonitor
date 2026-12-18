import fs from 'fs';
import path from 'path';

import {
  domainsByPort,
  freePort,
  localTargetPort,
  parsePortMap,
  portExposure,
  portOwner,
} from '@/lib/port-map';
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
  expect(portExposure({ ...base, container: 'x' }, fw)).toBe('docker');
});

test('freePort', () => {
  expect(freePort([3000, 3001, 3003])).toBe(3002);
  expect(freePort([], 8000)).toBe(8000);
});
