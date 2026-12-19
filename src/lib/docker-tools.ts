/**
 * Docker over SSH (root): install state and a proper install from Docker's
 * own repositories, Compose projects, image update checks against the
 * registry (HEAD of the manifest: no download, no pull quota), container
 * details, networks and published ports.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { installScript, isWindowsPath, psq, svc } from './os-packages';
import { ensurePlatform, isWindows, psCommand, type ServerPlatform } from './platform';
import type { Server } from './servers';

/** Go templates for docker --format on Windows: PowerShell 5.1 mangles `"` in native arguments, so raw `strings`. */
const winTpl = (s: string) => s.replace(/"/g, '`');

/** PowerShell prelude: UTF-8 output, no progress bars. */
const PS_HEAD =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'";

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
  docker --version 2>/dev/null | grep -qi podman && echo podman=1
  dpkg -l docker.io 2>/dev/null | grep -q '^ii' && echo distro=1
  command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active' && echo ufw=1
fi
echo __STATE_OK__`;

/** Docker Desktop / Docker Engine (Mirantis) on Windows: the CLI is the same. */
const WIN_STATE_COMMAND = [
  PS_HEAD,
  "'os=windows ' + [Environment]::OSVersion.Version + ' like='",
  'if (Get-Command docker -ErrorAction SilentlyContinue) {',
  "  'docker=1'",
  "  if (Get-Service docker,com.docker.service -ErrorAction SilentlyContinue | Where-Object Status -eq Running) { 'service=active' }",
  "  $v = docker version --format '{{.Server.Version}}' 2>$null; if ($LASTEXITCODE -eq 0 -and $v) { 'server=' + $v }",
  "  'client=' + (docker version --format '{{.Client.Version}}' 2>$null)",
  "  $c = docker compose version --short 2>$null; if ($LASTEXITCODE -eq 0 -and $c) { 'compose=' + $c }",
  "  if (Get-Command docker-compose -ErrorAction SilentlyContinue) { 'compose_v1=1' }",
  '}',
  "'__STATE_OK__'",
].join('\n');

/** Install state: sh on Unix, PowerShell on Windows. */
export function stateCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_STATE_COMMAND) : STATE_COMMAND;
}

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
  /** `docker` is Podman (podman-docker): no Docker service, compose only on Podman 4.7+. */
  podman: boolean;
};

export function parseState(raw: string): DockerState {
  const stdout = raw.replace(/\r/g, '');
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
    podman: get('podman') === '1',
  };
}

/**
 * The install for each distro: Docker's own apt/dnf repository with the
 * signing key on Debian/Ubuntu/Raspberry Pi OS and Fedora/RHEL clones
 * (docker-ce + containerd + buildx + compose plugin, conflicting distro
 * packages removed first as the docs say); the distro's packages on Alpine,
 * Arch and openSUSE, where Docker has no repository. The service is enabled
 * with the server's init. Containers and images are kept.
 */
function installDockerScript(p?: ServerPlatform) {
  return String.raw`set -e
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
. /etc/os-release
step() { echo "==> $*"; }
case "$ID $ID_LIKE" in
  *alpine*)
    step "${tr('Ставлю docker из репозитория Alpine', 'Installing docker from the Alpine repository')}"
    apk add --no-cache docker docker-cli-compose || { apk update && apk add --no-cache docker docker-cli-compose; }
    ;;
  *arch*|*manjaro*)
    step "${tr('Ставлю docker из репозитория Arch', 'Installing docker from the Arch repository')}"
    pacman -S --noconfirm --needed docker docker-compose docker-buildx </dev/null || pacman -Sy --noconfirm --needed docker docker-compose docker-buildx </dev/null
    ;;
  *suse*|*sles*)
    step "${tr('Ставлю docker из репозитория openSUSE', 'Installing docker from the openSUSE repository')}"
    zypper --non-interactive install docker docker-compose </dev/null
    zypper --non-interactive install docker-buildx </dev/null >/dev/null 2>&1 || true
    ;;
  *amzn*)
    step "${tr('Ставлю docker из репозитория Amazon Linux', 'Installing docker from the Amazon Linux repository')}"
    PM=dnf; command -v dnf >/dev/null 2>&1 || PM=yum
    $PM install -y -q docker </dev/null
    ;;
  *ubuntu*|*debian*|*raspbian*)
    if [ "$ID" = raspbian ]; then
      DIST=raspbian; CODE=$VERSION_CODENAME
    elif [ "$ID" = debian ] || { [ "$ID" != ubuntu ] && echo "$ID_LIKE" | grep -qw debian && ! echo "$ID_LIKE" | grep -qw ubuntu; }; then
      DIST=debian; CODE=$VERSION_CODENAME
    else
      DIST=ubuntu; CODE=${'$'}{UBUNTU_CODENAME:-$VERSION_CODENAME}
    fi
    [ -n "$CODE" ] || { echo "${tr('Не удалось определить версию системы', 'Could not detect the OS version')}"; exit 1; }
    step "${tr('Убираю конфликтующие пакеты (если есть)', 'Removing conflicting packages (if any)')}"
    for p in docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc; do
      dpkg -s "$p" >/dev/null 2>&1 && apt-get remove -y -q "$p" </dev/null || true
    done
    step "${tr('Обновляю списки пакетов', 'Updating package lists')}"
    apt-get update -q </dev/null
    apt-get install -y -q ca-certificates curl </dev/null
    step "${tr('Подключаю репозиторий Docker', 'Adding the Docker repository')} ($DIST $CODE)"
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$DIST/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$DIST $CODE stable" > /etc/apt/sources.list.d/docker.list
    apt-get update -q </dev/null
    step "${tr('Ставлю Docker Engine, containerd, Buildx и Compose', 'Installing Docker Engine, containerd, Buildx and Compose')}"
    apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin </dev/null
    ;;
  *fedora*|*rhel*|*centos*|*rocky*|*almalinux*|*ol*)
    case "$ID" in fedora) REPO=fedora;; rhel) REPO=rhel;; *) REPO=centos;; esac
    PM=dnf; command -v dnf >/dev/null 2>&1 || PM=yum
    step "${tr('Убираю конфликтующие пакеты (если есть)', 'Removing conflicting packages (if any)')}"
    $PM remove -y -q docker docker-client docker-client-latest docker-common docker-latest docker-latest-logrotate docker-logrotate docker-engine podman-docker runc </dev/null >/dev/null 2>&1 || true
    step "${tr('Подключаю репозиторий Docker', 'Adding the Docker repository')} ($REPO)"
    URL="https://download.docker.com/linux/$REPO/docker-ce.repo"
    if [ "$PM" = dnf ]; then
      $PM -y -q install dnf-plugins-core </dev/null >/dev/null 2>&1 || true
      dnf config-manager addrepo --overwrite --from-repofile="$URL" 2>/dev/null || dnf config-manager --add-repo "$URL"
    else
      yum install -y -q yum-utils </dev/null && yum-config-manager --add-repo "$URL"
    fi
    step "${tr('Ставлю Docker Engine, containerd, Buildx и Compose', 'Installing Docker Engine, containerd, Buildx and Compose')}"
    $PM install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin </dev/null
    ;;
  *)
    echo "${tr('Система ', '')}$ID ${tr('не поддерживается установщиком. Поставьте Docker по инструкции docs.docker.com/engine/install', 'is not supported by the installer. Install Docker using the guide at docs.docker.com/engine/install')}"
    exit 2
    ;;
