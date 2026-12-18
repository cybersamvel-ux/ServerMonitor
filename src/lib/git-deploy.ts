/**
 * Repository extras: autodeploy (a root cron job that fetches on a schedule
 * and, when there are new commits, pulls and runs a deploy command — no open
 * ports, no webhook), a per-repository SSH deploy key added to GitHub or
 * GitLab, and releases with asset download.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import type { Forge } from './git-forge';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import type { Server } from './servers';

const HOME = 'export HOME="${HOME:-/root}"';
const G = "git -c safe.directory='*'";
export const DEPLOY_DIR = '/usr/local/lib/smdeploy';
export const DEPLOY_LOG_DIR = '/var/log/smdeploy';

export type RemoteRef = { forge: Forge; host: string; slug: string };

const validPath = (p: string) => /^\/[^\0\n'"`$\\]*$/.test(p) && !p.includes('/../');

/** Stable short name for a repository path: /opt/my app → opt-my-app. */
export const deployId = (path: string) =>
  path
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'root';

// ---------- autodeploy ----------

export type DeployConfig = {
  /** Minutes between checks. */
  every: 1 | 5 | 15 | 60;
  /** Shell command run in the repository after a pull ('' = pull only). */
  command: string;
};

export const DEFAULT_COMPOSE_CMD = 'docker compose up -d --build --remove-orphans';

export type DeployState = {
  enabled: boolean;
  every: number | null;
  command: string;
  /** Recent log lines (newest last). */
  log: string[];
  /** Last run: time (unix s), result and commits. */
  last: { time: number; ok: boolean; from: string; to: string } | null;
};

/** The script cron runs: fetch, and on new commits pull + command, logged. */
function deployScript(path: string, cmd: string) {
  const id = deployId(path);
  const log = `${DEPLOY_LOG_DIR}/${id}.log`;
  return `#!/bin/sh
# ServerMonitor autodeploy: ${path}
# SM_CMD_B64=${base64Encode(cmd)}
export HOME="\${HOME:-/root}"
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
L=${shq(log)}
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
LOCK=/tmp/smdeploy-${id}.lock
# A lock older than an hour is left from a crash.
[ -d "$LOCK" ] && find "$LOCK" -maxdepth 0 -mmin +60 -exec rmdir {} \\; 2>/dev/null
mkdir "$LOCK" 2>/dev/null || exit 0
trap 'rmdir "$LOCK"' EXIT
cd ${shq(path)} || { echo "=== $(date +%s) FAIL - - ${tr('папки нет', 'no folder')}" >> "$L"; exit 1; }
GIT_TERMINAL_PROMPT=0 ${G} fetch -q origin 2>>"$L" || exit 1
A=$(${G} rev-parse --short HEAD)
B=$(${G} rev-parse --short '@{u}' 2>/dev/null) || exit 1
[ "$A" = "$B" ] && [ -z "$SM_FORCE" ] && exit 0
{
  echo "--- $(date '+%Y-%m-%d %H:%M:%S') $A -> $B"
  ok=1
  ${G} pull --ff-only 2>&1 || ok=0
  O=$(stat -c %u:%g . 2>/dev/null || stat -f %u:%g .); [ "$O" = "0:0" ] || chown -R "$O" . 2>/dev/null
  if [ "$ok" = 1 ]; then
    C=$(sed -n 's/^# SM_CMD_B64=//p' "$SELF" | base64 -d 2>/dev/null)
    [ -n "$C" ] && { echo "$ $C"; sh -c "$C" 2>&1 || ok=0; }
  fi
  if [ "$ok" = 1 ]; then echo "=== $(date +%s) OK $A $B"; else echo "=== $(date +%s) FAIL $A $B"; fi
} >> "$L" 2>&1
tail -n 1000 "$L" > "$L.tmp" && mv "$L.tmp" "$L"
`;
}

