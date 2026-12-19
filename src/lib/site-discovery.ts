/**
 * Finds the sites a server serves: nginx (`nginx -T`, else the config files),
 * Apache (`apachectl -S`), Caddyfiles, Traefik routes (our files and Docker
 * labels). A web server in a container that has ports 80/443 or the host's network is
 * asked inside it. Let's Encrypt certificates tell which ones have HTTPS.
 */

import { tr } from './i18n';

export type FoundSite = {
  host: string;
  url: string;
  /** Where it was found: nginx, apache, caddy, traefik. */
  source: string;
};

// awk that walks nginx config: every `server { … }` block prints its names and
// whether it listens on 443 / ssl.
const NGINX_AWK = String.raw`{ l=$0; sub(/#.*/,"",l) }
!inb && l ~ /^[[:space:]]*server[[:space:]]*\{/ { inb=1; bd=depth; names=""; ssl=0 }
inb && l ~ /^[[:space:]]*server_name[[:space:]]/ { x=l; sub(/^[[:space:]]*server_name[[:space:]]+/,"",x); sub(/;.*/,"",x); names=names " " x }
inb && l ~ /^[[:space:]]*listen[[:space:]]/ && (l ~ /443/ || l ~ /[[:space:]]ssl([[:space:];]|$)/) { ssl=1 }
{ o=gsub(/\{/,"{",l); c=gsub(/\}/,"}",l); depth+=o-c }
inb && depth<=bd { n=split(names,a," "); for(i=1;i<=n;i++) print "nginx\t" a[i] "\t" ssl; inb=0 }`;

const APACHE_AWK = String.raw`/namevhost/ { for(i=1;i<=NF;i++){ if($i=="port") p=$(i+1); if($i=="namevhost") print "apache\t" $(i+1) "\t" (p==443) } next }
/^[^ ]*:[0-9]+[[:space:]]+[^ ]+[[:space:]]+\(/ { split($1,a,":"); p=a[2]; print "apache\t" $2 "\t" (p==443); next }
$1=="alias" { print "apache\t" $2 "\t" (p==443) }`;

// Site addresses of a Caddyfile: top-level lines ending in "{", not snippets "(…)" or the global block.
const CADDY_AWK = String.raw`{ l=$0; sub(/#.*/,"",l) }
depth==0 && l ~ /\{[[:space:]]*$/ && l !~ /^[[:space:]]*[({]/ { x=l; sub(/\{[[:space:]]*$/,"",x); gsub(/,/," ",x); n=split(x,a," "); for(i=1;i<=n;i++) print "caddy\t" a[i] "\t2" }
{ o=gsub(/\{/,"{",l); c=gsub(/\}/,"}",l); depth+=o-c }`;

// Running config of Caddy from its local admin address: also has what was imported or sent to it.
const CADDY_API =
  'U=http://127.0.0.1:2019/config/apps/http/servers; wget -qO- -T 3 $U 2>/dev/null || curl -s -m 3 $U 2>/dev/null';

