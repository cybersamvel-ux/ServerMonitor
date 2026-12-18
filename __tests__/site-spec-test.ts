import fs from 'fs';
import path from 'path';

import { parseManagedSites } from '@/lib/site-apply';
import {
  apacheConfig,
  caddyBlock,
  certNames,
  headLine,
  legacySpec,
  newSpec,
  nginxConfig,
  normPath,
  readSpec,
  specErrors,
  specLine,
  traefikConfig,
  webSupports,
  type SiteSpec,
} from '@/lib/site-spec';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'site-apply', name), 'utf8');

// Every generator below was also run for real (scratchpad e2e): nginx 1.22, Apache 2.4,
// Caddy 2 and Traefik 3 accepted the configs, and requests went where they should:
// paths with and without the prefix, password, address list, SPA fallback, hidden
// files, www and domain redirects, the certificate check open behind a password.

const proxy: SiteSpec = {
  ...newSpec('app.test'),
  routes: [
    { path: '/', host: '127.0.0.1', port: 5173, strip: false },
    { path: '/api/', host: '127.0.0.1', port: 3001, strip: true },
  ],
};

describe('spec', () => {
  test('round trip through the spec line', () => {
    const line = specLine(proxy);
    expect(line).toMatch(/^# ServerMonitor-spec: [A-Za-z0-9+/=]+$/);
    expect(readSpec(line)).toEqual(proxy);
    expect(readSpec('# ServerMonitor-spec: garbage')).toBeNull();
    expect(
      readSpec(`# ServerMonitor-spec: ${Buffer.from('{"v":2}').toString('base64')}`),
    ).toBeNull();
  });

  test('older specs get new fields filled in', () => {
    const old = Buffer.from(JSON.stringify({ v: 1, domain: 'a.test', kind: 'proxy' })).toString(
      'base64',
    );
    const s = readSpec(`# ServerMonitor-spec: ${old}`)!;
    expect(s.maxBodyMb).toBe(100);
    expect(s.routes).toHaveLength(1);
  });

  test('legacy header becomes a proxy spec', () => {
    expect(legacySpec('x.test', 8080, true)).toMatchObject({
      kind: 'proxy',
      https: true,
      routes: [{ path: '/', port: 8080 }],
    });
  });

  test('head line keeps the old "domain -> host:port" shape', () => {
    expect(headLine(proxy)).toBe('# ServerMonitor: app.test -> 127.0.0.1:5173');
    expect(headLine({ ...proxy, kind: 'static', root: '/var/www/a' })).toBe(
      '# ServerMonitor: app.test -> /var/www/a',
    );
  });

  test('normPath', () => {
    expect(normPath('api')).toBe('/api/');
    expect(normPath('/api//v1')).toBe('/api/v1/');
    expect(normPath('/')).toBe('/');
  });

  test('cert names', () => {
    expect(certNames({ ...proxy, aliases: ['b.test'], www: true })).toEqual([
      'app.test',
      'b.test',
      'www.app.test',
    ]);
  });
});

describe('specErrors', () => {
  test('valid specs', () => {
    expect(specErrors(proxy, 'nginx')).toEqual([]);
    expect(
      specErrors({ ...newSpec('s.test'), kind: 'static', root: '/var/www/s' }, 'caddy'),
    ).toEqual([]);
    expect(
      specErrors({ ...newSpec('r.test'), kind: 'redirect', target: 'https://n.test/' }, 'traefik'),
    ).toEqual([]);
  });

  test.each<[string, Partial<SiteSpec>, string]>([
    ['bad domain', { domain: 'no_domain' }, 'nginx'],
    ['bad alias', { aliases: ['x y'] }, 'nginx'],
    ['no routes', { routes: [] }, 'nginx'],
    [
      'path without slash',
      { routes: [{ path: '/api', host: '127.0.0.1', port: 1, strip: false }] },
      'nginx',
    ],
    ['same path twice', { routes: [proxy.routes[0], proxy.routes[0]] }, 'nginx'],
    ['bad host', { routes: [{ path: '/', host: 'a b', port: 1, strip: false }] }, 'nginx'],
    ['bad port', { routes: [{ path: '/', host: '127.0.0.1', port: 0, strip: false }] }, 'nginx'],
    ['static on traefik', { kind: 'static', root: '/var/www/a' }, 'traefik'],
    ['php in caddy container', { kind: 'php', root: '/var/www/a' }, 'caddy-docker'],
    ['bad root', { kind: 'static', root: '/var/../etc' }, 'nginx'],
    ['redirect without scheme', { kind: 'redirect', target: 'new.test' }, 'nginx'],
    ['auth without hash', { auth: { user: 'a', hash: '' } }, 'nginx'],
    ['bad login', { auth: { user: 'a b', hash: '$apr1$x$y' } }, 'nginx'],
    ['bad allow', { allow: ['300.1.1.1/40x'] }, 'nginx'],
    ['tiny timeout', { timeoutSec: 1 }, 'nginx'],
  ])('%s', (_, patch, web) => {
    expect(specErrors({ ...proxy, ...patch }, web as never).length).toBeGreaterThan(0);
  });

  test('what each web server can do', () => {
    expect(webSupports('nginx', 'php')).toBe(true);
    expect(webSupports('traefik', 'static')).toBe(false);
    expect(webSupports('caddy-docker', 'redirect')).toBe(true);
  });
});

describe('nginx', () => {
  test('longer paths first, strip with a trailing slash', () => {
    const c = nginxConfig(proxy, false);
    expect(c.indexOf('location /api/')).toBeLessThan(c.indexOf('location / {'));
    expect(c).toContain('proxy_pass http://127.0.0.1:3001/;');
    expect(c).toContain('proxy_pass http://127.0.0.1:5173;');
    expect(c).toContain('location ^~ /.well-known/acme-challenge/');
    expect(c).not.toContain('443');
  });

  test('https: :80 only redirects, www gets its own server', () => {
    const c = nginxConfig({ ...proxy, www: true }, true);
    expect(c).toContain('listen 443 ssl;');
    expect(c).toContain('ssl_certificate /etc/letsencrypt/live/app.test/fullchain.pem;');
    expect(c).toContain('server_name app.test www.app.test;');
    expect(c).toContain('return 301 https://app.test$request_uri;');
  });

  test('a site with https off ignores an existing certificate', () => {
    expect(nginxConfig({ ...proxy, https: false }, true)).not.toContain('443');
  });

  test('password, addresses, websocket off', () => {
    const c = nginxConfig(
      { ...proxy, websocket: false, allow: ['1.2.3.4'], auth: { user: 'a', hash: '$apr1$x$y' } },
      false,
    );
    expect(c).toContain('allow 1.2.3.4;');
    expect(c).toContain('deny all;');
    expect(c).toContain('auth_basic_user_file /etc/servermonitor/sites/app.test.htpasswd;');
    expect(c).toContain('proxy_set_header Connection "";');
    // The certificate check stays open.
    expect(c).toMatch(/acme-challenge\/ \{[^}]*auth_basic off;[^}]*allow all;/);
  });

  test('static SPA, PHP, redirect', () => {
    expect(
      nginxConfig({ ...proxy, kind: 'static', root: '/var/www/a b', spa: true }, false),
    ).toContain('try_files $uri $uri/ /index.html;');
    expect(nginxConfig({ ...proxy, kind: 'static', root: '/var/www/a b' }, false)).toContain(
      'root "/var/www/a b";',
    );
    const php = nginxConfig({ ...proxy, kind: 'php', root: '/var/www/p' }, false);
    expect(php).toContain('fastcgi_pass unix:__SM_PHP_SOCK__;');
    const r = nginxConfig(
      { ...proxy, kind: 'redirect', target: 'https://n.test/', keepPath: false, permanent: false },
      false,
    );
    expect(r).toContain('return 302 https://n.test;');
  });
});

