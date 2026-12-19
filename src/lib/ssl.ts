/**
 * TLS certificates on a server over plain SSH: Let's Encrypt (certbot),
 * files referenced by nginx / Apache, Caddy's own store. Expiry, domains,
 * auto-renewal, and whether the web server still serves an older copy.
 */
import { runShell, shq } from './agent';
import type { Server } from './servers';
import { logged } from './action-log';
import { tr } from './i18n';
import { installScript, LISTEN_ADDRS, svc, type PkgSpec } from './os-packages';
import { ensurePlatform } from './platform';
import { testCommand, webService } from './webserver';

/** docker: a file in a container's volume; served: what a TLS port answers with. */
export type CertSource = 'certbot' | 'nginx' | 'apache' | 'caddy' | 'docker' | 'served';

export type Cert = {
  path: string;
  sources: CertSource[];
  /** certbot certificate name (dir under /etc/letsencrypt/live). */
  certbotName?: string;
  subject: string;
  issuer: string;
  /** Short issuer for UI: «Let's Encrypt», «ZeroSSL», «самоподписанный»… */
  issuerLabel: string;
  selfSigned: boolean;
  domains: string[];
  notBefore: number;
  notAfter: number;
  fingerprint: string;
  /** The web server answers with an older copy of this certificate. */
  staleServed?: { notAfter: number };
  /** Containers whose volumes hold the file. */
  containers?: string[];
  /** TLS port of this server that answers with it. */
  servedPort?: number;
};

export type SslInfo = {
  certs: Cert[];
  certbot: boolean;
  /** certbot.timer / snap timer enabled, or a cron job. */
  autoRenew: boolean;
  /** Which timer to enable, if any exists; "cron" when there's no systemd timer (a root crontab line). */
  timerUnit: string | null;
  webServer: 'nginx' | 'apache2' | 'httpd' | 'caddy' | null;
  docker: boolean;
  /** Running containers that look like TLS proxies (Traefik, nginx-proxy, Caddy…). */
  proxies: { name: string; image: string }[];
  /** What the live check looked at. */
  probe: { count: number; ports: string[]; domains: number } | null;
};

