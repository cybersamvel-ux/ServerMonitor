/// <reference types="jest" />
import { execFileSync } from 'child_process';

import { tr } from '@/lib/i18n';
import {
  forecast,
  formatMbit,
  formatRate,
  formatSpeed,
  groupConns,
  isMainIface,
  isPrivateIp,
  isVirtual,
  lastDays,
  parseTraffic,
  TRAFFIC_COMMAND,
  trafficCommand,
} from '@/lib/traffic';

// REAL: TRAFFIC_COMMAND in debian:12 (iproute2, --cap-add NET_ADMIN) with a bridge br0, its port d0 and
// a VLAN d0.100 on top; nc connections over 127.0.0.1:8080 and [::1]:9090, 3 MB pushed over lo
// between the two readings.
const DEBIAN = `__T1__ 1797585371108645113
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:   87312      13    0    0    0     0          0         0    87312      13    0    0    0     0       0          0
  eth0: 33829554   23802    0    0    0     0          0         0  1597444   21872    0    0    0     0       0          0
   br0:       0       0    0    0    0     0          0         0      774       9    0    0    0     0       0          0
    d0:       0       0    0    0    0     0          0         0     1132      14    0    0    0     0       0          0
d0.100:       0       0    0    0    0     0          0         0      140       2    0    0    0     0       0          0
__T2__ 1797585372111292223
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:  179336      20    0    0    0     0          0         0   179336      20    0    0    0     0       0          0
  eth0: 33829554   23802    0    0    0     0          0         0  1597444   21872    0    0    0     0       0          0
   br0:       0       0    0    0    0     0          0         0      844      10    0    0    0     0       0          0
    d0:       0       0    0    0    0     0          0         0     1202      15    0    0    0     0       0          0
d0.100:       0       0    0    0    0     0          0         0      140       2    0    0    0     0       0          0
__SLAVES__
d0
d0.100
__SS__
124416 0       127.0.0.1:8080  127.0.0.1:54672
0      1722880 127.0.0.1:54672 127.0.0.1:8080
0      0       127.0.0.1:57334 127.0.0.1:8080
0      0       127.0.0.1:8080  127.0.0.1:57334
0      0           [::1]:9090      [::1]:36288
0      0           [::1]:36288     [::1]:9090
`;

// REAL: TRAFFIC_COMMAND in alpine:3 — BusyBox `date +%s%N` prints whole seconds, no ss (BusyBox
// netstat finds no established connections), no bridge ports.
const ALPINE = `__T1__ 1797585376
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
  eth0:     152       2    0    0    0     0          0         0       42       1    0    0    0     0       0          0
__T2__ 1797585377
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
  eth0:     432       6    0    0    0     0          0         0       84       2    0    0    0     0       0          0
__SLAVES__
__SS__
`;

// HAND-WRITTEN: FreeBSD — what the dev() awk makes of `netstat -ibn -f link` ("name: Ibytes 0 0 0 0 0 0 0 Obytes")
// and of `sockstat -46c -P tcp` ("0 0 LOCAL FOREIGN"; IPv6 without brackets).
const FREEBSD = `__T1__ 1797585400123456789
em0: 1000000 0 0 0 0 0 0 0 500000
lo0: 2048 0 0 0 0 0 0 0 2048
__T2__ 1797585401123456789
em0: 1250000 0 0 0 0 0 0 0 750000
lo0: 2048 0 0 0 0 0 0 0 2048
__SLAVES__
__SS__
0 0 192.0.2.10:22 203.0.113.5:51000
0 0 2001:db8::10:443 2001:db8:1::77:60123
`;

// HAND-WRITTEN: Windows (PowerShell section of the command), CRLF; adapter names with spaces already
// turned into "_", Get-NetTCPConnection addresses unbracketed.
const WINDOWS = [
  '__T1__ 1797585500000000000',
  'Ethernet_2: 5000000 0 0 0 0 0 0 0 1000000',
  'Подключение_по_локальной_сети: 10 0 0 0 0 0 0 0 20',
  '__T2__ 1797585501000000000',
  'Ethernet_2: 5100000 0 0 0 0 0 0 0 1050000',
  'Подключение_по_локальной_сети: 10 0 0 0 0 0 0 0 20',
  '__SS__',
  '0 0 192.168.1.5:3389 198.51.100.4:50432',
  '0 0 fe80::1c2b:3a4d:5e6f:7a8b%12:445 fe80::9:139',
  '',
].join('\r\n');

