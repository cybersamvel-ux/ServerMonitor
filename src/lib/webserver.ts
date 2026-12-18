/**
 * nginx / Apache / Caddy: which is installed, its sites (config files and the
 * domains, ports and backends in them), config test, reload, enabling and
 * disabling a site, error log. Everything over the SSH exec channel.
 *
 * Layouts differ per system: Debian sites-available/-enabled, RHEL conf.d,
 * Alpine http.d (nginx) and /etc/apache2/conf.d, openSUSE vhosts.d, Arch a
 * single nginx.conf / httpd.conf, FreeBSD /usr/local/etc. Apache's service is
 * apache2 (Debian, Alpine, SUSE), httpd (RHEL, Arch) or apache24 (FreeBSD).
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { apacheService, installScript, svc, type PkgSpec } from './os-packages';
import { ensurePlatform, type ServerPlatform } from './platform';
import type { Server } from './servers';
import { tr } from './i18n';

/** apache2: Debian layout (a2ensite); httpd: any other Apache. */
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
  /** service: the init's name for it (apache2, httpd, apache24…). */
  servers: { kind: WebKind; active: boolean; version: string; service: string }[];
  sites: WebSite[];
  certbot: boolean;
  pm: 'apt' | 'dnf' | 'yum' | 'apk' | 'pacman' | 'zypper' | 'pkg' | null;
};