export const SCAN_COMMAND = [
  'export LC_ALL=C',
  'command -v openssl >/dev/null 2>&1 || { echo __NO_OPENSSL__; exit 0; }',
  'command -v certbot >/dev/null 2>&1 && echo "certbot=1"',
  'tm=0; if [ -d /run/systemd/system ]; then for u in certbot.timer snap.certbot.renew.timer certbot-renew.timer; do st=$(systemctl is-enabled "$u" 2>/dev/null); [ -n "$st" ] && { echo "timer=$u $st"; tm=1; }; done; fi',
  // No systemd timer (Alpine, FreeBSD, Arch…): auto-renewal is a root crontab line.
  'command -v certbot >/dev/null 2>&1 && [ $tm = 0 ] && echo "timer=cron off"',
  'grep -qs certbot /etc/cron.d/certbot /etc/crontab /var/spool/cron/crontabs/root /var/spool/cron/root /etc/crontabs/root /var/cron/tabs/root 2>/dev/null && echo cron=1',
  'ls /etc/periodic/*/certbot* /usr/local/etc/periodic/weekly/*certbot* >/dev/null 2>&1 && echo cron=1',
  'for w in nginx apache2 httpd caddy; do case $w in httpd) [ -d /etc/httpd ] || [ -d /etc/apache2 ] || [ -d /usr/local/etc/apache24 ] || continue;; esac; if systemctl is-active --quiet "$w" 2>/dev/null || pgrep -x "$w" >/dev/null 2>&1; then echo "web=$w"; fi; done',
  // Docker: TLS proxies, certificate files in mounted volumes, domains from labels/env.
  'DK=0; command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && DK=1',
  ': > /tmp/sm-lab.$$; : > /tmp/sm-dk.$$',
  'if [ $DK = 1 ]; then',
  '  echo docker=1',
  "  docker ps --format '{{.Names}} {{.Image}}' 2>/dev/null | grep -iE 'traefik|nginx-proxy|acme|caddy|swag|letsencrypt|haproxy|certbot' | head -10 | sed 's/^/proxy /'",
  '  ids=$(docker ps -q 2>/dev/null | head -60)',
  '  if [ -n "$ids" ]; then',
  "    docker inspect --format '{{.Name}}{{range .Mounts}} {{.Source}}{{end}}' $ids 2>/dev/null | while read -r name srcs; do",
  '      name=${name#/}',
  '      for m in $srcs; do',
  '        case "$m" in /|/proc*|/sys*|/dev*|/run*|/var/run*|/usr*|/etc/ssl*|/etc/ca-certificates*|/etc/pki*) continue;; esac',
  '        [ -d "$m" ] || continue',
  '        find "$m" -maxdepth 7 -type f \\( -name cert.pem -o -name fullchain.pem -o -name "*.crt" -o -name "*.cer" \\) -size -64k 2>/dev/null | grep -v -e /archive/ -e ca-certificates -e "/ca\\." | head -30 | sed "s|^|docker:$name |"',
  '      done',
  '    done > /tmp/sm-dk.$$',
  '    docker inspect --format \'{{range $k, $v := .Config.Labels}}{{$k}}={{$v}}{{"\\n"}}{{end}}{{range .Config.Env}}{{.}}{{"\\n"}}{{end}}\' $ids 2>/dev/null > /tmp/sm-lab.$$',
  '  fi',
  'fi',
  'list() {',
  '  for f in /etc/letsencrypt/live/*/cert.pem /usr/local/etc/letsencrypt/live/*/cert.pem; do [ -f "$f" ] && echo "certbot $f"; done',
  '  grep -rhsE "^[[:space:]]*ssl_certificate[[:space:]]" /etc/nginx /usr/local/etc/nginx 2>/dev/null | awk \'{print $2}\' | tr -d \'";\' | sed "s/^/nginx /"',
  '  grep -rhsiE "^[[:space:]]*SSLCertificateFile[[:space:]]" /etc/apache2 /etc/httpd /usr/local/etc/apache24 2>/dev/null | awk \'{print $2}\' | tr -d \'"\' | sed "s/^/apache /"',
  '  find /var/lib/caddy/.local/share/caddy/certificates /root/.local/share/caddy/certificates -name "*.crt" 2>/dev/null | sed "s/^/caddy /"',
  '  cat /tmp/sm-dk.$$',
  '}',
  // Paths with nginx variables ($ssl_server_name…) can't be read.
  "list | grep -vF '$' | sort -u | head -80 > /tmp/sm-certs.$$",
  // Domains to ask the web server about (SNI).
  '{',
  "  grep -oE 'Host(SNI)?\\([^)]*\\)' /tmp/sm-lab.$$ 2>/dev/null | grep -oE '[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+'",
  "  grep -E '^(VIRTUAL_HOST|LETSENCRYPT_HOST|DOMAIN|DOMAINS|SITE_ADDRESS)=' /tmp/sm-lab.$$ 2>/dev/null | cut -d= -f2- | tr ', ' '\\n\\n'",
  "  grep -rhsE '^[[:space:]]*server_name[[:space:]]' /etc/nginx /usr/local/etc/nginx 2>/dev/null | sed 's/server_name//; s/;//' | tr ' \\t' '\\n\\n'",
  "  grep -rhsiE '^[[:space:]]*Server(Name|Alias)[[:space:]]' /etc/apache2 /etc/httpd /usr/local/etc/apache24 2>/dev/null | awk '{for (i = 2; i <= NF; i++) print $i}'",
  // BRE without \\? (BSD sed): https* matches http:// and https://.
  "} 2>/dev/null | tr -d ' \"`' | sed 's#^https*://##; s#[:/].*##' > /tmp/sm-dom.$$",
  `listen443=0; ${LISTEN_ADDRS} | grep -qE "[:.]443$" && listen443=1`,
  'n=0',
  "for p in $(awk '{print $2}' /tmp/sm-certs.$$ | sort -u); do",
  '  [ -r "$p" ] || continue',
  '  src=$(awk -v p="$p" \'$2==p {print $1}\' /tmp/sm-certs.$$ | tr "\\n" " ")',
  // CA certificates found in container volumes (ca.crt…) aren't site certificates.
  '  case "$src" in docker:*) openssl x509 -in "$p" -noout -text 2>/dev/null | grep -q "CA:TRUE" && continue;; esac',
  '  echo "== $p"',
  '  echo "src=$src"',
  '  openssl x509 -in "$p" -noout -subject -issuer -startdate -enddate -fingerprint -sha256 2>/dev/null',
  '  san=$(openssl x509 -in "$p" -noout -text 2>/dev/null | grep -A1 "Subject Alternative Name" | tail -1 | tr -d " ")',
  '  echo "san=$san"',
  '  echo "$san" | tr "," "\\n" | sed -n "s/^DNS://p" >> /tmp/sm-dom.$$',
  '  if [ $listen443 = 1 ] && [ $n -lt 15 ]; then',
  '    d=$(echo "$san" | tr "," "\\n" | sed -n "s/^DNS://p" | grep -v "^\\*" | head -1)',
  '    if [ -n "$d" ]; then n=$((n+1)); echo "served=$(echo | timeout 6 openssl s_client -connect 127.0.0.1:443 -servername "$d" 2>/dev/null | openssl x509 -noout -enddate -fingerprint -sha256 -subject 2>/dev/null | tr "\\n" "|")"; fi',
  '  fi',
  'done',
  // What the server actually serves on its TLS ports (covers certificates
  // kept inside containers: Traefik, nginx-proxy, Nginx Proxy Manager…).
  `ports=$( { ${LISTEN_ADDRS} | sed 's/.*[:.]//'; [ $DK = 1 ] && docker ps --format '{{.Ports}}' 2>/dev/null | tr ',' '\\n' | grep -E -- '->(443|8443)/tcp' | sed -E 's/.*:([0-9]+)->.*/\\1/'; } | grep -xE '443|8443|9443' | sort -un)`,
  "doms=$(grep -E '^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$' /tmp/sm-dom.$$ | grep -v -e '^localhost' -e '\\.local$' -e '\\.internal$' | sort -u | head -30)",
  ': > /tmp/sm-fp.$$; k=0',
  'for port in $ports; do',
  '  for d in _ $doms; do',
  '    [ $k -ge 40 ] && break 2',
  '    k=$((k+1))',
  '    sni=; [ "$d" != _ ] && sni="-servername $d"',
  '    echo | timeout 5 openssl s_client -connect 127.0.0.1:$port $sni 2>/dev/null | openssl x509 > /tmp/sm-pem.$$ 2>/dev/null || continue',
  '    fp=$(openssl x509 -in /tmp/sm-pem.$$ -noout -fingerprint -sha256 2>/dev/null); [ -n "$fp" ] || continue',
  '    grep -qxF "$fp" /tmp/sm-fp.$$ && continue',
  '    echo "$fp" >> /tmp/sm-fp.$$',
  '    echo "== served:$port:$d"',
  '    echo "src=served"',
  '    openssl x509 -in /tmp/sm-pem.$$ -noout -subject -issuer -startdate -enddate -fingerprint -sha256 2>/dev/null',
  '    echo "san=$(openssl x509 -in /tmp/sm-pem.$$ -noout -text 2>/dev/null | grep -A1 "Subject Alternative Name" | tail -1 | tr -d " ")"',
  '  done',
  'done',
  'echo "probed=$k ports=$(echo $ports | tr " " ",") domains=$(echo $doms | wc -w)"',
  'rm -f /tmp/sm-certs.$$ /tmp/sm-dk.$$ /tmp/sm-lab.$$ /tmp/sm-dom.$$ /tmp/sm-fp.$$ /tmp/sm-pem.$$',
  'echo __SSL_OK__',
].join('\n');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Mar  1 12:00:00 2026 GMT" (openssl) → ms. Hermes' Date.parse can't. */
export function parseOpensslDate(s: string): number {
  const m = s.trim().match(/^(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})/);
  if (!m) return 0;
  const mon = MONTHS.indexOf(m[1]);
  if (mon < 0) return 0;
  return Date.UTC(Number(m[6]), mon, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
}

