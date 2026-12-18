/**
 * Putting a SiteSpec on the server: list the sites we manage, write a site (new or
 * changed) with a config test and the old file back on failure, a certificate through
 * certbot's webroot (certbot never edits our configs), and removal.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { NGINX_PKG, SM_CADDY, SM_TRAEFIK, traefikStatic } from './docker-extras';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { installScript, svc } from './os-packages';
import { ensurePlatform, type ServerPlatform } from './platform';
import type { Server } from './servers';
import {
  ACME_ROOT,
  apacheConfig,
  caddyCut,
  caddyBlock,
  certNames,
  HASH_PH,
  legacySpec,
  nginxConfig,
  readSpec,
  SITES_DIR,
  SPEC_MARK,
  specErrors,
  specLine,
  traefikConfig,
  type SiteSpec,
  type SiteWeb,
} from './site-spec';
import { CERTBOT_DETAIL, CERTBOT_PKG, issueHint } from './ssl';
import { PHP_FPM } from './wp';

export type ManagedSite = {
  web: SiteWeb;
  file: string;
  domain: string;
  spec: SiteSpec;
  /** Made before specs: the app knows only domain → port. Saving upgrades it. */
  legacy: boolean;
  /** Names the certificate on the server covers ([] = none). */
  cert: string[];
};

const APACHE_PKG = {
  apt: 'apache2',
  dnf: 'httpd',
  yum: 'httpd',
  apk: 'apache2',
  pacman: 'apache',
  zypper: 'apache2',
};

/** Caddyfile: our header, the spec line and the opener of the block after it. */
const CADDY_HEADS = String.raw`awk '/^# ServerMonitor: / { h=$0; s=""; getline; if ($0 ~ /^# ServerMonitor-spec: /) { s=$0; getline } print "S\t" k "\t" f "\t" h "\t" s "\t" $0 }'`;

export const MANAGED_SITES_COMMAND = String.raw`export LC_ALL=C
one() { h=$(grep -m1 '^# ServerMonitor: ' "$2") || return; s=$(grep -m1 '^# ServerMonitor-spec: ' "$2"); printf 'S\t%s\t%s\t%s\t%s\t\n' "$1" "$2" "$h" "$s"; }
for f in /etc/nginx/conf.d/sm-*.conf /etc/nginx/http.d/sm-*.conf; do [ -f "$f" ] && one nginx "$f"; done
for f in /etc/apache2/sites-available/sm-*.conf /etc/httpd/conf.d/sm-*.conf /etc/apache2/vhosts.d/sm-*.conf /usr/local/etc/apache24/Includes/sm-*.conf; do [ -f "$f" ] && one apache "$f"; done
[ -f /etc/caddy/Caddyfile ] && ${CADDY_HEADS} k=caddy f=/etc/caddy/Caddyfile /etc/caddy/Caddyfile
[ -f /opt/caddy/Caddyfile ] && ${CADDY_HEADS} k=caddy-docker f=/opt/caddy/Caddyfile /opt/caddy/Caddyfile
for f in /opt/traefik/dynamic/sm-*.yml; do [ -f "$f" ] && one traefik "$f"; done
if [ -d /etc/letsencrypt/renewal ]; then
  for r in /etc/letsencrypt/renewal/*.conf; do
    [ -f "$r" ] || continue
    n=$(basename "$r" .conf); c="/etc/letsencrypt/live/$n/cert.pem"
    [ -f "$c" ] || continue
    names=$(openssl x509 -in "$c" -noout -ext subjectAltName 2>/dev/null | grep -o 'DNS:[^,]*' | cut -d: -f2 | tr '\n' ' ')
    [ -n "$names" ] || names=$(openssl x509 -in "$c" -noout -text 2>/dev/null | grep -o 'DNS:[^,]*' | cut -d: -f2 | tr '\n' ' ')
    printf 'C\t%s\t%s\n' "$n" "$names"
  done
fi
echo __MSITES_OK__`;

