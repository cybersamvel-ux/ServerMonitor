import {
  daysTo,
  hostState,
  isCloudflare,
  isPublicIp,
  isSharedZone,
  judge,
  IPS_COMMAND,
  isIp,
  parseRdap,
  parseWhois,
  parseWhoisDate,
  registrable,
  reminderTimes,
  serverIps,
  whoisCommand,
} from '@/lib/domains';
import { toAscii, toUnicode } from '@/lib/idn';
import type { Server } from '@/lib/servers';
import { parseDomainList } from '@/lib/site-batch';
import { parseFoundSites } from '@/lib/site-discovery';
import { validDomain } from '@/lib/ssl';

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
    const c = whoisCommand([
      'ok.com',
      'bad;rm -rf /',
      ...Array.from({ length: 30 }, (_, i) => `d${i}.ru`),
    ]);
    expect(c).toContain(`one 'ok.com' &`);
    expect(c).not.toContain('bad;');
    expect(c.match(/^one '/gm)).toHaveLength(20);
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
    });
  });

  test('no whois on the server', () => {
    expect(parseWhois('__NO_WHOIS__\n')).toBe('no-whois');
  });

  test('empty / no marker / silence: nothing is known (no throw)', () => {
    expect(parseWhois('')).toEqual({});
    expect(parseWhois('__WHOIS_OK__\n')).toEqual({});
    expect(parseWhois('== a.com\n\n')).toEqual({});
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
    });
  });
});

describe('what registries say', () => {
  // Real lines: whois.tcinet.ru, whois.nic.kz, whois.denic.de.
  test('.ru, .kz with dots, a registry without the date, a free name', () => {
    const out = `== google.ru
domain:        GOOGLE.RU
state:         REGISTERED, DELEGATED, VERIFIED
registrar:     RU-CENTER-RU
paid-till:     2027-03-04T21:00:00Z
== google.kz
Domain Name............: google.kz
Expiration date........: 2027-06-06 19:00:00 (GMT+0:00)
Domain status..........: ok - Normal state.
Current Registrar......: KAZNIC
== google.de
Domain: google.de
Status: connect
== gone.ru
__FREE__
== off.ru
domain:        OFF.RU
state:         REGISTERED, NOT DELEGATED, UNVERIFIED
paid-till:     2027-01-01T21:00:00Z
__WHOIS_OK__`;
    expect(parseWhois(out)).toEqual({
      'google.ru': { expires: Date.UTC(2027, 2, 4), registrar: 'RU-CENTER-RU', source: 'whois' },
      'google.kz': { expires: Date.UTC(2027, 5, 6), registrar: 'KAZNIC', source: 'whois' },
      'google.de': { expires: null, source: 'whois' },
      'gone.ru': { expires: null, source: 'whois', state: 'free' },
      'off.ru': { expires: Date.UTC(2027, 0, 1), source: 'whois', state: 'hold' },
    });
  });

  test('RDAP: date, registrar, switched off', () => {
    const j = {
      events: [{ eventAction: 'expiration', eventDate: '2027-08-13T04:00:00Z' }],
      status: ['client transfer prohibited', 'server hold'],
      entities: [
        {
          roles: ['registrar'],
          vcardArray: ['vcard', [['fn', {}, 'text', 'Some Registrar']]] as never,
        },
      ],
    };
    expect(parseRdap(j)).toEqual({
      expires: Date.UTC(2027, 7, 13, 4),
      registrar: 'Some Registrar',
      source: 'rdap',
      state: 'hold',
    });
    expect(parseRdap({ status: ['redemption period', 'pending delete'] }).state).toBe('redemption');
    expect(parseRdap({ status: ['client transfer prohibited'] })).toEqual({
      expires: null,
      source: 'rdap',
    });
  });

  test('reminders: 14 and 3 days ahead, not in the past', () => {
    const end = new Date(2027, 4, 20, 3).getTime();
    expect(reminderTimes(end, new Date(2027, 4, 1).getTime())).toEqual([
      { days: 14, at: new Date(2027, 4, 6, 10).getTime() },
      { days: 3, at: new Date(2027, 4, 17, 10).getTime() },
    ]);
    expect(reminderTimes(end, new Date(2027, 4, 10).getTime()).map((x) => x.days)).toEqual([3]);
    expect(reminderTimes(end, end)).toEqual([]);
  });
});