/** Value of a DN attribute in either openssl format ("CN = x" or "/CN=x"). */
function dnField(dn: string, key: string) {
  const m = dn.match(new RegExp(`(?:^|[,/])\\s*${key}\\s*=\\s*([^,/]+)`));
  return m?.[1]?.trim() ?? '';
}

function issuerLabel(issuer: string, selfSigned: boolean) {
  if (selfSigned) return tr('самоподписанный', 'self-signed');
  const o = dnField(issuer, 'O');
  if (/let'?s encrypt/i.test(o)) return "Let's Encrypt";
  if (/zerossl/i.test(issuer)) return 'ZeroSSL';
  if (/google trust/i.test(o)) return 'Google';
  if (/cloudflare/i.test(issuer)) return 'Cloudflare';
  return o || dnField(issuer, 'CN') || tr('неизвестный издатель', 'unknown issuer');
}

export function parseScan(stdout: string): SslInfo {
  if (stdout.includes('__NO_OPENSSL__'))
    throw new Error(
      tr(
        'На сервере нет openssl — установите пакет openssl, чтобы проверять сертификаты',
        'openssl isn’t installed on the server — install the openssl package to check certificates',
      ),
    );
  if (!stdout.includes('__SSL_OK__'))
    throw new Error(
      tr('Сервер не вернул список сертификатов', 'The server didn’t return the certificate list'),
    );
  const info: SslInfo = {
    certs: [],
    certbot: false,
    autoRenew: false,
    timerUnit: null,
    webServer: null,
    docker: false,
    proxies: [],
    probe: null,
  };
  let cur: Partial<Cert> & { path?: string } = {};
  const flush = () => {
    if (cur.path && cur.notAfter) {
      const subject = cur.subject ?? '';
      const issuer = cur.issuer ?? '';
      const selfSigned = !!subject && subject === issuer;
      const cn = dnField(subject, 'CN');
      const domains = cur.domains?.length ? cur.domains : cn ? [cn] : [];
      const certbotName = cur.path.match(
        /^(?:\/usr\/local)?\/etc\/letsencrypt\/live\/([^/]+)\//,
      )?.[1];
      const servedPort = Number(cur.path.match(/^served:(\d+):/)?.[1]) || undefined;
      info.certs.push({
        path: cur.path,
        sources: cur.sources ?? [],
        certbotName,
        subject,
        issuer,
        issuerLabel: issuerLabel(issuer, selfSigned),
        selfSigned,
        domains,
        notBefore: cur.notBefore ?? 0,
        notAfter: cur.notAfter,
        fingerprint: cur.fingerprint ?? '',
        staleServed: cur.staleServed,
        containers: cur.containers?.length ? cur.containers : undefined,
        servedPort,
      });
    }
    cur = {};
  };
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('== ')) {
      flush();
      cur.path = line.slice(3);
    } else if (line === 'certbot=1') info.certbot = true;
    else if (line === 'cron=1') info.autoRenew = true;
    else if (line.startsWith('timer=')) {
      const [unit, state] = line.slice(6).split(' ');
      if (!info.timerUnit) info.timerUnit = unit;
      if (state === 'enabled' || state === 'static') {
        info.autoRenew = true;
        info.timerUnit = unit;
      }
    } else if (line.startsWith('web=') && !info.webServer)
      info.webServer = line.slice(4) as SslInfo['webServer'];
    else if (line === 'docker=1') info.docker = true;
    else if (line.startsWith('proxy ')) {
      const [, name, image] = line.split(/\s+/);
      if (name) info.proxies.push({ name, image: image ?? '' });
    } else if (line.startsWith('probed=')) {
      const m = line.match(/^probed=(\d+) ports=(\S*) domains=(\d+)/);
      if (m)
        info.probe = {
          count: Number(m[1]),
          ports: m[2].split(',').filter(Boolean),
          domains: Number(m[3]),
        };
    } else if (!cur.path) continue;
    else if (line.startsWith('src=')) {
      const map: Record<string, CertSource> = {
        certbot: 'certbot',
        nginx: 'nginx',
        apache: 'apache',
        caddy: 'caddy',
        served: 'served',
      };
      const tokens = line.slice(4).split(/\s+/).filter(Boolean);
      const containers = tokens.filter((t) => t.startsWith('docker:')).map((t) => t.slice(7));
      cur.containers = [...new Set(containers)];
      cur.sources = [
        ...new Set([
          ...tokens.map((t) => map[t]).filter(Boolean),
          ...(containers.length ? (['docker'] as const) : []),
        ]),
      ];
    } else if (line.startsWith('subject=')) cur.subject = line.slice(8).trim();
    else if (line.startsWith('issuer=')) cur.issuer = line.slice(7).trim();
    else if (line.startsWith('notBefore=')) cur.notBefore = parseOpensslDate(line.slice(10));
    else if (line.startsWith('notAfter=')) cur.notAfter = parseOpensslDate(line.slice(9));
    else if (/^sha256 Fingerprint=/i.test(line)) cur.fingerprint = line.split('=')[1] ?? '';
    else if (line.startsWith('san=')) {
      cur.domains = line
        .slice(4)
        .split(',')
        .map((d) => d.replace(/^DNS:/, '').trim())
        .filter((d) => d && !d.startsWith('IPAddress:') && !d.includes(':'));
    } else if (line.startsWith('served=')) {
      const parts = line.slice(7).split('|');
      const end = parseOpensslDate((parts.find((p) => p.startsWith('notAfter=')) ?? '').slice(9));
      const fp = (parts.find((p) => /^sha256 Fingerprint=/i.test(p)) ?? '').split('=')[1] ?? '';
      const subj = (parts.find((p) => p.startsWith('subject=')) ?? '').slice(8).trim();
      const norm = (x?: string) => (x ?? '').replace(/\s+/g, '');
      // The same certificate (same subject) served with an older expiry: the server didn't
      // reload after renewal. A different subject is just another site's cert for that name
      // (Debian's snakeoil next to a real one), not a stale copy.
      if (
        end &&
        cur.notAfter &&
        fp &&
        fp !== cur.fingerprint &&
        subj &&
        norm(subj) === norm(cur.subject) &&
        end < cur.notAfter - 86_400_000
      )
        cur.staleServed = { notAfter: end };
    }
  }
  flush();
  // fullchain.pem and cert.pem of one certbot cert: same fingerprint, keep one.
  const seen = new Map<string, Cert>();
  for (const c of info.certs) {
    const prev = c.fingerprint ? seen.get(c.fingerprint) : undefined;
    if (prev) {
      prev.sources = [...new Set([...prev.sources, ...c.sources])];
      prev.certbotName ??= c.certbotName;
      prev.staleServed ??= c.staleServed;
      prev.servedPort ??= c.servedPort;
      if (c.containers)
        prev.containers = [...new Set([...(prev.containers ?? []), ...c.containers])];
      // A file path reads better than "served:443:…".
      if (prev.path.startsWith('served:') && !c.path.startsWith('served:')) prev.path = c.path;
    } else seen.set(c.fingerprint || c.path, c);
  }
  info.certs = [...seen.values()].sort((a, b) => a.notAfter - b.notAfter);
  return info;
}

