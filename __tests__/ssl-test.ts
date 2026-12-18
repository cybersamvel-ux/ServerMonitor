import fs from 'fs';
import path from 'path';

import {
  certLevel,
  daysLeft,
  parseOpensslDate,
  parsePrecheck,
  parseScan,
  selfTlsProxy,
} from '@/lib/ssl';

// Real: SCAN_COMMAND in debian:12 (OpenSSL 3) with nginx + Apache running, a self-signed cert placed in
// /etc/letsencrypt/live/example.com (cert.pem + fullchain.pem, SAN with an IP), the Debian snakeoil
// cert (referenced by nginx snippets and Apache default-ssl) and /etc/ssl/sm/self.pem with
// O = "Acme, Inc" and no SAN. nginx serves example.com on :443. No certbot, no docker.
const DEBIAN = fs.readFileSync(path.join(__dirname, 'fixtures', 'ssl', 'debian-scan.txt'), 'utf8');

const EX_FP =
  '9F:34:48:EB:9D:C1:2D:20:B5:61:E0:EE:85:18:46:08:B4:3A:E0:79:3A:C0:C9:E7:99:EF:AB:C1:99:4B:58:40';

// Hand-written from openssl x509 / systemctl / docker ps formats: a Let's Encrypt cert renewed on disk
// while nginx still serves the old copy, certbot timer, docker proxies and a cert in a container volume.
const LE = `certbot=1
timer=certbot.timer enabled
timer=snap.certbot.renew.timer disabled
web=nginx
docker=1
proxy traefik traefik:v3.1
proxy npm jc21/nginx-proxy-manager:latest
== /etc/letsencrypt/live/shop.example.org/cert.pem
src=certbot nginx
subject=CN = shop.example.org
issuer=C = US, O = Let's Encrypt, CN = R11
notBefore=Nov  1 10:00:00 2026 GMT
notAfter=Jan 30 10:00:00 2027 GMT
sha256 Fingerprint=AA:AA
san=DNS:shop.example.org,DNS:www.shop.example.org
served=notAfter=Dec  5 10:00:00 2026 GMT|sha256 Fingerprint=BB:BB|subject=CN = shop.example.org|
== /srv/npm/letsencrypt/live/npm-1/fullchain.pem
src=docker:npm docker:npm-old
subject=CN = app.example.org
issuer=C = US, O = Google Trust Services, CN = WR1
notBefore=Dec  1 00:00:00 2026 GMT
notAfter=Mar  1 00:00:00 2027 GMT
sha256 Fingerprint=CC:CC
san=DNS:app.example.org
== served:8443:_
src=served
subject=CN = app.example.org
issuer=C = US, O = Google Trust Services, CN = WR1
notBefore=Dec  1 00:00:00 2026 GMT
notAfter=Mar  1 00:00:00 2027 GMT
sha256 Fingerprint=CC:CC
san=DNS:app.example.org
probed=12 ports=443,8443 domains=4
__SSL_OK__
`;

describe('parseOpensslDate', () => {
  test('openssl formats, padded day, garbage', () => {
    expect(parseOpensslDate('Mar 18 09:05:51 2027 GMT')).toBe(Date.UTC(2027, 2, 18, 9, 5, 51));
    expect(parseOpensslDate('Nov  1 10:00:00 2026 GMT')).toBe(Date.UTC(2026, 10, 1, 10, 0, 0));
    expect(parseOpensslDate('')).toBe(0);
    expect(parseOpensslDate('Mär 18 09:05:51 2027 GMT')).toBe(0);
    expect(parseOpensslDate('2027-03-18')).toBe(0);
  });
});