describe('TRAFFIC_COMMAND / trafficCommand', () => {
  test('reads counters twice around a 1 s sleep and marks the sections', () => {
    for (const m of ['__T1__', '__T2__', 'sleep 1', '__SLAVES__', '__SS__', '/proc/net/dev', 'ss -Htn'])
      expect(TRAFFIC_COMMAND).toContain(m);
    expect(trafficCommand()).toBe(TRAFFIC_COMMAND);
    expect(trafficCommand({ family: 'windows' } as never)).toMatch(/powershell/i);
  });
});

describe('parseTraffic', () => {
  test('debian: interfaces, per-second rates, nested ports and connections', () => {
    const s = parseTraffic({ stdout: DEBIAN });
    expect(s.ifaces.map((i) => i.name)).toEqual(['lo', 'eth0', 'br0', 'd0', 'd0.100']);
    expect(s.ifaces[1]).toEqual({ name: 'eth0', rx: 33829554, tx: 1597444 });
    const dt = 1.00264711; // T2 - T1 in seconds
    expect(s.rates.lo.rx).toBeCloseTo((179336 - 87312) / dt, 0);
    expect(s.rates.lo.tx).toBeCloseTo((179336 - 87312) / dt, 0);
    expect(s.rates.br0.tx).toBeCloseTo(70 / dt, 2);
    expect(s.rates.eth0).toEqual({ rx: 0, tx: 0 });
    expect(s.nested).toEqual(['d0', 'd0.100']);
    expect(s.conns).toHaveLength(6);
    expect(s.conns![0]).toEqual({
      local: '127.0.0.1',
      localPort: 8080,
      peer: '127.0.0.1:54672',
      peerIp: '127.0.0.1',
    });
    expect(s.conns![4]).toEqual({ local: '::1', localPort: 9090, peer: '[::1]:36288', peerIp: '::1' });
    expect(typeof s.at).toBe('number');
  });

  test('alpine: busybox whole-second stamps, no connections', () => {
    const s = parseTraffic({ stdout: ALPINE });
    expect(s.rates.eth0).toEqual({ rx: 280, tx: 42 });
    expect(s.rates.lo).toEqual({ rx: 0, tx: 0 });
    expect(s.nested).toEqual([]);
    expect(s.conns).toEqual([]);
  });

  test('freebsd: netstat rows and unbracketed IPv6 sockstat addresses', () => {
    const s = parseTraffic({ stdout: FREEBSD });
    expect(s.ifaces).toEqual([
      { name: 'em0', rx: 1250000, tx: 750000 },
      { name: 'lo0', rx: 2048, tx: 2048 },
    ]);
    expect(s.rates.em0.rx).toBeCloseTo(250000, 0);
    expect(s.rates.em0.tx).toBeCloseTo(250000, 0);
    expect(s.conns![1]).toEqual({
      local: '2001:db8::10',
      localPort: 443,
      peer: '2001:db8:1::77:60123',
      peerIp: '2001:db8:1::77',
    });
  });

  test('windows output with CRLF: non-ASCII adapter names, scoped IPv6', () => {
    const s = parseTraffic({ stdout: WINDOWS });
    expect(s.ifaces.map((i) => i.name)).toEqual(['Ethernet_2', 'Подключение_по_локальной_сети']);
    expect(s.rates.Ethernet_2.rx).toBeCloseTo(100000, 0);
    expect(s.rates.Ethernet_2.tx).toBeCloseTo(50000, 0);
    expect(s.nested).toEqual([]);
    expect(s.conns).toEqual([
      { local: '192.168.1.5', localPort: 3389, peer: '198.51.100.4:50432', peerIp: '198.51.100.4' },
      { local: 'fe80::1c2b:3a4d:5e6f:7a8b%12', localPort: 445, peer: 'fe80::9:139', peerIp: 'fe80::9' },
    ]);
  });

  test('CRLF version of the real debian output parses the same', () => {
    const lf = parseTraffic({ stdout: DEBIAN });
    const crlf = parseTraffic({ stdout: DEBIAN.replace(/\n/g, '\r\n') });
    expect(crlf.ifaces).toEqual(lf.ifaces);
    expect(crlf.rates).toEqual(lf.rates);
    expect(crlf.nested).toEqual(lf.nested);
    expect(crlf.conns).toEqual(lf.conns);
  });

  test('no ss/sockstat/netstat → conns null', () => {
    const s = parseTraffic({ stdout: ALPINE.replace('__SS__\n', '__SS__\n__NOSS__\n') });
    expect(s.conns).toBeNull();
    expect(s.ifaces).toHaveLength(2);
  });

  test('IPv4-mapped IPv6 peer loses its ::ffff: prefix (hand-written ss line)', () => {
    const s = parseTraffic({
      stdout: ALPINE.replace('__SS__\n', '__SS__\n0      0      [::ffff:172.17.0.2]:22 [::ffff:198.51.100.9]:40000\n'),
    });
    expect(s.conns).toEqual([
      { local: '172.17.0.2', localPort: 22, peer: '[::ffff:198.51.100.9]:40000', peerIp: '198.51.100.9' },
    ]);
  });

  test('counter reset between readings gives 0, not a negative speed; missing stamps fall back to 1 s', () => {
    const out = `__T1__\nlo: 500 0 0 0 0 0 0 0 900\n__T2__\nlo: 100 0 0 0 0 0 0 0 1900\n__SLAVES__\n__SS__\n`;
    expect(parseTraffic({ stdout: out }).rates.lo).toEqual({ rx: 0, tx: 1000 });
  });

  test('interface only in the second reading has no rate', () => {
    const out = ALPINE.replace(/(__T2__[^]*?)(__SLAVES__)/, '$1  wg0: 9 0 0 0 0 0 0 0 9\n$2');
    const s = parseTraffic({ stdout: out });
    expect(s.ifaces.map((i) => i.name)).toContain('wg0');
    expect(s.rates.wg0).toBeUndefined();
  });

  test('empty output', () => {
    const s = parseTraffic({ stdout: '' });
    expect(s.ifaces).toEqual([]);
    expect(s.rates).toEqual({});
    expect(s.nested).toEqual([]);
    expect(s.conns).toEqual([]);
  });
});