export type CertLevel = 'expired' | 'critical' | 'warning' | 'ok' | 'info';

export function daysLeft(c: Cert, now: number) {
  return Math.floor((c.notAfter - now) / 86_400_000);
}

/**
 * certbot renews at 30 days left, so a Let's Encrypt cert with auto-renew
 * below ~20 days means renewal keeps failing.
 */
export function certLevel(c: Cert, now: number): CertLevel {
  if (c.selfSigned) return 'info';
  const d = daysLeft(c, now);
  if (d < 0) return 'expired';
  if (d < 7) return 'critical';
  if (d < 20) return 'warning';
  return 'ok';
}

// ---------- actions ----------

const tail = (r: { stdout: string; stderr: string }, n = 4) =>
  `${r.stdout}\n${r.stderr}`.trim().split('\n').filter(Boolean).slice(-n).join('\n');

/** Reloads nginx/Apache after checking the config (doesn't drop connections). */
async function reloadWebServerRaw(server: Server, web: SslInfo['webServer']) {
  if (web !== 'nginx' && web !== 'apache2' && web !== 'httpd') return;
  const p = (await ensurePlatform(server)) ?? undefined;
  const cmd = `${testCommand(web)} 2>&1 && { ${svc(p, 'reload', webService(p, web))}; }`;
  const r = await runShell(server, `${cmd} && echo __OK__`, { root: true });
  if (!r.stdout.includes('__OK__'))
    throw new Error(
      tr(
        `Конфиг веб-сервера с ошибкой, перезагрузка отменена:\n${tail(r)}`,
        `The web server config has errors, reload cancelled:\n${tail(r)}`,
      ),
    );
}