esac
step "${tr('Включаю и запускаю службу', 'Enabling and starting the service')}"
${svc(p, 'enable-now', 'docker')}
i=0; while [ $i -lt 20 ] && ! docker info >/dev/null 2>&1; do sleep 1; i=$((i+1)); done
step "${tr('Проверка', 'Checking')}"
docker version --format 'Docker {{.Server.Version}}'
docker compose version || echo "${tr('Плагин docker compose не найден', 'The docker compose plugin was not found')}"
echo "${tr('Готово', 'Done')}"`;
}

/** Linux only: Docker on Windows and FreeBSD is installed by hand. */
export async function installDocker(server: Server, onProgress?: (p: JobProgress) => void) {
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p))
    throw new Error(
      tr(
        'На Windows поставьте Docker Desktop или Docker Engine вручную',
        'On Windows, install Docker Desktop or Docker Engine by hand',
      ),
    );
  return runJob(
    server,
    tr('Установка Docker', 'Install Docker'),
    installDockerScript(p),
    onProgress,
    {
      maxMinutes: 20,
    },
  );
}

/**
 * Removes Docker Engine packages (any distro). With withData also deletes
 * /var/lib/docker and /var/lib/containerd: every container, image and volume.
 */
export async function uninstallDocker(
  server: Server,
  withData: boolean,
  onProgress?: (p: JobProgress) => void,
) {
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p))
    throw new Error(
      tr('На Windows Docker удаляется через «Приложения»', 'On Windows, remove Docker in Apps'),
    );
  const pkgs =
    'docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras docker.io docker-compose-v2 docker docker-cli docker-cli-compose docker-compose docker-buildx moby-engine';
  const script = String.raw`export DEBIAN_FRONTEND=noninteractive
