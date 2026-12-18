/**
 * A site we manage, described once and turned into nginx, Apache, Caddy or Traefik config.
 * The description travels inside the config as "# ServerMonitor-spec: <base64 JSON>", so
 * the app can open a site again, change it and write the config anew.
 *
 * Pure functions only (tested in __tests__/site-spec-test.ts); the scripts that put the
 * text on the server are in site-apply.ts.
 */
import { base64Decode, base64Encode } from './agent';
import { tr } from './i18n';
import { validDomain } from './ssl';

export type SiteKind = 'proxy' | 'static' | 'php' | 'redirect';
export type SiteWeb = 'nginx' | 'apache' | 'caddy' | 'caddy-docker' | 'traefik';

export type Route = {
  /** "/" or "/api/" (always ends with a slash, except "/"). */
  path: string;
  /** Where the app is: "127.0.0.1" for this server, or another host. */
  host: string;
  port: number;
  /** /api/users reaches the app as /users. */
  strip: boolean;
};

export type SiteSpec = {
  v: 1;
  domain: string;
  /** More names served the same way. */
  aliases: string[];
  /** www.domain answers with a redirect to the domain. */
  www: boolean;
  kind: SiteKind;
  routes: Route[];
  /** static / php: the folder. */
  root: string;
  /** static: unknown paths get index.html (React, Vue…). */
  spa: boolean;
  /** redirect: where to. */
  target: string;
  keepPath: boolean;
  permanent: boolean;
  websocket: boolean;
  /** Upload limit in MB. */
  maxBodyMb: number;
  /** How long to wait for the app, in seconds. */
  timeoutSec: number;
  /** Password on the site; the hash, never the password, is kept. */
  auth: { user: string; hash: string } | null;
  /** Only these addresses / networks get in; empty: everyone. */
  allow: string[];
  https: boolean;
};

export const SPEC_MARK = '# ServerMonitor-spec: ';
export const HEAD_MARK = '# ServerMonitor: ';
/** Where certbot's webroot challenge files go (every site serves it on :80). */
export const ACME_ROOT = '/var/www/letsencrypt';
export const SITES_DIR = '/etc/servermonitor/sites';
/** Placeholders the apply script fills in on the server. */
export const SOCK_PH = '__SM_PHP_SOCK__';
export const HASH_PH = '__SM_AUTH_HASH__';

export function newSpec(domain = ''): SiteSpec {
  return {
    v: 1,
    domain,
    aliases: [],
    www: false,
    kind: 'proxy',
    routes: [{ path: '/', host: '127.0.0.1', port: 3000, strip: false }],
    root: '',
    spa: false,
    target: '',
    keepPath: true,
    permanent: true,
    websocket: true,
    maxBodyMb: 100,
    timeoutSec: 300,
    auth: null,
    allow: [],
    https: true,
  };
}

/** Which kinds each web server can do here. */
export function webSupports(web: SiteWeb, kind: SiteKind) {
  if (web === 'traefik') return kind === 'proxy' || kind === 'redirect';
  // Our Caddy container sees only its own Caddyfile, not the server's folders or PHP.
  if (web === 'caddy-docker') return kind === 'proxy' || kind === 'redirect';
  return true;
}

export const normPath = (p: string) => {
  let s = p.trim();
  if (!s.startsWith('/')) s = `/${s}`;
  s = s.replace(/\/{2,}/g, '/');
  if (s !== '/' && !s.endsWith('/')) s += '/';
  return s;
};

const RE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const RE_IP4 = /^(\d{1,3})(\.\d{1,3}){3}$/;
const RE_CIDR = /^[0-9a-f:.]+(\/\d{1,3})?$/i;
const RE_PATH = /^\/[A-Za-z0-9._~\-/]*$/;
const RE_ROOT = /^\/[A-Za-z0-9._\-/@+ ]{0,250}$/;
const RE_USER = /^[A-Za-z0-9._-]{1,64}$/;