/** certbot renew for one certificate; reloads the web server when it worked. */
async function renewCertRaw(
  server: Server,
  name: string,
  opts: { force: boolean; web: SslInfo['webServer'] },
) {
  if (!/^[\w.@-]+$/.test(name))
    throw new Error(tr('Некорректное имя сертификата', 'Invalid certificate name'));
  const r = await runShell(
    server,
    `certbot renew --non-interactive --cert-name ${shq(name)}${opts.force ? ' --force-renewal' : ''} 2>&1; echo "__RC__$?"`,
    { root: true },
  );
  const rc = Number(r.stdout.match(/__RC__(\d+)/)?.[1] ?? 1);
  if (rc !== 0)
    throw new Error(
      tail(r, 6)
        .replace(/__RC__\d+/, '')
        .trim() || tr('certbot завершился с ошибкой', 'certbot failed'),
    );
  await reloadWebServer(server, opts.web).catch(() => {});
  return /not yet due|Cert not yet due/i.test(r.stdout) ? 'not-due' : 'renewed';
}

/** certbot's test run against the staging server: proves renewal will work. */
export async function dryRun(server: Server, name: string) {
  if (!/^[\w.@-]+$/.test(name))
    throw new Error(tr('Некорректное имя сертификата', 'Invalid certificate name'));
  const r = await runShell(
    server,
    `certbot renew --dry-run --non-interactive --cert-name ${shq(name)} 2>&1; echo "__RC__$?"`,
    { root: true },
  );
  const rc = Number(r.stdout.match(/__RC__(\d+)/)?.[1] ?? 1);
  if (rc !== 0)
    throw new Error(
      tail(r, 8)
        .replace(/__RC__\d+/, '')
        .trim() || tr('Проверка не прошла', 'Check failed'),
    );
}