echo "==> ${tr('Остановка контейнеров и службы', 'Stopping containers and the service')}"
command -v docker >/dev/null 2>&1 && docker ps -q 2>/dev/null | xargs -r docker stop >/dev/null 2>&1
for u in docker.socket docker containerd; do systemctl disable --now $u >/dev/null 2>&1 || rc-service $u stop >/dev/null 2>&1 || service $u stop >/dev/null 2>&1; done
echo "==> ${tr('Удаление пакетов', 'Removing packages')}"
if command -v dpkg >/dev/null 2>&1; then
  L=""; for x in ${pkgs}; do dpkg -s $x >/dev/null 2>&1 && L="$L $x"; done
  # Purging docker.io or containerd deletes /var/lib/docker too: only when asked for.
  [ -n "$L" ] && apt-get ${withData ? 'purge' : 'remove'} -y -q $L </dev/null 2>&1 | tail -n 3
  rm -f /etc/apt/sources.list.d/docker.list /etc/apt/keyrings/docker.asc
elif command -v rpm >/dev/null 2>&1; then
  L=""; for x in ${pkgs}; do rpm -q $x >/dev/null 2>&1 && L="$L $x"; done
  if [ -n "$L" ]; then
    if command -v dnf >/dev/null 2>&1; then dnf remove -y -q $L; elif command -v zypper >/dev/null 2>&1; then zypper -n rm $L; else yum remove -y -q $L; fi </dev/null 2>&1 | tail -n 3
  fi
  rm -f /etc/yum.repos.d/docker-ce.repo
elif command -v apk >/dev/null 2>&1; then
  L=""; for x in ${pkgs}; do apk info -e $x >/dev/null 2>&1 && L="$L $x"; done
  [ -n "$L" ] && apk del -q $L
elif command -v pacman >/dev/null 2>&1; then
  L=""; for x in ${pkgs}; do pacman -Q $x >/dev/null 2>&1 && L="$L $x"; done
  [ -n "$L" ] && pacman -Rns --noconfirm $L >/dev/null
elif command -v pkg >/dev/null 2>&1; then
  pkg delete -y docker >/dev/null 2>&1
