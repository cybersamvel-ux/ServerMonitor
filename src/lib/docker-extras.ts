/**
 * Docker extras: a website for a container (domain → reverse proxy → HTTPS),
 * building an image from a Dockerfile, and backing up / restoring volumes.
 * Linux servers (jobs run under sh).
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { installScript, svc } from './os-packages';
import { ensurePlatform, type ServerPlatform } from './platform';
import type { Server } from './servers';
import { caddyCut } from './site-spec';
import { installCertbot, issueCert, validDomain } from './ssl';

// ---------- website for a container ----------

export type ProxyWeb = 'nginx' | 'caddy' | 'apache' | 'traefik';

export type SiteOpts = {
  domain: string;
  port: number;
  https: boolean;
  email?: string;
  /** Caddy: run it as our container (no host package). */
  docker?: boolean;
};

/** Which web server will front the container: what runs already, else nginx gets installed. */
export const WEB_DETECT = String.raw`for w in caddy nginx apache2 httpd; do
  if command -v $w >/dev/null 2>&1 || [ -x /usr/sbin/$w ]; then
    if pgrep -x $w >/dev/null 2>&1 || pgrep -x "$w: master process" >/dev/null 2>&1 || pgrep -f "^/usr/s?bin/$w" >/dev/null 2>&1; then echo "running=$w"; fi
    echo "have=$w"
  fi
done
command -v certbot >/dev/null 2>&1 && echo certbot=1
if command -v docker >/dev/null 2>&1; then
  docker ps -a --format '{{.Names}} {{.Image}}' 2>/dev/null | while read -r n i; do
    case "$i" in *caddy*) echo "dock=caddy $n";; *traefik*) echo "dock=traefik $n";; *nginx-proxy-manager*) echo "dock=npm $n";; esac
  done
fi
P80=$(ss -Hltnp 'sport = :80' 2>/dev/null | grep -o '(("[^"]*"' | head -n 1 | tr -d '("')
[ -n "$P80" ] || P80=$(netstat -ltnp 2>/dev/null | awk '$4 ~ /:80$/ {print $7; exit}' | cut -d/ -f2)
echo "port80=$P80"
echo __WEB_OK__`;

export type WebDetect = {
  running: ProxyWeb | null;
  /** Installed on the host (package). */
  have: ProxyWeb[];
  certbot: boolean;
  /** Proxy containers: ours are sm-caddy / sm-traefik. */
  docker: { kind: 'caddy' | 'traefik' | 'npm'; name: string }[];
  /** Process listening on :80 ('' = free). */
  port80: string;
};

/** Our own Caddy / Traefik containers (network host, config under /opt). */
export const SM_CADDY = 'sm-caddy';
export const SM_TRAEFIK = 'sm-traefik';

const norm = (w: string): ProxyWeb =>
  w === 'apache2' || w === 'httpd' ? 'apache' : (w as ProxyWeb);