describe('apache', () => {
  test('proxy with strip, websocket rewrite, longer first', () => {
    const c = apacheConfig(proxy, false);
    expect(c).toContain('ProxyPass /api/ http://127.0.0.1:3001/');
    expect(c).toContain('ProxyPass / http://127.0.0.1:5173/');
    expect(c.indexOf('ProxyPass /api/')).toBeLessThan(c.indexOf('ProxyPass / '));
    expect(c).toContain('RewriteRule ^/api/(.*)$ ws://127.0.0.1:3001/$1 [P,L]');
    expect(c).toContain('ProxyPass /.well-known/acme-challenge/ !');
  });

  test('https and www', () => {
    const c = apacheConfig({ ...proxy, www: true, aliases: ['b.test'] }, true);
    expect(c).toContain('<VirtualHost *:443>');
    expect(c).toContain('ServerAlias b.test');
    expect(c).toContain('Redirect permanent / https://app.test/');
  });

  test('password and addresses together', () => {
    const c = apacheConfig(
      { ...proxy, allow: ['10.0.0.0/8'], auth: { user: 'a', hash: '$apr1$x$y' } },
      false,
    );
    expect(c).toContain('Require valid-user');
    expect(c).toContain('Require ip 10.0.0.0/8');
  });
});

describe('caddy', () => {
  test('block in route order, tabs, http:// when https is off', () => {
    const c = caddyBlock({ ...proxy, https: false, allow: ['1.2.3.4'] });
    expect(c).toContain('http://app.test {');
    expect(c.indexOf('respond @sm_denied 403')).toBeLessThan(c.indexOf('handle_path /api/*'));
    expect(c).toContain('\troute {');
    expect(c).not.toMatch(/^ {4}/m);
  });

  test('www redirect and https', () => {
    const c = caddyBlock({ ...proxy, www: true });
    expect(c).toContain('app.test {');
    expect(c).toContain('www.app.test {\n\tredir https://app.test{uri} permanent\n}');
  });

  test('custom timeout', () => {
    expect(caddyBlock({ ...proxy, timeoutSec: 60 })).toContain('response_header_timeout 60s');
  });
});

