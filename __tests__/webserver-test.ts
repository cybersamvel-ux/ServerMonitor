import fs from 'fs';
import path from 'path';

import { parseMainConfigs, parseWeb, siteTitle, type WebSite } from '@/lib/webserver';

// Real: WEB_COMMAND in debian:12 with nginx 1.22 (sites-available: api.conf disabled, default,
// example.com enabled; conf.d: catchall.conf, blog.conf.off) and Apache 2.4 (000-default, default-ssl
// disabled, shop.conf), plus a Caddyfile without the caddy binary.
const DEBIAN = fs.readFileSync(path.join(__dirname, 'fixtures', 'webserver', 'debian-web.txt'), 'utf8');

// Real: MAIN_CONFIGS_COMMAND in the same container.
const MAIN = `nginx\t/etc/nginx/nginx.conf
apache\t/etc/apache2/apache2.conf
apache\t/etc/apache2/ports.conf
caddy\t/etc/caddy/Caddyfile
__CONF_OK__
`;

const site = (sites: WebSite[], file: string) => {
  const s = sites.find((x) => x.file === file && x.kind !== 'caddy');
  if (!s) throw new Error(`no site ${file}`);
  return s;
};

describe('parseWeb', () => {
  const info = parseWeb(DEBIAN);

  test('servers, package manager, certbot', () => {
    expect(info.servers).toEqual([
      { kind: 'nginx', active: true, service: 'nginx', version: '1.22.1' },
      { kind: 'apache2', active: true, service: 'apache2', version: '2.4.72' },
    ]);
    expect(info.pm).toBe('apt');
    expect(info.certbot).toBe(false);
    expect(info.sites).toHaveLength(11);
  });

  test('nginx site with an 80→443 redirect block and an SSL block', () => {
    expect(site(info.sites, '/etc/nginx/sites-available/example.com')).toEqual({
      file: '/etc/nginx/sites-available/example.com',
      kind: 'nginx',
      mode: 'avail',
      enabled: true,
      names: ['example.com', 'www.example.com'],
      listen: ['80', '443'],
      ssl: true,
      roots: ['/var/www/example'],
      proxies: [],
      redirect: 'https://$host$request_uri',
    });
  });

  test('disabled nginx site on 8443 ssl; default site: "_" is not a name, [::]:80 is port 80', () => {
    expect(site(info.sites, '/etc/nginx/sites-available/api.conf')).toMatchObject({
      enabled: false,
      mode: 'avail',
      names: ['api.example.com'],
      listen: ['8443'],
      ssl: true,
    });
    const def = site(info.sites, '/etc/nginx/sites-available/default');
    expect(def).toMatchObject({ names: [], listen: ['80'], ssl: false, roots: ['/var/www/html'] });
    expect(siteTitle(def)).toBe('default');
  });

  test('conf.d: .off file is a disabled confd site', () => {
    expect(site(info.sites, '/etc/nginx/conf.d/blog.conf.off')).toMatchObject({
      mode: 'confd',
      enabled: false,
    });
    expect(site(info.sites, '/etc/nginx/conf.d/catchall.conf')).toMatchObject({
      mode: 'confd',
      enabled: true,
      names: ['localhost', '10.0.0.1', '*.wild.example.com', 'app.internal'],
      listen: ['8088'],
    });
  });

  // Was a bug (fixed): `root "/srv/with space"` is split on whitespace, the root becomes "/srv/with".
  test('quoted root with a space is kept whole', () => {
    expect(site(info.sites, '/etc/nginx/conf.d/catchall.conf').roots).toEqual(['/srv/with space']);
  });

  test('Apache vhosts: port from <VirtualHost>, aliases, quoted DocumentRoot, ProxyPass target', () => {
    expect(site(info.sites, '/etc/apache2/sites-available/shop.conf')).toEqual({
      file: '/etc/apache2/sites-available/shop.conf',
      kind: 'apache2',
      mode: 'avail',
      enabled: true,
      names: ['shop.example.org', 'www.shop.example.org', 'shop2.example.org'],
      listen: ['8081'],
      ssl: false,
      roots: ['/var/www/shop'],
      proxies: ['http://127.0.0.1:3000/'],
    });
    expect(site(info.sites, '/etc/apache2/sites-available/default-ssl.conf')).toMatchObject({
      enabled: false,
      listen: ['443'],
      ssl: true,
    });
  });

  test('Caddyfile: global block and snippets skipped, http:// and bare-port sites', () => {
    const caddy = info.sites.filter((s) => s.kind === 'caddy');
    expect(caddy).toEqual([
      {
        file: '/etc/caddy/Caddyfile',
        kind: 'caddy',
        mode: 'fixed',
        enabled: true,
        names: ['cloud.example.net', 'files.example.net'],
        listen: [],
        ssl: true,
        roots: [],
        proxies: ['127.0.0.1:8080'],
      },
      {
        file: '/etc/caddy/Caddyfile',
        kind: 'caddy',
        mode: 'fixed',
        enabled: true,
        names: ['plain.example.net'],
        listen: [],
        ssl: false,
        roots: ['/srv/plain'],
        proxies: [],
      },
      {
        file: '/etc/caddy/Caddyfile',
        kind: 'caddy',
        mode: 'fixed',
        enabled: true,
        names: [],
        listen: ['9000'],
        ssl: false,
        roots: [],
        proxies: [],
        redirect: 'https://example.com{uri}',
      },
    ]);
  });

  test('CRLF gives the same result', () => {
    expect(parseWeb(DEBIAN.replace(/\n/g, '\r\n'))).toEqual(info);
  });

  test('nothing installed, and no marker', () => {
    expect(parseWeb('pm=dnf\n__WEB_OK__\n')).toEqual({ servers: [], sites: [], certbot: false, pm: 'dnf' });
    expect(() => parseWeb('')).toThrow(/\S/);
    expect(() => parseWeb('web=nginx active nginx 1.24.0\n')).toThrow(/\S/);
  });

  test('RHEL httpd, inactive, empty version; Alpine nginx http.d file', () => {
    const out = [
      'web=httpd inactive httpd ',
      'web=nginx active nginx 1.26.2 (Ubuntu)',
      'certbot=1',
      'pm=dnf',
      '== FILE httpd:confd on /etc/httpd/conf.d/ssl.conf',
      '<VirtualHost _default_:443>',
      'SSLEngine on',
      '== FILE nginx:confd on /etc/nginx/http.d/default.conf',
      'listen 127.0.0.1:8080',
      'proxy_pass http://unix:/run/app.sock',
      '__WEB_OK__',
    ].join('\n');
    const w = parseWeb(out);
    expect(w.servers).toEqual([
      { kind: 'httpd', active: false, service: 'httpd', version: '' },
      { kind: 'nginx', active: true, service: 'nginx', version: '1.26.2 (Ubuntu)' },
    ]);
    expect(w.certbot).toBe(true);
    expect(w.sites[0]).toMatchObject({ kind: 'httpd', listen: ['443'], ssl: true });
    expect(w.sites[1]).toMatchObject({ listen: ['8080'], proxies: ['http://unix:/run/app.sock'] });
  });
});

describe('parseMainConfigs', () => {
  test('real Debian output', () => {
    expect(parseMainConfigs(MAIN)).toEqual({
      nginx: ['/etc/nginx/nginx.conf'],
      apache: ['/etc/apache2/apache2.conf', '/etc/apache2/ports.conf'],
      caddy: ['/etc/caddy/Caddyfile'],
      'sm-caddy': [],
      'sm-traefik': [],
    });
  });
  test('our Docker Traefik and Caddy, CRLF', () => {
    const out = 'sm-traefik\t/opt/traefik/traefik.yml\r\nsm-traefik\t/opt/traefik/dynamic/app.yml\r\nsm-caddy\t/opt/caddy/Caddyfile\r\n__CONF_OK__\r\n';
    const r = parseMainConfigs(out);
    expect(r['sm-traefik']).toEqual(['/opt/traefik/traefik.yml', '/opt/traefik/dynamic/app.yml']);
    expect(r['sm-caddy']).toEqual(['/opt/caddy/Caddyfile']);
  });
  test('empty and no marker', () => {
    expect(parseMainConfigs('__CONF_OK__').nginx).toEqual([]);
    expect(() => parseMainConfigs('nginx\t/etc/nginx/nginx.conf\n')).toThrow(/\S/);
  });
});