export const WEB_COMMAND = String.raw`export LC_ALL=C
is_up() { if [ -d /run/systemd/system ]; then systemctl is-active --quiet "$1"; elif command -v rc-service >/dev/null 2>&1; then rc-service "$1" status >/dev/null 2>&1; else service "$1" status >/dev/null 2>&1 || service "$1" onestatus >/dev/null 2>&1; fi; }
up() { if is_up "$1" || pgrep -x "$2" >/dev/null 2>&1; then echo active; else echo inactive; fi; }
bin() { for d in /usr/sbin /usr/local/sbin /usr/bin /usr/local/bin; do [ -x "$d/$1" ] && { echo "$d/$1"; return 0; }; done; command -v "$1" 2>/dev/null; }
apv() { "$1" -v 2>/dev/null | sed -n 's/^Server version: Apache\///p' | cut -d' ' -f1; }
if b=$(bin nginx); then echo "web=nginx $(up nginx nginx) nginx $("$b" -v 2>&1 | sed 's/.*nginx\///')"; fi
if b=$(bin apache2); then echo "web=apache2 $(up apache2 apache2) apache2 $(apv "$b")"
elif b=$(bin httpd) && { [ -d /etc/httpd ] || [ -d /etc/apache2 ] || [ -d /usr/local/etc/apache24 ]; }; then
  case "$(readlink -f "$b" 2>/dev/null)" in
    *busybox*) ;;
    *) if [ -d /usr/local/etc/apache24 ]; then s=apache24; elif [ -d /etc/httpd ]; then s=httpd; else s=apache2; fi
       v=$(apv "$b"); [ -n "$v" ] && echo "web=httpd $(up $s httpd) $s $v";;
  esac
fi
if b=$(bin caddy); then echo "web=caddy $(up caddy caddy) caddy $("$b" version 2>/dev/null | cut -d' ' -f1)"; fi
command -v certbot >/dev/null 2>&1 && echo certbot=1
for p in apk pacman zypper dnf yum apt-get pkg; do if command -v $p >/dev/null 2>&1; then echo "pm=$p" | sed 's/apt-get/apt/'; break; fi; done
emit() {
  echo "== FILE $2 $3 $1"
  grep -hiE '^[[:space:]]*(server_name|listen|root|proxy_pass|ssl_certificate|return|ServerName|ServerAlias|DocumentRoot|ProxyPass|SSLEngine|SSLCertificateFile|<VirtualHost)[[:space:]>]' "$1" 2>/dev/null | sed 's/#.*//; s/;[[:space:]]*$//; s/^[[:space:]]*//' | head -n 60
}
enabled_in() { for l in "$2"/*; do [ -e "$l" ] && [ "$(readlink -f "$l")" = "$(readlink -f "$1")" ] && return 0; done; return 1; }
for N in /etc/nginx /usr/local/etc/nginx; do
  [ -d "$N" ] || continue
  for f in "$N"/sites-available/*; do [ -f "$f" ] || continue; if enabled_in "$f" "$N/sites-enabled"; then emit "$f" nginx:avail on; else emit "$f" nginx:avail off; fi; done
  for f in "$N"/sites-enabled/*; do [ -f "$f" ] || continue; case "$(readlink -f "$f")" in "$N"/sites-available/*) continue;; esac; emit "$f" nginx:fixed on; done
  for f in "$N"/conf.d/*.conf "$N"/conf.d/*.conf.off "$N"/http.d/*.conf "$N"/http.d/*.conf.off "$N"/vhosts.d/*.conf "$N"/vhosts.d/*.conf.off; do [ -f "$f" ] || continue; case "$f" in *.off) emit "$f" nginx:confd off;; *) emit "$f" nginx:confd on;; esac; done
  grep -qE '^[[:space:]]*server_name[[:space:]]' "$N/nginx.conf" 2>/dev/null && emit "$N/nginx.conf" nginx:fixed on
done
if [ -d /etc/apache2/sites-available ]; then
  for f in /etc/apache2/sites-available/*.conf; do [ -f "$f" ] || continue; if enabled_in "$f" /etc/apache2/sites-enabled; then emit "$f" apache2:avail on; else emit "$f" apache2:avail off; fi; done
fi
for d in /etc/httpd/conf.d /etc/apache2/conf.d /etc/apache2/vhosts.d /usr/local/etc/apache24/Includes; do
  [ -d "$d" ] || continue
  for f in "$d"/*.conf "$d"/*.conf.off; do [ -f "$f" ] || continue; grep -qi '<VirtualHost' "$f" || continue; case "$f" in *.off) emit "$f" httpd:confd off;; *) emit "$f" httpd:confd on;; esac; done
done
for f in /etc/httpd/conf/httpd.conf /etc/apache2/httpd.conf /usr/local/etc/apache24/httpd.conf; do
  grep -qiE '^[[:space:]]*<VirtualHost' "$f" 2>/dev/null && emit "$f" httpd:fixed on
done
for C in /etc/caddy/Caddyfile /usr/local/etc/caddy/Caddyfile; do
  [ -f "$C" ] || continue
  echo "== CADDY $C"
  awk '{ l=$0; sub(/#.*/,"",l); gsub(/^[ \t]+|[ \t]+$/,"",l); if (l=="") next
    if (d==0 && l ~ /\{$/) { a=l; sub(/[ \t]*\{$/,"",a); if (a!="" && a !~ /^\(/) print "site " a }
    else if (d==1 && l ~ /^(reverse_proxy|root|file_server|redir)/) print l
    o=l; n=gsub(/\{/,"",o); o=l; m=gsub(/\}/,"",o); d+=n-m }' "$C"
  echo "== END"
done
echo __WEB_OK__`;