export function deployStateCommand(path: string) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  const id = deployId(path);
  return `S=${DEPLOY_DIR}/${id}.sh
if [ -f "$S" ]; then echo "script=1"; sed -n 's/^# SM_CMD_B64=//p' "$S" | sed 's/^/cmd=/'; fi
crontab -l 2>/dev/null | grep "# sm-deploy:${id}\\$" | head -n 1 | sed 's/^/cron=/'
echo "@@LOG"
tail -n 80 ${DEPLOY_LOG_DIR}/${id}.log 2>/dev/null
echo "__DEPLOY_OK__"`;
}

export function parseDeployState(stdout: string): DeployState {
  stdout = stdout.replace(/\r/g, '');
  if (!stdout.includes('__DEPLOY_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const [head, rest = ''] = stdout.split('@@LOG\n');
  const cron = head.match(/^cron=(.*)$/m)?.[1] ?? '';
  const min =
    cron.match(/^\*\/(\d+) /)?.[1] ??
    (/^\* \* /.test(cron) ? '1' : /^0 \* /.test(cron) ? '60' : null);
  const b64 = head.match(/^cmd=(.*)$/m)?.[1]?.trim() ?? '';
  let command = '';
  try {
    command = b64 ? decodeURIComponent(escape(atob(b64))) : '';
  } catch {
    command = '';
  }
  const log = rest
    .split('__DEPLOY_OK__')[0]
    .split('\n')
    .filter((l) => l.length);
  const lastLine = [...log].reverse().find((l) => l.startsWith('=== '));
  const m = lastLine?.match(/^=== (\d+) (OK|FAIL) (\S+) (\S+)/);
  return {
    enabled: /^script=1/m.test(head) && !!cron,
    every: min ? Number(min) : null,
    command,
    log,
    last: m ? { time: Number(m[1]), ok: m[2] === 'OK', from: m[3], to: m[4] } : null,
  };
}

const cronLine = (id: string, every: number) =>
  `${every === 60 ? '0 *' : every === 1 ? '* *' : `*/${every} *`} * * * ${DEPLOY_DIR}/${id}.sh # sm-deploy:${id}`;

export function enableDeploy(server: Server, path: string, cfg: DeployConfig) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  if (/[\n\r]/.test(cfg.command))
    throw new Error(tr('Команда должна быть одной строкой', 'The command must be one line'));
  const id = deployId(path);
  const script = deployScript(path, cfg.command.trim());
  const cmd = `set -e
command -v crontab >/dev/null 2>&1 || { echo "${tr('Нет cron (crontab) на сервере', 'No cron (crontab) on the server')}"; exit 1; }
mkdir -p ${DEPLOY_DIR} ${DEPLOY_LOG_DIR}
printf %s ${base64Encode(script)} | base64 -d > ${DEPLOY_DIR}/${id}.sh
chmod 700 ${DEPLOY_DIR}/${id}.sh
CUR=$(crontab -l 2>/dev/null | grep -v "# sm-deploy:${id}\\$" || true)
{ [ -n "$CUR" ] && printf '%s\\n' "$CUR"; echo ${shq(cronLine(id, cfg.every))}; } | crontab -
echo __DONE__`;
  return logged(server, tr(`Автодеплой ${path}`, `Autodeploy ${path}`), async () => {
    const r = await runShell(server, `${cmd} 2>&1`, { root: true });
    if (!r.stdout.includes('__DONE__'))
      throw new Error(
        r.stdout.trim().split('\n').slice(-3).join('\n') || tr('Не получилось', "Didn't work"),
      );
  });
}

export function disableDeploy(server: Server, path: string) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  const id = deployId(path);
  return logged(server, tr(`Автодеплой выключен: ${path}`, `Autodeploy off: ${path}`), () =>
    runShell(
      server,
      `CUR=$(crontab -l 2>/dev/null | grep -v "# sm-deploy:${id}\\$"); if [ -n "$CUR" ]; then printf '%s\\n' "$CUR" | crontab -; else crontab -r 2>/dev/null; fi; rm -f ${DEPLOY_DIR}/${id}.sh; echo __DONE__`,
      { root: true },
    ),
  );
}