/**
 * systemd: enables certbot's timer. Elsewhere: a root crontab line twice a
 * day (certbot only renews what's due and reloads nginx/Apache itself).
 */
async function enableAutoRenewRaw(server: Server, unit: string) {
  const cron =
    'C=$(command -v certbot) || { echo "certbot?"; exit 1; }; ' +
    '{ crontab -l 2>/dev/null | grep -v "certbot renew"; echo "17 3,15 * * * $C renew -q"; } | crontab - 2>&1 && echo __OK__';
  if (unit !== 'cron' && !/^[\w.@-]+\.timer$/.test(unit))
    throw new Error(tr('Некорректный таймер', 'Invalid timer'));
  const r = await runShell(
    server,
    unit === 'cron' ? cron : `systemctl enable --now ${unit} 2>&1 && echo __OK__`,
    { root: true },
  );
  if (!r.stdout.includes('__OK__'))
    throw new Error(tail(r) || tr('Не удалось включить таймер', 'Couldn’t enable the timer'));
}

// ---------- journalled entry points ----------

export function renewCert(
  server: Server,
  name: string,
  opts: { force: boolean; web: SslInfo['webServer'] },
) {
  return logged(server, tr(`Продление сертификата ${name}`, `Certificate renewal ${name}`), () =>
    renewCertRaw(server, name, opts),
  );
}

export function enableAutoRenew(server: Server, unit: string) {
  return logged(
    server,
    tr('Включено автопродление сертификатов', 'Enabled certificate auto-renewal'),
    () => enableAutoRenewRaw(server, unit),
  );
}

export function reloadWebServer(server: Server, web: SslInfo['webServer']) {
  return logged(server, tr('Перезагрузка веб-сервера', 'Web server reload'), () =>
    reloadWebServerRaw(server, web),
  );
}

// ---------- issuing a new certificate ----------

export type IssuePlugin = 'nginx' | 'apache' | 'standalone';

export const ISSUE_PRECHECK = String.raw`export LC_ALL=C
command -v certbot >/dev/null 2>&1 && echo certbot=1
certbot plugins 2>/dev/null | grep -oE '^\* (nginx|apache|standalone)' | sed 's/^\* /plugin=/'
ls /etc/letsencrypt/accounts/*/directory/* >/dev/null 2>&1 && echo account=1
if ${LISTEN_ADDRS} | grep -qE '[:.]80$'; then
  echo port80=1
  by=$(ss -ltnpH 'sport = :80' 2>/dev/null | grep -o 'users:(("[^"]*"' | head -n 1 | sed 's/users:(("//; s/"$//')
  [ -n "$by" ] || by=$(sockstat -46l -p 80 2>/dev/null | awk 'NR>1 {print $2; exit}')
  [ -n "$by" ] && echo "port80by=$by"
  command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}} {{.Image}} {{.Ports}}' 2>/dev/null | grep -E ':80->' | head -n 1 | awk '{print "port80docker=" $1 " " $2}'
fi
for p in apk pacman zypper dnf yum apt-get pkg; do if command -v $p >/dev/null 2>&1; then echo "pm=$p" | sed 's/apt-get/apt/'; break; fi; done
echo __PRE_OK__`;