describe('traefik', () => {
  test('root route named after the site, others by index with priority', () => {
    const c = traefikConfig(proxy);
    expect(c).toContain('    sm-app-test:\n      rule: "Host(`app.test`)"');
    expect(c).toContain('PathPrefix(`/api/`)');
    expect(c).toContain('priority: 105');
    expect(c).toContain('stripPrefix:');
    expect(c).toContain('service: sm-app-test\n'.replace('\n', ''));
  });

  test('redirect', () => {
    const c = traefikConfig({ ...newSpec('o.test'), kind: 'redirect', target: 'https://n.test' });
    expect(c).toContain('redirectRegex:');
    expect(c).toContain('replacement: "https://n.test${1}"');
  });
});

describe('parseManagedSites', () => {
  test('nginx sites written on a real server', () => {
    const sites = parseManagedSites(fixture('list-nginx.txt'));
    expect(sites.map((s) => [s.domain, s.spec.kind, s.legacy])).toEqual([
      ['app.test', 'proxy', false],
      ['old.test', 'redirect', false],
      ['php.test', 'php', false],
      ['static.test', 'static', false],
    ]);
    const app = sites[0];
    expect(app.spec.www).toBe(true);
    expect(app.spec.routes.map((r) => r.path)).toEqual(['/', '/api/']);
    // The hash went in on the server, not the placeholder.
    expect(app.spec.auth?.hash).toMatch(/^\$apr1\$/);
  });

  test('caddy: several sites in one Caddyfile', () => {
    const sites = parseManagedSites(fixture('list-caddy.txt'));
    expect(sites.map((s) => s.domain)).toEqual(['app.test', 'old.test', 'php.test', 'static.test']);
    expect(sites.every((s) => s.web === 'caddy' && s.file === '/etc/caddy/Caddyfile')).toBe(true);
    expect(sites[0].spec.auth?.hash).toMatch(/^\$2a\$/);
  });

  test('legacy sites and certificates', () => {
    const sites = parseManagedSites(
      [
        'S\tnginx\t/etc/nginx/conf.d/sm-a.test.conf\t# ServerMonitor: a.test -> container on 127.0.0.1:8080\t\t',
        'S\tcaddy\t/etc/caddy/Caddyfile\t# ServerMonitor: b.test -> container on 127.0.0.1:9000\t\thttp://b.test {',
        'S\tcaddy\t/etc/caddy/Caddyfile\t# ServerMonitor: c.test -> container on 127.0.0.1:9001\t\tc.test {',
        'S\tnginx\t/etc/nginx/conf.d/sm-x.conf\tnot ours\t\t',
        'C\ta.test\ta.test www.a.test ',
        '__MSITES_OK__',
      ].join('\r\n'),
    );
    expect(
      sites.map((s) => [s.domain, s.legacy, s.spec.https, s.spec.routes[0].port, s.cert]),
    ).toEqual([
      ['a.test', true, true, 8080, ['a.test', 'www.a.test']],
      ['b.test', true, false, 9000, []],
      ['c.test', true, true, 9001, []],
    ]);
    expect(() => parseManagedSites('')).toThrow();
  });
});