export const validUpstreamHost = (h: string) =>
  h === '127.0.0.1' || h === 'localhost' || RE_IP4.test(h) || RE_HOST.test(h);
export const validAllow = (a: string) =>
  RE_CIDR.test(a) && (a.includes(':') || RE_IP4.test(a.split('/')[0]));

/** Problems with a spec, in plain words; empty: fine. */
export function specErrors(s: SiteSpec, web: SiteWeb): string[] {
  const e: string[] = [];
  if (!validDomain(s.domain)) e.push(tr('Проверьте домен', 'Check the domain'));
  for (const a of s.aliases)
    if (!validDomain(a)) e.push(tr(`Проверьте имя ${a}`, `Check the name ${a}`));
  if (!webSupports(web, s.kind))
    e.push(
      tr(
        'Этот веб-сервер так не умеет: статику и PHP отдают nginx, Apache и Caddy на сервере',
        'This web server can’t do that: static files and PHP need nginx, Apache or Caddy on the server',
      ),
    );
  if (s.kind === 'proxy') {
    if (!s.routes.length) e.push(tr('Добавьте хотя бы один адрес', 'Add at least one route'));
    const seen = new Set<string>();
    for (const r of s.routes) {
      if (!RE_PATH.test(r.path) || r.path !== normPath(r.path))
        e.push(
          tr(
            `Путь ${r.path}: начинается и кончается на /`,
            `Path ${r.path}: starts and ends with /`,
          ),
        );
      if (seen.has(r.path))
        e.push(tr(`Путь ${r.path} указан дважды`, `Path ${r.path} is listed twice`));
      seen.add(r.path);
      if (!validUpstreamHost(r.host))
        e.push(tr(`Проверьте адрес ${r.host}`, `Check the address ${r.host}`));
      if (!(r.port >= 1 && r.port <= 65535)) e.push(tr('Некорректный порт', 'Invalid port'));
    }
  }
  if (
    (s.kind === 'static' || s.kind === 'php') &&
    (!RE_ROOT.test(s.root) || /\/\.\.(\/|$)/.test(s.root))
  )
    e.push(tr('Проверьте папку сайта', 'Check the site folder'));
  if (s.kind === 'redirect' && !/^https?:\/\/[^\s"'{}<>\\]+$/.test(s.target))
    e.push(
      tr(
        'Куда перенаправлять: адрес с http:// или https://',
        'Redirect to: an address with http:// or https://',
      ),
    );
  if (s.auth && !RE_USER.test(s.auth.user))
    e.push(tr('Логин: латиница, цифры, точка, дефис', 'Login: letters, digits, dot, dash'));
  if (s.auth && s.auth.hash !== HASH_PH && !/^\$[0-9a-z]+\$[./A-Za-z0-9$]+$/.test(s.auth.hash))
    e.push(tr('Задайте пароль', 'Set a password'));
  for (const a of s.allow)
    if (!validAllow(a)) e.push(tr(`Проверьте адрес ${a}`, `Check the address ${a}`));
  if (!(s.maxBodyMb >= 1 && s.maxBodyMb <= 100000))
    e.push(tr('Размер загрузки: от 1 МБ', 'Upload size: from 1 MB'));
  if (!(s.timeoutSec >= 5 && s.timeoutSec <= 86400))
    e.push(tr('Ожидание: от 5 секунд', 'Timeout: from 5 seconds'));
  return e;
}

/** Every name the certificate must cover. */
export const certNames = (s: SiteSpec) => [
  s.domain,
  ...s.aliases,
  ...(s.www ? [`www.${s.domain}`] : []),
];

/** First line of every config we write; the port is that of the "/" route (or the first). */
export function headLine(s: SiteSpec) {
  const main = s.routes.find((r) => r.path === '/') ?? s.routes[0];
  const what =
    s.kind === 'proxy' && main
      ? `${main.host}:${main.port}`
      : s.kind === 'redirect'
        ? s.target
        : s.root;
  return `${HEAD_MARK}${s.domain} -> ${what}`;
}

export const specLine = (s: SiteSpec) => `${SPEC_MARK}${base64Encode(JSON.stringify(s))}`;

export function readSpec(line: string): SiteSpec | null {
  const b64 = line.trim().replace(/^# ServerMonitor-spec:\s*/, '');
  try {
    const s = JSON.parse(base64Decode(b64)) as Partial<SiteSpec>;
    if (s?.v !== 1 || typeof s.domain !== 'string') return null;
    return { ...newSpec(s.domain), ...s } as SiteSpec;
  } catch {
    return null;
  }
}

/** A site made before specs existed: "# ServerMonitor: d -> container on 127.0.0.1:3000". */
export function legacySpec(domain: string, port: number, https: boolean): SiteSpec {
  return {
    ...newSpec(domain),
    routes: [{ path: '/', host: '127.0.0.1', port, strip: false }],
    https,
  };
}

const byLength = (routes: Route[]) => [...routes].sort((a, b) => b.path.length - a.path.length);
const upstream = (r: Route) => `${r.host === 'localhost' ? '127.0.0.1' : r.host}:${r.port}`;
const authFile = (s: SiteSpec) => `${SITES_DIR}/${s.domain}.htpasswd`;

/** Cuts our block for `domain` (header, spec, the block and its www redirect) from a Caddyfile. */
export function caddyCut(domain: string) {
  return String.raw`awk -v d='${domain.replace(/[^a-z0-9.-]/gi, '')}' '
    cut==1 { if ($0 ~ /^}/) { cut=2 } ; next }
    cut==2 && ($0 ~ "^(http://)?www\\." d " \\{") { cut=1; next }
    cut==2 && $0 ~ /^[[:space:]]*$/ { next }
    { cut=0 }
    index($0, "# ServerMonitor: " d " ->")==1 { cut=1; next }
    { print }'`;
}

// ---------- nginx ----------

function nginxAccess(s: SiteSpec, pad: string) {
  const out: string[] = [];
  if (s.allow.length) out.push(...s.allow.map((a) => `${pad}allow ${a};`), `${pad}deny all;`);
  if (s.auth)
    out.push(`${pad}auth_basic "Restricted";`, `${pad}auth_basic_user_file ${authFile(s)};`);
  return out;
}

function nginxBody(s: SiteSpec): string[] {
  const L: string[] = [`    client_max_body_size ${s.maxBodyMb}m;`];
  L.push(...nginxAccess(s, '    '));
  if (s.kind === 'redirect') {
    // In a location: a server-level return would also catch the certificate check.
    L.push(
      '',
      '    location / {',
      `        return ${s.permanent ? 301 : 302} ${s.target.replace(/\/$/, '')}${s.keepPath ? '$request_uri' : ''};`,
      '    }',
    );
    return L;
  }
  if (s.kind === 'static' || s.kind === 'php') {
    L.push(
      `    root "${s.root}";`,
      `    index ${s.kind === 'php' ? 'index.php ' : ''}index.html index.htm;`,
      '',
    );
    L.push('    location / {');
    L.push(
      s.kind === 'php'
        ? '        try_files $uri $uri/ /index.php?$args;'
        : s.spa
          ? '        try_files $uri $uri/ /index.html;'
          : '        try_files $uri $uri/ =404;',
    );
    L.push('    }');
    if (s.kind === 'php')
      L.push(
        '',
        '    location ~ \\.php$ {',
        '        try_files $uri =404;',
        '        include fastcgi_params;',
        '        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;',
        `        fastcgi_pass unix:${SOCK_PH};`,
        `        fastcgi_read_timeout ${s.timeoutSec}s;`,
        '    }',
      );
    L.push('', '    location ~ /\\.(?!well-known) {', '        deny all;', '    }');
    return L;
  }
  for (const r of byLength(s.routes)) {
    L.push('', `    location ${r.path} {`);
    L.push(`        proxy_pass http://${upstream(r)}${r.strip && r.path !== '/' ? '/' : ''};`);
    L.push(
      '        proxy_http_version 1.1;',
      '        proxy_set_header Host $host;',
      '        proxy_set_header X-Real-IP $remote_addr;',
      '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '        proxy_set_header X-Forwarded-Proto $scheme;',
    );
    if (s.websocket)
      L.push(
        '        proxy_set_header Upgrade $http_upgrade;',
        '        proxy_set_header Connection "upgrade";',
      );
    else L.push('        proxy_set_header Connection "";');
    L.push(
      `        proxy_read_timeout ${s.timeoutSec}s;`,
      `        proxy_send_timeout ${s.timeoutSec}s;`,
      '    }',
    );
  }
  return L;
}

// Open even when the site has a password or an address list: Let's Encrypt must get in.
const ACME_NGINX = [
  '    location ^~ /.well-known/acme-challenge/ {',
  `        root ${ACME_ROOT};`,
  '        default_type "text/plain";',
  '        auth_basic off;',
  '        allow all;',
  '    }',
];

/** nginx: `ssl` = a certificate for the domain exists. */
export function nginxConfig(s: SiteSpec, ssl: boolean) {
  const names = [s.domain, ...s.aliases].join(' ');
  const www = `www.${s.domain}`;
  const certDir = `/etc/letsencrypt/live/${s.domain}`;
  const sslLines = [
    `    ssl_certificate ${certDir}/fullchain.pem;`,
    `    ssl_certificate_key ${certDir}/privkey.pem;`,
    '    ssl_protocols TLSv1.2 TLSv1.3;',
    '    ssl_session_cache shared:SSL_sm:10m;',
  ];
  const out = [headLine(s), specLine(s), ''];
  if (ssl && s.https) {
    // :80 only answers the certificate check and sends everything else to https.
    out.push(
      'server {',
      '    listen 80;',
      '    listen [::]:80;',
      `    server_name ${names}${s.www ? ` ${www}` : ''};`,
      ...ACME_NGINX,
      '    location / {',
      '        return 301 https://$host$request_uri;',
      '    }',
      '}',
      '',
      'server {',
      '    listen 443 ssl;',
      '    listen [::]:443 ssl;',
      `    server_name ${names};`,
      ...sslLines,
      '',
      ...nginxBody(s),
      '}',
    );
    if (s.www)
      out.push(
        '',
        'server {',
        '    listen 443 ssl;',
        '    listen [::]:443 ssl;',
        `    server_name ${www};`,
        ...sslLines,
        `    return 301 https://${s.domain}$request_uri;`,
        '}',
      );
  } else {
    out.push(
      'server {',
      '    listen 80;',
      '    listen [::]:80;',
      `    server_name ${names};`,
      ...ACME_NGINX,
      '',
      ...nginxBody(s),
      '}',
    );
    if (s.www)
      out.push(
        '',
        'server {',
        '    listen 80;',
        '    listen [::]:80;',
        `    server_name ${www};`,
        ...ACME_NGINX,
        '    location / {',
        `        return 301 http://${s.domain}$request_uri;`,
        '    }',
        '}',
      );
  }
  return `${out.join('\n')}\n`;
}

// ---------- Apache ----------

function apacheBody(s: SiteSpec, scheme: 'http' | 'https'): string[] {
  const L: string[] = [];
  L.push(`    LimitRequestBody ${Math.min(s.maxBodyMb * 1048576, 2147483647)}`);
  L.push(`    Alias /.well-known/acme-challenge/ ${ACME_ROOT}/.well-known/acme-challenge/`);
  L.push(`    <Directory "${ACME_ROOT}">`, '        Require all granted', '    </Directory>');
  const access = (pad: string) => {
    const a: string[] = [];
    if (s.auth)
      a.push(
        `${pad}AuthType Basic`,
        `${pad}AuthName "Restricted"`,
        `${pad}AuthUserFile ${authFile(s)}`,
      );
    if (s.allow.length && s.auth)
      a.push(
        `${pad}<RequireAll>`,
        `${pad}    Require valid-user`,
        `${pad}    Require ip ${s.allow.join(' ')}`,
        `${pad}</RequireAll>`,
      );
    else if (s.auth) a.push(`${pad}Require valid-user`);
    else if (s.allow.length) a.push(`${pad}Require ip ${s.allow.join(' ')}`);
    return a;
  };
  if (s.kind === 'redirect') {
    const t = s.target.replace(/\/$/, '');
    L.push(
      '    RewriteEngine On',
      '    RewriteCond %{REQUEST_URI} !^/\\.well-known/acme-challenge/',
    );
    L.push(
      `    RewriteRule ^ ${t}${s.keepPath ? '%{REQUEST_URI}' : ''} [R=${s.permanent ? 301 : 302},L]`,
    );
    return L;
  }
  if (s.kind === 'static' || s.kind === 'php') {
    L.push(
      `    DocumentRoot "${s.root}"`,
      `    DirectoryIndex ${s.kind === 'php' ? 'index.php ' : ''}index.html`,
    );
    L.push(
      `    <Directory "${s.root}">`,
      '        Options -Indexes +FollowSymLinks',
      '        AllowOverride All',
    );
    const a = access('        ');
    L.push(...(a.length ? a : ['        Require all granted']), '    </Directory>');
    if (s.kind === 'static' && s.spa) L.push('    FallbackResource /index.html');
    if (s.kind === 'php')
      L.push(
        '    <FilesMatch "\\.php$">',
        `        SetHandler "proxy:unix:${SOCK_PH}|fcgi://localhost"`,
        '    </FilesMatch>',
      );
    L.push(
      '    <FilesMatch "^\\.">',
      '        Require all denied',
      '    </FilesMatch>',
      '    <DirectoryMatch "/\\.(git|svn|hg)">',
      '        Require all denied',
      '    </DirectoryMatch>',
    );
    return L;
  }
  L.push('    ProxyPreserveHost On', '    ProxyRequests Off', `    ProxyTimeout ${s.timeoutSec}`);
  L.push(`    RequestHeader set X-Forwarded-Proto "${scheme}"`);
  L.push('    ProxyPass /.well-known/acme-challenge/ !');
  const a = access('        ');
  if (a.length)
    L.push(
      '    <Location "/">',
      ...a,
      '    </Location>',
      '    <Location "/.well-known/acme-challenge/">',
      '        Require all granted',
      '    </Location>',
    );
  if (s.websocket) L.push('    RewriteEngine On');
  for (const r of byLength(s.routes)) {
    const base = `http://${upstream(r)}`;
    const to = r.strip || r.path === '/' ? `${base}/` : `${base}${r.path}`;
    if (s.websocket) {
      const from = r.path === '/' ? '^/(.*)$' : `^${r.path.replace(/[.]/g, '\\.')}(.*)$`;
      L.push('    RewriteCond %{HTTP:Upgrade} =websocket [NC]');
      L.push(`    RewriteRule ${from} ${to.replace(/^http/, 'ws')}$1 [P,L]`);
    }
    L.push(`    ProxyPass ${r.path} ${to}`, `    ProxyPassReverse ${r.path} ${to}`);
  }
  return L;
}

export function apacheConfig(s: SiteSpec, ssl: boolean) {
  const names = (pad: string) => [
    `${pad}ServerName ${s.domain}`,
    ...(s.aliases.length ? [`${pad}ServerAlias ${s.aliases.join(' ')}`] : []),
  ];
  const www = `www.${s.domain}`;
  const certDir = `/etc/letsencrypt/live/${s.domain}`;
  const sslLines = [
    '    SSLEngine on',
    `    SSLCertificateFile ${certDir}/fullchain.pem`,
    `    SSLCertificateKeyFile ${certDir}/privkey.pem`,
  ];
  const out = [headLine(s), specLine(s), ''];
  const acme80 = [
    `    Alias /.well-known/acme-challenge/ ${ACME_ROOT}/.well-known/acme-challenge/`,
    `    <Directory "${ACME_ROOT}">`,
    '        Require all granted',
    '    </Directory>',
  ];
  if (ssl && s.https) {
    out.push(
      '<VirtualHost *:80>',
      ...names('    '),
      ...(s.www ? [`    ServerAlias ${www}`] : []),
      ...acme80,
      '    RewriteEngine On',
      '    RewriteCond %{REQUEST_URI} !^/\\.well-known/acme-challenge/',
      '    RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]',
      '</VirtualHost>',
      '',
      '<VirtualHost *:443>',
      ...names('    '),
      ...sslLines,
      ...apacheBody(s, 'https'),
      '</VirtualHost>',
    );
    if (s.www)
      out.push(
        '',
        '<VirtualHost *:443>',
        `    ServerName ${www}`,
        ...sslLines,
        `    Redirect permanent / https://${s.domain}/`,
        '</VirtualHost>',
      );
  } else {
    out.push('<VirtualHost *:80>', ...names('    '), ...apacheBody(s, 'http'), '</VirtualHost>');
    if (s.www)
      out.push(
        '',
        '<VirtualHost *:80>',
        `    ServerName ${www}`,
        ...acme80,
        '    RewriteEngine On',
        '    RewriteCond %{REQUEST_URI} !^/\\.well-known/acme-challenge/',
        `    RewriteRule ^ http://${s.domain}%{REQUEST_URI} [R=301,L]`,
        '</VirtualHost>',
      );
  }
  return `${out.join('\n')}\n`;
}

// ---------- Caddy ----------

/** One block for the shared Caddyfile; Caddy gets and renews the certificate itself. */
export function caddyBlock(s: SiteSpec) {
  const pre = s.https ? '' : 'http://';
  const names = [s.domain, ...s.aliases].map((n) => `${pre}${n}`).join(', ');
  const L = [headLine(s), specLine(s), `${names} {`];
  L.push('    request_body {', `        max_size ${s.maxBodyMb}MB`, '    }');
  if (s.allow.length) L.push(`    @sm_denied not remote_ip ${s.allow.join(' ')}`);
  if (s.kind === 'static' || s.kind === 'php')
    L.push(`    root * "${s.root}"`, '    @sm_hidden path_regexp /\\.(git|svn|hg|env|ht)');
  // "route": everything below runs in the written order. Caddy's own order would run
  // "handle" before "respond", letting a denied address through to the app.
  L.push('    route {');
  const R = (...lines: string[]) => L.push(...lines.map((l) => `        ${l}`));
  if (s.allow.length) R('respond @sm_denied 403');
  // "basicauth": the name Caddy 2.6 from Debian/Ubuntu knows; newer ones still accept it.
  if (s.auth) R('basicauth {', `    ${s.auth.user} ${s.auth.hash}`, '}');
  if (s.kind === 'redirect') {
    R(
      `redir ${s.target.replace(/\/$/, '')}${s.keepPath ? '{uri}' : ''} ${s.permanent ? 'permanent' : 'temporary'}`,
    );
  } else if (s.kind === 'static' || s.kind === 'php') {
    R('respond @sm_hidden 404');
    if (s.kind === 'php') R(`php_fastcgi unix/${SOCK_PH}`);
    if (s.kind === 'static' && s.spa) R('try_files {path} {path}/ /index.html');
    R('file_server');
  } else {
    const t = (r: Route) =>
      s.timeoutSec !== 300
        ? [
            `reverse_proxy ${upstream(r)} {`,
            '    transport http {',
            `        response_header_timeout ${s.timeoutSec}s`,
            '    }',
            '}',
          ]
        : [`reverse_proxy ${upstream(r)}`];
    for (const r of byLength(s.routes)) {
      const open =
        r.path === '/' ? 'handle {' : `${r.strip ? 'handle_path' : 'handle'} ${r.path}* {`;
      R(open, ...t(r).map((l) => `    ${l}`), '}');
    }
  }
  L.push('    }', '}');
  if (s.www)
    L.push(
      `${pre}www.${s.domain} {`,
      `    redir ${s.https ? 'https' : 'http'}://${s.domain}{uri} permanent`,
      '}',
    );
  // Tabs, as "caddy fmt" writes them (otherwise Caddy warns on every reload).
  const tabbed = L.map((l) => l.replace(/^( {4})+/, (m) => '\t'.repeat(m.length / 4)));
  return `\n${tabbed.join('\n')}\n`;
}

// ---------- Traefik ----------

export function traefikConfig(s: SiteSpec) {
  const id = `sm-${s.domain.replace(/[^a-z0-9]+/g, '-')}`;
  const hosts = [s.domain, ...s.aliases].map((n) => `Host(\`${n}\`)`).join(' || ');
  const mw: string[] = [];
  const middlewares: string[] = [];
  if (s.allow.length) {
    mw.push(`${id}-allow`);
    middlewares.push(
      `    ${id}-allow:`,
      '      ipAllowList:',
      '        sourceRange:',
      ...s.allow.map((a) => `          - "${a}"`),
    );
  }
  if (s.auth) {
    mw.push(`${id}-auth`);
    middlewares.push(
      `    ${id}-auth:`,
      '      basicAuth:',
      '        users:',
      `          - "${s.auth.user}:${s.auth.hash}"`,
    );
  }
  if (s.kind === 'redirect') {
    mw.push(`${id}-redirect`);
    const t = s.target.replace(/\/$/, '');
    middlewares.push(
      `    ${id}-redirect:`,
      '      redirectRegex:',
      `        regex: "^https?://[^/]+${s.keepPath ? '(.*)' : '.*'}"`,
      `        replacement: "${t}${s.keepPath ? '${1}' : ''}"`,
      `        permanent: ${s.permanent}`,
    );
  }
  const routers: string[] = [];
  const services: string[] = [];
  const entry = s.https ? '[websecure]' : '[web]';
  const routes =
    s.kind === 'redirect'
      ? [{ path: '/', host: '127.0.0.1', port: 9, strip: false }]
      : byLength(s.routes);
  routes.forEach((r, i) => {
    const name = r.path === '/' ? id : `${id}-${i}`;
    const strip = r.strip && r.path !== '/' ? [`${name}-strip`] : [];
    if (strip.length)
      middlewares.push(
        `    ${name}-strip:`,
        '      stripPrefix:',
        '        prefixes:',
        `          - "${r.path.replace(/\/$/, '')}"`,
      );
    const rule = r.path === '/' ? hosts : `(${hosts}) && PathPrefix(\`${r.path}\`)`;
    const all = [...mw, ...strip];
    routers.push(
      `    ${name}:`,
      `      rule: "${rule}"`,
      `      entryPoints: ${entry}`,
      `      service: ${name}`,
      ...(r.path === '/' ? [] : [`      priority: ${100 + r.path.length}`]),
      ...(all.length ? [`      middlewares: [${all.join(', ')}]`] : []),
      ...(s.https ? ['      tls:', '        certResolver: le'] : []),
    );
    services.push(
      `    ${name}:`,
      '      loadBalancer:',
      '        servers:',
      `          - url: "http://${upstream(r)}"`,
    );
  });
  if (s.https) {
    const any = routes.some((r) => r.path === '/') ? id : `${id}-0`;
    routers.push(
      `    ${id}-http:`,
      `      rule: "${hosts}"`,
      '      entryPoints: [web]',
      `      middlewares: [${id}-https]`,
      `      service: ${any}`,
    );
    middlewares.push(
      `    ${id}-https:`,
      '      redirectScheme:',
      '        scheme: https',
      '        permanent: true',
    );
  }
  const out = [headLine(s), specLine(s), 'http:', '  routers:', ...routers];
  if (middlewares.length) out.push('  middlewares:', ...middlewares);
  out.push('  services:', ...services);
  return `${out.join('\n')}\n`;
}