export type IssuePrecheck = {
  certbot: boolean;
  plugins: IssuePlugin[];
  account: boolean;
  port80: boolean;
  /** Process that listens on :80 (docker-proxy, caddy, traefik…). */
  port80By: string | null;
  /** Container that publishes :80, with its image. */
  port80Docker: { name: string; image: string } | null;
  pm: 'apt' | 'dnf' | 'yum' | 'apk' | 'pacman' | 'zypper' | 'pkg' | null;
};

export function parsePrecheck(stdout: string): IssuePrecheck {
  if (!stdout.includes('__PRE_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  return {
    certbot: /^certbot=1/m.test(stdout),
    plugins: [...stdout.matchAll(/^plugin=(\w+)/gm)].map((m) => m[1] as IssuePlugin),
    account: /^account=1/m.test(stdout),
    port80: /^port80=1/m.test(stdout),
    port80By:
      stdout
        .match(/^port80by=(.+)$/m)?.[1]
        ?.replace(/"/g, '')
        .trim() || null,
    port80Docker: (() => {
      const m = stdout.match(/^port80docker=(\S+) (\S+)/m);
      return m ? { name: m[1], image: m[2] } : null;
    })(),
    pm: (stdout.match(/^pm=(\w+)/m)?.[1] as IssuePrecheck['pm']) ?? null,
  };
}

/** A reverse proxy that gets its own certificates: then certbot is the wrong tool. */
export function selfTlsProxy(pc: IssuePrecheck): string | null {
  const what =
    `${pc.port80Docker?.image ?? ''} ${pc.port80Docker?.name ?? ''} ${pc.port80By ?? ''}`.toLowerCase();
  if (/traefik/.test(what)) return 'Traefik';
  if (/caddy/.test(what)) return 'Caddy';
  if (/nginx-proxy-manager|jc21/.test(what)) return 'Nginx Proxy Manager';
  if (/swag|acme-companion|nginx-proxy/.test(what)) return 'nginx-proxy';
  return null;
}

const DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;
export const validDomain = (d: string) => DOMAIN.test(d) && !d.startsWith('*.');

export const CERTBOT_PKG: PkgSpec = {
  apt: 'certbot',
  dnf: 'certbot',
  yum: 'certbot',
  apk: 'certbot',
  pacman: 'certbot',
  zypper: ['certbot', 'python3-certbot', 'python311-certbot', 'python313-certbot'],
  pkg: ['py311-certbot', 'py39-certbot'],
};

/** certbot's web server plugins: the package name differs in every distro. */
function pluginPkg(plugin: 'nginx' | 'apache'): PkgSpec {
  return {
    apt: `python3-certbot-${plugin}`,
    dnf: `python3-certbot-${plugin}`,
    yum: `python3-certbot-${plugin}`,
    apk: [`certbot-${plugin}`, `py3-certbot-${plugin}`],
    pacman: `certbot-${plugin}`,
    zypper: [
      `python3-certbot-${plugin}`,
      `python311-certbot-${plugin}`,
      `python313-certbot-${plugin}`,
    ],
    pkg: [`py311-certbot-${plugin}`, `py39-certbot-${plugin}`],
  };
}

/** certbot plus the plugin for the running web server (the `pm` argument is kept for old callers). */
export function installCertbot(server: Server, _pm: IssuePrecheck['pm'], plugin: IssuePlugin) {
  return logged(server, tr('Установлен certbot', 'Installed certbot'), async () => {
    const p = (await ensurePlatform(server)) ?? undefined;
    const steps = [
      `command -v certbot >/dev/null 2>&1 || { ${installScript(p, CERTBOT_PKG, { what: 'certbot', epel: true })}; }`,
      plugin === 'standalone'
        ? ''
        : `{ ${installScript(p, pluginPkg(plugin), { what: `certbot-${plugin}`, epel: true })}; }`,
    ].filter(Boolean);
    const r = await runShell(
      server,
      `{ ${steps.join(' && ')}; } 2>&1 | tail -n 3; command -v certbot >/dev/null && echo __OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(tail(r) || tr('Не удалось установить certbot', 'Couldn’t install certbot'));
  });
}

/** Explains certbot's most common failures in plain words. */
/** Prints "__DETAIL__<Let's Encrypt's reason>" from certbot's log, when there is one. */
export const CERTBOT_DETAIL = String.raw`SMD=$(sed -n 's/^ *"detail": "\(.*\)",\{0,1\}$/\1/p' /var/log/letsencrypt/letsencrypt.log 2>/dev/null | tail -n 1 | sed 's/\\"/"/g'); [ -n "$SMD" ] && echo "__DETAIL__$SMD"`;

export function issueHint(out: string) {
  if (/NXDOMAIN|DNS problem|no valid A records/i.test(out))
    return tr(
      'Домен не смотрит на этот сервер: проверьте A-запись в DNS (экран «Домены»).',
      'The domain doesn’t point to this server: check its A record in DNS (Domains screen).',
    );
  if (/Timeout during connect|Connection refused|firewall/i.test(out))
    return tr(
      'Let’s Encrypt не достучался до сервера по порту 80 — откройте его в файрволе.',
      'Let’s Encrypt couldn’t reach the server on port 80 — open it in the firewall.',
    );
  if (/too many certificates|rateLimited/i.test(out))
    return tr(
      'Лимит Let’s Encrypt: слишком много сертификатов на этот домен за неделю. Подождите.',
      'Let’s Encrypt rate limit: too many certificates for this domain this week. Please wait.',
    );
  if (/Could not automatically find a matching server block/i.test(out))
    return tr(
      'В конфиге nginx нет server_name с этим доменом — добавьте сайт и повторите.',
      'No nginx server_name matches this domain — add the site and try again.',
    );
  if (/Problem binding to port 80/i.test(out))
    return tr(
      'Порт 80 занят — выберите nginx или Apache вместо отдельного режима.',
      'Port 80 is in use — choose nginx or Apache instead of standalone mode.',
    );
  return '';
}

export function issueCert(
  server: Server,
  opts: { domains: string[]; email?: string; plugin: IssuePlugin; redirect: boolean },
) {
  const domains = opts.domains.map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (!domains.length || !domains.every(validDomain))
    throw new Error(tr('Проверьте домены', 'Check the domains'));
  const email = opts.email?.trim();
  if (email && !/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/.test(email))
    throw new Error(tr('Некорректный email', 'Invalid email'));
  const args = [
    'certbot',
    opts.plugin === 'standalone' ? 'certonly --standalone' : `--${opts.plugin}`,
    ...domains.map((d) => `-d ${shq(d)}`),
    '--non-interactive --agree-tos --keep-until-expiring',
    email ? `--email ${shq(email)}` : '--register-unsafely-without-email',
    opts.plugin === 'standalone' ? '' : opts.redirect ? '--redirect' : '--no-redirect',
  ]
    .filter(Boolean)
    .join(' ');
  return logged(
    server,
    tr(`Выпуск сертификата ${domains[0]}`, `Issue certificate ${domains[0]}`),
    async () => {
      // certbot 2.1 (Debian 12) hides Let's Encrypt's answer behind "AttributeError: can't
      // set attribute"; its log still has the real "detail".
      const r = await runShell(server, `${args} 2>&1; echo "__RC__$?"; ${CERTBOT_DETAIL}`, {
        root: true,
      });
      const rc = Number(r.stdout.match(/__RC__(\d+)/)?.[1] ?? 1);
      if (rc !== 0) {
        const detail = r.stdout.match(/__DETAIL__(.+)/)?.[1]?.trim();
        const out =
          r.stdout.replace(/__RC__\d+/, '').replace(/__DETAIL__.*/, '') +
          (detail ? `\n${detail}` : '');
        const hint = issueHint(out);
        throw new Error(
          (hint ? `${hint}\n\n` : '') +
            out
              .split('\n')
              .filter((l) => l.trim() && !/^Saving debug log|^Ask for help|^Requesting/.test(l))
              .slice(-6)
              .join('\n'),
        );
      }
    },
    domains.join(', '),
  );
}
