import {
  daysTo,
  IPS_COMMAND,
  isIp,
  parseWhois,
  parseWhoisDate,
  registrable,
  serverIps,
  whoisCommand,
} from '@/lib/domains';
import type { Server } from '@/lib/servers';

// Real: whoisCommand(['example.com', 'google.ru', 'nic.uk']) in debian:12 with the whois package.
// nic.uk prints "Registrar:" with the value on the next line, so only the bare key gets through grep.
const REAL_WHOIS = `== example.com
   Registry Expiry Date: 2027-08-13T04:00:00Z
   Registrar: RESERVED-Internet Assigned Numbers Authority
== google.ru
registrar:     RU-CENTER-RU
paid-till:     2027-03-04T21:00:00Z
free-date:     2027-04-05
== nic.uk
    Registrar:
__WHOIS_OK__
`;

// Real: IPS_COMMAND in debian:12 (hostname -I, ip -o addr, net-tools ifconfig).
const REAL_IPS = `172.17.0.2

172.17.0.2
172.17.0.2
127.0.0.1
::1
`;

describe('whoisCommand', () => {
  test('only safe names, at most 20, quoted, with markers', () => {
    const c = whoisCommand(['ok.com', 'bad;rm -rf /', ...Array.from({ length: 30 }, (_, i) => `d${i}.ru`)]);
    expect(c).toContain(`echo "== ok.com"; timeout 12 whois 'ok.com'`);
    expect(c).not.toContain('bad;');
    expect(c.match(/^echo "== /gm)).toHaveLength(20);
    expect(c.startsWith('export LC_ALL=C')).toBe(true);
    expect(c.trim().endsWith('echo __WHOIS_OK__')).toBe(true);
  });
});

describe('parseWhoisDate', () => {
  test('formats seen in whois output', () => {
    expect(parseWhoisDate('2027-08-13T04:00:00Z')).toBe(Date.UTC(2027, 7, 13));
    expect(parseWhoisDate('2027.05.01')).toBe(Date.UTC(2027, 4, 1));
    expect(parseWhoisDate(' 2027/05/01 ')).toBe(Date.UTC(2027, 4, 1));
    expect(parseWhoisDate('10-Jun-2027')).toBe(Date.UTC(2027, 5, 10));
    expect(parseWhoisDate('5 September 2027')).toBe(Date.UTC(2027, 8, 5));
    expect(parseWhoisDate('15.03.2028')).toBe(Date.UTC(2028, 2, 15));
  });
  test('unknown values → null', () => {
    expect(parseWhoisDate('')).toBeNull();
    expect(parseWhoisDate('never')).toBeNull();
    expect(parseWhoisDate('10-Foo-2027')).toBeNull();
  });
});

describe('parseWhois', () => {
  test('real output: gTLD, .ru (free-date ignored), registrar on the next line', () => {
    expect(parseWhois(REAL_WHOIS)).toEqual({
      'example.com': {
        expires: Date.UTC(2027, 7, 13),
        registrar: 'RESERVED-Internet Assigned Numbers Authority',
        source: 'whois',
      },
      'google.ru': { expires: Date.UTC(2027, 2, 4), registrar: 'RU-CENTER-RU', source: 'whois' },
      'nic.uk': { expires: null, source: 'whois' },
    });
  });

  test('no whois on the server', () => {
    expect(parseWhois('__NO_WHOIS__\n')).toBe('no-whois');
  });

  test('empty / no marker: whatever was read so far (no throw)', () => {
    expect(parseWhois('')).toEqual({});
    expect(parseWhois('__WHOIS_OK__\n')).toEqual({});
    expect(parseWhois('== a.com\n')).toEqual({ 'a.com': { expires: null, source: 'whois' } });
  });

  // Was a bug (fixed): with CRLF every line is dropped (`^== (.+)$` and `(.+)$` without the m flag stop at \r) and the
  // result is {}. Low impact: the Linux whois client strips \r (checked in debian:12), echo lines are LF.
  test('CRLF', () => {
    expect(parseWhois(REAL_WHOIS.replace(/\n/g, '\r\n'))).toEqual(parseWhois(REAL_WHOIS));
  });

  test('hand-written (.uk / .de formats): unparsable first date, next key fills it; first registrar wins', () => {
    const out = `== example.co.uk
    Expiry date:  sometime
    Renewal date:  10-Jun-2027
    Registrar: Nominet UK
    Registrar: Other
== example.de
__WHOIS_OK__`;
    expect(parseWhois(out)).toEqual({
      'example.co.uk': { expires: Date.UTC(2027, 5, 10), registrar: 'Nominet UK', source: 'whois' },
      'example.de': { expires: null, source: 'whois' },
    });
  });
});

describe('server IPs', () => {
  test('IPS_COMMAND covers Linux, BusyBox and FreeBSD', () => {
    expect(IPS_COMMAND).toContain('hostname -I');
    expect(IPS_COMMAND).toContain('ifconfig');
  });

  test('real output: blank lines dropped, duplicates merged; IP host added without DNS', async () => {
    const server = { host: '203.0.113.7' } as Server;
    expect((await serverIps(server, REAL_IPS)).sort()).toEqual(['127.0.0.1', '172.17.0.2', '203.0.113.7', '::1']);
  });

  test('Windows CRLF output with IPv6', async () => {
    const server = { host: '' } as Server;
    const out = '10.0.0.4\r\n2001:db8::1\r\nfe80::1%12\r\n';
    expect(await serverIps(server, out)).toEqual(['10.0.0.4', '2001:db8::1']);
  });

  test('isIp / registrable / daysTo', () => {
    expect(isIp('192.168.0.1')).toBe(true);
    expect(isIp('2001:db8::1')).toBe(true);
    expect(isIp('example.com')).toBe(false);
    expect(registrable('a.b.example.co.uk')).toBe('example.co.uk');
    expect(registrable('www.Example.COM.')).toBe('example.com');
    expect(daysTo(Date.UTC(2027, 0, 11), Date.UTC(2027, 0, 1))).toBe(10);
  });
});