fi
${
  withData
    ? `echo "==> ${tr('Удаление данных: контейнеры, образы, тома', 'Removing data: containers, images, volumes')}"
rm -rf /var/lib/docker /var/lib/containerd /etc/docker`
    : ''
}
if command -v dockerd >/dev/null 2>&1; then echo "${tr('Docker остался', 'Docker is still there:')} $(command -v dockerd) — ${tr('он ставился не пакетом', 'it was not installed as a package')}"; exit 1; fi
echo "==> ${tr('Готово', 'Done')}"`;
  const job = await runJob(server, tr('Удаление Docker', 'Remove Docker'), script, onProgress, {
    maxMinutes: 20,
  });
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Удалить не получилось', 'Removal failed'),
    );
  return job;
}

/** The compose plugin by its name in each distro. */
const COMPOSE_PKG = {
  apt: ['docker-compose-plugin', 'docker-compose-v2'],
  dnf: 'docker-compose-plugin',
  yum: 'docker-compose-plugin',
  apk: 'docker-cli-compose',
  pacman: 'docker-compose',
  zypper: 'docker-compose',
  pkg: null,
};

export async function installComposePlugin(server: Server, onProgress?: (p: JobProgress) => void) {
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p))
    throw new Error(
      tr(
        'На Windows Compose входит в Docker Desktop — обновите Docker',
        'On Windows, Compose comes with Docker Desktop — update Docker',
      ),
    );
  const script = `set -e\nexport DEBIAN_FRONTEND=noninteractive\n${installScript(p, COMPOSE_PKG, { what: 'docker compose' })}\ndocker compose version`;
  return runJob(
    server,
    tr('Установка Docker Compose', 'Install Docker Compose'),
    script,
    onProgress,
    {
      maxMinutes: 10,
    },
  );
}

export function startDocker(server: Server) {
  return logged(server, tr('Запуск Docker', 'Start Docker'), async () => {
    const p = (await ensurePlatform(server)) ?? undefined;
    const cmd = isWindows(p)
      ? psCommand(
          `${PS_HEAD}; $s = Get-Service docker,com.docker.service -ErrorAction SilentlyContinue | Select-Object -First 1; if (-not $s) { 'No docker service'; exit 1 }; Start-Service -InputObject $s -ErrorAction SilentlyContinue 2>&1 | Out-String; for ($i = 0; $i -lt 20; $i++) { docker info *> $null; if ($LASTEXITCODE -eq 0) { '__OK__'; break }; Start-Sleep 1 }`,
        )
      : `(${svc(p, 'enable-now', 'docker')}) 2>&1; i=0; while [ $i -lt 15 ] && ! docker info >/dev/null 2>&1; do sleep 1; i=$((i+1)); done; docker info >/dev/null 2>&1 && echo __OK__`;
    const r = await runShell(server, cmd, { root: true });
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
  /** Where relative paths start, when it isn't the first file's folder. */
  dir?: string;
  /** Given with --env-file: without them the variables would come out empty. */
  envFiles?: string[];
  /** Containers of two folders under one project name: their files must not be mixed. */
  mixed?: string[];
  services: ComposeService[];
};

export const COMPOSE_COMMAND = String.raw`export LC_ALL=C
docker compose ls -a --format json 2>/dev/null || echo '[]'
echo __LS__
docker ps -a --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}}	{{.Label "com.docker.compose.service"}}	{{.Names}}	{{.State}}	{{.Image}}	{{.Label "com.docker.compose.project.config_files"}}	{{.Label "com.docker.compose.project.working_dir"}}	{{.Label "com.docker.compose.project.environment_file"}}' 2>/dev/null
echo __COMPOSE_OK__`;

const COMPOSE_PS_FORMAT =
  '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Names}}\t{{.State}}\t{{.Image}}\t{{.Label "com.docker.compose.project.config_files"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "com.docker.compose.project.environment_file"}}';

const WIN_COMPOSE_COMMAND = [
  PS_HEAD,
  "$ls = docker compose ls -a --format json 2>$null; if ($LASTEXITCODE -ne 0 -or -not $ls) { $ls = '[]' }; $ls",
  "'__LS__'",
  `docker ps -a --filter label=com.docker.compose.project --format '${winTpl(COMPOSE_PS_FORMAT)}' 2>$null`,
  "'__COMPOSE_OK__'",
].join('\n');

/** Compose projects: sh on Unix, PowerShell on Windows. */
export function composeCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_COMPOSE_COMMAND) : COMPOSE_COMMAND;
}

export function parseCompose(raw: string): ComposeProject[] {
  const stdout = raw.replace(/\r/g, '');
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
    const [project, service, container, state, image, files, dir, env] = line.split('\t');
    if (!project || !container) continue;
    let p = map.get(project);
    if (!p) {
      p = { name: project, status: '', running: 0, total: 0, files: [], services: [] };
      map.set(project, p);
    }
    if (!p.files.length && files) p.files = files.split(',').filter(Boolean);
    const d = dir?.trim();
    if (d && p.dir && p.dir !== d) p.mixed = [...new Set([...(p.mixed ?? [p.dir]), d])];
    else if (d) p.dir = d;
    const envs = (env ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (envs.length) p.envFiles = envs;
    p.services.push({ name: service, container, state, image });
    p.total++;
    if (state === 'running') p.running++;
  }
  return [...map.values()]
    .map((p) => ({ ...p, services: p.services.sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export type ComposeAction = 'up' | 'down' | 'restart' | 'pull' | 'update' | 'stop' | 'purge';

const ACTION_TITLE: Record<ComposeAction, string> = {
  up: tr('запуск', 'start'),
  down: tr('остановка и удаление контейнеров', 'stop and remove containers'),
  stop: tr('остановка', 'stop'),
  restart: tr('перезапуск', 'restart'),
  pull: tr('скачивание образов', 'pull images'),
  update: tr('обновление', 'update'),
  purge: tr('полное удаление', 'full removal'),
};

/** The shell line for one compose command, run the way the project was started. */
export function composeScript(p: ComposeProject, args: string[], needsFiles = true) {
  if (!/^[\w.-]+$/.test(p.name))
    throw new Error(tr('Некорректное имя проекта', 'Invalid project name'));
  const dc = `docker compose -p ${shq(p.name)}`;
  // Stop and restart go by the containers' labels: the files may be gone by now.
  if (!needsFiles) return ['cd /', ...args.map((a) => `${dc} ${a} 2>&1`)].join('\n');
  if (p.mixed)
    throw new Error(
      tr(
        `Под именем ${p.name} запущены проекты из разных папок: ${p.mixed.join(', ')}. Compose считает их одним и может заменить чужие контейнеры. Задайте им разные имена (name: в файле).`,
        `Projects from different folders run under the name ${p.name}: ${p.mixed.join(', ')}. Compose takes them for one and may replace the wrong containers. Give them different names (name: in the file).`,
      ),
    );
  const files = p.files.filter((f) => f.startsWith('/'));
  const own = files[0]?.replace(/\/[^/]+$/, '') || '/';
  const dir = p.dir?.startsWith('/') ? p.dir : own;
  const env = (p.envFiles ?? []).filter((f) => f.startsWith('/'));
  return [
    `for f in ${[...files, ...env].map(shq).join(' ')}; do [ -f "$f" ] || { echo "${tr('Нет файла', 'No such file')}: $f. ${tr('Проект запущен не отсюда или файл удалён.', 'The project was started elsewhere or the file was deleted.')}"; exit 1; }; done`,
    `cd ${shq(dir)} 2>/dev/null || cd ${shq(own)}`,
    ...args.map(
      (a) =>
        `${dc} --project-directory ${shq(dir)}${env.map((f) => ` --env-file ${shq(f)}`).join('')}${files.map((f) => ` -f ${shq(f)}`).join('')} ${a} 2>&1`,
    ),
  ].join('\n');
}

/**
 * The folder that goes with the project on a full removal: only one the app made itself,
 * /opt/stacks/<name>. Anywhere else there may be a repository, other projects or data.
 */
export function composeProjectDir(p: ComposeProject) {
  const f = p.files.find((x) => x.startsWith('/'));
  const dir = f?.replace(/\/[^/]+$/, '') ?? '';
  return /^\/opt\/stacks\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(dir) ? dir : null;
}

/** Volumes the project's containers use, and folders mounted from outside (those always stay). */
export async function composeData(server: Server, p: ComposeProject) {
  if (!/^[\w.-]+$/.test(p.name))
    throw new Error(tr('Некорректное имя проекта', 'Invalid project name'));
  const plat = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(plat)) return [];
  const r = await runShell(
    server,
    `docker volume ls -q --filter label=com.docker.compose.project=${shq(p.name)}; echo __OK__`,
    { root: true },
  );
  if (!r.stdout.includes('__OK__'))
    throw new Error(r.stderr.trim() || tr('Сервер не ответил', 'The server did not respond'));
  return r.stdout
    .split('\n')
    .map((x) => x.trim())
    .filter((x) => x && x !== '__OK__');
}

/** The same in PowerShell (Windows paths, single-quoted). */
function composeBaseWin(p: ComposeProject) {
  if (!/^[\w.-]+$/.test(p.name))
    throw new Error(tr('Некорректное имя проекта', 'Invalid project name'));
  const files = p.files.filter(isWindowsPath);
  const dir = files[0]?.replace(/[\\/][^\\/]+$/, '');
  return {
    cd: dir ? `Set-Location -LiteralPath ${psq(dir)}` : '',
    base: `docker compose -p ${p.name}${(p.envFiles ?? [])
      .filter(isWindowsPath)
      .map((f) => ` --env-file ${psq(f)}`)
      .join('')}${files.map((f) => ` -f ${psq(f)}`).join('')}`,
  };
}

export async function composeAction(
  server: Server,
  p: ComposeProject,
  action: ComposeAction,
  onProgress?: (j: JobProgress) => void,
  service?: string,
) {
  if (service && !/^[\w.-]+$/.test(service))
    throw new Error(tr('Некорректный сервис', 'Invalid service'));
  if (!p.files.length && !['stop', 'restart', 'down'].includes(action))
    throw new Error(
      tr(
        'Не нашёл docker-compose.yml проекта — его создали не через docker compose?',
        'Could not find the project’s docker-compose.yml. Was it created without docker compose?',
      ),
    );
  const title = `Compose ${p.name}${service ? `/${service}` : ''}: ${ACTION_TITLE[action]}`;
  const plat = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(plat)) return composeActionWin(server, p, action, title, onProgress, service);
  const svc = service ? ` ${shq(service)}` : '';
  // Without --remove-orphans: another project with the same name (two folders called "app")
  // would have its containers deleted.
  const script: Record<ComposeAction, () => string> = {
    up: () => composeScript(p, [`up -d${svc}`]),
    down: () => composeScript(p, ['down'], false),
    stop: () => composeScript(p, [`stop${svc}`], false),
    restart: () => composeScript(p, [`restart${svc}`], false),
    pull: () => composeScript(p, [`pull${svc}`]),
    update: () => `${composeScript(p, [`pull${svc}`, `up -d${svc}`])}\ndocker image prune -f 2>&1`,
    purge: () => {
      const dir = composeProjectDir(p);
      return (
        composeScript(p, ['down -v --rmi all']) +
        (dir
          ? `\ncd / && rm -rf --one-file-system ${shq(dir)} && echo "${tr('Папка удалена', 'Folder removed')}: ${dir}"`
          : '')
      );
    },
  };
  return runJob(
    server,
    title,
    `set -e\nexport COMPOSE_PROGRESS=plain COMPOSE_ANSI=never\n${script[action]()}`,
    onProgress,
    { maxMinutes: 30 },
  );
}

/**
 * Windows has no detached sh jobs: the command runs in the SSH session and
 * its output comes at the end.
 */
async function composeActionWin(
  server: Server,
  p: ComposeProject,
  action: ComposeAction,
  title: string,
  onProgress?: (j: JobProgress) => void,
  service?: string,
) {
  const { cd, base } = composeBaseWin(p);
  const svc = service ? ` ${service}` : '';
  const exe = (cmd: string) =>
    `& ${cmd} 2>&1 | ForEach-Object { "$_" }; if ($LASTEXITCODE -ne 0) { "__RC__$LASTEXITCODE"; exit }`;
  const run = (args: string) => exe(`${base} ${args}`);
  const steps: Record<ComposeAction, string[]> = {
    up: [run(`up -d${svc}`)],
    down: [run('down')],
    stop: [run(`stop${svc}`)],
    restart: [run(`restart${svc}`)],
    pull: [run(`pull${svc}`)],
    update: [run(`pull${svc}`), run(`up -d${svc}`), exe('docker image prune -f')],
    purge: [run('down -v --rmi all')],
  };
  const script = [
    PS_HEAD,
    "$env:COMPOSE_PROGRESS='plain'; $env:COMPOSE_ANSI='never'",
    cd,
    ...steps[action],
    "'__RC__0'",
  ]
    .filter(Boolean)
    .join('\n');
  return logged(server, title, async () => {
    const r = await runShell(server, psCommand(script), { root: true });
    const out = `${r.stdout}\n${r.stderr}`.replace(/\r/g, '');
    const rc = Number(out.match(/__RC__(\d+)/)?.[1] ?? 1);
    const lines = out
      .split('\n')
      .filter((l) => l.trim() && !l.includes('__RC__'))
      .slice(-40);
    const res: JobProgress = { lines, done: true, rc };
    onProgress?.(res);
    if (rc !== 0)
      throw new Error(lines.slice(-6).join('\n') || tr(`Код выхода ${rc}`, `Exit code ${rc}`));
    return res;
  });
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
  # Docker Hub answers 401 for a repository that doesn't exist; there's no official image
  # with such a name, so it was built here (the containerd store gives those digests too).
  if [ -z "$d" ] && [ "$reg" = registry-1.docker.io ] && echo "$h" | grep -qiE '^HTTP/[0-9.]+ 401'; then
    case "$repo" in library/*) echo local; return;; esac
  fi
  if [ -n "$d" ]; then echo "$d"; elif echo "$h" | grep -qiE '^HTTP/[0-9.]+ (401|403)'; then echo auth; elif echo "$h" | grep -qiE '^HTTP/[0-9.]+ 404'; then echo missing; else echo error; fi
}
T=$(mktemp -d) || exit 1
# The image a container was made from, not what its tag points at now: after a pull they differ.
docker ps -aq --no-trunc 2>/dev/null | xargs -r docker inspect -f '{{.Config.Image}}|{{.Image}}|{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Status}}' 2>/dev/null > "$T/all"
check() {
  img=$1
  cur=$(docker image inspect --format '{{.Id}}' "$img" 2>/dev/null)
  local=$(docker image inspect --format '{{join .RepoDigests " "}}' "$img" 2>/dev/null)
  # The tag is gone here: go by what the container runs.
  if [ -z "$cur" ]; then
    own=$(awk -F'|' -v i="$img" '$1==i {print $2; exit}' "$T/all")
    local=$(docker image inspect --format '{{join .RepoDigests " "}}' "$own" 2>/dev/null)
  fi
  echo "== $img"
  echo "local=$local"
  # A bare image id: there is no tag to follow.
  if echo "$img" | grep -qE '^(sha256:)?[0-9a-f]{12}([0-9a-f]{52})?$'; then echo "remote=pinned"
  elif [ -z "$local" ]; then echo "remote=local"; else echo "remote=$(remote_digest "$img")"; fi
  echo "users=$(awk -F'|' -v i="$img" -v c="$cur" '$1==i { n=$3; sub(/^\//,"",n); gsub(/<no value>/,""); printf "%s|%s|%s|%s|%s ", n, $4, $5, (c != "" && $2 != c) ? "old" : "", $6 }' "$T/all")"
}
cut -d'|' -f1 "$T/all" | sort -u | head -n 100 > "$T/images"
n=0
while read -r img; do
  [ -n "$img" ] || continue
  n=$((n+1))
  check "$img" > "$T/r$(printf %03d $n)" 2>/dev/null &
  # Eight registries at a time.
  [ $((n % 8)) -eq 0 ] && wait
done < "$T/images"
wait
cat "$T"/r* 2>/dev/null
rm -f "$T"/r* "$T/all" "$T/images"; rmdir "$T" 2>/dev/null
echo __UPD_OK__`;