export function parseWebDetect(stdout: string): WebDetect {
  if (!stdout.includes('__WEB_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const running = stdout.match(/^running=(\S+)/m)?.[1];
  const docker = [...stdout.matchAll(/^dock=(\w+) (\S+)/gm)].map((m) => ({
    kind: m[1] as 'caddy' | 'traefik' | 'npm',
    name: m[2],
  }));
  const port80 = stdout.match(/^port80=(.*)$/m)?.[1]?.trim() ?? '';
  let run: ProxyWeb | null = running ? norm(running) : null;
  if (!run && /^traefik$/.test(port80)) run = 'traefik';
  if (!run && /^caddy$/.test(port80)) run = 'caddy';
  return {
    running: run,
    have: [...new Set([...stdout.matchAll(/^have=(\S+)/gm)].map((m) => norm(m[1])))],
    certbot: /^certbot=1/m.test(stdout),
    docker,
    port80,
  };
}

/** Caddy runs as our container (not a host package). */
export const caddyInDocker = (d: WebDetect) => !d.have.includes('caddy');

const HOLDER: Record<ProxyWeb, RegExp> = {
  nginx: /^nginx/,
  caddy: /^caddy$/,
  apache: /^(apache2|httpd)$/,
  traefik: /^traefik$/,
};

/** Can this web server take the site? Port 80 must be free or already its own. */
export function canUse(d: WebDetect, web: ProxyWeb): { ok: boolean; why?: string } {
  if (web === 'apache' && !d.have.includes('apache')) return { ok: false };
  const ours = (k: 'caddy' | 'traefik') =>
    d.docker.some((c) => c.kind === k && c.name === (k === 'caddy' ? SM_CADDY : SM_TRAEFIK));
  if (web === 'traefik' && d.docker.some((c) => c.kind === 'traefik') && !ours('traefik'))
    return {
      ok: false,
      why: tr(
        'Traefik уже запущен не приложением — добавьте контейнеру labels в его docker-compose.yml',
        'Traefik is already running, not set up by the app — add labels to the container in its docker-compose.yml',
      ),
    };
  if (!d.port80 || HOLDER[web].test(d.port80)) return { ok: true };
  return {
    ok: false,
    why: tr(
      `Порт 80 занят: ${d.port80 === 'docker-proxy' ? 'контейнер Docker' : d.port80}. Выберите его или освободите порт.`,
      `Port 80 is taken by ${d.port80 === 'docker-proxy' ? 'a Docker container' : d.port80}. Choose it or free the port.`,
    ),
  };
}

/** The web server to use: the running one, else an installed one, else nginx (installed). */
export const pickWeb = (d: WebDetect): ProxyWeb =>
  d.running ?? d.have.find((w) => canUse(d, w).ok) ?? 'nginx';

export const NGINX_PKG = {
  apt: 'nginx',
  dnf: 'nginx',
  yum: 'nginx',
  apk: 'nginx',
  pacman: 'nginx',
  zypper: 'nginx',
  pkg: 'nginx',
};

function nginxConf(domain: string, port: number) {
  return `# ServerMonitor: ${domain} -> container on 127.0.0.1:${port}
server {
    listen 80;
    listen [::]:80;
    server_name ${domain};
    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
    }
}
`;
}

function apacheConf(domain: string, port: number) {
  return `# ServerMonitor: ${domain} -> container on 127.0.0.1:${port}
<VirtualHost *:80>
    ServerName ${domain}
    ProxyPreserveHost On
    ProxyRequests Off
    RequestHeader set X-Forwarded-Proto "http"
    RewriteEngine On
    RewriteCond %{HTTP:Upgrade} =websocket [NC]
    RewriteRule /(.*) ws://127.0.0.1:${port}/$1 [P,L]
    ProxyPass / http://127.0.0.1:${port}/
    ProxyPassReverse / http://127.0.0.1:${port}/
</VirtualHost>
`;
}

function caddyBlock(domain: string, port: number, https: boolean) {
  return `\n# ServerMonitor: ${domain} -> container on 127.0.0.1:${port}\n${https ? domain : `http://${domain}`} {\n    reverse_proxy 127.0.0.1:${port}\n}\n`;
}

function caddyDockerScript(d: string, o: SiteOpts) {
  const fail = (ru: string, en: string) => `echo "${tr(ru, en)}"; exit 1`;
  return [
    `D=${shq(d)}`,
    `echo "==> Caddy (Docker)"`,
    'C=/opt/caddy/Caddyfile; mkdir -p /opt/caddy; [ -f "$C" ] || : > "$C"',
    `if grep -qE "^(http://)?$D[[:space:]]*\\{" "$C"; then ${fail('Домен уже есть в Caddyfile', 'The domain is already in the Caddyfile')}; fi`,
    'cp "$C" "$C.sm-bak"',
    `printf %s ${base64Encode(caddyBlock(d, o.port, o.https))} | base64 -d >> "$C"`,
    // The file is bind-mounted: restore by rewriting it in place (same inode).
    `bad() { tail -n 4 /tmp/sm-cv.$$; cat "$C.sm-bak" > "$C"; rm -f /tmp/sm-cv.$$; ${fail('Caddyfile не прошёл проверку — возвращён прежний', 'The Caddyfile failed validation — the old one is back')}; }`,
    `if docker ps -a --format '{{.Names}}' | grep -qx ${SM_CADDY}; then`,
    `  docker start ${SM_CADDY} >/dev/null 2>&1`,
    `  docker exec ${SM_CADDY} caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/tmp/sm-cv.$$ 2>&1 || bad`,
    `  docker exec ${SM_CADDY} caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -n 3`,
    'else',
    `  echo "==> ${tr('Запуск Caddy в Docker', 'Starting Caddy in Docker')}"`,
    '  docker run --rm -v /opt/caddy/Caddyfile:/etc/caddy/Caddyfile:ro caddy:2 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/tmp/sm-cv.$$ 2>&1 || bad',
    `  docker run -d --name ${SM_CADDY} --restart unless-stopped --network host -v /opt/caddy/Caddyfile:/etc/caddy/Caddyfile:ro -v sm-caddy-data:/data -v sm-caddy-config:/config caddy:2 >/dev/null || exit 1`,
    'fi',
    'rm -f /tmp/sm-cv.$$',
    'echo "__FILE__$C"',
  ].join('\n');
}

export function traefikStatic(email?: string) {
  return `# ServerMonitor: Traefik with file-based routes in ./dynamic
entryPoints:
  web:
    address: ":80"
  websecure:
    address: ":443"
providers:
  file:
    directory: /etc/traefik/dynamic
    watch: true
certificatesResolvers:
  le:
    acme:
${email ? `      email: ${email}\n` : ''}      storage: /etc/traefik/acme.json
      httpChallenge:
        entryPoint: web
`;
}

function traefikRoute(d: string, port: number, https: boolean) {
  const id = `sm-${d.replace(/[^a-z0-9]+/g, '-')}`;
  const svc = `    ${id}:\n      loadBalancer:\n        servers:\n          - url: "http://127.0.0.1:${port}"\n`;
  if (!https)
    return `# ServerMonitor: ${d} -> 127.0.0.1:${port}
http:
  routers:
    ${id}:
      rule: "Host(\`${d}\`)"
      entryPoints: [web]
      service: ${id}
  services:
${svc}`;
  return `# ServerMonitor: ${d} -> 127.0.0.1:${port}
http:
  routers:
    ${id}:
      rule: "Host(\`${d}\`)"
      entryPoints: [websecure]
      service: ${id}
      tls:
        certResolver: le
    ${id}-http:
      rule: "Host(\`${d}\`)"
      entryPoints: [web]
      middlewares: [${id}-https]
      service: ${id}
  middlewares:
    ${id}-https:
      redirectScheme:
        scheme: https
        permanent: true
  services:
${svc}`;
}

function traefikScript(d: string, o: SiteOpts) {
  return [
    `echo "==> Traefik (Docker)"`,
    'T=/opt/traefik; mkdir -p $T/dynamic',
    '[ -f $T/acme.json ] || : > $T/acme.json; chmod 600 $T/acme.json',
    `[ -f $T/traefik.yml ] || printf %s ${base64Encode(traefikStatic(o.email))} | base64 -d > $T/traefik.yml`,
    `F="$T/dynamic/sm-${d}.yml"`,
    `[ -f "$F" ] && { echo "${tr('Маршрут для домена уже есть', 'A route for the domain already exists')}: $F"; exit 1; }`,
    `printf %s ${base64Encode(traefikRoute(d, o.port, o.https))} | base64 -d > "$F"`,
    `if docker ps -a --format '{{.Names}}' | grep -qx ${SM_TRAEFIK}; then docker start ${SM_TRAEFIK} >/dev/null 2>&1; else`,
    `  echo "==> ${tr('Запуск Traefik в Docker', 'Starting Traefik in Docker')}"`,
    `  docker run -d --name ${SM_TRAEFIK} --restart unless-stopped --network host -v /opt/traefik:/etc/traefik traefik:v3 >/dev/null || { rm -f "$F"; exit 1; }`,
    'fi',
    'sleep 3',
    `docker logs --since 20s ${SM_TRAEFIK} 2>&1 | grep -iE 'level=error|" ERR |^ERR' | tail -n 3`,
    'echo "__FILE__$F"',
  ].join('\n');
}

const write = (path: string, text: string) =>
  `printf %s ${base64Encode(text)} | base64 -d > ${path}`;

/** The job script that puts the site in place (no certificate yet: certbot runs after). */
export function siteScript(p: ServerPlatform | undefined, web: ProxyWeb, o: SiteOpts) {
  const d = o.domain;
  const dq = shq(d);
  const head = [`D=${dq}`, `echo "==> ${tr('Веб-сервер', 'Web server')}: ${web}"`];
  if (web === 'nginx')
    return [
      ...head,
      `command -v nginx >/dev/null 2>&1 || { echo "==> ${tr('Установка nginx', 'Installing nginx')}"; ${installScript(p, NGINX_PKG, { what: 'nginx', epel: true })} || exit 1; }`,
      // Debian's default site answers every name on :80 — fine, ours matches by server_name.
      `if grep -rqsE "server_name[^;]*[[:space:]]$D([[:space:];]|$)" /etc/nginx; then echo "${tr('Домен уже есть в конфиге nginx', 'The domain is already in the nginx config')}: $D"; grep -rlsE "server_name[^;]*[[:space:]]$D([[:space:];]|$)" /etc/nginx; exit 1; fi`,
      'if [ -d /etc/nginx/http.d ]; then DIR=/etc/nginx/http.d; else DIR=/etc/nginx/conf.d; mkdir -p "$DIR"; fi',
      `F="$DIR/sm-$D.conf"`,
      `${write('"$F"', nginxConf(d, o.port))}`,
      `nginx -t 2>&1 || { rm -f "$F"; echo "${tr('Конфиг не прошёл проверку — убран', 'The config failed the test — removed')}"; exit 1; }`,
      `(${svc(p, 'enable-now', 'nginx')}) >/dev/null 2>&1; (${svc(p, 'reload', 'nginx')}) 2>&1 || (${svc(p, 'restart', 'nginx')}) 2>&1`,
      'echo "__FILE__$F"',
    ].join('\n');
  if (web === 'caddy' && o.docker) return caddyDockerScript(d, o);
  if (web === 'traefik') return traefikScript(d, o);
  if (web === 'caddy')
    return [
      ...head,
      'C=/etc/caddy/Caddyfile',
      '[ -f "$C" ] || { mkdir -p /etc/caddy; touch "$C"; }',
      `if grep -qE "^(http://)?$D[[:space:]]*\\{" "$C"; then echo "${tr('Домен уже есть в Caddyfile', 'The domain is already in the Caddyfile')}"; exit 1; fi`,
      'cp "$C" "$C.sm-bak"',
      `printf %s ${base64Encode(caddyBlock(d, o.port, o.https))} | base64 -d >> "$C"`,
      `caddy validate --config "$C" --adapter caddyfile 2>&1 | tail -n 3; if ! caddy validate --config "$C" --adapter caddyfile >/dev/null 2>&1; then mv "$C.sm-bak" "$C"; echo "${tr('Caddyfile не прошёл проверку — возвращён прежний', 'The Caddyfile failed validation — the old one is back')}"; exit 1; fi`,
      `(${svc(p, 'reload', 'caddy')}) 2>&1 || caddy reload --config "$C" --adapter caddyfile 2>&1`,
      'echo "__FILE__$C"',
    ].join('\n');
  // Apache: Debian-style sites-available, else conf.d.
  return [
    ...head,
    'if [ -d /etc/apache2/sites-available ]; then',
    '  F="/etc/apache2/sites-available/sm-$D.conf"',
    `  ${write('"$F"', apacheConf(d, o.port))}`,
    '  a2enmod -q proxy proxy_http proxy_wstunnel headers rewrite >/dev/null 2>&1',
    '  a2ensite -q "sm-$D" >/dev/null 2>&1',
    '  CTL=apache2ctl; SVC=apache2',
    'else',
    '  for dd in /etc/httpd/conf.d /etc/apache2/vhosts.d /usr/local/etc/apache24/Includes; do [ -d "$dd" ] && { F="$dd/sm-$D.conf"; break; }; done',
    `  [ -n "$F" ] || { echo "${tr('Не нашёл папку конфигов Apache', 'Apache config folder not found')}"; exit 1; }`,
    `  ${write('"$F"', apacheConf(d, o.port))}`,
    '  CTL=apachectl; SVC=httpd; [ -d /etc/apache2 ] && SVC=apache2',
    'fi',
    `$CTL configtest 2>&1 | tail -n 3; if ! $CTL configtest >/dev/null 2>&1; then rm -f "$F"; command -v a2dissite >/dev/null && a2dissite -q "sm-$D" >/dev/null 2>&1; echo "${tr('Конфиг не прошёл проверку — убран (нужны модули proxy, proxy_http, headers, rewrite)', 'The config failed the test — removed (needs proxy, proxy_http, headers, rewrite modules)')}"; exit 1; fi`,
    `systemctl reload "$SVC" 2>/dev/null || service "$SVC" reload 2>&1 || rc-service "$SVC" reload 2>&1`,
    'echo "__FILE__$F"',
  ].join('\n');
}

export type SiteResult = { file?: string; https: boolean; httpsError?: string };

/** Proxy site for a container port, then (nginx/apache) a Let's Encrypt certificate with redirect. */
export async function createContainerSite(
  server: Server,
  web: ProxyWeb,
  o: SiteOpts,
  onProgress?: (p: JobProgress) => void,
): Promise<SiteResult> {
  const domain = o.domain.trim().toLowerCase();
  if (!validDomain(domain)) throw new Error(tr('Проверьте домен', 'Check the domain'));
  if (!(o.port >= 1 && o.port <= 65535)) throw new Error(tr('Некорректный порт', 'Invalid port'));
  const p = (await ensurePlatform(server)) ?? undefined;
  const opts = { ...o, domain };
  const job = await runJob(
    server,
    tr(`Сайт ${domain}`, `Site ${domain}`),
    siteScript(p, web, opts),
    onProgress,
    {
      maxMinutes: 15,
    },
  );
  const file = job.lines.join('\n').match(/__FILE__(\S+)/)?.[1];
  if (job.rc !== 0 || !file)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> ') && !l.startsWith('__'))
        .slice(-6)
        .join('\n') || tr('Не удалось создать сайт', 'Could not create the site'),
    );
  if (!o.https || web === 'caddy' || web === 'traefik') return { file, https: o.https };
  try {
    await installCertbot(server, null, web);
    await issueCert(server, { domains: [domain], email: o.email, plugin: web, redirect: true });
    return { file, https: true };
  } catch (e) {
    return { file, https: false, httpsError: e instanceof Error ? e.message : String(e) };
  }
}

// ---------- build an image ----------

const RE_TAG = /^[a-z0-9][a-z0-9._\-/:]*$/;
export const BUILDS_DIR = '/opt/builds';

export const DOCKERFILE_EXAMPLE = `FROM node:lts-alpine
WORKDIR /app
COPY . .
RUN npm ci --omit=dev
CMD ["node", "index.js"]
`;

/**
 * `docker build`: either an existing folder on the server (with its
 * Dockerfile), or a Dockerfile written here into /opt/builds/<name>.
 */
export function buildImage(
  server: Server,
  o: { tag: string; context: string; dockerfile?: string; noCache?: boolean; pull?: boolean },
  onProgress?: (p: JobProgress) => void,
) {
  const tag = o.tag.trim();
  if (!RE_TAG.test(tag))
    throw new Error(
      tr(
        'Имя образа: строчные буквы, цифры, . _ - / :',
        'Image name: lowercase letters, digits, . _ - / :',
      ),
    );
  let ctx = o.context.trim();
  const lines: string[] = [];
  if (o.dockerfile?.trim()) {
    if (!ctx) ctx = `${BUILDS_DIR}/${tag.replace(/[/:]/g, '-')}`;
    lines.push(
      `mkdir -p ${shq(ctx)}`,
      `printf %s ${base64Encode(o.dockerfile)} | base64 -d > ${shq(`${ctx}/Dockerfile`)}`,
    );
  }
  if (!ctx.startsWith('/'))
    throw new Error(
      tr('Папка сборки: полный путь на сервере', 'Build folder: a full path on the server'),
    );
  lines.push(
    `cd ${shq(ctx)} || exit 1`,
    `[ -f Dockerfile ] || [ -f dockerfile ] || { echo "${tr('В папке нет Dockerfile', 'No Dockerfile in the folder')}: ${ctx.replace(/["$`\\]/g, '')}"; exit 1; }`,
    `echo "==> ${tr('Сборка', 'Building')} ${tag}"`,
    `OPTS="${o.noCache ? '--no-cache ' : ''}${o.pull ? '--pull ' : ''}-t ${tag}"`,
    // BuildKit needs buildx; without it the classic builder still works.
    'if docker buildx version >/dev/null 2>&1; then docker build --progress=plain $OPTS . 2>&1 || exit 1; else DOCKER_BUILDKIT=0 docker build $OPTS . 2>&1 || exit 1; fi',
    `docker image inspect ${shq(tag)} -f '__SIZE__{{.Size}}' 2>/dev/null || exit 1`,
  );
  return runJob(server, tr(`Сборка ${tag}`, `Build ${tag}`), lines.join('\n'), onProgress, {
    maxMinutes: 60,
  });
}

