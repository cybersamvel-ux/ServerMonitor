import fs from 'fs';
import path from 'path';

import { parsePorts, parseScheme, PORTS_COMMAND, schemeProbe, urlHost } from '@/lib/tunnel';

const fixture = (n: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'tunnel', n), 'utf8');

// Real: PORTS_COMMAND in debian:12 (ss) with nginx 80/443/8088, apache 8081, php -S on 127.0.0.1:3000
// and [::]:8000, postgres, mariadb, redis. No docker in the container.
const SS = fixture('debian-ss.txt');

// Real: PORTS_COMMAND in alpine:3 (BusyBox netstat, no ss) with nc listeners.
const BUSYBOX = `0.0.0.0:19999 users:(("nc"
127.0.0.1:8080 users:(("nc"
:::22 users:(("nc"
::1:3001 users:(("nc"
__PORTS_OK__
`;

// Hand-written: the docker part, format of `docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}'`.
const WITH_DOCKER = `0.0.0.0:3000 users:(("docker-proxy",pid=901,fd=4))
[::]:3000 users:(("docker-proxy",pid=907,fd=4))
127.0.0.1:9443 users:(("docker-proxy",pid=950,fd=4))
0.0.0.0:2222 users:(("sshd",pid=600,fd=3))
__PORTS_OK__
@@DOCKER
grafana\tgrafana/grafana:11.2.0\t0.0.0.0:3000->3000/tcp, [::]:3000->3000/tcp
portainer\tportainer/portainer-ce:latest\t8000/tcp, 127.0.0.1:9443->9443/tcp
kuma\tlouislam/uptime-kuma:1\t0.0.0.0:3001->3001/tcp, :::3001->3001/tcp
db\tpostgres:16\t0.0.0.0:5432->5432/tcp
worker\tmyorg/worker@sha256:abcd\t
`;

// Hand-written from the Windows branch (Get-NetTCPConnection), CRLF.
const WINDOWS = [
  '0.0.0.0:3389 users:(("svchost"',
  '[::]:443 users:(("System"',
  '127.0.0.1:8080 users:(("java"',
  '0.0.0.0:8080 users:(("java"',
  '__PORTS_OK__',
  '',
].join('\r\n');

const byPort = (l: ReturnType<typeof parsePorts>, p: number) => l.find((x) => x.port === p);

describe('PORTS_COMMAND / schemeProbe', () => {
  test('command prints the marker and the docker section', () => {
    expect(PORTS_COMMAND).toContain('echo __PORTS_OK__');
    expect(PORTS_COMMAND).toContain('echo @@DOCKER');
  });
  test('IPv6 hosts are bracketed in the probe URL', () => {
    expect(urlHost('::1')).toBe('[::1]');
    expect(urlHost('10.0.0.1')).toBe('10.0.0.1');
    expect(schemeProbe('::1', 8443)).toContain(`H='[::1]'; P=8443`);
  });
});

describe('parsePorts', () => {
  test('ss on Debian: DB ports dropped, IPv4/IPv6 duplicates merged, local first', () => {
    const l = parsePorts(SS);
    expect(l.map((p) => p.port)).toEqual([3000, 80, 443, 8000, 8081, 8088]);
    expect(byPort(l, 3000)).toMatchObject({
      local: true,
      process: 'php',
      target: '127.0.0.1',
      guess: expect.any(String),
    });
    expect(byPort(l, 80)).toMatchObject({ local: false, process: 'nginx', label: 'nginx', target: '127.0.0.1' });
    expect(byPort(l, 443)?.hint?.https).toBe(true);
    expect(byPort(l, 8081)).toMatchObject({ label: 'Apache', process: 'apache2' });
    // "*:8000" is the wildcard
    expect(byPort(l, 8000)).toMatchObject({ local: false, target: '127.0.0.1', process: 'php' });
    for (const p of [5432, 3306, 6379]) expect(byPort(l, p)).toBeUndefined();
  });

  test('BusyBox netstat: ":::22" and "::1:3001" are read as IPv6', () => {
    const l = parsePorts(BUSYBOX);
    expect(byPort(l, 22)).toBeUndefined(); // ssh is never web
    expect(byPort(l, 3001)).toMatchObject({ local: true, target: '::1', process: 'nc' });
    expect(byPort(l, 8080)).toMatchObject({ local: true, target: '127.0.0.1' });
    expect(byPort(l, 19999)).toMatchObject({ local: false, target: '127.0.0.1', label: 'nc' });
    expect(byPort(l, 19999)?.guess).toBeUndefined(); // "nc" is a known program, not a generic runtime
  });

  test('docker: image names the app, loopback publishing stays local, no-proxy ports added', () => {
    const l = parsePorts(WITH_DOCKER);
    expect(byPort(l, 3000)).toMatchObject({
      label: 'Grafana',
      container: 'grafana',
      image: 'grafana/grafana:11.2.0',
      local: false,
      process: 'docker-proxy',
    });
    expect(byPort(l, 3000)?.guess).toBeUndefined();
    expect(byPort(l, 9443)).toMatchObject({ label: 'Portainer', local: true });
    expect(byPort(l, 9443)?.hint).toEqual({ name: 'Portainer', https: true });
    // no listener line for 3001 (userland proxy off), only the container
    expect(byPort(l, 3001)).toMatchObject({ label: 'Uptime Kuma', process: '', target: '127.0.0.1', local: false });
    expect(byPort(l, 5432)).toBeUndefined();
    expect(byPort(l, 2222)).toBeUndefined(); // sshd on any port
  });

  test('Windows CRLF output', () => {
    const l = parsePorts(WINDOWS);
    expect(l.map((p) => p.port)).toEqual([443, 8080]);
    expect(byPort(l, 8080)).toMatchObject({ process: 'java', local: false, target: '127.0.0.1' });
    expect(byPort(l, 443)).toMatchObject({ process: 'System', target: '127.0.0.1' });
  });

  // Was a bug (fixed): with CRLF the docker section is not found (split on "@@DOCKER\n"), so containers lose their names.
  test('CRLF output keeps the docker section', () => {
    const l = parsePorts(WITH_DOCKER.replace(/\n/g, '\r\n'));
    expect(byPort(l, 3000)?.label).toBe('Grafana');
  });

  test('IPv6 address with zone id and a single bound address', () => {
    const l = parsePorts('[fe80::1%eth0]:8080 users:(("node",pid=1,fd=3))\n10.0.0.5:9000 users:(("minio",pid=2,fd=3))\n__PORTS_OK__\n');
    expect(byPort(l, 8080)).toMatchObject({ target: 'fe80::1', local: false });
    expect(byPort(l, 9000)).toMatchObject({ target: '10.0.0.5' });
  });

  test('empty list and missing marker', () => {
    expect(parsePorts('__PORTS_OK__\n')).toEqual([]);
    expect(() => parsePorts('')).toThrow(/\S/);
    expect(() => parsePorts('0.0.0.0:80 users:(("nginx"\n')).toThrow(/\S/);
  });
});

describe('parseScheme', () => {
  test('real probe output (curl to nginx on :80 in debian:12)', () => {
    expect(parseScheme('__S__http\n')).toBe('http');
  });
  test('https, CRLF and nothing', () => {
    expect(parseScheme('__S__https\r\n')).toBe('https');
    expect(parseScheme('')).toBe('');
    expect(parseScheme('curl: (7) Failed to connect\n')).toBe('');
  });
});
