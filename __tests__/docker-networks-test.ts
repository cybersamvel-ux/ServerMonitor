import fs from 'fs';
import path from 'path';

import { NET_NAME, parseNetOverview } from '@/lib/docker-networks';

const fixture = (f: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'docker-networks', f), 'utf8');

// Real NET_OVERVIEW_COMMAND output (Docker 29.1, sh in a docker:cli container on the
// host's socket), filtered to this suite's smt-b-* containers and the built-in
// networks. smt-b-net: user network 10.213.7.0/24 with aliases "api"/"cache";
// smt-b-int: --internal; smt-b-stack_default: docker compose project smt-b-stack;
// stopped/created/restarting containers sit on the default bridge.
const LINUX = fixture('net-overview-linux.txt');

// Real Windows-branch shape: "ostype=…", then raw `docker network inspect` and
// `docker inspect` JSON between the markers (taken from Docker Desktop running Linux containers).
const WIN_JSON = fixture('net-overview-windows.txt');

describe('parseNetOverview (sh, tab lines)', () => {
  const ov = parseNetOverview(LINUX);

  test('networks: user ones first by member count, built-ins last', () => {
    expect(ov.windowsContainers).toBe(false);
    expect(ov.networks.map((n) => n.name)).toEqual([
      'smt-b-net',
      'smt-b-stack_default',
      'smt-b-int',
      'bridge',
      'host',
      'none',
    ]);
  });

  test('user-defined network with aliases', () => {
    const net = ov.networks.find((n) => n.name === 'smt-b-net')!;
    expect(net).toEqual({
      name: 'smt-b-net',
      driver: 'bridge',
      internal: false,
      project: '',
      subnets: ['10.213.7.0/24'],
      builtin: false,
      dns: true,
      members: [
        // short container id (12 hex) and the container's own name are dropped
        { name: 'smt-b-app', ip: '10.213.7.3', aliases: ['api'] },
        { name: 'smt-b-redis', ip: '10.213.7.2', aliases: ['cache'] },
      ],
    });
  });

  test('internal network and compose project network', () => {
    const int = ov.networks.find((n) => n.name === 'smt-b-int')!;
    expect(int.internal).toBe(true);
    expect(int.subnets).toEqual(['172.18.0.0/16']);
    expect(int.members).toEqual([{ name: 'smt-b-app', ip: '172.18.0.2', aliases: [] }]);
    const st = ov.networks.find((n) => n.name === 'smt-b-stack_default')!;
    expect(st.project).toBe('smt-b-stack');
    expect(st.members).toEqual([
      { name: 'smt-b-stack-db-1', ip: '172.19.0.2', aliases: ['db'] },
      { name: 'smt-b-stack-web-1', ip: '172.19.0.3', aliases: ['web'] },
    ]);
  });

  test('built-in networks: no DNS, not removable', () => {
    const [bridge, host, none] = ov.networks.slice(3);
    expect(bridge).toMatchObject({ builtin: true, dns: false, subnets: ['172.17.0.0/16'] });
    expect(bridge.members).toHaveLength(9);
    expect(host).toMatchObject({ driver: 'host', builtin: true, dns: false, members: [] });
    expect(none).toMatchObject({ driver: 'null', builtin: true, dns: false, members: [] });
  });

  test('containers: running flag, exposed ports, networks', () => {
    expect(ov.containers.map((c) => c.name)).toEqual([
      'smt-b-app',
      'smt-b-dead',
      'smt-b-loop',
      'smt-b-new',
      'smt-b-ok',
      'smt-b-paused',
      'smt-b-redis',
      'smt-b-sick',
      'smt-b-slow',
      'smt-b-stack-db-1',
      'smt-b-stack-web-1',
      'smt-b-starting',
      'smt-b-stopme',
    ]);
    const app = ov.containers[0];
    expect(app).toEqual({
      name: 'smt-b-app',
      running: true,
      networks: ['smt-b-int', 'smt-b-net'],
      exposed: ['53/udp', '80/tcp'],
    });
    expect(ov.containers.find((c) => c.name === 'smt-b-dead')).toEqual({
      name: 'smt-b-dead',
      running: false,
      networks: ['bridge'],
      exposed: [],
    });
  });

  test('running member on the default bridge has its address', () => {
    const bridge = ov.networks.find((n) => n.name === 'bridge')!;
    expect(bridge.members.find((m) => m.name === 'smt-b-ok')).toEqual({
      name: 'smt-b-ok',
      ip: '172.17.0.9',
      aliases: [],
    });
  });

  // Was a bug (fixed): Docker 29 prints "invalid IP" for {{$v.IPAddress}} of a stopped container; the parser passes it on as the member's ip instead of ''.
  test('stopped container on a network has no address', () => {
    const bridge = ov.networks.find((n) => n.name === 'bridge')!;
    expect(bridge.members.find((m) => m.name === 'smt-b-dead')!.ip).toBe('');
  });

  test('old docker: "<no value>" for a missing compose label (hand-written)', () => {
    const r = parseNetOverview('N\tweb\tbridge\tfalse\t<no value>\t\n__NETOV_OK__\n');
    expect(r.networks[0]).toMatchObject({ name: 'web', project: '', subnets: [], dns: true });
  });

  test('network with two subnets (IPv4 + IPv6, hand-written)', () => {
    const r = parseNetOverview(
      'N\tdual\tbridge\tfalse\t\t172.30.0.0/16 fd00:dead:beef::/48 \n__NETOV_OK__\n',
    );
    expect(r.networks[0].subnets).toEqual(['172.30.0.0/16', 'fd00:dead:beef::/48']);
  });

  test('member of a network that is not listed is still counted on the container', () => {
    const r = parseNetOverview(
      'C\t/x\ttrue\t\nM\tgone\t/x\t10.0.0.2\t \n__NETOV_OK__\n',
    );
    expect(r.containers[0].networks).toEqual(['gone']);
    expect(r.networks).toEqual([]);
  });

  test('empty docker', () => {
    expect(parseNetOverview('__NETOV_OK__\n')).toEqual({
      networks: [],
      containers: [],
      windowsContainers: false,
    });
  });

  test('no docker / no marker: throws', () => {
    expect(() => parseNetOverview('__NODOCKER__\n')).toThrow('Docker не установлен');
    expect(() => parseNetOverview('')).toThrow('Сервер не вернул сети Docker');
    expect(() => parseNetOverview(LINUX.replace('__NETOV_OK__', ''))).toThrow(
      'Сервер не вернул сети Docker',
    );
  });

  test('CRLF gives the same result', () => {
    expect(parseNetOverview(LINUX.replace(/\n/g, '\r\n'))).toEqual(ov);
  });
});

