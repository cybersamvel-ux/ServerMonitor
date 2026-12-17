/**
 * nginx / Apache / Caddy: which is installed, its sites (config files and the
 * domains, ports and backends in them), config test, reload, enabling and
 * disabling a site, error log. Everything over the SSH exec channel.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import type { Server } from './servers';
import { tr } from './i18n';

export type WebKind = 'nginx' | 'apache2' | 'httpd' | 'caddy';

export type WebSite = {
  /** Config file. */
  file: string;
  kind: WebKind;
  /** How the site is switched on and off. */
  mode: 'avail' | 'confd' | 'fixed';
  enabled: boolean;
  names: string[];
  listen: string[];
  ssl: boolean;
  roots: string[];
  proxies: string[];
  redirect?: string;
};

export type WebInfo = {
  servers: { kind: WebKind; active: boolean; version: string }[];
  sites: WebSite[];
  certbot: boolean;
  pm: 'apt' | 'dnf' | 'yum' | null;
};

export const WEB_COMMAND = String.raw`export LC_ALL=C
for w in nginx apache2 httpd caddy; do
  command -v $w >/dev/null 2>&1 || [ -x /usr/sbin/$w ] || continue
  case $w in
    nginx) v=$(nginx -v 2>&1 | sed 's/.*nginx\///');;
    apache2) v=$(apache2 -v 2>/dev/null | sed -n 's/^Server version: Apache\///p' | cut -d' ' -f1);;
    httpd) [ -d /etc/httpd ] || continue; v=$(httpd -v 2>/dev/null | sed -n 's/^Server version: Apache\///p' | cut -d' ' -f1);;
    caddy) v=$(caddy version 2>/dev/null | cut -d' ' -f1);;
  esac
  echo "web=$w $(systemctl is-active $w 2>/dev/null) $v"
done
command -v certbot >/dev/null 2>&1 && echo certbot=1
if command -v apt-get >/dev/null 2>&1; then echo pm=apt; elif command -v dnf >/dev/null 2>&1; then echo pm=dnf; elif command -v yum >/dev/null 2>&1; then echo pm=yum; fi
emit() {
  echo "== FILE $2 $3 $1"
  grep -hiE '^[[:space:]]*(server_name|listen|root|proxy_pass|ssl_certificate|return|ServerName|ServerAlias|DocumentRoot|ProxyPass|SSLEngine|SSLCertificateFile|<VirtualHost)[[:space:]>]' "$1" 2>/dev/null | sed 's/#.*//; s/;[[:space:]]*$//; s/^[[:space:]]*//' | head -n 60
}
enabled_in() { for l in "$2"/*; do [ -e "$l" ] && [ "$(readlink -f "$l")" = "$(readlink -f "$1")" ] && return 0; done; return 1; }
if [ -d /etc/nginx ]; then
  for f in /etc/nginx/sites-available/*; do [ -f "$f" ] || continue; if enabled_in "$f" /etc/nginx/sites-enabled; then emit "$f" nginx:avail on; else emit "$f" nginx:avail off; fi; done
  for f in /etc/nginx/sites-enabled/*; do [ -f "$f" ] || continue; case "$(readlink -f "$f")" in /etc/nginx/sites-available/*) continue;; esac; emit "$f" nginx:fixed on; done
  for f in /etc/nginx/conf.d/*.conf /etc/nginx/conf.d/*.conf.off; do [ -f "$f" ] || continue; case "$f" in *.off) emit "$f" nginx:confd off;; *) emit "$f" nginx:confd on;; esac; done
fi
if [ -d /etc/apache2/sites-available ]; then
  for f in /etc/apache2/sites-available/*.conf; do [ -f "$f" ] || continue; if enabled_in "$f" /etc/apache2/sites-enabled; then emit "$f" apache2:avail on; else emit "$f" apache2:avail off; fi; done
fi
if [ -d /etc/httpd/conf.d ]; then
  for f in /etc/httpd/conf.d/*.conf /etc/httpd/conf.d/*.conf.off; do [ -f "$f" ] || continue; grep -qi '<VirtualHost' "$f" || continue; case "$f" in *.off) emit "$f" httpd:confd off;; *) emit "$f" httpd:confd on;; esac; done
fi
if [ -f /etc/caddy/Caddyfile ]; then
  echo "== CADDY /etc/caddy/Caddyfile"
  awk '{ l=$0; sub(/#.*/,"",l); gsub(/^[ \t]+|[ \t]+$/,"",l); if (l=="") next
    if (d==0 && l ~ /\{$/) { a=l; sub(/[ \t]*\{$/,"",a); if (a!="" && a !~ /^\(/) print "site " a }
    else if (d==1 && l ~ /^(reverse_proxy|root|file_server|redir)/) print l
    o=l; n=gsub(/\{/,"",o); o=l; m=gsub(/\}/,"",o); d+=n-m }' /etc/caddy/Caddyfile
  echo "== END"
fi
echo __WEB_OK__`;