/** Runs the deploy script now; `force` runs the command even without new commits. */
export async function runDeployNow(
  server: Server,
  path: string,
  force: boolean,
  onProgress?: (j: JobProgress) => void,
) {
  const id = deployId(path);
  const L = `${DEPLOY_LOG_DIR}/${id}.log`;
  const script = `${HOME}
echo "==> ${tr('Деплой', 'Deploy')}"
N=$(wc -l < ${L} 2>/dev/null || echo 0)
${force ? 'SM_FORCE=1 ' : ''}sh ${DEPLOY_DIR}/${id}.sh
rc=$?
tail -n +$((N + 1)) ${L} 2>/dev/null | tail -n 60
tail -n 1 ${L} 2>/dev/null | grep -q '^=== [0-9]* FAIL' && exit 1
exit $rc`;
  const job = await runJob(server, tr(`Деплой ${path}`, `Deploy ${path}`), script, onProgress, {
    maxMinutes: 30,
  });
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Деплой не удался', 'Deploy failed'),
    );
  return job;
}

// ---------- deploy key ----------

export type KeyState = { exists: boolean; inUse: boolean; publicKey: string; keyPath: string };

export function deployKeyStateCommand(path: string) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  const K = `$HOME/.ssh/sm-deploy-${deployId(path)}`;
  return `${HOME}
K="${K}"
[ -f "$K.pub" ] && echo "pub=$(cat "$K.pub")"
echo "path=$K"
${G} -C ${shq(path)} config --get core.sshCommand 2>/dev/null | grep -q "sm-deploy-" && echo inuse=1
echo __KEY_OK__`;
}

