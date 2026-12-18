import fs from 'fs';
import path from 'path';

import { DISCOVER_SITES_COMMAND, parseFoundSites, urlHost } from '@/lib/site-discovery';

// Real: DISCOVER_SITES_COMMAND in debian:12 with nginx (default site, example.com with a 80→443
// redirect, a catch-all with "_", localhost, an IP, a wildcard and *.internal), Apache on :8081
// (shop.example.org + aliases), a Caddyfile (global block, snippet, two-name site, http:// site, ":9000"),
// and /etc/letsencrypt/live/example.com.
const DEBIAN = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'site-discovery', 'debian-found.txt'),
  'utf8',
);

const urls = (s: ReturnType<typeof parseFoundSites>) => s.map((x) => x.url);

describe('parseFoundSites', () => {
  test('real Debian output', () => {
    expect(parseFoundSites(DEBIAN)).toEqual([
      { host: 'cloud.example.net', url: 'https://cloud.example.net', source: 'caddy' },
      { host: 'example.com', url: 'https://example.com', source: 'nginx' },
      { host: 'files.example.net', url: 'https://files.example.net', source: 'caddy' },
      { host: 'plain.example.net', url: 'http://plain.example.net', source: 'caddy' },
      { host: 'shop.example.org', url: 'http://shop.example.org', source: 'apache' },
      { host: 'shop2.example.org', url: 'http://shop2.example.org', source: 'apache' },
    ]);
  });

  test('dropped: "_", localhost, IPs, wildcards, .internal/.local, bare ports, www twins', () => {
    const hosts = parseFoundSites(DEBIAN).map((s) => s.host);
    for (const h of ['_', 'localhost', '10.0.0.1', '172.17.0.2', '*.wild.example.com', 'app.internal', ':9000', 'www.example.com', 'www.shop.example.org'])
      expect(hosts).not.toContain(h);
  });

  test('www.x is kept when x itself is not served; certificate of x makes www.x https', () => {
    const out = 'nginx\twww.only.example\t0\ncert\tonly.example\n__FOUND_OK__\n';
    expect(parseFoundSites(out)).toEqual([
      { host: 'www.only.example', url: 'https://www.only.example', source: 'nginx' },
    ]);
  });

  test('ports: 443 means https, other ports are kept in the URL, quotes stripped', () => {
    const out = [
      'traefik\tapp.example.com\t2',
      'nginx\t"dev.example.com:8080"\t0',
      'nginx\tSecure.Example.com:443\t0',
      'caddy\thttps://x.example.com/path\t2',
      'caddy\thttp://y.example.com:8081\t2',
      '__FOUND_OK__',
    ].join('\n');
    expect(urls(parseFoundSites(out))).toEqual([
      'https://app.example.com',
      'http://dev.example.com:8080',
      'https://secure.example.com',
      'https://x.example.com',
      'http://y.example.com:8081',
    ]);
  });

  // Was a bug (fixed): a Caddy site "name:8443" (no http://) gets automatic HTTPS on that port, but the parser makes it http://.
  test('Caddy domain with a non-80 port is https', () => {
    expect(urls(parseFoundSites('caddy\tapi.example.com:8443\t2\n__FOUND_OK__'))).toEqual([
      'https://api.example.com:8443',
    ]);
  });

  test('HTTPS block wins over the plain-HTTP block of the same name in any order', () => {
    const a = parseFoundSites('nginx\ta.example.com\t1\nnginx\ta.example.com\t0\n__FOUND_OK__');
    const b = parseFoundSites('nginx\ta.example.com\t0\nnginx\ta.example.com\t1\n__FOUND_OK__');
    expect(urls(a)).toEqual(['https://a.example.com']);
    expect(urls(b)).toEqual(['https://a.example.com']);
  });

  test('CRLF output', () => {
    expect(parseFoundSites(DEBIAN.replace(/\n/g, '\r\n'))).toEqual(parseFoundSites(DEBIAN));
  });

  test('nothing found, and no marker', () => {
    expect(parseFoundSites('__FOUND_OK__\n')).toEqual([]);
    expect(() => parseFoundSites('')).toThrow(/\S/);
    expect(() => parseFoundSites('nginx\texample.com\t1\n')).toThrow(/\S/);
  });

  test('IDN in punycode passes, raw unicode name is dropped', () => {
    const out = 'nginx\txn--e1afmkfd.xn--p1ai\t1\nnginx\tпример.рф\t1\n__FOUND_OK__';
    expect(urls(parseFoundSites(out))).toEqual(['https://xn--e1afmkfd.xn--p1ai']);
  });
});

describe('DISCOVER_SITES_COMMAND / urlHost', () => {
  test('command ends with the marker', () => {
    expect(DISCOVER_SITES_COMMAND.trim().endsWith('echo __FOUND_OK__')).toBe(true);
  });
  test('urlHost strips www and lowercases; bad URL → ""', () => {
    expect(urlHost('https://WWW.Example.com:8443/x')).toBe('example.com');
    expect(urlHost('not a url')).toBe('');
  });
});