const clean = (s: string) => s.replace(/["';]/g, '').trim();

export function parseWeb(stdout: string): WebInfo {
  if (!stdout.includes('__WEB_OK__'))
    throw new Error(
      tr('Сервер не вернул данные веб-сервера', 'The server didn’t return web server info'),
    );
  const info: WebInfo = {
    servers: [],
    sites: [],
    certbot: /^certbot=1/m.test(stdout),
    pm: (stdout.match(/^pm=(\w+)/m)?.[1] as WebInfo['pm']) ?? null,
  };
  let cur: WebSite | null = null;
  let caddy: WebSite | null = null;
  let inCaddy = false;
  const push = () => {
    if (cur) info.sites.push(cur);
    cur = null;
  };
  for (const line of stdout.split('\n')) {
    const w = line.match(/^web=(\w+) (\S+)\s*(.*)$/);
    if (w) {
      info.servers.push({ kind: w[1] as WebKind, active: w[2] === 'active', version: w[3].trim() });
      continue;
    }
    const f = line.match(/^== FILE (\w+):(\w+) (on|off) (.+)$/);
    if (f) {
      push();
      cur = {
        file: f[4],
        kind: f[1] as WebKind,
        mode: f[2] as WebSite['mode'],
        enabled: f[3] === 'on',
        names: [],
        listen: [],
        ssl: false,
        roots: [],
        proxies: [],
      };
      continue;
    }
    if (line.startsWith('== CADDY ')) {
      push();
      inCaddy = true;
      continue;
    }
    if (line === '== END' || line === '__WEB_OK__') {
      push();
      inCaddy = false;
      caddy = null;
      continue;
    }
    if (inCaddy) {
      const site = line.match(/^site (.+)$/);
      if (site) {
        const names = site[1]
          .split(/[\s,]+/)
          .map((a) => a.replace(/^https?:\/\//, ''))
          .filter(Boolean);
        caddy = {
          file: '/etc/caddy/Caddyfile',
          kind: 'caddy',
          mode: 'fixed',
          enabled: true,
          names: names.map((n) => n.replace(/:\d+$/, '')).filter((n) => n && !n.startsWith(':')),
          listen: names.filter((n) => /:\d+$/.test(n)).map((n) => n.replace(/^.*:/, '')),
          ssl:
            !site[1].startsWith('http://') &&
            names.some((n) => /[a-z]/i.test(n) && !n.startsWith(':')),
          roots: [],
          proxies: [],
        };
        info.sites.push(caddy);
      } else if (caddy) {
        const [k, ...v] = line.split(/\s+/);
        if (k === 'reverse_proxy') caddy.proxies.push(v.join(' '));
        else if (k === 'root') caddy.roots.push(v.filter((x) => x !== '*').join(' '));
        else if (k === 'redir') caddy.redirect = v[0];
      }
      continue;
    }
    if (!cur) continue;
    const site: WebSite = cur;
    const [k0, ...rest] = line.split(/\s+/);
    const k = k0.toLowerCase();
    const v = rest.map(clean).filter(Boolean);
    switch (k) {
      case 'server_name':
      case 'servername':
      case 'serveralias':
        for (const n of v) if (n !== '_' && !site.names.includes(n)) site.names.push(n);
        break;
      case 'listen':
        if (v[0]) {
          const port = v[0].replace(/^.*:/, '').replace(/^\[.*\]:?/, '');
          if (!site.listen.includes(port)) site.listen.push(port);
          if (v.includes('ssl') || port === '443') site.ssl = true;
        }
        break;
      case '<virtualhost': {
        const port = line.match(/:(\d+)/)?.[1];
        if (port && !site.listen.includes(port)) site.listen.push(port);
        if (port === '443') site.ssl = true;
        break;
      }
      case 'ssl_certificate':
      case 'sslcertificatefile':
      case 'sslengine':
        site.ssl = true;
        break;
      case 'root':
      case 'documentroot':
        if (v[0] && !site.roots.includes(v[0])) site.roots.push(v[0]);
        break;
      case 'proxy_pass':
        if (v[0] && !site.proxies.includes(v[0])) site.proxies.push(v[0]);
        break;
      case 'proxypass':
        if (v[1] && !site.proxies.includes(v[1])) site.proxies.push(v[1]);
        break;
      case 'return':
        if (/^30[1278]$/.test(v[0] ?? '')) site.redirect = v[1];
        break;
    }
  }
  push();
  return info;
}

/** "example.com", or the file name when the site has no server_name. */
export function siteTitle(s: WebSite) {
  return s.names[0] ?? s.file.split('/').pop() ?? s.file;
}

export function siteSummary(s: WebSite) {
  const parts: string[] = [];
  if (s.names.length > 1)
    parts.push(
      tr(
        `ещё ${s.names.length - 1}: ${s.names.slice(1, 3).join(', ')}`,
        `${s.names.length - 1} more: ${s.names.slice(1, 3).join(', ')}`,
      ),
    );
  const toHttps = !!s.redirect && /^https:\/\/\$(host|server_name)/.test(s.redirect);
  if (s.proxies.length) parts.push(`→ ${s.proxies[0]}`);
  else if (s.roots.length) parts.push(tr(`папка ${s.roots[0]}`, `folder ${s.roots[0]}`));
  else if (s.redirect && !toHttps)
    parts.push(
      tr(
        `перенаправляет на ${s.redirect.replace(/\$\w+/g, '…')}`,
        `redirects to ${s.redirect.replace(/\$\w+/g, '…')}`,
      ),
    );
  if (toHttps) parts.push('http → https');
  if (s.listen.length) parts.push(tr(`порт ${s.listen.join(', ')}`, `port ${s.listen.join(', ')}`));
  return parts.join(' · ');
}

export const testCommand = (k: WebKind) =>
  k === 'nginx'
    ? 'nginx -t'
    : k === 'apache2'
      ? 'apache2ctl configtest'
      : k === 'httpd'
        ? 'apachectl configtest'
        : 'caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile';

const tail = (s: string, n = 8) => s.trim().split('\n').filter(Boolean).slice(-n).join('\n');

/** Config test: { ok, output }. Never throws on a failed test. */
export async function testConfig(server: Server, kind: WebKind) {
  const r = await runShell(server, `${testCommand(kind)} 2>&1; echo "__RC__$?"`, { root: true });
  const ok = /__RC__0\b/.test(r.stdout);
  return { ok, output: tail(r.stdout.replace(/__RC__\d+/, ''), 12) };
}

export function reloadWeb(server: Server, kind: WebKind) {
  return logged(server, tr(`Перезагрузка ${kind}`, `Reload ${kind}`), async () => {
    const r = await runShell(
      server,
      `${testCommand(kind)} 2>&1 && systemctl reload ${kind} 2>&1 && echo __OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        tr(
          `Конфиг с ошибкой, перезагрузка отменена:\n${tail(r.stdout + r.stderr)}`,
          `The config has errors, reload cancelled:\n${tail(r.stdout + r.stderr)}`,
        ),
      );
  });
}

export function restartWeb(server: Server, kind: WebKind) {
  return logged(server, tr(`Перезапуск ${kind}`, `Restart ${kind}`), async () => {
    const r = await runShell(
      server,
      `${testCommand(kind)} 2>&1 && systemctl restart ${kind} 2>&1 && echo __OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        tr(
          `Не перезапущен:\n${tail(r.stdout + r.stderr)}`,
          `Not restarted:\n${tail(r.stdout + r.stderr)}`,
        ),
      );
  });
}

const SAFE_FILE = /^\/etc\/(nginx|apache2|httpd)\/[\w./@+-]+$/;

/** Switch a site on or off; tests the config and puts things back if the test fails. */
export function setSiteEnabled(server: Server, site: WebSite, on: boolean) {
  if (site.mode === 'fixed' || !SAFE_FILE.test(site.file) || site.file.includes('..'))
    throw new Error(
      tr(
        'Этот сайт так не выключить — правьте конфиг',
        'This site can’t be switched off this way — edit the config',
      ),
    );
  const f = shq(site.file);
  const base = site.file.split('/').pop() ?? '';
  let doIt: string;
  let undo: string;
  if (site.kind === 'nginx' && site.mode === 'avail') {
    const link = shq(`/etc/nginx/sites-enabled/${base}`);
    doIt = on
      ? `ln -s ${f} ${link}`
      : `for l in /etc/nginx/sites-enabled/*; do [ "$(readlink -f "$l")" = "$(readlink -f ${f})" ] && rm -f "$l" && echo "$l" > /tmp/sm-ws.$$; done`;
    undo = on ? `rm -f ${link}` : `ln -s ${f} "$(cat /tmp/sm-ws.$$)"`;
  } else if (site.kind === 'apache2' && site.mode === 'avail') {
    const name = shq(base.replace(/\.conf$/, ''));
    doIt = `${on ? 'a2ensite' : 'a2dissite'} -q ${name}`;
    undo = `${on ? 'a2dissite' : 'a2ensite'} -q ${name}`;
  } else {
    const plain = site.file.replace(/\.off$/, '');
    const to = shq(on ? plain : `${plain}.off`);
    doIt = `mv ${f} ${to}`;
    undo = `mv ${to} ${f}`;
  }
  const kind = site.kind;
  return logged(
    server,
    on
      ? tr(`Включён сайт ${siteTitle(site)}`, `Enabled site ${siteTitle(site)}`)
      : tr(`Выключен сайт ${siteTitle(site)}`, `Disabled site ${siteTitle(site)}`),
    async () => {
      const r = await runShell(
        server,
        [
          `${doIt} || { echo __FAIL__; exit 0; }`,
          `if out=$(${testCommand(kind)} 2>&1); then systemctl reload ${kind} 2>&1 && echo __OK__; else ${undo}; echo "$out"; echo __BAD__; fi`,
          'rm -f /tmp/sm-ws.$$',
        ].join('\n'),
        { root: true },
      );
      if (r.stdout.includes('__OK__')) return;
      if (r.stdout.includes('__BAD__'))
        throw new Error(
          tr(
            `Конфиг с ошибкой — всё вернул как было:\n${tail(r.stdout.replace('__BAD__', ''))}`,
            `The config has errors — everything was rolled back:\n${tail(r.stdout.replace('__BAD__', ''))}`,
          ),
        );
      throw new Error(tail(r.stdout + r.stderr) || tr('Не получилось', 'Something went wrong'));
    },
    site.file,
  );
}

export function errorLogCommand(kind: WebKind, lines: number) {
  const n = Math.max(10, Math.min(1000, Math.floor(lines)));
  switch (kind) {
    case 'nginx':
      return `tail -n ${n} /var/log/nginx/error.log 2>&1`;
    case 'apache2':
      return `tail -n ${n} /var/log/apache2/error.log 2>&1`;
    case 'httpd':
      return `tail -n ${n} /var/log/httpd/error_log 2>&1`;
    case 'caddy':
      return `journalctl -u caddy -n ${n} --no-pager -o cat 2>&1 | grep -iE '"level":"(error|warn)"|error|warn' | tail -n ${n}`;
  }
}

export const WEB_NAMES: Record<WebKind, string> = {
  nginx: 'nginx',
  apache2: 'Apache',
  httpd: 'Apache',
  caddy: 'Caddy',
};