// ---------- volumes and backups ----------

export const VOLUME_BACKUPS = '/var/backups/docker-volumes';

export const VOLUMES_COMMAND = String.raw`export LC_ALL=C
for v in $(docker volume ls -q 2>/dev/null); do
  mp=$(docker volume inspect -f '{{.Mountpoint}}' "$v" 2>/dev/null)
  sz=$(du -sk "$mp" 2>/dev/null | cut -f1)
  used=$(docker ps -a --filter volume="$v" --format '{{.Names}}:{{.State}}' 2>/dev/null | tr '\n' ' ')
  printf 'V\t%s\t%s\t%s\n' "$v" "${'$'}{sz:-0}" "$used"
done
D=/var/backups/docker-volumes
[ -d "$D" ] && for f in "$D"/*.tar.gz; do [ -f "$f" ] && printf 'B\t%s\t%s\t%s\n' "$(basename "$f")" "$(du -k "$f" | cut -f1)" "$(date -r "$f" +%s 2>/dev/null || stat -c %Y "$f")"; done
echo __VOL_OK__`;

export type DockerVolume = {
  name: string;
  kb: number;
  containers: { name: string; running: boolean }[];
};
export type VolumeBackup = { file: string; volume: string; kb: number; at: number };

export function parseVolumes(stdout: string): { volumes: DockerVolume[]; backups: VolumeBackup[] } {
  if (!stdout.includes('__VOL_OK__'))
    throw new Error(
      stdout.trim().split('\n').slice(-2).join('\n') ||
        tr('Сервер не вернул тома', 'The server returned no volumes'),
    );
  const volumes: DockerVolume[] = [];
  const backups: VolumeBackup[] = [];
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    const f = line.split('\t');
    if (f[0] === 'V' && f[1])
      volumes.push({
        name: f[1],
        kb: Number(f[2]) || 0,
        containers: (f[3] ?? '')
          .split(' ')
          .filter(Boolean)
          .map((c) => {
            const i = c.lastIndexOf(':');
            return { name: c.slice(0, i), running: c.slice(i + 1) === 'running' };
          }),
      });
    if (f[0] === 'B' && f[1])
      backups.push({
        file: f[1],
        volume: f[1].replace(/-\d{8}-\d{6}\.tar\.gz$/, ''),
        kb: Number(f[2]) || 0,
        at: (Number(f[3]) || 0) * 1000,
      });
  }
  backups.sort((a, b) => b.at - a.at);
  return { volumes, backups };
}