/** The same check in PowerShell (HttpWebRequest HEAD, anonymous bearer token). */
const WIN_UPDATES_COMMAND = [
  PS_HEAD,
  'try { [Net.ServicePointManager]::SecurityProtocol = 3072 } catch {}',
  "$A = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json'",
  'function Head($u, $t) {',
  "$q = [Net.HttpWebRequest]::Create($u); $q.Method = 'HEAD'; $q.Accept = $A; $q.Timeout = 15000",
  "if ($t) { $q.Headers.Add('Authorization', 'Bearer ' + $t) }",
  'try { $r = $q.GetResponse() } catch [Net.WebException] { $r = $_.Exception.Response } catch { $r = $null }',
  'if (-not $r) { return @{ c = 0 } }',
  "$o = @{ c = [int]$r.StatusCode; d = $r.Headers['Docker-Content-Digest']; w = $r.Headers['WWW-Authenticate'] }; $r.Close(); $o",
  '}',
  'function Remote($ref) {',
  "if ($ref -like '*@sha256:*') { return 'pinned' }",
  "$n = $ref; $tag = 'latest'; $l = $ref.Split('/')[-1]",
  "if ($l.Contains(':')) { $tag = $l.Split(':')[-1]; $n = $ref.Substring(0, $ref.LastIndexOf(':')) }",
  "$f = $n.Split('/')[0]",
  "if ($n.Contains('/') -and ($f.Contains('.') -or $f.Contains(':') -or $f -eq 'localhost')) { $g = $f; $p = $n.Substring($f.Length + 1) }",
  "else { $g = 'registry-1.docker.io'; $p = $n; if (-not $p.Contains('/')) { $p = 'library/' + $p } }",
  "if ($g -eq 'docker.io') { $g = 'registry-1.docker.io' }",
  '$u = "https://$g/v2/$p/manifests/$tag"; $h = Head $u $null',
  'if ($h.c -eq 401 -and $h.w) {',
  `$m = @{}; foreach ($k in 'realm', 'service', 'scope') { $m[$k] = [regex]::Match($h.w, $k + '="([^"]*)"').Groups[1].Value }`,
  `if (-not $m.scope) { $m.scope = "repository:$($p):pull" }`,
  "if (-not $m.realm) { return 'auth' }",
  "try { $t = Invoke-RestMethod -UseBasicParsing -TimeoutSec 15 -Uri ($m.realm + '?service=' + [uri]::EscapeDataString($m.service) + '&scope=' + [uri]::EscapeDataString($m.scope)) } catch { return 'auth' }",
  '$k = $t.token; if (-not $k) { $k = $t.access_token }',
  "if (-not $k) { return 'auth' }",
  '$h = Head $u $k',
  '}',
  "if ($h.d) { return $h.d }; if ($h.c -eq 401 -or $h.c -eq 403) { return 'auth' }; if ($h.c -eq 404) { return 'missing' }; 'error'",
  '}',
  "foreach ($i in (docker ps -a --format '{{.Image}}' 2>$null | Sort-Object -Unique | Select-Object -First 60)) {",
  "if (-not $i -or $i -like 'sha256:*') { continue }",
  `$d = docker image inspect --format '${winTpl('{{join .RepoDigests " "}}')}' $i 2>$null`,
  "'== ' + $i; 'local=' + $d",
  "if (-not $d) { 'remote=local' } else { 'remote=' + (Remote $i) }",
  `'users=' + ((docker ps -a --filter "ancestor=$i" --format '${winTpl('{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}')}' 2>$null) -join ' ')`,
  '}',
  "'__UPD_OK__'",
].join('\n');

