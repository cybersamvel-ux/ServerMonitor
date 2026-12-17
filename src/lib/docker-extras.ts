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
import { installCertbot, issueCert, validDomain } from './ssl';

// ---------- website for a container ----------

export type ProxyWeb = 'nginx' | 'caddy' | 'apache';

export type SiteOpts = { domain: string; port: number; https: boolean; email?: string };

/** Which web server will front the container: what runs already, else nginx gets installed. */
export const WEB_DETECT = String.raw`for w in caddy nginx apache2 httpd; do
  if command -v $w >/dev/null 2>&1 || [ -x /usr/sbin/$w ]; then
    if pgrep -x $w >/dev/null 2>&1 || pgrep -x "$w: master process" >/dev/null 2>&1 || pgrep -f "^/usr/s?bin/$w" >/dev/null 2>&1; then echo "running=$w"; fi
    echo "have=$w"
  fi
done
command -v certbot >/dev/null 2>&1 && echo certbot=1
echo __WEB_OK__`;

export type WebDetect = { running: ProxyWeb | null; have: ProxyWeb[]; certbot: boolean };

const norm = (w: string): ProxyWeb =>
  w === 'apache2' || w === 'httpd' ? 'apache' : (w as ProxyWeb);

export function parseWebDetect(stdout: string): WebDetect {
  if (!stdout.includes('__WEB_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const running = stdout.match(/^running=(\S+)/m)?.[1];
  return {
    running: running ? norm(running) : null,
    have: [...new Set([...stdout.matchAll(/^have=(\S+)/gm)].map((m) => norm(m[1])))],
    certbot: /^certbot=1/m.test(stdout),
  };
}

/** The web server to use: the running one, else an installed one, else nginx (installed). */
export const pickWeb = (d: WebDetect): ProxyWeb => d.running ?? d.have[0] ?? 'nginx';

const NGINX_PKG = {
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
  if (!o.https || web === 'caddy') return { file, https: o.https };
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
  printf 'V\t%s\t%s\t%s\n' "$v" "\${sz:-0}" "$used"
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

/** Stops the given containers, runs `body`, starts them again (even if body failed). */
function aroundStop(stop: string[], body: string[]) {
  if (!stop.length) return body;
  const names = stop.map(shq).join(' ');
  return [
    `echo "==> ${tr('Остановка контейнеров', 'Stopping containers')}: ${stop.join(', ').replace(/["$`\\]/g, '')}"`,
    `docker stop ${names} >/dev/null`,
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
  const body = [
    `mkdir -p ${VOLUME_BACKUPS} && chmod 700 ${VOLUME_BACKUPS}`,
    `F="${volume}-$(date +%Y%m%d-%H%M%S).tar.gz"`,
    `echo "==> ${tr('Архивирую', 'Archiving')} ${volume}"`,
    `docker run --rm -v ${shq(volume)}:/v:ro -v ${VOLUME_BACKUPS}:/b ${TAR_IMAGE} tar czf "/b/$F" -C /v . && echo "__FILE__$F"`,
  ];
  return runJob(
    server,
    tr(`Бэкап тома ${volume}`, `Back up volume ${volume}`),
    aroundStop(stop, body).join('\n'),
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
  const body = [
    `[ -f ${VOLUME_BACKUPS}/${file} ] || { echo "${tr('Архив не найден', 'Archive not found')}"; exit 1; }`,
    `echo "==> ${tr('Восстанавливаю', 'Restoring')} ${volume}"`,
    `docker run --rm -v ${shq(volume)}:/v -v ${VOLUME_BACKUPS}:/b:ro ${TAR_IMAGE} sh -c 'find /v -mindepth 1 -delete && tar xzf /b/${file} -C /v'`,
  ];
  return runJob(
    server,
    tr(`Восстановление тома ${volume}`, `Restore volume ${volume}`),
    aroundStop(stop, body).join('\n'),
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