describe('parseScan', () => {
  const info = parseScan(DEBIAN);

  test('real Debian: flags', () => {
    expect(info).toMatchObject({
      certbot: false,
      autoRenew: false,
      timerUnit: null,
      webServer: 'nginx',
      docker: false,
      proxies: [],
      probe: { count: 8, ports: ['443'], domains: 7 },
    });
  });

  test('real Debian: cert.pem, fullchain.pem and the served copy merge into one cert', () => {
    expect(info.certs.map((c) => c.path)).toEqual([
      '/etc/ssl/sm/self.pem',
      '/etc/letsencrypt/live/example.com/cert.pem',
      '/etc/ssl/certs/ssl-cert-snakeoil.pem',
    ]);
    const ex = info.certs[1];
    expect(ex).toMatchObject({
      certbotName: 'example.com',
      subject: 'CN = example.com',
      selfSigned: true,
      domains: ['example.com', 'www.example.com'],
      notBefore: Date.UTC(2026, 11, 18, 9, 5, 51),
      notAfter: Date.UTC(2027, 2, 18, 9, 5, 51),
      fingerprint: EX_FP,
      servedPort: 443,
    });
    expect([...ex.sources].sort()).toEqual(['certbot', 'nginx', 'served']);
    expect(ex.staleServed).toBeUndefined();
  });

  test('real Debian: no SAN → CN is the domain; quoted O with a comma', () => {
    const self = info.certs[0];
    expect(self.domains).toEqual(['internal.example.net']);
    expect(self.subject).toBe('C = RU, O = "Acme, Inc", CN = internal.example.net');
    expect(self.selfSigned).toBe(true);
    expect(self.sources).toEqual(['nginx']);
    expect(self.certbotName).toBeUndefined();
    expect(certLevel(self, Date.UTC(2026, 11, 18))).toBe('info');
  });

  // Was a bug (fixed): nginx answers the snakeoil cert's SNI name with the example.com cert (a different cert, not an
  // older copy), yet the snakeoil cert gets staleServed — the "reload the web server" warning is false.
  test('a different certificate served for the name is not "stale"', () => {
    const snake = info.certs.find((c) => c.path.includes('snakeoil'))!;
    expect(snake.staleServed).toBeUndefined();
  });

  test('Let’s Encrypt, timers, proxies, stale served copy, docker volume + served merge', () => {
    const r = parseScan(LE);
    expect(r).toMatchObject({
      certbot: true,
      autoRenew: true,
      timerUnit: 'certbot.timer',
      webServer: 'nginx',
      docker: true,
      proxies: [
        { name: 'traefik', image: 'traefik:v3.1' },
        { name: 'npm', image: 'jc21/nginx-proxy-manager:latest' },
      ],
      probe: { count: 12, ports: ['443', '8443'], domains: 4 },
    });
    expect(r.certs).toHaveLength(2);
    const [shop, app] = r.certs;
    expect(shop).toMatchObject({
      issuerLabel: "Let's Encrypt",
      selfSigned: false,
      certbotName: 'shop.example.org',
      staleServed: { notAfter: Date.UTC(2026, 11, 5, 10, 0, 0) },
    });
    expect(app).toMatchObject({
      path: '/srv/npm/letsencrypt/live/npm-1/fullchain.pem',
      issuerLabel: 'Google',
      containers: ['npm', 'npm-old'],
      servedPort: 8443,
    });
    expect(app.sources).toEqual(['docker', 'served']);
    const now = Date.UTC(2026, 11, 18);
    expect(daysLeft(shop, now)).toBe(43);
    expect(certLevel(shop, now)).toBe('ok');
    expect(certLevel(shop, Date.UTC(2027, 0, 20))).toBe('warning');
    expect(certLevel(shop, Date.UTC(2027, 0, 27))).toBe('critical');
    expect(certLevel(shop, Date.UTC(2027, 1, 1))).toBe('expired');
  });

  test('timer disabled only: unit offered, no auto-renew; cron line turns it on', () => {
    expect(parseScan('certbot=1\ntimer=certbot.timer disabled\n__SSL_OK__')).toMatchObject({
      autoRenew: false,
      timerUnit: 'certbot.timer',
    });
    expect(parseScan('certbot=1\ntimer=cron off\ncron=1\n__SSL_OK__')).toMatchObject({
      autoRenew: true,
      timerUnit: 'cron',
    });
  });

  test('OpenSSL 1.1 format: "/CN=" DNs and upper-case SHA256', () => {
    const out = `== /etc/nginx/ssl/old.crt
src=nginx
subject=/C=US/O=Example/CN=old.example.com
issuer=/C=US/O=ZeroSSL/CN=ZeroSSL RSA Domain Secure Site CA
notBefore=Jan  1 00:00:00 2026 GMT
notAfter=Apr  1 00:00:00 2026 GMT
SHA256 Fingerprint=DE:AD
san=
__SSL_OK__`;
    const [c] = parseScan(out).certs;
    expect(c).toMatchObject({ domains: ['old.example.com'], issuerLabel: 'ZeroSSL', fingerprint: 'DE:AD' });
  });

  test('a block without notAfter (unreadable cert) is skipped', () => {
    expect(parseScan('== /etc/x.pem\nsrc=nginx\n__SSL_OK__').certs).toEqual([]);
  });

  test('CRLF gives the same result', () => {
    expect(parseScan(DEBIAN.replace(/\n/g, '\r\n'))).toEqual(info);
  });

  test('empty scan, no openssl, no marker', () => {
    expect(parseScan('__SSL_OK__').certs).toEqual([]);
    expect(() => parseScan('__NO_OPENSSL__\n')).toThrow(/openssl/);
    expect(() => parseScan('')).toThrow(/\S/);
  });
});

describe('parsePrecheck', () => {
  // Real: ISSUE_PRECHECK in debian:12 with nginx on :80, no certbot.
  const DEBIAN_PRE = 'port80=1\nport80by=nginx"\npm=apt\n__PRE_OK__\n';

  test('real Debian output', () => {
    expect(parsePrecheck(DEBIAN_PRE)).toMatchObject({
      certbot: false,
      plugins: [],
      account: false,
      port80: true,
      port80Docker: null,
      pm: 'apt',
    });
  });

  // Was a bug (fixed): the command's sed leaves the closing quote of users:(("nginx" — port80By is 'nginx"'.
  test('process on :80 is read without the quote', () => {
    expect(parsePrecheck(DEBIAN_PRE).port80By).toBe('nginx');
  });

  test('certbot with plugins, account, docker on :80 (hand-written from certbot plugins / docker ps), CRLF', () => {
    const out =
      'certbot=1\r\nplugin=nginx\r\nplugin=standalone\r\naccount=1\r\nport80=1\r\nport80by=docker-proxy\r\nport80docker=traefik traefik:v3.1\r\npm=dnf\r\n__PRE_OK__\r\n';
    const pc = parsePrecheck(out);
    expect(pc).toEqual({
      certbot: true,
      plugins: ['nginx', 'standalone'],
      account: true,
      port80: true,
      port80By: 'docker-proxy',
      port80Docker: { name: 'traefik', image: 'traefik:v3.1' },
      pm: 'dnf',
    });
    expect(selfTlsProxy(pc)).toBe('Traefik');
  });

  test('nothing on :80, and no marker', () => {
    expect(parsePrecheck('pm=apk\n__PRE_OK__')).toMatchObject({ port80: false, port80By: null, pm: 'apk' });
    expect(() => parsePrecheck('')).toThrow(/\S/);
  });
});