const RE_VOL = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const RE_BACKUP = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*-\d{8}-\d{6}\.tar\.gz$/;

/** Helper image for tar: small and everywhere. */
const TAR_IMAGE = 'alpine:3';

/** Fetched before anything is stopped, so the services are down only for the copying. */
const TAR_READY = `docker image inspect ${TAR_IMAGE} >/dev/null 2>&1 || docker pull -q ${TAR_IMAGE} 2>&1 || exit 1`;

/** An archive under its real name is always a whole one: it is written aside and checked first. */
const archive = (volume: string, then: string) =>
  `docker run --rm -v ${shq(volume)}:/v:ro -v ${VOLUME_BACKUPS}:/b ${TAR_IMAGE} tar czf "/b/$F.part" -C /v . && gzip -t "${VOLUME_BACKUPS}/$F.part" && mv "${VOLUME_BACKUPS}/$F.part" "${VOLUME_BACKUPS}/$F" ${then} || { rm -f "${VOLUME_BACKUPS}/$F.part"; echo "${tr('Архив не получился', 'The archive failed')}"; false; }`;

/** Stops before the disk fills up: a full one brings the databases down. */
const roomFor = (volume: string) =>
  `N=$(du -sk "$(docker volume inspect -f '{{.Mountpoint}}' ${shq(volume)})" 2>/dev/null | cut -f1); A=$(df -Pk ${VOLUME_BACKUPS} | awk 'NR==2 {print $4}'); [ "\${N:-0}" -lt "\${A:-0}" ] || { echo "${tr('Не хватит места на диске для архива', 'Not enough disk space for the archive')}: $((\${N:-0} / 1024)) MB / $((\${A:-0} / 1024)) MB"; exit 1; }`;