export const DISCOVER_SITES_COMMAND = String.raw`export LC_ALL=C
api_hosts() { grep -oE '"host":\[[^]]*\]' | grep -oE '"[^"]+"' | tr -d '"' | awk '$0 != "host" { print "caddy\t" $0 "\t3" }'; }
B=$(printf '\140')
if command -v nginx >/dev/null 2>&1; then
  { nginx -T 2>/dev/null || cat /etc/nginx/nginx.conf /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf /etc/nginx/http.d/*.conf /usr/local/etc/nginx/nginx.conf 2>/dev/null; } | awk '${NGINX_AWK}'
fi
for a in apache2ctl apachectl httpd; do
  command -v $a >/dev/null 2>&1 && { $a -S 2>/dev/null | awk '${APACHE_AWK}'; break; }
done
for f in /etc/caddy/Caddyfile /opt/caddy/Caddyfile /usr/local/etc/caddy/Caddyfile; do [ -f "$f" ] && awk '${CADDY_AWK}' "$f"; done
{ cat /opt/traefik/dynamic/*.yml 2>/dev/null; command -v docker >/dev/null 2>&1 && docker ps --format '{{.Labels}}' 2>/dev/null; } | grep -oE "Host\(($B[^$B]+$B,? *)+\)" | tr -d '()' | sed 's/^Host//' | tr ',' '\n' | tr -d "$B " | awk 'NF { print "traefik\t" $0 "\t2" }'
{ ${CADDY_API}; } | api_hosts
if command -v docker >/dev/null 2>&1; then
  T=; command -v timeout >/dev/null 2>&1 && T='timeout 8'
  for c in $(docker ps -q 2>/dev/null | xargs -r docker inspect -f '{{.Id}} {{.HostConfig.NetworkMode}} {{json .HostConfig.PortBindings}}' 2>/dev/null | grep -E '^[0-9a-f]+ host |"HostPort":"(80|443)"' | cut -d' ' -f1 | head -12); do
    $T docker exec $c cat /etc/caddy/Caddyfile 2>/dev/null | awk '${CADDY_AWK}'
    $T docker exec $c sh -c '${CADDY_API}' 2>/dev/null | api_hosts
    $T docker exec $c nginx -T 2>/dev/null | awk '${NGINX_AWK}'
    $T docker exec $c apachectl -S 2>/dev/null | awk '${APACHE_AWK}'
  done
fi
ls /etc/letsencrypt/live 2>/dev/null | awk '{ print "cert\t" $0 }'
echo __FOUND_OK__`;

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

/**
 * Turns the raw lines into site addresses: no IPs, wildcards, localhost or
 * catch-alls; www.x is dropped when x itself is served, unless `www`.
 */
export function parseFoundSites(stdout: string, www = false): FoundSite[] {
  if (!stdout.includes('__FOUND_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const certs = new Set<string>();
  const raw: { source: string; addr: string; ssl: string }[] = [];
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    const [source, addr, ssl = '0'] = line.split('\t');
    if (!source || !addr) continue;
    if (source === 'cert') certs.add(addr.trim().toLowerCase());
    else raw.push({ source, addr: addr.trim(), ssl });
  }
  const found = new Map<string, FoundSite>();
  for (const r of raw) {
    let a = r.addr.toLowerCase().replace(/^['"]|['"]$/g, '');
    let scheme: 'http' | 'https' | null = null;
    const m = a.match(/^(https?):\/\//);
    if (m) {
      scheme = m[1] as 'http' | 'https';
      a = a.slice(m[0].length);
    }
    a = a.replace(/\/.*$/, '');
    let port = '';
    const pm = a.match(/^(.*):(\d+)$/);
    if (pm) {
      a = pm[1];
      port = pm[2];
    }
    if (
      !HOST.test(a) ||
      a.endsWith('.local') ||
      a.endsWith('.localhost') ||
      a.endsWith('.internal')
    )
      continue;
    const https =
      scheme === 'https' ||
      (scheme !== 'http' &&
        (r.ssl === '1' ||
          port === '443' ||
          // Caddy and Traefik serve HTTPS on their own unless told otherwise.
          // Caddy: automatic HTTPS on any port except plain :80.
          ((r.ssl === '2' || r.ssl === '3') && port !== '80') ||
          certs.has(a) ||
          certs.has(a.replace(/^www\./, ''))));
    const p = port && port !== '80' && port !== '443' ? `:${port}` : '';
    const url = `${https ? 'https' : 'http'}://${a}${p}`;
    const prev = found.get(a);
    // The API names hosts without saying how they are served: the config file knows better.
    if (prev && r.ssl === '3') continue;
    // HTTPS wins over a plain-HTTP block (the usual redirect server).
    if (!prev || (https && prev.url.startsWith('http:')))
      found.set(a, { host: a, url, source: r.source });
  }
  return [...found.values()]
    .filter((s) => www || !(s.host.startsWith('www.') && found.has(s.host.slice(4))))
    .sort((x, y) => x.host.localeCompare(y.host));
}

/** Host of a monitored URL, to hide what is already watched. */
export function urlHost(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}