/** Image update check: sh + curl on Unix, PowerShell on Windows. */
export function updatesCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_UPDATES_COMMAND) : UPDATES_COMMAND;
}

/** stale: the new version is here, but the container still runs the old one. */
export type ImageStatus = 'stale' | 'update' | 'current' | 'local' | 'auth' | 'pinned' | 'unknown';
export type ImageInfo = {
  image: string;
  status: ImageStatus;
  containers: {
    name: string;
    project?: string;
    service?: string;
    /** Made from an older image than its tag points at now. */
    old?: boolean;
    /** Not running: an update must not start it. */
    stopped?: boolean;
  }[];
};

/**
 * A database whose tag doesn't hold the major version: an update may jump to the next one,
 * which won't read the old data files (or will convert them for good).
 */
export function riskyDatabase(image: string) {
  const name = image.split('@')[0].split('/').pop() ?? '';
  const [repo, tag = 'latest'] = name.split(':');
  return (
    /^(postgres|postgis|pgvector|timescaledb|mysql|mariadb|percona|mongo|mongodb|elasticsearch|opensearch|clickhouse|clickhouse-server|influxdb|cassandra|neo4j|couchdb|rabbitmq)(-|$)/i.test(
      repo,
    ) && !/\d/.test(tag)
  );
}