/** Stops the given containers, runs `body`, starts them again (even if body failed). */
function aroundStop(stop: string[], body: string[]) {
  if (!stop.length) return body;
  const names = stop.map(shq).join(' ');
  return [
    `echo "==> ${tr('Остановка контейнеров', 'Stopping containers')}: ${stop.join(', ').replace(/["$`\\]/g, '')}"`,
    `docker stop ${names} >/dev/null || { docker start ${names} >/dev/null 2>&1; exit 1; }`,
    ...body.slice(0, -1),
    `${body[body.length - 1]}; RC=$?`,
    `echo "==> ${tr('Запуск контейнеров', 'Starting containers')}"`,
    `docker start ${names} >/dev/null`,
    'exit $RC',
  ];
}

export function backupVolume(
  server: Server,
  volume: string,
  stop: string[],
  onProgress?: (p: JobProgress) => void,
) {
  if (!RE_VOL.test(volume) || !stop.every((c) => RE_VOL.test(c)))
    throw new Error(tr('Некорректный том', 'Invalid volume'));
  const before = [
    `mkdir -p ${VOLUME_BACKUPS} && chmod 700 ${VOLUME_BACKUPS}`,
    TAR_READY,
    roomFor(volume),
    `F="${volume}-$(date +%Y%m%d-%H%M%S).tar.gz"`,
  ];
  const body = [
    `echo "==> ${tr('Архивирую', 'Archiving')} ${volume}"`,
    archive(volume, '&& echo "__FILE__$F"'),
  ];
  return runJob(
    server,
    tr(`Бэкап тома ${volume}`, `Back up volume ${volume}`),
    [...before, ...aroundStop(stop, body)].join('\n'),
    onProgress,
    {
      maxMinutes: 60,
    },
  );
}

