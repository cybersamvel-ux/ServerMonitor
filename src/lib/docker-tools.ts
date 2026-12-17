/**
 * Docker over SSH (root): install state and a proper install from Docker's
 * own repositories, Compose projects, image update checks against the
 * registry (HEAD of the manifest: no download, no pull quota), container
 * details, networks and published ports.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import type { Server } from './servers';

// ---------- install state ----------

export const STATE_COMMAND = String.raw`export LC_ALL=C
. /etc/os-release 2>/dev/null; echo "os=$ID $VERSION_ID like=$ID_LIKE"
if command -v docker >/dev/null 2>&1; then
  echo docker=1
  echo "service=$(systemctl is-active docker 2>/dev/null || rc-service docker status 2>/dev/null | grep -o started)"
  v=$(timeout 10 docker version --format '{{.Server.Version}}' 2>/dev/null) && echo "server=$v"
  echo "client=$(docker version --format '{{.Client.Version}}' 2>/dev/null)"
  timeout 10 docker compose version --short >/dev/null 2>&1 && echo "compose=$(docker compose version --short 2>/dev/null)"
  command -v docker-compose >/dev/null 2>&1 && echo "compose_v1=1"
  dpkg -l docker.io 2>/dev/null | grep -q '^ii' && echo distro=1
  command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active' && echo ufw=1
fi
echo __STATE_OK__`;

export type DockerState = {
  os: string;
  osLike: string;
  installed: boolean;
  running: boolean;
  serverVersion: string | null;
  compose: string | null;
  composeV1: boolean;
  distroPackage: boolean;
  ufw: boolean;
};

export function parseState(stdout: string): DockerState {
  if (!stdout.includes('__STATE_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not respond'));
  const get = (k: string) => stdout.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const os = stdout.match(/^os=(\S*) ?(\S*) like=(.*)$/m);
  return {
    os: os ? `${os[1]} ${os[2]}`.trim() : '',
    osLike: os?.[3]?.trim() ?? '',
    installed: get('docker') === '1',
    running: !!get('server'),
    serverVersion: get('server') || null,
    compose: get('compose') || null,
    composeV1: get('compose_v1') === '1',
    distroPackage: get('distro') === '1',
    ufw: get('ufw') === '1',
  };
}

/**
 * The install documented by Docker for each distro: their apt/dnf repository
 * with the signing key, docker-ce + containerd + buildx + compose plugin,
 * the service enabled. Conflicting distro packages (docker.io, podman-docker…)
 * are removed first, as the docs say. Containers and images are kept.
 */