describe('interface / address helpers', () => {
  test('isMainIface and isVirtual', () => {
    expect(['lo', 'lo0', 'veth35d8eec', 'Loopback_Pseudo-Interface_1'].map(isMainIface)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(['eth0', 'em0', 'Ethernet_2'].every(isMainIface)).toBe(true);
    expect(['docker0', 'br-1a2b', 'wg0', 'tailscale0', 'vEthernet_(WSL)'].every(isVirtual)).toBe(true);
    expect(isVirtual('eth0')).toBe(false);
  });

  test('isPrivateIp', () => {
    for (const ip of ['10.0.0.1', '127.0.0.1', '192.168.1.5', '172.16.0.1', '172.31.255.1', '169.254.1.1', '::1', 'fe80::1', 'fd00::1'])
      expect(isPrivateIp(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '2001:db8::1', '203.0.113.7'])
      expect(isPrivateIp(ip)).toBe(false);
  });

  test('formatRate / formatMbit', () => {
    expect(formatRate(512)).toBe(`512 ${tr('Б/с', 'B/s')}`);
    expect(formatRate(1536)).toBe(`${tr('1,5', '1.5')} ${tr('КБ/с', 'KB/s')}`);
    expect(formatRate(50 * 1024 * 1024)).toBe(`50 ${tr('МБ/с', 'MB/s')}`);
    expect(formatMbit(125000)).toBe(`${tr('1,0', '1.0')} ${tr('Мбит/с', 'Mbit/s')}`);
    expect(formatMbit(12_500_000)).toBe(`100 ${tr('Мбит/с', 'Mbit/s')}`);
  });
});

describe('listening ports', () => {
  // HAND-WRITTEN `ss -Htlnp` lines: with a program, without one, IPv6.
  const SS = `LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=812,fd=6),("nginx",pid=811,fd=6))
LISTEN 0 4096 [::]:49000 [::]:* users:(("my app",pid=9,fd=3))
LISTEN 0 4096 127.0.0.1:6379 0.0.0.0:*`;

  test('the shell part names the port and its program', () => {
    let out: string;
    try {
      const part = TRAFFIC_COMMAND.slice(TRAFFIC_COMMAND.indexOf('echo __LISTEN__'));
      out = execFileSync('bash', ['-c', `ss() { cat <<'X'\n${SS}\nX\n}\n${part}`], {
        encoding: 'utf8',
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOENT') return; // no bash here
      throw e;
    }
    const s = parseTraffic({ stdout: `__SS__\n${out}` });
    expect([...s.listen!].sort((a, b) => a[0] - b[0])).toEqual([
      [443, 'nginx'],
      [6379, ''],
      [49000, 'my app'],
    ]);
  });

  const conn = (localPort: number, peer: string) => ({
    local: '10.0.0.1',
    localPort,
    peer,
    peerIp: peer.slice(0, peer.lastIndexOf(':')),
  });
  const conns = [
    conn(443, '198.51.100.1:50000'),
    conn(443, '198.51.100.1:50001'),
    conn(49000, '198.51.100.2:50000'),
    conn(20000, '198.51.100.3:5432'),
    conn(443, '127.0.0.1:50000'),
  ];

  test('a service on a high port is incoming, a low outgoing port is not', () => {
    const g = groupConns({ conns, listen: new Map([[443, 'nginx'], [49000, 'my app']]) });
    expect([g.total, g.incoming, g.outgoing]).toEqual([4, 3, 1]);
    expect(g.services).toEqual([
      { port: 443, name: 'HTTPS', count: 2 },
      { port: 49000, name: 'my app', count: 1 },
    ]);
    expect(g.peers[0]).toEqual({ ip: '198.51.100.1', count: 2, uses: ['HTTPS'], opened: [] });
    expect(g.peers[2]).toMatchObject({ uses: [], opened: ['PostgreSQL'] });
  });

  test('without the list the port range decides', () => {
    expect(groupConns({ conns, listen: null }).incoming).toBe(3);
    expect(groupConns({ conns: null, listen: null }).total).toBe(0);
    expect(parseTraffic({ stdout: DEBIAN }).listen).toBeNull();
  });
});

describe('billing period', () => {
  const at = (iso: string) => new Date(`${iso}T00:00:00`).getTime();
  const p = { used: 100, periodStart: '2026-12-01', periodEnd: '2026-12-31', since: 0 };

  test('forecast goes on at the pace seen so far', () => {
    expect(forecast(p, at('2026-12-11'))).toBeCloseTo(300, 0);
    // Counted for 10 days of a period that is 20 days old: only what is left is added.
    expect(forecast({ ...p, since: at('2026-12-11') }, at('2026-12-21'))).toBeCloseTo(200, 0);
    expect(forecast(p, at('2026-12-01') + 3600_000)).toBeNull();
  });

  test('days the agent was off are shown as empty', () => {
    const days = [
      { date: '2026-11-29', rx: 1, tx: 1 },
      { date: '2026-12-02', rx: 2, tx: 2 },
    ];
    expect(lastDays(days, 14).map((d) => [d.date, d.rx])).toEqual([
      ['2026-11-29', 1],
      ['2026-11-30', 0],
      ['2026-12-01', 0],
      ['2026-12-02', 2],
    ]);
    expect(lastDays(days, 2)).toHaveLength(2);
    expect(lastDays([], 14)).toEqual([]);
  });

  test('speed takes the unit that fits', () => {
    expect(formatSpeed(500)).toMatch(/^4 (Кбит|Kbit)/);
    expect(formatSpeed(125_000)).toMatch(/^1[.,]0 (Мбит|Mbit)/);
    expect(formatSpeed(125_000_000)).toMatch(/^1[.,]0 (Гбит|Gbit)/);
  });
});