/** Replaces the volume's contents with the archive. Containers using it are stopped meanwhile. */
export function restoreVolume(
  server: Server,
  volume: string,
  file: string,
  stop: string[],
  onProgress?: (p: JobProgress) => void,
) {
  if (!RE_VOL.test(volume) || !RE_BACKUP.test(file) || !stop.every((c) => RE_VOL.test(c)))
    throw new Error(tr('Некорректный том или архив', 'Invalid volume or archive'));
  const before = [
    `[ -f ${VOLUME_BACKUPS}/${file} ] || { echo "${tr('Архив не найден', 'Archive not found')}"; exit 1; }`,
    TAR_READY,
    `echo "==> ${tr('Проверяю архив', 'Checking the archive')}"`,
    // The volume is emptied first: a broken archive must be found before that.
    `tar tzf ${VOLUME_BACKUPS}/${file} >/dev/null 2>&1 || { echo "${tr('Архив повреждён, том не тронут', 'The archive is damaged, the volume is untouched')}"; exit 1; }`,
    roomFor(volume),
    `F="${volume}-$(date +%Y%m%d-%H%M%S).tar.gz"`,
  ];
  const body = [
    `echo "==> ${tr('Сохраняю то, что в томе сейчас', 'Saving what is in the volume now')}"`,
    `{ ${archive(volume, '')}; } && echo "==> ${tr('Восстанавливаю', 'Restoring')} ${volume}" && docker run --rm -v ${shq(volume)}:/v -v ${VOLUME_BACKUPS}:/b:ro ${TAR_IMAGE} sh -c 'find /v -mindepth 1 -delete && tar xzf /b/${file} -C /v'`,
  ];
  return runJob(
    server,
    tr(`Восстановление тома ${volume}`, `Restore volume ${volume}`),
    [...before, ...aroundStop(stop, body)].join('\n'),
    onProgress,
    {
      maxMinutes: 60,
    },
  );
}

export function deleteVolumeBackup(server: Server, file: string) {
  if (!RE_BACKUP.test(file)) throw new Error(tr('Некорректный архив', 'Invalid archive'));
  return logged(server, tr(`Удалён бэкап ${file}`, `Deleted backup ${file}`), () =>
    runShell(server, `rm -f ${VOLUME_BACKUPS}/${file}`, { root: true }),
  );
}

export const backupPath = (file: string) => `${VOLUME_BACKUPS}/${file}`;

// ---------- removing what we created ----------

export type ContainerSite = {
  kind: 'nginx' | 'apache' | 'caddy' | 'caddy-docker' | 'traefik';
  file: string;
  domain: string;
  port: number;
};

/** Our proxy sites: every config we write starts with "# ServerMonitor: domain -> … 127.0.0.1:port". */
export const CONTAINER_SITES_COMMAND = String.raw`for f in /etc/nginx/conf.d/sm-*.conf /etc/nginx/http.d/sm-*.conf; do [ -f "$f" ] && grep -m1 '^# ServerMonitor: ' "$f" | sed "s#^#nginx	$f	#"; done
for f in /etc/apache2/sites-available/sm-*.conf /etc/httpd/conf.d/sm-*.conf /etc/apache2/vhosts.d/sm-*.conf /usr/local/etc/apache24/Includes/sm-*.conf; do [ -f "$f" ] && grep -m1 '^# ServerMonitor: ' "$f" | sed "s#^#apache	$f	#"; done
[ -f /etc/caddy/Caddyfile ] && grep '^# ServerMonitor: ' /etc/caddy/Caddyfile | sed "s#^#caddy	/etc/caddy/Caddyfile	#"
[ -f /opt/caddy/Caddyfile ] && grep '^# ServerMonitor: ' /opt/caddy/Caddyfile | sed "s#^#caddy-docker	/opt/caddy/Caddyfile	#"
for f in /opt/traefik/dynamic/sm-*.yml; do [ -f "$f" ] && grep -m1 '^# ServerMonitor: ' "$f" | sed "s#^#traefik	$f	#"; done
echo __SITES_OK__`;