describe('where it points', () => {
  const view = (a: string[], aaaa: string[], mine: string[]) =>
    hostState({ a, aaaa, cname: [], failed: false, broken: false, ...judge(a, aaaa, mine) });
  const me = ['203.0.113.7', '10.0.0.2', '2001:db8::7'];

  test('this server, another, both, Cloudflare, nowhere', () => {
    expect(view(['203.0.113.7'], [], me)).toBe('here');
    expect(view(['203.0.113.7'], ['2001:db8::7'], me)).toBe('here');
    expect(view(['203.0.113.7'], ['2001:db8::9'], me)).toBe('mixed');
    expect(judge(['203.0.113.7'], ['2001:db8::9'], me).stray).toEqual(['2001:db8::9']);
    expect(view(['198.51.100.1'], [], me)).toBe('other');
    expect(view(['104.21.10.137'], ['2606:4700:3030::6815:a89'], me)).toBe('cdn');
    expect(view(['188.114.96.0'], ['2a06:98c1:3120::'], me)).toBe('cdn');
    expect(view([], [], me)).toBe('none');
    // Only the inside address is known.
    expect(view(['198.51.100.1'], [], ['10.0.0.2'])).toBe('unknown');
  });

  test('address ranges', () => {
    expect(isCloudflare('172.67.1.1')).toBe(true);
    expect(isCloudflare('172.16.0.1')).toBe(false);
    expect(isPublicIp('172.67.1.1')).toBe(true);
    for (const ip of ['172.16.0.1', '100.64.1.1', 'fc00:1::1', 'fe80::1', '::1'])
      expect(isPublicIp(ip)).toBe(false);
  });
});

describe('names', () => {
  test('national letters both ways', () => {
    const pairs = [
      ['пример.рф', 'xn--e1afmkfd.xn--p1ai'],
      ['президент.рф', 'xn--d1abbgf6aiiy.xn--p1ai'],
      ['bücher.de', 'xn--bcher-kva.de'],
      ['münchen-ost.de', 'xn--mnchen-ost-9db.de'],
      ['例え.jp', 'xn--r8jz45g.jp'],
      ['example.com', 'example.com'],
    ];
    for (const [u, a] of pairs) {
      expect(toAscii(u)).toBe(a);
      expect(toUnicode(a)).toBe(u);
    }
    expect(toAscii('Пример.РФ')).toBe('xn--e1afmkfd.xn--p1ai');
    expect(toUnicode('xn--!!.com')).toBe('xn--!!.com');
  });

  test('a list from the field', () => {
    expect(parseDomainList('https://Пример.рф/x, shop.example.com:8080 bad_')).toEqual({
      domains: ['xn--e1afmkfd.xn--p1ai', 'shop.example.com', 'bad_'],
      bad: ['bad_'],
    });
    expect(validDomain('a.xn--p1ai')).toBe(true);
    expect(validDomain('10.0.0.1')).toBe(false);
  });

  test('the part that is registered', () => {
    expect(registrable('a.b.com.sg')).toBe('b.com.sg');
    expect(registrable('x.msk.ru')).toBe('x.msk.ru');
    expect(registrable('a.x.ru')).toBe('x.ru');
    expect(isSharedZone('1-2-3-4.sslip.io')).toBe(true);
    expect(isSharedZone('me.github.io')).toBe(true);
    expect(isSharedZone('mygithub.io')).toBe(false);
  });

  test('www is kept when asked for', () => {
    const out = 'caddy\texample.com\t2\ncaddy\twww.example.com\t2\n__FOUND_OK__';
    expect(parseFoundSites(out).map((s) => s.host)).toEqual(['example.com']);
    expect(parseFoundSites(out, true).map((s) => s.host)).toEqual([
      'example.com',
      'www.example.com',
    ]);
  });
});

describe('server IPs', () => {
  test('IPS_COMMAND covers Linux, BusyBox and FreeBSD', () => {
    expect(IPS_COMMAND).toContain('hostname -I');
    expect(IPS_COMMAND).toContain('ifconfig');
  });

  test('real output: blank lines dropped, duplicates merged; IP host added without DNS', async () => {
    const server = { host: '203.0.113.7' } as Server;
    expect((await serverIps(server, REAL_IPS)).sort()).toEqual([
      '127.0.0.1',
      '172.17.0.2',
      '203.0.113.7',
      '::1',
    ]);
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