export function parseKeyState(stdout: string): KeyState {
  if (!stdout.includes('__KEY_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const pub = stdout.match(/^pub=(.*)$/m)?.[1]?.trim() ?? '';
  return {
    exists: !!pub,
    inUse: /^inuse=1/m.test(stdout),
    publicKey: pub,
    keyPath: stdout.match(/^path=(.*)$/m)?.[1]?.trim() ?? '',
  };
}

/**
 * Creates an ed25519 key for this repository, adds it to GitHub / GitLab as
 * a deploy key (read-only unless `write`), and switches the repository's
 * origin to SSH with that key.
 */
export async function setupDeployKey(
  server: Server,
  path: string,
  r: RemoteRef,
  write: boolean,
  onProgress?: (j: JobProgress) => void,
) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  const id = deployId(path);
  const title = `ServerMonitor ${id}`;
  const add =
    r.forge === 'github'
      ? `GH_HOST=${shq(r.host)} gh repo deploy-key add "$K.pub" -R ${shq(r.slug)} --title "${title} $(hostname)"${write ? ' --allow-write' : ''} > "$T" 2>&1 || ADD_FAIL=1; cat "$T"`
      : `glab api --hostname ${shq(r.host)} -X POST "projects/${encodeURIComponent(r.slug)}/deploy_keys" -f title="${title} $(hostname)" -f key="$(cat "$K.pub")" -F can_push=${write} >/dev/null 2>"$T" || { cat "$T"; ADD_FAIL=1; }`;
  const script = `${HOME}
set -e
K="$HOME/.ssh/sm-deploy-${id}"
T=$(mktemp)
mkdir -p "$HOME/.ssh"; chmod 700 "$HOME/.ssh"
echo "==> ${tr('Ключ', 'Key')}"
[ -f "$K" ] || ssh-keygen -q -t ed25519 -N '' -C "${title}@$(hostname)" -f "$K"
cat "$K.pub"
echo "==> ${tr(`Добавляю в ${r.forge === 'github' ? 'GitHub' : 'GitLab'}`, `Adding to ${r.forge === 'github' ? 'GitHub' : 'GitLab'}`)}"
ADD_FAIL=
set +e
${add}
set -e
rm -f "$T"
if [ -n "$ADD_FAIL" ]; then
  echo "${tr('Не удалось добавить ключ (нужен вход и права администратора репозитория). Если ключ уже добавлен — продолжаю.', 'Could not add the key (needs login and repository admin rights). If the key is already added, continuing.')}"
fi
echo "==> ${tr('Переключаю origin на SSH', 'Switching origin to SSH')}"
cd ${shq(path)}
${G} config core.sshCommand "ssh -i $K -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
${G} remote set-url origin ${shq(`git@${r.host.replace(/:\d+$/, '')}:${r.slug}.git`)}
GIT_TERMINAL_PROMPT=0 ${G} fetch -q origin 2>&1 || { echo "${tr('git fetch по ключу не прошёл', 'git fetch with the key failed')}"; exit 1; }
echo "${tr('Готово: репозиторий тянется по ключу', 'Done: the repository pulls with the key')}"`;
  const job = await runJob(
    server,
    tr(`Ключ развёртывания ${r.slug}`, `Deploy key ${r.slug}`),
    script,
    onProgress,
    {
      maxMinutes: 5,
    },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> ') && !l.startsWith('ssh-ed25519'))
        .slice(-4)
        .join('\n') || tr('Не получилось', "Didn't work"),
    );
  return job;
}

// ---------- releases ----------

export type ReleaseAsset = { name: string; size: number; downloads: number };
export type Release = {
  tag: string;
  name: string;
  time: number;
  prerelease: boolean;
  draft: boolean;
  url: string;
  assets: ReleaseAsset[];
};

const RE_TAG = /^[A-Za-z0-9._\-/+]+$/;

export function releasesCommand(r: RemoteRef) {
  const enc = encodeURIComponent(r.slug);
  return r.forge === 'github'
    ? `${HOME}; timeout 30 gh api --hostname ${shq(r.host)} "repos/${r.slug}/releases?per_page=30" 2>&1`
    : `${HOME}; timeout 30 glab api --hostname ${shq(r.host)} "projects/${enc}/releases?per_page=30" 2>&1`;
}

export function parseReleases(forge: Forge, stdout: string): Release[] {
  const i = stdout.indexOf('[');
  if (i < 0)
    throw new Error(
      stdout.trim().split('\n').slice(-2).join('\n') ||
        tr('Не удалось получить релизы', 'Could not get releases'),
    );
  const rows = JSON.parse(stdout.slice(i)) as Record<string, unknown>[];
  return rows.map((x) => {
    if (forge === 'github') {
      const assets = (x.assets as { name: string; size: number; download_count: number }[]) ?? [];
      return {
        tag: String(x.tag_name ?? ''),
        name: String(x.name || x.tag_name || ''),
        time: Date.parse(String(x.published_at ?? x.created_at ?? '')) || 0,
        prerelease: !!x.prerelease,
        draft: !!x.draft,
        url: String(x.html_url ?? ''),
        assets: assets.map((a) => ({
          name: a.name,
          size: a.size ?? 0,
          downloads: a.download_count ?? 0,
        })),
      };
    }
    const links = ((x.assets as { links?: { name: string }[] })?.links ?? []) as { name: string }[];
    return {
      tag: String(x.tag_name ?? ''),
      name: String(x.name || x.tag_name || ''),
      time: Date.parse(String(x.released_at ?? x.created_at ?? '')) || 0,
      prerelease: !!x.upcoming_release,
      draft: false,
      url: String((x._links as { self?: string })?.self ?? ''),
      assets: links.map((a) => ({ name: a.name, size: 0, downloads: 0 })),
    };
  });
}

const ARCHIVE = /\.(tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2?|tar\.zst|tar|zip)$/i;

/** A release file that can be unpacked. */
export const isArchive = (name: string) => ARCHIVE.test(name);

/** Folder an archive unpacks into: its name without the extension. */
export const extractDir = (dir: string, asset: string) =>
  `${dir.replace(/\/+$/, '')}/${asset.replace(ARCHIVE, '').replace(/^\.+/, '') || 'unpacked'}`;

/**
 * Unpacks $A into $X: tar for tarballs (GNU, BusyBox and BSD tar strip
 * leading "/" and refuse "../"), unzip / bsdtar / python3 for zip. One
 * top-level folder in the archive is lifted up, so X holds the files.
 */
const EXTRACT = String.raw`rm -rf "$X.sm-tmp"; mkdir -p "$X.sm-tmp"
case "$A" in
  *.zip|*.ZIP)
    if command -v unzip >/dev/null 2>&1; then unzip -q -o "$A" -d "$X.sm-tmp"
    elif command -v bsdtar >/dev/null 2>&1; then bsdtar -xf "$A" -C "$X.sm-tmp"
    elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$A" "$X.sm-tmp"
    elif busybox unzip >/dev/null 2>&1; then busybox unzip -q -o "$A" -d "$X.sm-tmp"
    else echo "NO_UNZIP"; false; fi ;;
  *.tar.zst) tar --zstd -xf "$A" -C "$X.sm-tmp" ;;
  *) tar -xf "$A" -C "$X.sm-tmp" ;;
esac || { rm -rf "$X.sm-tmp"; echo "__NOEXTRACT__"; exit 1; }
# One folder at the top (app-1.2/…): use its contents.
n=$(ls -A "$X.sm-tmp" | wc -l)
if [ "$n" -eq 1 ] && [ -d "$X.sm-tmp/$(ls -A "$X.sm-tmp")" ]; then S="$X.sm-tmp/$(ls -A "$X.sm-tmp")"; else S="$X.sm-tmp"; fi
rm -rf "$X"; mv "$S" "$X"; rm -rf "$X.sm-tmp"
echo "==> ${'$'}{X}"
ls -la "$X" | head -n 20`;

/** Downloads one asset of a release into `dir` on the server (and unpacks it if asked). */
export async function downloadAsset(
  server: Server,
  r: RemoteRef,
  tag: string,
  asset: string,
  dir: string,
  onProgress?: (j: JobProgress) => void,
  opts: { extract?: boolean } = {},
) {
  if (!RE_TAG.test(tag)) throw new Error(tr('Некорректный тег', 'Invalid tag'));
  if (!asset || /[\n'"`$\\/]/.test(asset)) throw new Error(tr('Некорректный файл', 'Invalid file'));
  if (!validPath(dir)) throw new Error(tr('Некорректная папка', 'Invalid folder'));
  const dl =
    r.forge === 'github'
      ? `GH_HOST=${shq(r.host)} gh release download ${shq(tag)} -R ${shq(r.slug)} -p ${shq(asset)} -D ${shq(dir)} --clobber 2>&1`
      : `GITLAB_HOST=${shq(r.host)} glab release download ${shq(tag)} -R ${shq(r.slug)} -n ${shq(asset)} -D ${shq(dir)} 2>&1`;
  const script = `${HOME}
set -e
mkdir -p ${shq(dir)}
echo "==> ${tr('Скачиваю', 'Downloading')} ${asset.replace(/"/g, '')}"
${dl}
ls -l ${shq(`${dir.replace(/\/+$/, '')}/${asset}`)}
echo "__SAVED__${dir.replace(/\/+$/, '')}/${asset}"${
    opts.extract && isArchive(asset)
      ? `
set +e
echo "==> ${tr('Распаковываю', 'Extracting')}"
A=${shq(`${dir.replace(/\/+$/, '')}/${asset}`)}; X=${shq(extractDir(dir, asset))}
${EXTRACT}`
      : ''
  }`;
  const job = await runJob(
    server,
    tr(`Релиз ${tag}: ${asset}`, `Release ${tag}: ${asset}`),
    script,
    onProgress,
    {
      maxMinutes: 30,
    },
  );
  if (job.rc !== 0) {
    const text = job.lines.join('\n');
    if (text.includes('__NOEXTRACT__'))
      throw new Error(
        text.includes('NO_UNZIP')
          ? tr(
              'Файл скачан, но распаковать zip нечем: поставьте unzip (apt install unzip).',
              'Downloaded, but nothing can unpack zip: install unzip (apt install unzip).',
            )
          : tr(
              'Файл скачан, но архив не распаковался — возможно, он повреждён или это не архив.',
              'Downloaded, but the archive did not extract — it may be damaged or not an archive.',
            ),
      );
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Не удалось скачать', 'Download failed'),
    );
  }
  return opts.extract && isArchive(asset)
    ? extractDir(dir, asset)
    : `${dir.replace(/\/+$/, '')}/${asset}`;
}