const clean = (s: string) => s.replace(/["';]/g, '').trim();

export function parseWeb(raw: string): WebInfo {
  const stdout = raw.replace(/\r/g, '');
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
  let caddyFile = '/etc/caddy/Caddyfile';
  const push = () => {
    if (cur) info.sites.push(cur);
    cur = null;
  };
  for (const line of stdout.split('\n')) {
    const w = line.match(/^web=(\w+) (\S+) (\S+)\s*(.*)$/);
    if (w) {
      info.servers.push({
        kind: w[1] as WebKind,
        active: w[2] === 'active',
        service: w[3],
        version: w[4].trim(),
      });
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
      caddyFile = line.slice(9).trim();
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
          file: caddyFile,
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
      case 'documentroot': {
        // A quoted path may have spaces: root "/srv/my site";
        const q = line.match(/^\S+\s+(["'])(.*?)\1/);
        const root = q ? q[2] : v[0]?.replace(/^["']|["']$/g, '');
        if (root && !site.roots.includes(root)) site.roots.push(root);
        break;
      }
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

const CADDYFILE =
  '"$(if [ -f /etc/caddy/Caddyfile ]; then echo /etc/caddy/Caddyfile; else echo /usr/local/etc/caddy/Caddyfile; fi)"';

export const testCommand = (k: WebKind) =>
  k === 'nginx'
    ? 'nginx -t'
    : k === 'caddy'
      ? `caddy validate --config ${CADDYFILE} --adapter caddyfile`
      : // Debian has apache2ctl; RHEL, Alpine, Arch, SUSE and FreeBSD apachectl.
        '{ if command -v apache2ctl >/dev/null 2>&1; then apache2ctl configtest; else apachectl configtest; fi; }';

/** The init's name for the web server (from detection, else by distro). */
export function webService(p: ServerPlatform | undefined, kind: WebKind, service?: string) {
  if (service && /^[\w.@-]+$/.test(service)) return service;
  return kind === 'apache2' || kind === 'httpd' ? apacheService(p, kind) : kind;
}

const tail = (s: string, n = 8) => s.trim().split('\n').filter(Boolean).slice(-n).join('\n');

/** Config test: { ok, output }. Never throws on a failed test. */
export async function testConfig(server: Server, kind: WebKind) {
  const r = await runShell(server, `${testCommand(kind)} 2>&1; echo "__RC__$?"`, { root: true });
  const ok = /__RC__0\b/.test(r.stdout);
  return { ok, output: tail(r.stdout.replace(/__RC__\d+/, ''), 12) };
}

export function reloadWeb(server: Server, kind: WebKind, service?: string) {
  return logged(server, tr(`Перезагрузка ${kind}`, `Reload ${kind}`), async () => {
    const p = (await ensurePlatform(server)) ?? undefined;
    const r = await runShell(
      server,
      `${testCommand(kind)} 2>&1 && { ${svc(p, 'reload', webService(p, kind, service))}; } 2>&1 && echo __OK__`,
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

export function restartWeb(server: Server, kind: WebKind, service?: string) {
  return logged(server, tr(`Перезапуск ${kind}`, `Restart ${kind}`), async () => {
    const p = (await ensurePlatform(server)) ?? undefined;
    const r = await runShell(
      server,
      `${testCommand(kind)} 2>&1 && { ${svc(p, 'restart', webService(p, kind, service))}; } 2>&1 && echo __OK__`,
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

const SAFE_FILE = /^\/(etc|usr\/local\/etc)\/(nginx|apache2|httpd|apache24)\/[\w./@+-]+$/;

/** Switch a site on or off; tests the config and puts things back if the test fails. */
export function setSiteEnabled(server: Server, site: WebSite, on: boolean, service?: string) {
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
    // /etc/nginx or /usr/local/etc/nginx: sites-enabled sits next to sites-available.
    const enabledDir = site.file.replace(/\/sites-available\/[^/]+$/, '/sites-enabled');
    const link = shq(`${enabledDir}/${base}`);
    doIt = on
      ? `ln -s ${f} ${link}`
      : `for l in ${shq(enabledDir)}/*; do [ "$(readlink -f "$l")" = "$(readlink -f ${f})" ] && rm -f "$l" && echo "$l" > /tmp/sm-ws.$$; done`;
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
      const p = (await ensurePlatform(server)) ?? undefined;
      const reload = svc(p, 'reload', webService(p, kind, service));
      const r = await runShell(
        server,
        [
          `${doIt} || { echo __FAIL__; exit 0; }`,
          `if out=$(${testCommand(kind)} 2>&1); then { ${reload}; } 2>&1 && echo __OK__; else ${undo}; echo "$out"; echo __BAD__; fi`,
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

/** Error log: the file each distro uses; Caddy logs to the journal (systemd) or /var/log/caddy. */
export function errorLogCommand(kind: WebKind, lines: number) {
  const n = Math.max(10, Math.min(1000, Math.floor(lines)));
  switch (kind) {
    case 'nginx':
      return `tail -n ${n} /var/log/nginx/error.log 2>&1`;
    case 'apache2':
    case 'httpd':
      return `for f in /var/log/apache2/error.log /var/log/apache2/error_log /var/log/httpd/error_log /var/log/httpd-error.log; do [ -f "$f" ] && { tail -n ${n} "$f"; exit 0; }; done; echo "${tr('Журнал ошибок Apache не найден', 'Apache error log not found')}"`;
    case 'caddy':
      return `if [ -d /run/systemd/system ]; then journalctl -u caddy -n ${n} --no-pager -o cat 2>&1; else f=$(ls -t /var/log/caddy/*.log 2>/dev/null | head -n 1); [ -n "$f" ] && tail -n ${n * 3} "$f"; fi | grep -iE '"level":"(error|warn)"|error|warn' | tail -n ${n}`;
  }
}

export const WEB_NAMES: Record<WebKind, string> = {
  nginx: 'nginx',
  apache2: 'Apache',
  httpd: 'Apache',
  caddy: 'Caddy',
};

// ---------- install ----------

export type InstallableWeb = 'nginx' | 'apache' | 'caddy' | 'traefik';

const WEB_PKGS: Record<Exclude<InstallableWeb, 'traefik'>, PkgSpec> = {
  nginx: {
    apt: 'nginx',
    dnf: 'nginx',
    yum: 'nginx',
    apk: 'nginx',
    pacman: 'nginx',
    zypper: 'nginx',
    pkg: 'nginx',
  },
  apache: {
    apt: 'apache2',
    dnf: 'httpd',
    yum: 'httpd',
    apk: 'apache2',
    pacman: 'apache',
    zypper: 'apache2',
    pkg: 'apache24',
  },
  // Debian 12+ / Ubuntu 24.04+, Fedora, Alpine, Arch, SUSE, FreeBSD carry it.
  caddy: {
    apt: 'caddy',
    dnf: 'caddy',
    yum: 'caddy',
    apk: 'caddy',
    pacman: 'caddy',
    zypper: 'caddy',
    pkg: 'caddy',
  },
};

export const INSTALL_WEB_TEXT: Record<InstallableWeb, string> = {
  nginx: 'nginx',
  apache: 'Apache',
  caddy: 'Caddy',
  traefik: 'Traefik',
};

/** Installs the web server from the system's repositories, enables and starts it. */
export function installWebServer(server: Server, web: Exclude<InstallableWeb, 'traefik'>) {
  return logged(
    server,
    tr(`Установлен ${INSTALL_WEB_TEXT[web]}`, `Installed ${INSTALL_WEB_TEXT[web]}`),
    async () => {
      const p = (await ensurePlatform(server)) ?? undefined;
      const name = web === 'apache' ? apacheService(p, 'httpd') : web;
      const r = await runShell(
        server,
        `{ ${installScript(p, WEB_PKGS[web], { what: INSTALL_WEB_TEXT[web], epel: web !== 'apache' })}; } 2>&1 | tail -n 6 && { ${svc(p, 'enable-now', name)}; } 2>&1 | tail -n 3; ${web === 'apache' ? '{ command -v apachectl || command -v apache2ctl || command -v httpd || [ -x /usr/sbin/apache2 ]; }' : `command -v ${web}`} >/dev/null 2>&1 && echo __OK__`,
        { root: true },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(
          r.stdout.trim().split('\n').slice(-6).join('\n') ||
            tr(
              `${INSTALL_WEB_TEXT[web]} не установился`,
              `${INSTALL_WEB_TEXT[web]} wasn’t installed`,
            ),
        );
    },
  );
}

// ---------- main configs, removal ----------

/** Main config files that exist, per kind: "kind\tpath". Docker ones: sm-caddy, sm-traefik. */
export const MAIN_CONFIGS_COMMAND = String.raw`for f in /etc/nginx/nginx.conf /usr/local/etc/nginx/nginx.conf; do [ -f "$f" ] && echo "nginx	$f"; done
for f in /etc/apache2/apache2.conf /etc/apache2/ports.conf /etc/apache2/httpd.conf /etc/httpd/conf/httpd.conf /usr/local/etc/apache24/httpd.conf; do [ -f "$f" ] && echo "apache	$f"; done
for f in /etc/caddy/Caddyfile /usr/local/etc/caddy/Caddyfile; do [ -f "$f" ] && echo "caddy	$f"; done
[ -f /opt/caddy/Caddyfile ] && echo "sm-caddy	/opt/caddy/Caddyfile"
if [ -f /opt/traefik/traefik.yml ]; then echo "sm-traefik	/opt/traefik/traefik.yml"; for f in /opt/traefik/dynamic/*.yml; do [ -f "$f" ] && echo "sm-traefik	$f"; done; fi
echo __CONF_OK__`;

export type ConfigGroup = 'nginx' | 'apache' | 'caddy' | 'sm-caddy' | 'sm-traefik';

export function parseMainConfigs(stdout: string): Record<ConfigGroup, string[]> {
  if (!stdout.includes('__CONF_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const out: Record<ConfigGroup, string[]> = {
    nginx: [],
    apache: [],
    caddy: [],
    'sm-caddy': [],
    'sm-traefik': [],
  };
  for (const line of stdout.split('\n')) {
    const [k, f] = line.trim().split('\t');
    if (f && k in out) out[k as ConfigGroup].push(f);
  }
  return out;
}

/** Which config group a host web server uses. */
export const configGroup = (k: WebKind): ConfigGroup =>
  k === 'apache2' || k === 'httpd' ? 'apache' : k;

const RM_PKGS: Record<'nginx' | 'apache' | 'caddy', string> = {
  nginx: 'nginx nginx-common nginx-core nginx-full nginx-light nginx-extras nginx-mainline',
  apache: 'apache2 apache2-bin apache2-data apache2-utils httpd httpd-tools apache apache24',
  caddy: 'caddy',
};
const CONF_DIRS: Record<'nginx' | 'apache' | 'caddy', string> = {
  nginx: '/etc/nginx /usr/local/etc/nginx /var/log/nginx',
  apache: '/etc/apache2 /etc/httpd /usr/local/etc/apache24 /var/log/apache2 /var/log/httpd',
  caddy: '/etc/caddy /usr/local/etc/caddy /var/lib/caddy',
};

/**
 * Removes a host web server: stops it, removes its packages, optionally its
 * configs and logs. Site files (/var/www…) are never touched.
 */
export function uninstallWebServer(
  server: Server,
  kind: WebKind,
  withConfig: boolean,
  service?: string,
) {
  const g = configGroup(kind) as 'nginx' | 'apache' | 'caddy';
  const bin =
    g === 'apache'
      ? '{ command -v apache2 || command -v httpd || [ -x /usr/sbin/apache2 ] || [ -x /usr/sbin/httpd ]; }'
      : `command -v ${g}`;
  return logged(server, tr(`${WEB_NAMES[kind]} удалён`, `${WEB_NAMES[kind]} removed`), async () => {
    const p = (await ensurePlatform(server)) ?? undefined;
    const name = webService(p, kind, service);
    const cmd = `{ ${svc(p, 'stop', name)}; } >/dev/null 2>&1; { ${svc(p, 'disable', name)}; } >/dev/null 2>&1
for p in ${RM_PKGS[g]}; do
  if command -v dpkg >/dev/null 2>&1 && dpkg -s $p >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get ${withConfig ? 'purge' : 'remove'} -y -qq $p >/dev/null 2>&1
  elif command -v rpm >/dev/null 2>&1 && rpm -q $p >/dev/null 2>&1; then if command -v dnf >/dev/null 2>&1; then dnf remove -y -q $p; elif command -v yum >/dev/null 2>&1; then yum remove -y -q $p; else zypper -n rm $p; fi >/dev/null 2>&1
  elif command -v apk >/dev/null 2>&1 && apk info -e $p >/dev/null 2>&1; then apk del -q $p
  elif command -v pacman >/dev/null 2>&1 && pacman -Q $p >/dev/null 2>&1; then pacman -R --noconfirm $p >/dev/null
  elif command -v pkg >/dev/null 2>&1 && pkg info -e $p >/dev/null 2>&1; then pkg delete -y $p >/dev/null; fi
done
${withConfig ? `rm -rf ${CONF_DIRS[g]}` : ''}
if ${bin} >/dev/null 2>&1; then echo "${tr('Программа осталась на сервере — возможно, поставлена не из пакета', 'Still on the server — maybe not installed from a package')}"; exit 1; fi
echo __RM_OK__`;
    const r = await runShell(server, cmd, { root: true });
    if (!r.stdout.includes('__RM_OK__'))
      throw new Error(
        r.stdout.trim().split('\n').slice(-3).join('\n') ||
          tr('Не удалось удалить', 'Could not remove'),
      );
  });
}