export function parseUpdates(raw: string): ImageInfo[] | 'no-curl' {
  const stdout = raw.replace(/\r/g, '');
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
          const [name, project, service, old, state] = u.split('|');
          return {
            name,
            project: project || undefined,
            service: service || undefined,
            ...(old === 'old' && { old: true }),
            ...(state && state !== 'running' && { stopped: true }),
          };
        })
        .filter((c) => c.name);
      if (cur.status === 'current' && cur.containers.some((c) => c.old)) cur.status = 'stale';
    }
  }
  return out.map(({ image, status, containers }) => ({ image, status, containers }));
}

/** Standalone container (not Compose): pull only; recreating needs its original run options. */
export async function pullImage(
  server: Server,
  image: string,
  onProgress?: (j: JobProgress) => void,
) {
  if (!/^[\w./:@-]+$/.test(image)) throw new Error(tr('Некорректный образ', 'Invalid image'));
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p))
    return logged(server, tr(`Скачан образ ${image}`, `Pulled image ${image}`), async () => {
      const r = await runShell(
        server,
        psCommand(
          `${PS_HEAD}; & docker pull ${psq(image)} 2>&1 | ForEach-Object { "$_" }; "__RC__$LASTEXITCODE"`,
        ),
        { root: true },
      );
      const out = r.stdout.replace(/\r/g, '');
      const rc = Number(out.match(/__RC__(\d+)/)?.[1] ?? 1);
      const lines = out.split('\n').filter((l) => l.trim() && !l.includes('__RC__'));
      const res: JobProgress = { lines: lines.slice(-40), done: true, rc };
      onProgress?.(res);
      if (rc !== 0) throw new Error(lines.slice(-4).join('\n') || r.stderr.trim());
      return res;
    });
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