export const INSTALL_SCRIPT = String.raw`set -e
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
. /etc/os-release
step() { echo "==> $*"; }
case "$ID $ID_LIKE" in
  *alpine*)
    step "${tr('Ставлю docker из репозитория Alpine', 'Installing docker from the Alpine repository')}"
    apk add --no-cache docker docker-cli-compose
    rc-update add docker default
    service docker start
    ;;
  *ubuntu*|*debian*|*raspbian*)
    if [ "$ID" = debian ] || [ "$ID" = raspbian ] || { [ "$ID" != ubuntu ] && echo "$ID_LIKE" | grep -qw debian && ! echo "$ID_LIKE" | grep -qw ubuntu; }; then
      DIST=debian; CODE=$VERSION_CODENAME
    else
      DIST=ubuntu; CODE=${'$'}{UBUNTU_CODENAME:-$VERSION_CODENAME}
    fi
    [ -n "$CODE" ] || { echo "${tr('Не удалось определить версию системы', 'Could not detect the OS version')}"; exit 1; }
    step "${tr('Убираю конфликтующие пакеты (если есть)', 'Removing conflicting packages (if any)')}"
    for p in docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc; do
      dpkg -s "$p" >/dev/null 2>&1 && apt-get remove -y -q "$p" || true
    done
    step "${tr('Обновляю списки пакетов', 'Updating package lists')}"
    apt-get update -q
    apt-get install -y -q ca-certificates curl
    step "${tr('Подключаю репозиторий Docker', 'Adding the Docker repository')} ($DIST $CODE)"
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$DIST/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$DIST $CODE stable" > /etc/apt/sources.list.d/docker.list
    apt-get update -q
    step "${tr('Ставлю Docker Engine, containerd, Buildx и Compose', 'Installing Docker Engine, containerd, Buildx and Compose')}"
    apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    ;;
  *fedora*|*rhel*|*centos*|*rocky*|*almalinux*|*ol*)
    case "$ID" in fedora) REPO=fedora;; rhel) REPO=rhel;; *) REPO=centos;; esac
    PM=dnf; command -v dnf >/dev/null 2>&1 || PM=yum
    step "${tr('Убираю конфликтующие пакеты (если есть)', 'Removing conflicting packages (if any)')}"
    $PM remove -y -q docker docker-client docker-client-latest docker-common docker-latest docker-latest-logrotate docker-logrotate docker-engine podman-docker runc >/dev/null 2>&1 || true
    step "${tr('Подключаю репозиторий Docker', 'Adding the Docker repository')} ($REPO)"
    URL="https://download.docker.com/linux/$REPO/docker-ce.repo"
    if [ "$PM" = dnf ]; then
      $PM -y -q install dnf-plugins-core >/dev/null 2>&1 || true
      dnf config-manager addrepo --overwrite --from-repofile="$URL" 2>/dev/null || dnf config-manager --add-repo "$URL"
    else
      yum install -y -q yum-utils && yum-config-manager --add-repo "$URL"
    fi
    step "${tr('Ставлю Docker Engine, containerd, Buildx и Compose', 'Installing Docker Engine, containerd, Buildx and Compose')}"
    $PM install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    ;;
  *)
    echo "${tr('Система ', '')}$ID ${tr('не поддерживается установщиком. Поставьте Docker по инструкции docs.docker.com/engine/install', 'is not supported by the installer. Install Docker using the guide at docs.docker.com/engine/install')}"
    exit 2
    ;;
esac
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  step "${tr('Включаю и запускаю службу', 'Enabling and starting the service')}"
  systemctl enable --now docker containerd >/dev/null 2>&1 || systemctl enable --now docker
fi
step "${tr('Проверка', 'Checking')}"
docker version --format 'Docker {{.Server.Version}}'
docker compose version
echo "${tr('Готово', 'Done')}"`;

export function installDocker(server: Server, onProgress?: (p: JobProgress) => void) {
  return runJob(server, tr('Установка Docker', 'Install Docker'), INSTALL_SCRIPT, onProgress, {
    maxMinutes: 20,
  });
}

export const COMPOSE_PLUGIN_SCRIPT = String.raw`set -e
export DEBIAN_FRONTEND=noninteractive
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -q
  apt-get install -y -q docker-compose-plugin 2>/dev/null || apt-get install -y -q docker-compose-v2
elif command -v dnf >/dev/null 2>&1; then dnf install -y -q docker-compose-plugin
elif command -v yum >/dev/null 2>&1; then yum install -y -q docker-compose-plugin
elif command -v apk >/dev/null 2>&1; then apk add --no-cache docker-cli-compose
fi
docker compose version`;

export function installComposePlugin(server: Server, onProgress?: (p: JobProgress) => void) {
  return runJob(
    server,
    tr('Установка Docker Compose', 'Install Docker Compose'),
    COMPOSE_PLUGIN_SCRIPT,
    onProgress,
    {
      maxMinutes: 10,
    },
  );
}

export function startDocker(server: Server) {
  return logged(server, tr('Запуск Docker', 'Start Docker'), async () => {
    const r = await runShell(
      server,
      '(systemctl enable --now docker 2>&1 || service docker start 2>&1); sleep 2; docker info >/dev/null 2>&1 && echo __OK__',
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        r.stdout.replace('__OK__', '').trim().split('\n').slice(-4).join('\n') ||
          tr('Docker не запустился', 'Docker did not start'),
      );
  });
}

// ---------- compose ----------

export type ComposeService = { name: string; container: string; state: string; image: string };
export type ComposeProject = {
  name: string;
  status: string;
  running: number;
  total: number;
  files: string[];
  services: ComposeService[];
};

