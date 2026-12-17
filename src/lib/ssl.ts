/**
 * TLS certificates on a server over plain SSH: Let's Encrypt (certbot),
 * files referenced by nginx / Apache, Caddy's own store. Expiry, domains,
 * auto-renewal, and whether the web server still serves an older copy.
 */
import { runShell, shq } from './agent';
import type { Server } from './servers';

export type CertSource = 'certbot' | 'nginx' | 'apache' | 'caddy';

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
};

export type SslInfo = {
  certs: Cert[];
  certbot: boolean;
  /** certbot.timer / snap timer enabled, or a cron job. */
  autoRenew: boolean;
  /** Which timer to enable, if any exists. */
  timerUnit: string | null;
  webServer: 'nginx' | 'apache2' | 'httpd' | 'caddy' | null;
};

export const SCAN_COMMAND = [
  'export LC_ALL=C',
  'command -v openssl >/dev/null 2>&1 || { echo __NO_OPENSSL__; exit 0; }',
  'command -v certbot >/dev/null 2>&1 && echo "certbot=1"',
  'for u in certbot.timer snap.certbot.renew.timer certbot-renew.timer; do st=$(systemctl is-enabled "$u" 2>/dev/null); [ -n "$st" ] && echo "timer=$u $st"; done',
  'grep -qs certbot /etc/cron.d/certbot /etc/crontab /var/spool/cron/crontabs/root /var/spool/cron/root 2>/dev/null && echo cron=1',
  'for w in nginx apache2 httpd caddy; do [ "$(systemctl is-active "$w" 2>/dev/null)" = active ] && echo "web=$w"; done',
  'list() {',
  '  for f in /etc/letsencrypt/live/*/cert.pem; do [ -f "$f" ] && echo "certbot $f"; done',
  '  grep -rhsE "^[[:space:]]*ssl_certificate[[:space:]]" /etc/nginx 2>/dev/null | awk \'{print $2}\' | tr -d \'";\' | sed "s/^/nginx /"',
  '  grep -rhsiE "^[[:space:]]*SSLCertificateFile[[:space:]]" /etc/apache2 /etc/httpd 2>/dev/null | awk \'{print $2}\' | tr -d \'"\' | sed "s/^/apache /"',
  '  find /var/lib/caddy/.local/share/caddy/certificates /root/.local/share/caddy/certificates -name "*.crt" 2>/dev/null | sed "s/^/caddy /"',
  '}',
  // Paths with nginx variables ($ssl_server_name…) can't be read.
  "list | grep -vF '$' | sort -u | head -60 > /tmp/sm-certs.$$",
  'listen443=0; ss -ltnH 2>/dev/null | awk \'{print $4}\' | grep -qE ":443$" && listen443=1',
  'n=0',
  "for p in $(awk '{print $2}' /tmp/sm-certs.$$ | sort -u); do",
  '  [ -r "$p" ] || continue',
  '  echo "== $p"',
  '  echo "src=$(awk -v p="$p" \'$2==p {print $1}\' /tmp/sm-certs.$$ | tr "\\n" " ")"',
  '  openssl x509 -in "$p" -noout -subject -issuer -startdate -enddate -fingerprint -sha256 2>/dev/null',
  '  echo "san=$(openssl x509 -in "$p" -noout -text 2>/dev/null | grep -A1 "Subject Alternative Name" | tail -1 | tr -d " ")"',
  '  if [ $listen443 = 1 ] && [ $n -lt 15 ]; then',
  '    d=$(openssl x509 -in "$p" -noout -text 2>/dev/null | grep -A1 "Subject Alternative Name" | tail -1 | tr "," "\\n" | sed -n "s/^ *DNS://p" | grep -v "^\\*" | head -1)',
  '    if [ -n "$d" ]; then n=$((n+1)); echo "served=$(echo | timeout 6 openssl s_client -connect 127.0.0.1:443 -servername "$d" 2>/dev/null | openssl x509 -noout -enddate -fingerprint -sha256 2>/dev/null | tr "\\n" "|")"; fi',
  '  fi',
  'done',
  'rm -f /tmp/sm-certs.$$',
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
  if (selfSigned) return 'самоподписанный';
  const o = dnField(issuer, 'O');
  if (/let'?s encrypt/i.test(o)) return "Let's Encrypt";
  if (/zerossl/i.test(issuer)) return 'ZeroSSL';
  if (/google trust/i.test(o)) return 'Google';
  if (/cloudflare/i.test(issuer)) return 'Cloudflare';
  return o || dnField(issuer, 'CN') || 'неизвестный издатель';
}

export function parseScan(stdout: string): SslInfo {
  if (stdout.includes('__NO_OPENSSL__'))
    throw new Error(
      'На сервере нет openssl — установите пакет openssl, чтобы проверять сертификаты',
    );
  if (!stdout.includes('__SSL_OK__')) throw new Error('Сервер не вернул список сертификатов');
  const info: SslInfo = {
    certs: [],
    certbot: false,
    autoRenew: false,
    timerUnit: null,
    webServer: null,
  };
  let cur: Partial<Cert> & { path?: string } = {};
  const flush = () => {
    if (cur.path && cur.notAfter) {
      const subject = cur.subject ?? '';
      const issuer = cur.issuer ?? '';
      const selfSigned = !!subject && subject === issuer;
      const cn = dnField(subject, 'CN');
      const domains = cur.domains?.length ? cur.domains : cn ? [cn] : [];
      const certbotName = cur.path.match(/^\/etc\/letsencrypt\/live\/([^/]+)\//)?.[1];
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
    else if (!cur.path) continue;
    else if (line.startsWith('src=')) {
      const map: Record<string, CertSource> = {
        certbot: 'certbot',
        nginx: 'nginx',
        apache: 'apache',
        caddy: 'caddy',
      };
      cur.sources = [
        ...new Set(
          line
            .slice(4)
            .split(/\s+/)
            .map((s) => map[s])
            .filter(Boolean),
        ),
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
      // Same name served with an older expiry: the server didn't reload after renewal.
      if (end && cur.notAfter && fp && fp !== cur.fingerprint && end < cur.notAfter - 86_400_000)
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

function reloadCommand(web: SslInfo['webServer']) {
  switch (web) {
    case 'nginx':
      return 'nginx -t 2>&1 && systemctl reload nginx';
    case 'apache2':
      return 'apache2ctl configtest 2>&1 && systemctl reload apache2';
    case 'httpd':
      return 'apachectl configtest 2>&1 && systemctl reload httpd';
    default:
      return null;
  }
}

/** Reloads nginx/Apache after checking the config (doesn't drop connections). */
export async function reloadWebServer(server: Server, web: SslInfo['webServer']) {
  const cmd = reloadCommand(web);
  if (!cmd) return;
  const r = await runShell(server, `${cmd} && echo __OK__`, { root: true });
  if (!r.stdout.includes('__OK__'))
    throw new Error(`Конфиг веб-сервера с ошибкой, перезагрузка отменена:\n${tail(r)}`);
}

/** certbot renew for one certificate; reloads the web server when it worked. */
export async function renewCert(
  server: Server,
  name: string,
  opts: { force: boolean; web: SslInfo['webServer'] },
) {
  if (!/^[\w.@-]+$/.test(name)) throw new Error('Некорректное имя сертификата');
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
        .trim() || 'certbot завершился с ошибкой',
    );
  await reloadWebServer(server, opts.web).catch(() => {});
  return /not yet due|Cert not yet due/i.test(r.stdout) ? 'not-due' : 'renewed';
}

/** certbot's test run against the staging server: proves renewal will work. */
export async function dryRun(server: Server, name: string) {
  if (!/^[\w.@-]+$/.test(name)) throw new Error('Некорректное имя сертификата');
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
        .trim() || 'Проверка не прошла',
    );
}

export async function enableAutoRenew(server: Server, unit: string) {
  if (!/^[\w.@-]+\.timer$/.test(unit)) throw new Error('Некорректный таймер');
  const r = await runShell(server, `systemctl enable --now ${unit} 2>&1 && echo __OK__`, {
    root: true,
  });
  if (!r.stdout.includes('__OK__')) throw new Error(tail(r) || 'Не удалось включить таймер');
}