export function inspectCommand(cid: string, p?: ServerPlatform) {
  if (!/^[\w.-]+$/.test(cid)) throw new Error(tr('Некорректный контейнер', 'Invalid container'));
  if (isWindows(p))
    return psCommand(`${PS_HEAD}; docker inspect ${cid} 2>&1 | ForEach-Object { "$_" }`);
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
      const p = (await ensurePlatform(server)) ?? undefined;
      // Windows: the command goes to sh's stdin (PowerShell 5.1 breaks quotes in native arguments); PowerShell ends lines with CRLF, tr drops the CR.
      const cmd = isWindows(p)
        ? psCommand(
            `${PS_HEAD}; $c = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64Encode(command)}')); $c | docker exec -i ${cid} sh -c "tr -d '\\015' | sh" 2>&1 | ForEach-Object { "$_" }; "__RC__$LASTEXITCODE"`,
          )
        : `timeout 60 docker exec ${shq(cid)} sh -c ${shq(command)} 2>&1; echo "__RC__$?"`;
      const r = await runShell(server, cmd, { root: true });
      const stdout = r.stdout.replace(/\r/g, '');
      const rc = Number(stdout.match(/__RC__(\d+)\s*$/)?.[1] ?? 1);
      const out = stdout.replace(/__RC__\d+\s*$/, '');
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

const NET_FORMAT =
  '== {{.Name}}\t{{.Driver}}\t{{range .IPAM.Config}}{{.Subnet}} {{end}}\t{{range $k, $v := .Containers}}{{$v.Name}} {{end}}';

const WIN_NETWORKS_COMMAND = [
  PS_HEAD,
  `foreach ($n in (docker network ls -q 2>$null)) { docker network inspect --format '${NET_FORMAT}' $n 2>$null }`,
  "'__NETS__'",
  `docker ps --format '{{.Names}}\t{{.Ports}}' 2>$null`,
  "'__NET_OK__'",
].join('\n');

/** Networks and published ports: sh on Unix, PowerShell on Windows. */
export function networksCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_NETWORKS_COMMAND) : NETWORKS_COMMAND;
}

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

export function parseNetworks(raw: string): {
  networks: DockerNetwork[];
  published: Published[];
} {
  const stdout = raw.replace(/\r/g, '');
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
      const any = ['0.0.0.0', '::', ''].includes(host);
      const key = `${container}|${any ? '*' : host}|${m[2]}|${m[3]}|${m[4]}`;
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