export const COMPOSE_COMMAND = String.raw`export LC_ALL=C
docker compose ls -a --format json 2>/dev/null || echo '[]'
echo __LS__
docker ps -a --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}}	{{.Label "com.docker.compose.service"}}	{{.Names}}	{{.State}}	{{.Image}}	{{.Label "com.docker.compose.project.config_files"}}' 2>/dev/null
echo __COMPOSE_OK__`;

export function parseCompose(stdout: string): ComposeProject[] {
  if (!stdout.includes('__COMPOSE_OK__'))
    throw new Error(
      tr('Сервер не вернул проекты Compose', 'The server returned no Compose projects'),
    );
  const [lsPart, psPart = ''] = stdout.split('__LS__');
  const map = new Map<string, ComposeProject>();
  try {
    const ls = JSON.parse(lsPart.trim() || '[]') as {
      Name: string;
      Status: string;
      ConfigFiles?: string;
    }[];
    for (const p of ls)
      map.set(p.Name, {
        name: p.Name,
        status: p.Status,
        running: 0,
        total: 0,
        files: (p.ConfigFiles ?? '').split(',').filter(Boolean),
        services: [],
      });
  } catch {
    // old compose without --format json: projects come from container labels
  }
  for (const line of psPart.split('\n')) {
    const [project, service, container, state, image, files] = line.split('\t');
    if (!project || !container) continue;
    let p = map.get(project);
    if (!p) {
      p = { name: project, status: '', running: 0, total: 0, files: [], services: [] };
      map.set(project, p);
    }
    if (!p.files.length && files) p.files = files.split(',').filter(Boolean);
    p.services.push({ name: service, container, state, image });
    p.total++;
    if (state === 'running') p.running++;
  }
  return [...map.values()]
    .map((p) => ({ ...p, services: p.services.sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export type ComposeAction = 'up' | 'down' | 'restart' | 'pull' | 'update' | 'stop';

const ACTION_TITLE: Record<ComposeAction, string> = {
  up: tr('запуск', 'start'),
  down: tr('остановка и удаление контейнеров', 'stop and remove containers'),
  stop: tr('остановка', 'stop'),
  restart: tr('перезапуск', 'restart'),
  pull: tr('скачивание образов', 'pull images'),
  update: tr('обновление', 'update'),
};

function composeBase(p: ComposeProject) {
  if (!/^[\w.-]+$/.test(p.name))
    throw new Error(tr('Некорректное имя проекта', 'Invalid project name'));
  const files = p.files.filter((f) => f.startsWith('/'));
  const dir = files[0]?.replace(/\/[^/]+$/, '') || '/';
  return `cd ${shq(dir)} && docker compose -p ${shq(p.name)}${files.map((f) => ` -f ${shq(f)}`).join('')}`;
}

export function composeAction(
  server: Server,
  p: ComposeProject,
  action: ComposeAction,
  onProgress?: (j: JobProgress) => void,
  service?: string,
) {
  if (service && !/^[\w.-]+$/.test(service))
    throw new Error(tr('Некорректный сервис', 'Invalid service'));
  const base = composeBase(p);
  const svc = service ? ` ${shq(service)}` : '';
  const cmd: Record<ComposeAction, string> = {
    up: `${base} up -d --remove-orphans${svc}`,
    down: `${base} down`,
    stop: `${base} stop${svc}`,
    restart: `${base} restart${svc}`,
    pull: `${base} pull${svc}`,
    update: `${base} pull${svc} && ${base} up -d --remove-orphans${svc} && docker image prune -f`,
  };
  if (!p.files.length && action !== 'stop' && action !== 'restart')
    throw new Error(
      tr(
        'Не нашёл docker-compose.yml проекта — его создали не через docker compose?',
        'Could not find the project’s docker-compose.yml. Was it created without docker compose?',
      ),
    );
  return runJob(
    server,
    `Compose ${p.name}${service ? `/${service}` : ''}: ${ACTION_TITLE[action]}`,
    `set -e\nexport COMPOSE_PROGRESS=plain COMPOSE_ANSI=never\n${cmd[action]} 2>&1`,
    onProgress,
    { maxMinutes: 30 },
  );
}

// ---------- image updates ----------

/**
 * For every image used by a container: the registry's current digest for the
 * tag (HEAD of the manifest, anonymous token when the registry asks for one)
 * compared to the local RepoDigests. HEAD requests don't count against
 * Docker Hub's pull limit.
 */
export const UPDATES_COMMAND = String.raw`export LC_ALL=C
command -v curl >/dev/null 2>&1 || { echo __NO_CURL__; exit 0; }
ACCEPT='application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json'
remote_digest() {
  ref=$1
  case "$ref" in *@sha256:*) echo pinned; return;; esac
  name=$ref; tag=latest
  last=${'$'}{ref##*/}
  case "$last" in *:*) tag=${'$'}{last##*:}; name=${'$'}{ref%:*};; esac
  first=${'$'}{name%%/*}
  case "$first" in
    *.*|*:*|localhost) reg=$first; repo=${'$'}{name#*/};;
    *) reg=registry-1.docker.io; repo=$name; case "$repo" in */*) ;; *) repo=library/$repo;; esac;;
  esac
  [ "$reg" = docker.io ] && reg=registry-1.docker.io
  url="https://$reg/v2/$repo/manifests/$tag"
  h=$(curl -sSI -m 15 -H "Accept: $ACCEPT" "$url" 2>/dev/null | tr -d '\r')
  if echo "$h" | grep -qiE '^HTTP/[0-9.]+ 401'; then
    ch=$(echo "$h" | grep -i '^www-authenticate:' | head -n 1)
    realm=$(echo "$ch" | sed -n 's/.*realm="\([^"]*\)".*/\1/p')
    service=$(echo "$ch" | sed -n 's/.*service="\([^"]*\)".*/\1/p')
    scope=$(echo "$ch" | sed -n 's/.*scope="\([^"]*\)".*/\1/p')
    [ -n "$scope" ] || scope="repository:$repo:pull"
    [ -n "$realm" ] || { echo auth; return; }
    tok=$(curl -sS -m 15 -G "$realm" --data-urlencode "service=$service" --data-urlencode "scope=$scope" 2>/dev/null | sed -n 's/.*"\(access_\)\{0,1\}token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\2/p' | head -n 1)
    [ -n "$tok" ] || { echo auth; return; }
    h=$(curl -sSI -m 15 -H "Accept: $ACCEPT" -H "Authorization: Bearer $tok" "$url" 2>/dev/null | tr -d '\r')
  fi
  d=$(echo "$h" | grep -i '^docker-content-digest:' | head -n 1 | awk '{print $2}')
  if [ -n "$d" ]; then echo "$d"; elif echo "$h" | grep -qiE '^HTTP/[0-9.]+ (401|403)'; then echo auth; elif echo "$h" | grep -qiE '^HTTP/[0-9.]+ 404'; then echo missing; else echo error; fi
}
docker ps -a --format '{{.Image}}' 2>/dev/null | sort -u | head -n 60 | while read -r img; do
  case "$img" in sha256:*|"") continue;; esac
  local=$(docker image inspect --format '{{join .RepoDigests " "}}' "$img" 2>/dev/null)
  echo "== $img"
  echo "local=$local"
  if [ -z "$local" ]; then echo "remote=local"; else echo "remote=$(remote_digest "$img")"; fi
  echo "users=$(docker ps -a --filter "ancestor=$img" --format '{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}' 2>/dev/null | tr '\n' ' ')"
done
echo __UPD_OK__`;

export type ImageStatus = 'update' | 'current' | 'local' | 'auth' | 'pinned' | 'unknown';
export type ImageInfo = {
  image: string;
  status: ImageStatus;
  containers: { name: string; project?: string; service?: string }[];
};

export function parseUpdates(stdout: string): ImageInfo[] | 'no-curl' {
  if (stdout.includes('__NO_CURL__')) return 'no-curl';
  if (!stdout.includes('__UPD_OK__'))
    throw new Error(tr('Сервер не вернул образы', 'The server returned no images'));
  const out: ImageInfo[] = [];
  let cur: (ImageInfo & { local: string[] }) | null = null;
  for (const line of stdout.split('\n')) {
    const h = line.match(/^== (.+)$/);
    if (h) {
      cur = { image: h[1].trim(), status: 'unknown', containers: [], local: [] };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('local=')) cur.local = line.slice(6).split(/\s+/).filter(Boolean);
    else if (line.startsWith('remote=')) {
      const r = line.slice(7).trim();
      if (r === 'local') cur.status = 'local';
      else if (r === 'pinned') cur.status = 'pinned';
      else if (r === 'auth') cur.status = 'auth';
      else if (r.startsWith('sha256:'))
        cur.status = cur.local.some((d) => d.endsWith(`@${r}`)) ? 'current' : 'update';
      else cur.status = 'unknown';
    } else if (line.startsWith('users=')) {
      cur.containers = line
        .slice(6)
        .split(/\s+/)
        .filter(Boolean)
        .map((u) => {
          const [name, project, service] = u.split('|');
          return { name, project: project || undefined, service: service || undefined };
        })
        .filter((c) => c.name);
    }
  }
  return out.map(({ image, status, containers }) => ({ image, status, containers }));
}

/** Standalone container (not Compose): pull only; recreating needs its original run options. */
export function pullImage(server: Server, image: string, onProgress?: (j: JobProgress) => void) {
  if (!/^[\w./:@-]+$/.test(image)) throw new Error(tr('Некорректный образ', 'Invalid image'));
  return runJob(
    server,
    tr(`Скачан образ ${image}`, `Pulled image ${image}`),
    `set -e\ndocker pull ${shq(image)} 2>&1`,
    onProgress,
    {
      maxMinutes: 30,
    },
  );
}

// ---------- container details ----------

export type ContainerDetails = {
  id: string;
  name: string;
  image: string;
  created: string;
  started: string;
  restart: string;
  env: { key: string; value: string; secret: boolean }[];
  mounts: { type: string; source: string; target: string; rw: boolean; name?: string }[];
  ports: { container: string; host: string }[];
  networks: { name: string; ip: string }[];
  project?: string;
  service?: string;
  cmd: string;
  health?: string;
};

const SECRET_KEY =
  /pass|secret|token|key|pwd|credential|auth|private|salt|dsn|database_url|_url$|cert|cookie|session|api/i;

type Inspect = {
  Id: string;
  Name: string;
  Created: string;
  Config: {
    Image: string;
    Env?: string[];
    Cmd?: string[];
    Entrypoint?: string[];
    Labels?: Record<string, string>;
  };
  State: { StartedAt: string; Health?: { Status: string } };
  HostConfig: { RestartPolicy?: { Name: string; MaximumRetryCount?: number } };
  Mounts?: { Type: string; Source: string; Destination: string; RW: boolean; Name?: string }[];
  NetworkSettings: {
    Ports?: Record<string, { HostIp: string; HostPort: string }[] | null>;
    Networks?: Record<string, { IPAddress: string }>;
  };
};

export function inspectCommand(cid: string) {
  if (!/^[\w.-]+$/.test(cid)) throw new Error(tr('Некорректный контейнер', 'Invalid container'));
  return `docker inspect ${shq(cid)} 2>&1`;
}

export function parseInspect(stdout: string): ContainerDetails {
  let arr: Inspect[];
  try {
    arr = JSON.parse(stdout) as Inspect[];
  } catch {
    throw new Error(
      stdout.trim().split('\n').slice(-2).join('\n') ||
        tr('Не удалось прочитать контейнер', 'Could not read the container'),
    );
  }
  const c = arr[0];
  if (!c) throw new Error(tr('Контейнер не найден', 'Container not found'));
  const labels = c.Config.Labels ?? {};
  return {
    id: c.Id.slice(0, 12),
    name: c.Name.replace(/^\//, ''),
    image: c.Config.Image,
    created: c.Created,
    started: c.State.StartedAt,
    restart: c.HostConfig.RestartPolicy?.Name || 'no',
    health: c.State.Health?.Status,
    env: (c.Config.Env ?? []).map((e) => {
      const i = e.indexOf('=');
      const key = i < 0 ? e : e.slice(0, i);
      const value = i < 0 ? '' : e.slice(i + 1);
      return { key, value, secret: SECRET_KEY.test(key) && value.length > 0 };
    }),
    mounts: (c.Mounts ?? []).map((m) => ({
      type: m.Type,
      source: m.Source,
      target: m.Destination,
      rw: m.RW,
      name: m.Name,
    })),
    ports: Object.entries(c.NetworkSettings.Ports ?? {}).flatMap(([cp, binds]) =>
      binds?.length
        ? binds.map((b) => ({ container: cp, host: `${b.HostIp || '0.0.0.0'}:${b.HostPort}` }))
        : [{ container: cp, host: '' }],
    ),
    networks: Object.entries(c.NetworkSettings.Networks ?? {}).map(([name, n]) => ({
      name,
      ip: n.IPAddress,
    })),
    project: labels['com.docker.compose.project'],
    service: labels['com.docker.compose.service'],
    cmd: [...(c.Config.Entrypoint ?? []), ...(c.Config.Cmd ?? [])].join(' '),
  };
}

/** One command inside a running container (sh -c), up to 60 s. */
export function execInContainer(server: Server, cid: string, command: string) {
  if (!/^[\w.-]+$/.test(cid)) throw new Error(tr('Некорректный контейнер', 'Invalid container'));
  return logged(
    server,
    tr(`Команда в контейнере ${cid}`, `Command in container ${cid}`),
    async () => {
      const r = await runShell(
        server,
        `timeout 60 docker exec ${shq(cid)} sh -c ${shq(command)} 2>&1; echo "__RC__$?"`,
        { root: true },
      );
      const rc = Number(r.stdout.match(/__RC__(\d+)\s*$/)?.[1] ?? 1);
      const out = r.stdout.replace(/__RC__\d+\s*$/, '');
      return { rc, out: out.length > 200_000 ? `…${out.slice(-200_000)}` : out };
    },
    command,
  );
}

// ---------- networks and published ports ----------

export const NETWORKS_COMMAND = String.raw`export LC_ALL=C
for n in $(docker network ls -q 2>/dev/null); do
  docker network inspect --format '== {{.Name}}	{{.Driver}}	{{range .IPAM.Config}}{{.Subnet}} {{end}}	{{range $k, $v := .Containers}}{{$v.Name}} {{end}}' "$n" 2>/dev/null
done
echo __NETS__
docker ps --format '{{.Names}}	{{.Ports}}' 2>/dev/null
echo __NET_OK__`;

export type DockerNetwork = {
  name: string;
  driver: string;
  subnets: string[];
  containers: string[];
};
export type Published = {
  container: string;
  host: string;
  port: string;
  target: string;
  proto: string;
  public: boolean;
};

export function parseNetworks(stdout: string): {
  networks: DockerNetwork[];
  published: Published[];
} {
  if (!stdout.includes('__NET_OK__'))
    throw new Error(tr('Сервер не вернул сети Docker', 'The server returned no Docker networks'));
  const [netPart, psPart = ''] = stdout.split('__NETS__');
  const networks: DockerNetwork[] = [];
  for (const line of netPart.split('\n')) {
    const m = line.match(/^== ([^\t]+)\t([^\t]*)\t([^\t]*)\t?(.*)$/);
    if (!m) continue;
    networks.push({
      name: m[1],
      driver: m[2],
      subnets: m[3].split(/\s+/).filter(Boolean),
      containers: m[4].split(/\s+/).filter(Boolean).sort(),
    });
  }
  const published: Published[] = [];
  const seen = new Set<string>();
  for (const line of psPart.split('\n')) {
    const [container, ports] = line.split('\t');
    if (!container || !ports) continue;
    for (const part of ports.split(',')) {
      const m = part.trim().match(/^(.*):(\d+(?:-\d+)?)->(\d+(?:-\d+)?)\/(\w+)$/);
      if (!m) continue;
      const host = m[1].replace(/^\[|\]$/g, '');
      const key = `${container}|${m[2]}|${m[4]}`;
      // 0.0.0.0 and [::] are listed separately; show the port once.
      if (seen.has(key)) continue;
      seen.add(key);
      published.push({
        container,
        host,
        port: m[2],
        target: m[3],
        proto: m[4],
        public: !host.startsWith('127.') && host !== '::1',
      });
    }
  }
  networks.sort(
    (a, b) => b.containers.length - a.containers.length || a.name.localeCompare(b.name),
  );
  published.sort((a, b) => Number(b.public) - Number(a.public) || Number(a.port) - Number(b.port));
  return { networks, published };
}