describe('parseNetOverview (Windows JSON branch)', () => {
  test('real JSON: same networks and members as the sh lines', () => {
    const ov = parseNetOverview(WIN_JSON);
    expect(ov.windowsContainers).toBe(false);
    expect(ov.networks.map((n) => [n.name, n.members.length])).toEqual([
      ['smt-b-net', 2],
      ['smt-b-int', 1],
      ['bridge', 1],
    ]);
    expect(ov.networks[0].members).toEqual([
      { name: 'smt-b-app', ip: '10.213.7.3', aliases: ['api'] },
      { name: 'smt-b-redis', ip: '10.213.7.2', aliases: ['cache'] },
    ]);
    expect(ov.networks[1].internal).toBe(true);
    // JSON has "" for a stopped container's address
    expect(ov.networks[2].members).toEqual([{ name: 'smt-b-dead', ip: '', aliases: [] }]);
    expect(ov.containers.find((c) => c.name === 'smt-b-redis')).toEqual({
      name: 'smt-b-redis',
      running: true,
      networks: ['smt-b-net'],
      exposed: ['6379/tcp'],
    });
  });

  test('CRLF from PowerShell', () => {
    const ov = parseNetOverview(WIN_JSON.replace(/\n/g, '\r\n'));
    expect(ov.networks).toHaveLength(3);
  });

  test('Windows containers: nat networks get DNS (hand-written in docker inspect JSON format)', () => {
    const nets = [
      {
        Name: 'nat',
        Driver: 'nat',
        Internal: false,
        Labels: {},
        IPAM: { Config: [{ Subnet: '172.25.160.0/20' }] },
      },
      { Name: 'none', Driver: 'null', Internal: false, Labels: null, IPAM: { Config: null } },
      {
        Name: 'shop_default',
        Driver: 'nat',
        Internal: false,
        Labels: { 'com.docker.compose.project': 'shop' },
        IPAM: { Config: [] },
      },
    ];
    const cts = [
      {
        Name: '/shop-iis-1',
        State: { Running: true },
        Config: { ExposedPorts: { '80/tcp': {} } },
        NetworkSettings: {
          Networks: {
            shop_default: {
              IPAddress: '172.25.170.12',
              Aliases: ['shop-iis-1', 'iis'],
              DNSNames: null,
            },
          },
        },
      },
      { Name: '/tmp', State: { Running: false }, Config: { ExposedPorts: null } },
    ];
    const out = [
      'ostype=windows',
      '__NETJSON__',
      JSON.stringify(nets, null, 4),
      '__CTJSON__',
      JSON.stringify(cts, null, 4),
      '__NETOV_OK__',
    ].join('\r\n');
    const ov = parseNetOverview(out);
    expect(ov.windowsContainers).toBe(true);
    expect(ov.networks.map((n) => [n.name, n.dns, n.builtin])).toEqual([
      ['shop_default', true, false],
      ['nat', true, true],
      ['none', false, true],
    ]);
    expect(ov.networks[0].project).toBe('shop');
    expect(ov.networks[0].members).toEqual([
      { name: 'shop-iis-1', ip: '172.25.170.12', aliases: ['iis'] },
    ]);
    expect(ov.containers.map((c) => [c.name, c.running, c.networks])).toEqual([
      ['shop-iis-1', true, ['shop_default']],
      ['tmp', false, []],
    ]);
  });

  test('broken JSON: treated as empty, still needs the marker', () => {
    const ov = parseNetOverview('__NETJSON__\nnot json\n__CTJSON__\n[]\n__NETOV_OK__');
    expect(ov.networks).toEqual([]);
    expect(() => parseNetOverview('__NETJSON__\n[]\n__CTJSON__\n[]\n')).toThrow(
      'Сервер не вернул сети Docker',
    );
  });
});

describe('NET_NAME', () => {
  test("Docker's network name rule", () => {
    expect(NET_NAME.test('smt-b-stack_default')).toBe(true);
    expect(NET_NAME.test('my.net')).toBe(true);
    expect(NET_NAME.test('-bad')).toBe(false);
    expect(NET_NAME.test('with space')).toBe(false);
    expect(NET_NAME.test('a'.repeat(63))).toBe(true);
    expect(NET_NAME.test('a'.repeat(64))).toBe(false);
  });
});