export function parseContainerSites(stdout: string): ContainerSite[] {
  if (!stdout.includes('__SITES_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const out: ContainerSite[] = [];
  for (const line of stdout.split('\n')) {
    const [kind, file, text] = line.split('\t');
    const m = text?.match(/^# ServerMonitor: (\S+) -> .*?:(\d+)\s*$/);
    if (!m || !file) continue;
    out.push({ kind: kind as ContainerSite['kind'], file, domain: m[1], port: Number(m[2]) });
  }
  return out;
}

const RE_SM_FILE = /^\/[A-Za-z0-9._\-/]+$/;

/** Script that removes one of our proxy sites and reloads the web server. */
export function removeSiteScript(site: ContainerSite, withCert: boolean) {
  if (!validDomain(site.domain) || !RE_SM_FILE.test(site.file)) throw new Error('bad site');
  const d = shq(site.domain);
  const cert = withCert
    ? `command -v certbot >/dev/null 2>&1 && certbot certificates 2>/dev/null | grep -q "Certificate Name: ${site.domain}$" && certbot delete --cert-name ${d} --non-interactive 2>&1 | tail -n 1`
    : '';
  // Caddy: our header, the spec line, the block and its www redirect.
  const cut = caddyCut(site.domain);
  switch (site.kind) {
    case 'nginx':
      return `F=${shq(site.file)}; rm -f "$F" "/etc/nginx/sites-enabled/$(basename "$F")"
nginx -t 2>&1 | tail -n 1; nginx -s reload 2>/dev/null || systemctl reload nginx 2>&1 || rc-service nginx reload 2>&1
${cert}`;
    case 'apache':
      return `F=${shq(site.file)}
command -v a2dissite >/dev/null 2>&1 && a2dissite -q "$(basename "$F" .conf)" >/dev/null 2>&1
rm -f "$F"
for s in apache2 httpd apache24; do systemctl reload $s 2>/dev/null && break; service $s reload 2>/dev/null && break; done
${cert}`;
    case 'caddy':
      return `C=/etc/caddy/Caddyfile; cp "$C" "$C.sm-bak"
${cut} "$C.sm-bak" > "$C"
caddy validate --config "$C" --adapter caddyfile >/dev/null 2>&1 || { cat "$C.sm-bak" > "$C"; echo "${tr('Caddyfile не прошёл проверку — оставлен прежний', 'The Caddyfile failed validation — kept the old one')}"; exit 1; }
systemctl reload caddy 2>&1 || caddy reload --config "$C" --adapter caddyfile 2>&1`;
    case 'caddy-docker':
      return `C=/opt/caddy/Caddyfile; cp "$C" "$C.sm-bak"
${cut} "$C.sm-bak" > /tmp/sm-caddy.$$ && cat /tmp/sm-caddy.$$ > "$C"; rm -f /tmp/sm-caddy.$$
docker exec ${SM_CADDY} caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -n 2`;
    case 'traefik':
      return `rm -f ${shq(site.file)}`;
  }
}

export function removeContainerSite(server: Server, site: ContainerSite, withCert = true) {
  return logged(
    server,
    tr(`Сайт ${site.domain} удалён`, `Site ${site.domain} removed`),
    async () => {
      const r = await runShell(server, `${removeSiteScript(site, withCert)}\necho __RM_OK__`, {
        root: true,
      });
      if (!r.stdout.includes('__RM_OK__'))
        throw new Error(
          r.stdout.trim().split('\n').slice(-3).join('\n') || tr('Не получилось', "Didn't work"),
        );
    },
  );
}

const RE_DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.\-/:@]*$/;

/**
 * Removes an app container and, on request, its named volumes (data!), its
 * image and the proxy sites pointing at its ports.
 */
export function removeApp(
  server: Server,
  o: {
    name: string;
    image: string;
    volumes: string[];
    sites: ContainerSite[];
    withVolumes: boolean;
    withImage: boolean;
  },
) {
  if (!RE_DOCKER_NAME.test(o.name) || (o.withImage && !RE_DOCKER_NAME.test(o.image)))
    throw new Error('bad name');
  o.volumes.forEach((v) => {
    if (!RE_DOCKER_NAME.test(v)) throw new Error('bad volume');
  });
  const lines = [
    `docker rm -f ${shq(o.name)} >/dev/null || exit 1`,
    ...o.sites.map((s) => removeSiteScript(s, true)),
    ...(o.withVolumes
      ? o.volumes.map(
          (v) =>
            `docker volume rm ${shq(v)} >/dev/null 2>&1 || echo "${tr('Том занят другим контейнером', 'Volume in use by another container')}: ${v}"`,
        )
      : []),
    o.withImage
      ? `docker image rm ${shq(o.image)} >/dev/null 2>&1 || echo "${tr('Образ используется другими контейнерами — оставлен', 'The image is used by other containers — kept')}"`
      : '',
    'echo __RM_OK__',
  ];
  return logged(server, tr(`Приложение ${o.name} удалено`, `App ${o.name} removed`), async () => {
    const r = await runShell(server, lines.filter(Boolean).join('\n'), { root: true });
    if (!r.stdout.includes('__RM_OK__'))
      throw new Error(
        r.stdout.trim().split('\n').slice(-3).join('\n') || tr('Не получилось', "Didn't work"),
      );
    return r.stdout.replace('__RM_OK__', '').trim();
  });
}

// ---------- Caddy: domains it already serves ----------

/** Site addresses of the host and the Docker Caddyfile: "file\taddress". */
export const CADDY_SITES_COMMAND = String.raw`for f in /etc/caddy/Caddyfile /opt/caddy/Caddyfile; do
  [ -f "$f" ] && awk -v f="$f" '{ l=$0; sub(/#.*/,"",l) }
    depth==0 && l ~ /\{[[:space:]]*$/ && l !~ /^[[:space:]]*[({]/ { x=l; sub(/\{[[:space:]]*$/,"",x); gsub(/,/," ",x); n=split(x,a," "); for(i=1;i<=n;i++) print f "\t" a[i] }
    { o=gsub(/\{/,"{",l); c=gsub(/\}/,"}",l); depth+=o-c }' "$f"
done
echo __CADDY_OK__`;

export type CaddySite = { file: string; https: boolean };

export function parseCaddySites(stdout: string): Record<string, CaddySite> {
  if (!stdout.includes('__CADDY_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const out: Record<string, CaddySite> = {};
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    const [file, addr] = line.split('\t');
    if (!file || !addr) continue;
    const http = /^http:\/\//i.test(addr);
    const host = addr
      .replace(/^https?:\/\//i, '')
      .replace(/[:/].*$/, '')
      .toLowerCase();
    if (!validDomain(host)) continue;
    // https wins when a domain has both an http:// and a plain block.
    if (!out[host] || !http) out[host] = { file, https: !http };
  }
  return out;
}

/** Turns "http://domain" into "domain" in a Caddyfile: Caddy then gets a certificate itself. */
export function caddyHttpsOn(server: Server, domain: string, file: string) {
  if (!validDomain(domain) || !/^\/(etc|opt)\/caddy\/Caddyfile$/.test(file))
    throw new Error('bad domain');
  const d = domain.replace(/\./g, '\\.');
  const docker = file.startsWith('/opt/');
  const check = docker
    ? `docker exec ${SM_CADDY} caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`
    : 'caddy validate --config "$F" --adapter caddyfile';
  const reload = docker
    ? `docker exec ${SM_CADDY} caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`
    : 'systemctl reload caddy 2>/dev/null || caddy reload --config "$F" --adapter caddyfile';
  return logged(
    server,
    tr(`HTTPS для ${domain} (Caddy)`, `HTTPS for ${domain} (Caddy)`),
    async () => {
      const r = await runShell(
        server,
        `F=${shq(file)}; cp "$F" "$F.sm-bak"
sed -E 's#(^|[ ,])http://${d}([ ,{]|$)#\\1${domain}\\2#' "$F.sm-bak" > /tmp/sm-cf.$$ && cat /tmp/sm-cf.$$ > "$F"; rm -f /tmp/sm-cf.$$
if ! ${check} >/tmp/sm-cv.$$ 2>&1; then cat "$F.sm-bak" > "$F"; tail -n 3 /tmp/sm-cv.$$; rm -f /tmp/sm-cv.$$; exit 1; fi
rm -f /tmp/sm-cv.$$
${reload} 2>&1 | tail -n 2
echo __OK__`,
        { root: true },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(
          r.stdout.trim() ||
            tr(
              'Caddyfile не прошёл проверку — оставлен прежний',
              'The Caddyfile failed validation — kept the old one',
            ),
        );
    },
  );
}

/** Our Traefik container on its own, with no routes yet: sites are added later. */
export function installTraefik(server: Server) {
  return logged(server, tr('Запущен Traefik (Docker)', 'Started Traefik (Docker)'), async () => {
    const r = await runShell(
      server,
      [
        `command -v docker >/dev/null 2>&1 || { echo "${tr('Сначала установите Docker (раздел «Docker»)', 'Install Docker first (the Docker section)')}"; exit 1; }`,
        'T=/opt/traefik; mkdir -p $T/dynamic',
        '[ -f $T/acme.json ] || : > $T/acme.json; chmod 600 $T/acme.json',
        `[ -f $T/traefik.yml ] || printf %s ${base64Encode(traefikStatic())} | base64 -d > $T/traefik.yml`,
        `if docker ps -a --format '{{.Names}}' | grep -qx ${SM_TRAEFIK}; then docker start ${SM_TRAEFIK} >/dev/null 2>&1; else`,
        `  docker run -d --name ${SM_TRAEFIK} --restart unless-stopped --network host -v /opt/traefik:/etc/traefik traefik:v3 >/dev/null 2>/tmp/sm-tr.$$ || { tail -n 3 /tmp/sm-tr.$$; rm -f /tmp/sm-tr.$$; exit 1; }`,
        'fi',
        'rm -f /tmp/sm-tr.$$; sleep 2',
        `docker ps --format '{{.Names}}' | grep -qx ${SM_TRAEFIK} && echo __OK__ || docker logs --tail 5 ${SM_TRAEFIK} 2>&1`,
      ].join('\n'),
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(r.stdout.trim() || tr('Traefik не запустился', 'Traefik didn’t start'));
  });
}

/** Removes our Caddy / Traefik container; with data also its folder (Caddyfile or routes and acme.json). */
export function removeSmProxy(server: Server, which: 'caddy' | 'traefik', withData: boolean) {
  const name = which === 'caddy' ? SM_CADDY : SM_TRAEFIK;
  const dir = which === 'caddy' ? '/opt/caddy' : '/opt/traefik';
  return logged(server, tr(`Удалён ${name}`, `Removed ${name}`), async () => {
    const r = await runShell(
      server,
      `docker rm -f ${name} >/dev/null 2>&1; ${withData ? `rm -rf ${dir}; ` : ''}docker ps -a --format '{{.Names}}' | grep -qx ${name} && { echo "${tr('Контейнер не удалился', 'The container was not removed')}"; exit 1; }; echo __RM_OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__RM_OK__'))
      throw new Error(r.stdout.trim() || tr('Не удалось удалить', 'Could not remove'));
  });
}