export function parseManagedSites(raw: string): ManagedSite[] {
  const stdout = raw.replace(/\r/g, '');
  if (!stdout.includes('__MSITES_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const certs = new Map<string, string[]>();
  for (const l of stdout.split('\n')) {
    const f = l.split('\t');
    if (f[0] === 'C' && f[1]) certs.set(f[1], (f[2] ?? '').split(/\s+/).filter(Boolean));
  }
  const out: ManagedSite[] = [];
  for (const l of stdout.split('\n')) {
    const f = l.split('\t');
    if (f[0] !== 'S' || !f[2]) continue;
    const web = f[1] as SiteWeb;
    const head = f[3]?.match(/^# ServerMonitor: (\S+) -> (.*)$/);
    if (!head) continue;
    const domain = head[1];
    const cert = certs.get(domain) ?? [];
    const spec = f[4] ? readSpec(f[4]) : null;
    if (spec) {
      out.push({ web, file: f[2], domain, spec, legacy: false, cert });
      continue;
    }
    const port = Number(head[2].match(/:(\d+)\s*$/)?.[1]);
    if (!port) continue;
    // Old Caddy blocks: "http://d {" is plain http; nginx/Apache: certbot put a certificate in.
    const https = web.startsWith('caddy')
      ? !/^http:\/\//.test(f[5] ?? '')
      : web === 'traefik'
        ? true
        : cert.length > 0;
    out.push({
      web,
      file: f[2],
      domain,
      spec: legacySpec(domain, port, https),
      legacy: true,
      cert,
    });
  }
  return out.sort((a, b) => a.domain.localeCompare(b.domain));
}

const fail = (ru: string, en: string) => `{ echo "${tr(ru, en)}"; exit 1; }`;
const SPEC_PH = '__SM_SPEC_B64__';
const put = (text: string, to: string) =>
  `printf %s ${base64Encode(text)} | base64 -d | sed -e "s|__SM_PHP_SOCK__|$SOCK|g" -e "s|__SM_AUTH_HASH__|$HASH|g" -e "s|${SPEC_PH}|$SPEC|g" > ${to}`;

/** Password hash in the format the web server reads (bcrypt for Caddy, apr1 for the rest). */
function hashLines(web: SiteWeb, password: string) {
  const pw = `PW=$(printf %s ${base64Encode(password)} | base64 -d)`;
  if (web === 'caddy') return [pw, `HASH=$(caddy hash-password --plaintext "$PW" 2>/dev/null)`];
  if (web === 'caddy-docker')
    return [
      pw,
      `HASH=$(docker exec ${SM_CADDY} caddy hash-password --plaintext "$PW" 2>/dev/null || docker run --rm caddy:2 caddy hash-password --plaintext "$PW" 2>/dev/null)`,
    ];
  return [
    pw,
    'HASH=$(openssl passwd -apr1 "$PW" 2>/dev/null)',
    '[ -n "$HASH" ] || HASH=$(htpasswd -nbm x "$PW" 2>/dev/null | cut -d: -f2)',
  ];
}

function phpLines(p: ServerPlatform | undefined) {
  return [
    // The main PHP (Languages screen) first, else the newest FPM.
    'PV=$(php -r \'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;\' 2>/dev/null)',
    'SOCK=""; [ -n "$PV" ] && [ -S "/run/php/php$PV-fpm.sock" ] && SOCK=/run/php/php$PV-fpm.sock',
    '[ -n "$SOCK" ] || SOCK=$(ls /run/php/php*-fpm.sock /run/php-fpm/www.sock 2>/dev/null | sort -V | tail -n 1)',
    `if [ -z "$SOCK" ]; then echo "==> PHP-FPM"; ${installScript(p, PHP_FPM, { what: 'PHP-FPM', epel: true })} || exit 1`,
    "  for s in $(systemctl list-unit-files 'php*-fpm.service' --no-legend 2>/dev/null | awk '{print $1}'); do systemctl enable --now \"$s\" >/dev/null 2>&1; done",
    '  [ -d /run/systemd/system ] || for s in /etc/init.d/php*-fpm; do [ -x "$s" ] && "$s" start >/dev/null 2>&1; done; sleep 1',
    '  SOCK=$(ls /run/php/php*-fpm.sock /run/php-fpm/www.sock 2>/dev/null | sort -V | tail -n 1); fi',
    `[ -S "$SOCK" ] || ${fail('Не нашёл сокет PHP-FPM', 'PHP-FPM socket not found')}`,
    // Caddy and nginx workers must reach the socket.
    'for u in caddy nginx www-data apache; do id -u "$u" >/dev/null 2>&1 && usermod -aG "$(stat -c %G "$SOCK")" "$u" 2>/dev/null; done',
  ];
}

/**
 * The certificate step for nginx / Apache: certbot with the webroot every site of ours
 * serves on :80, then the https variant goes in (with the same test-and-revert).
 */
function certLines(
  p: ServerPlatform | undefined,
  s: SiteSpec,
  email: string | undefined,
  writeSsl: string[],
  test: string,
  reload: string,
  revert: string,
) {
  const names = certNames(s);
  const want = names.join(' ');
  return [
    `echo "==> ${tr('Сертификат', 'Certificate')}"`,
    `command -v certbot >/dev/null 2>&1 || { ${installScript(p, CERTBOT_PKG, { what: 'certbot', epel: true })}; } >/dev/null 2>&1`,
    `command -v certbot >/dev/null 2>&1 || { echo "__HTTPS_ERR__${tr('certbot не установился', 'certbot did not install')}"; exit 0; }`,
    `HAVE=$(openssl x509 -in /etc/letsencrypt/live/$D/cert.pem -noout -text 2>/dev/null | grep -o 'DNS:[^,]*' | cut -d: -f2 | tr '\\n' ' ')`,
    'NEED=0',
    `for n in ${want}; do case " $HAVE " in *" $n "*) ;; *) NEED=1;; esac; done`,
    'if [ $NEED = 1 ]; then',
    `  certbot certonly --webroot -w ${ACME_ROOT} --cert-name "$D" ${names.map((n) => `-d ${shq(n)}`).join(' ')} --non-interactive --agree-tos --expand --keep-until-expiring ${email ? `--email ${shq(email)}` : '--register-unsafely-without-email'} --deploy-hook ${shq(reload)} > /tmp/sm-cert.$$ 2>&1`,
    '  RC=$?; tail -n 4 /tmp/sm-cert.$$',
    // certbot 2.1 (Debian 12) hides the reason behind an AttributeError: its log has it.
    `  if [ $RC != 0 ]; then E=$(${CERTBOT_DETAIL} | sed 's/^__DETAIL__//'); [ -n "$E" ] || E=$(grep -E "Detail|Error|error|Unable" /tmp/sm-cert.$$ | tail -n 2 | tr '\\n' ' '); [ -n "$E" ] || E=$(grep -v '^Saving\\|^Ask for help' /tmp/sm-cert.$$ | tail -n 1); echo "__HTTPS_ERR__$E"; rm -f /tmp/sm-cert.$$; exit 0; fi`,
    '  rm -f /tmp/sm-cert.$$',
    'fi',
    ...writeSsl,
    `if ! ${test} >/dev/null 2>&1; then ${test} 2>&1 | tail -n 3; ${revert}; echo "__HTTPS_ERR__${tr('Конфиг с HTTPS не прошёл проверку — сайт оставлен на http', 'The HTTPS config failed the test — the site stays on http')}"; exit 0; fi`,
    `${reload}`,
    'echo __HTTPS_OK__',
  ];
}

export type ApplyOpts = {
  /** The site's current file (editing); none: a new site. */
  file?: string;
  /** New password for the site (with spec.auth); none: the hash in the spec stays. */
  password?: string;
  email?: string;
};

export function applySiteScript(
  p: ServerPlatform | undefined,
  web: SiteWeb,
  spec: SiteSpec,
  o: ApplyOpts,
) {
  const s: SiteSpec = {
    ...spec,
    auth: spec.auth && (o.password ? { ...spec.auth, hash: HASH_PH } : spec.auth),
  };
  const isNew = !o.file;
  const L: string[] = [
    'export LC_ALL=C',
    `D=${shq(s.domain)}; SOCK=""; HASH=${s.auth && s.auth.hash !== HASH_PH ? shq(s.auth.hash) : '""'}`,
    `mkdir -p ${SITES_DIR} ${ACME_ROOT} && chmod 755 ${ACME_ROOT}`,
  ];
  if (s.auth && o.password)
    L.push(
      ...hashLines(web, o.password),
      `[ -n "$HASH" ] || ${fail('Не удалось зашифровать пароль (нет openssl)', 'Could not hash the password (no openssl)')}`,
    );
  if (s.kind === 'php') L.push(...phpLines(p));
  // The spec line is base64: the new password's hash goes in on the server, re-encoded.
  L.push(
    `SPEC=$(printf %s ${base64Encode(JSON.stringify(s))} | base64 -d | sed "s|__SM_AUTH_HASH__|$HASH|g" | base64 | tr -d '\\n')`,
  );
  const gen = (text: string) => text.replace(specLine(s), `${SPEC_MARK}${SPEC_PH}`);
  if ((s.kind === 'static' || s.kind === 'php') && s.root)
    L.push(
      `R=${shq(s.root)}`,
      `if [ ! -d "$R" ]; then mkdir -p "$R" && printf '%s\\n' '<!doctype html><meta charset="utf-8"><title>${s.domain}</title><p>${tr('Сайт работает. Загрузите файлы в', 'The site works. Upload your files to')} ${s.root.replace(/[<>&'"]/g, '')}</p>' > "$R/index.html"; fi`,
    );
  const htpasswd =
    s.auth && web !== 'caddy' && web !== 'caddy-docker' && web !== 'traefik'
      ? [
          `printf '%s:%s\\n' ${shq(s.auth.user)} "$HASH" > ${SITES_DIR}/$D.htpasswd`,
          `chmod 644 ${SITES_DIR}/$D.htpasswd`,
        ]
      : [`rm -f ${SITES_DIR}/$D.htpasswd`];
  // A name already served by some other config: two sites would fight over it.
  const names = [s.domain, ...s.aliases, ...(s.www ? [`www.${s.domain}`] : [])];

  if (web === 'nginx') {
    L.push(
      `command -v nginx >/dev/null 2>&1 || { echo "==> ${tr('Установка nginx', 'Installing nginx')}"; ${installScript(p, NGINX_PKG, { what: 'nginx', epel: true })} || exit 1; }`,
      'if [ -d /etc/nginx/http.d ]; then DIR=/etc/nginx/http.d; else DIR=/etc/nginx/conf.d; mkdir -p "$DIR"; fi',
      `F=${o.file ? shq(o.file) : '"$DIR/sm-$D.conf"'}`,
      `[ ${isNew ? 1 : 0} = 1 ] && [ -e "$F" ] && ${fail('Сайт с этим доменом уже есть', 'A site with this domain already exists')}`,
      `for n in ${names.map(shq).join(' ')}; do o=$(grep -rlsE "server_name[^;]*[[:space:]]$(printf %s "$n" | sed 's/\\./\\\\./g')([[:space:];]|$)" /etc/nginx | grep -v "^$F$" | grep -v '\\.sm-bak$' | head -n 1); [ -n "$o" ] && { echo "${tr('Имя', 'Name')} $n ${tr('уже есть в', 'is already in')} $o"; exit 1; }; done`,
      '[ -f "$F" ] && cp "$F" "$F.sm-bak"',
      ...htpasswd,
      `SSL=0; [ ${s.https ? 1 : 0} = 1 ] && [ -f /etc/letsencrypt/live/$D/fullchain.pem ] && SSL=1`,
      `if [ $SSL = 1 ]; then ${put(gen(nginxConfig(s, true)), '"$F"')}; else ${put(gen(nginxConfig(s, false)), '"$F"')}; fi`,
      `if ! nginx -t >/dev/null 2>&1; then nginx -t 2>&1 | tail -n 3; if [ -f "$F.sm-bak" ]; then mv "$F.sm-bak" "$F"; else rm -f "$F"; fi; ${fail('Конфиг не прошёл проверку — вернул прежний', 'The config failed the test — the old one is back')}; fi`,
      `(${svc(p, 'enable-now', 'nginx')}) >/dev/null 2>&1; nginx -s reload 2>/dev/null || (${svc(p, 'reload', 'nginx')}) 2>&1`,
      'rm -f "$F.sm-bak"',
      'echo "__FILE__$F"',
    );
    if (s.https)
      L.push(
        ...certLines(
          p,
          s,
          o.email,
          [
            put(gen(nginxConfig(s, true)), '"$F.sm-new"'),
            'cp "$F" "$F.sm-bak"; mv "$F.sm-new" "$F"',
          ],
          'nginx -t',
          // A deploy hook's first word must exist: sh does everywhere, systemctl not always.
          'sh -c "nginx -s reload 2>/dev/null || systemctl reload nginx"',
          'mv "$F.sm-bak" "$F"',
        ),
      );
  } else if (web === 'apache') {
    L.push(
      `command -v apache2 >/dev/null 2>&1 || command -v httpd >/dev/null 2>&1 || { echo "==> Apache"; ${installScript(p, APACHE_PKG, { what: 'Apache', epel: true })} || exit 1; }`,
      'if [ -d /etc/apache2/sites-available ]; then DEB=1; DIR=/etc/apache2/sites-available; CTL=apache2ctl; SV=apache2; else DEB=0; CTL=apachectl; SV=httpd; [ -d /etc/apache2 ] && SV=apache2; for dd in /etc/httpd/conf.d /etc/apache2/vhosts.d /usr/local/etc/apache24/Includes; do [ -d "$dd" ] && { DIR=$dd; break; }; done; fi',
      `[ -n "$DIR" ] || ${fail('Не нашёл папку конфигов Apache', 'Apache config folder not found')}`,
      `F=${o.file ? shq(o.file) : '"$DIR/sm-$D.conf"'}`,
      `[ ${isNew ? 1 : 0} = 1 ] && [ -e "$F" ] && ${fail('Сайт с этим доменом уже есть', 'A site with this domain already exists')}`,
      `for n in ${names.map(shq).join(' ')}; do o=$(grep -rlisE "^[[:space:]]*Server(Name|Alias)[[:space:]](.*[[:space:]])?$(printf %s "$n" | sed 's/\\./\\\\./g')([[:space:]]|$)" /etc/apache2 /etc/httpd 2>/dev/null | grep -v "^$F$" | grep -v '\\.sm-bak$' | head -n 1); [ -n "$o" ] && { echo "${tr('Имя', 'Name')} $n ${tr('уже есть в', 'is already in')} $o"; exit 1; }; done`,
      '[ $DEB = 1 ] && a2enmod -q proxy proxy_http proxy_wstunnel proxy_fcgi headers rewrite ssl auth_basic authn_file authz_host >/dev/null 2>&1',
      '[ $DEB = 0 ] && [ ! -f /etc/httpd/conf.d/ssl.conf ] && [ -f /etc/letsencrypt/live/$D/fullchain.pem ] && { dnf install -y -q mod_ssl >/dev/null 2>&1 || yum install -y -q mod_ssl >/dev/null 2>&1; }',
      '[ -f "$F" ] && cp "$F" "$F.sm-bak"',
      ...htpasswd,
      `SSL=0; [ ${s.https ? 1 : 0} = 1 ] && [ -f /etc/letsencrypt/live/$D/fullchain.pem ] && SSL=1`,
      `if [ $SSL = 1 ]; then ${put(gen(apacheConfig(s, true)), '"$F"')}; else ${put(gen(apacheConfig(s, false)), '"$F"')}; fi`,
      '[ $DEB = 1 ] && a2ensite -q "$(basename "$F" .conf)" >/dev/null 2>&1',
      `if ! $CTL configtest >/dev/null 2>&1; then $CTL configtest 2>&1 | tail -n 3; if [ -f "$F.sm-bak" ]; then mv "$F.sm-bak" "$F"; else [ $DEB = 1 ] && a2dissite -q "$(basename "$F" .conf)" >/dev/null 2>&1; rm -f "$F"; fi; ${fail('Конфиг не прошёл проверку — вернул прежний', 'The config failed the test — the old one is back')}; fi`,
      'systemctl enable --now "$SV" >/dev/null 2>&1; systemctl reload "$SV" 2>/dev/null || service "$SV" reload 2>/dev/null || rc-service "$SV" reload 2>/dev/null || $CTL graceful 2>&1 | tail -n 2',
      'rm -f "$F.sm-bak"',
      'echo "__FILE__$F"',
    );
    if (s.https)
      L.push(
        ...certLines(
          p,
          s,
          o.email,
          [
            '[ $DEB = 0 ] && [ ! -f /etc/httpd/conf.d/ssl.conf ] && { dnf install -y -q mod_ssl >/dev/null 2>&1 || yum install -y -q mod_ssl >/dev/null 2>&1; }',
            put(gen(apacheConfig(s, true)), '"$F.sm-new"'),
            'cp "$F" "$F.sm-bak"; mv "$F.sm-new" "$F"',
          ],
          '$CTL configtest',
          'sh -c "systemctl reload apache2 2>/dev/null || systemctl reload httpd 2>/dev/null || apachectl graceful"',
          'mv "$F.sm-bak" "$F"',
        ),
      );
  } else if (web === 'caddy' || web === 'caddy-docker') {
    const docker = web === 'caddy-docker';
    const C = docker ? '/opt/caddy/Caddyfile' : '/etc/caddy/Caddyfile';
    const validate = docker
      ? `docker exec ${SM_CADDY} caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`
      : `caddy validate --config "$C" --adapter caddyfile`;
    const reload = docker
      ? `docker exec ${SM_CADDY} caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -n 2`
      : `(${svc(p, 'reload', 'caddy')}) >/dev/null 2>&1 || caddy reload --config "$C" --adapter caddyfile 2>&1 | grep -v '"level":"\\(info\\|warn\\)"'`;
    L.push(
      `C=${C}`,
      docker
        ? `mkdir -p /opt/caddy; [ -f "$C" ] || : > "$C"; docker ps -a --format '{{.Names}}' | grep -qx ${SM_CADDY} || { echo "==> ${tr('Запуск Caddy в Docker', 'Starting Caddy in Docker')}"; docker run -d --name ${SM_CADDY} --restart unless-stopped --network host -v /opt/caddy/Caddyfile:/etc/caddy/Caddyfile:ro -v sm-caddy-data:/data -v sm-caddy-config:/config caddy:2 >/dev/null || exit 1; }; docker start ${SM_CADDY} >/dev/null 2>&1`
        : `command -v caddy >/dev/null 2>&1 || ${fail('Caddy не установлен', 'Caddy is not installed')}; [ -f "$C" ] || { mkdir -p /etc/caddy; : > "$C"; }`,
      `[ ${isNew ? 1 : 0} = 1 ] && grep -q "^# ServerMonitor: $D ->" "$C" && ${fail('Сайт с этим доменом уже есть', 'A site with this domain already exists')}`,
      `for n in ${names.map(shq).join(' ')}; do grep -v '^#' "$C" | grep -qE "(^|[[:space:],/])$(printf %s "$n" | sed 's/\\./\\\\./g')(:[0-9]+)?([[:space:],]|\\{|$)" && ! grep -q "^# ServerMonitor: $D ->" "$C" && { echo "${tr('Имя', 'Name')} $n ${tr('уже есть в', 'is already in')} $C"; exit 1; }; done`,
      'cp "$C" "$C.sm-bak"',
      `${caddyCut(s.domain)} "$C.sm-bak" > /tmp/sm-caddy.$$`,
      `${put(gen(caddyBlock(s)), '/tmp/sm-caddy-block.$$')}; cat /tmp/sm-caddy-block.$$ >> /tmp/sm-caddy.$$; rm -f /tmp/sm-caddy-block.$$`,
      // Rewritten in place: the Docker bind mount keeps pointing at the same file.
      'cat /tmp/sm-caddy.$$ > "$C"; rm -f /tmp/sm-caddy.$$',
      `if ! ${validate} >/tmp/sm-cv.$$ 2>&1; then grep -v '"level":"info"' /tmp/sm-cv.$$ | tail -n 3; cat "$C.sm-bak" > "$C"; rm -f /tmp/sm-cv.$$; ${fail('Caddyfile не прошёл проверку — вернул прежний', 'The Caddyfile failed validation — the old one is back')}; fi`,
      'rm -f /tmp/sm-cv.$$',
      reload,
      'echo "__FILE__$C"',
    );
    if (s.https) L.push('echo __HTTPS_OK__');
  } else {
    L.push(
      'T=/opt/traefik; mkdir -p $T/dynamic',
      '[ -f $T/acme.json ] || : > $T/acme.json; chmod 600 $T/acme.json',
      `[ -f $T/traefik.yml ] || printf %s ${base64Encode(traefikStatic(o.email))} | base64 -d > $T/traefik.yml`,
      `F=${o.file ? shq(o.file) : '"$T/dynamic/sm-$D.yml"'}`,
      `[ ${isNew ? 1 : 0} = 1 ] && [ -e "$F" ] && ${fail('Сайт с этим доменом уже есть', 'A site with this domain already exists')}`,
      ...(s.auth && o.password ? [] : []),
      put(gen(traefikConfig(s)), '"$F"'),
      `if docker ps -a --format '{{.Names}}' | grep -qx ${SM_TRAEFIK}; then docker start ${SM_TRAEFIK} >/dev/null 2>&1; else echo "==> ${tr('Запуск Traefik в Docker', 'Starting Traefik in Docker')}"; docker run -d --name ${SM_TRAEFIK} --restart unless-stopped --network host -v /opt/traefik:/etc/traefik traefik:v3 >/dev/null || exit 1; fi`,
      'sleep 3',
      `docker logs --since 10s ${SM_TRAEFIK} 2>&1 | grep -E 'ERR' | grep -v -i acme | tail -n 2`,
      'echo "__FILE__$F"',
    );
    if (s.https) L.push('echo __HTTPS_OK__');
  }
  L.push('echo __SITE_OK__');
  return L.join('\n');
}

export type ApplyResult = { file: string; https: boolean; httpsError?: string };

export async function applySite(
  server: Server,
  web: SiteWeb,
  spec: SiteSpec,
  o: ApplyOpts,
  onProgress?: (p: JobProgress) => void,
): Promise<ApplyResult> {
  const errs = specErrors(
    { ...spec, auth: spec.auth && (o.password ? { ...spec.auth, hash: HASH_PH } : spec.auth) },
    web,
  );
  if (errs.length) throw new Error(errs.join('\n'));
  const p = (await ensurePlatform(server)) ?? undefined;
  const job = await runJob(
    server,
    tr(`Сайт ${spec.domain}`, `Site ${spec.domain}`),
    applySiteScript(p, web, spec, o),
    onProgress,
    { maxMinutes: 20 },
  );
  const text = job.lines.join('\n');
  const file = text.match(/__FILE__(.+)/)?.[1]?.trim();
  if (job.rc !== 0 || !file || !text.includes('__SITE_OK__'))
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> ') && !l.startsWith('__'))
        .slice(-6)
        .join('\n') || tr('Не удалось сохранить сайт', 'Could not save the site'),
    );
  const err = text.match(/__HTTPS_ERR__(.*)/)?.[1]?.trim();
  return {
    file,
    https: spec.https && text.includes('__HTTPS_OK__'),
    httpsError: err ? `${issueHint(err) ? `${issueHint(err)}\n\n` : ''}${err}` : undefined,
  };
}

/** Removes a managed site (config, password file; the certificate on request). */
export function removeManagedSiteScript(site: ManagedSite, withCert: boolean) {
  const D = shq(site.domain);
  const F = shq(site.file);
  const cert = withCert
    ? `[ -d /etc/letsencrypt/live/${site.domain} ] && command -v certbot >/dev/null 2>&1 && certbot delete --cert-name ${D} --non-interactive 2>&1 | tail -n 1`
    : '';
  const common = `rm -f ${SITES_DIR}/${site.domain}.htpasswd`;
  switch (site.web) {
    case 'nginx':
      return `rm -f ${F} "/etc/nginx/sites-enabled/$(basename ${F})"\nnginx -t 2>&1 | tail -n 1; nginx -s reload 2>/dev/null || systemctl reload nginx 2>&1\n${common}\n${cert}`;
    case 'apache':
      return `command -v a2dissite >/dev/null 2>&1 && a2dissite -q "$(basename ${F} .conf)" >/dev/null 2>&1\nrm -f ${F}\nfor s in apache2 httpd apache24; do systemctl reload $s 2>/dev/null && break; done\n${common}\n${cert}`;
    case 'caddy':
    case 'caddy-docker': {
      const docker = site.web === 'caddy-docker';
      return `C=${F}; cp "$C" "$C.sm-bak"
${caddyCut(site.domain)} "$C.sm-bak" > /tmp/sm-caddy.$$ && cat /tmp/sm-caddy.$$ > "$C"; rm -f /tmp/sm-caddy.$$
${docker ? `docker exec ${SM_CADDY} caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -n 2` : 'systemctl reload caddy 2>&1 || caddy reload --config "$C" --adapter caddyfile 2>&1'}
${common}`;
    }
    case 'traefik':
      return `rm -f ${F}\n${common}`;
  }
}

export function removeManagedSite(server: Server, site: ManagedSite, withCert: boolean) {
  return logged(
    server,
    tr(`Сайт ${site.domain} удалён`, `Site ${site.domain} removed`),
    async () => {
      const r = await runShell(
        server,
        `${removeManagedSiteScript(site, withCert)}\necho __RM_OK__`,
        { root: true },
      );
      if (!r.stdout.includes('__RM_OK__'))
        throw new Error(
          r.stdout.trim().split('\n').slice(-3).join('\n') || tr('Не получилось', "Didn't work"),
        );
    },
  );
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

/** Managed sites that send something to a local port. */
export const sitesForPort = (sites: ManagedSite[], port: number) =>
  sites.filter(
    (x) =>
      x.spec.kind === 'proxy' &&
      x.spec.routes.some((r) => r.port === port && LOCAL_HOSTS.has(r.host)),
  );
