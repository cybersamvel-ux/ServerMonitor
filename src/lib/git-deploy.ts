/**
 * Repository extras: autodeploy (a root cron job that fetches on a schedule
 * and, when there are new commits, pulls and runs a deploy command — no open
 * ports, no webhook), a per-repository SSH deploy key added to GitHub or
 * GitLab, and releases with asset download.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { type Forge, forgeError, G, GIT_ENV, gitJob, HOME, OWN, validPath } from './git-forge';
import { composeScript, type ComposeProject } from './docker-tools';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { editCrontab, startCron } from './schedule';
import type { Server } from './servers';

export const DEPLOY_DIR = '/usr/local/lib/smdeploy';
export const DEPLOY_LOG_DIR = '/var/log/smdeploy';

export type RemoteRef = { forge: Forge; host: string; slug: string };

const slugOf = (path: string) =>
  path
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'root';

/**
 * Stable short name for a repository path: /opt/app → opt-app. When another path would
 * give the same one (/opt/my-app and /opt/my/app), a hash of the path is added.
 */
export function deployId(path: string) {
  const slug = slugOf(path);
  const p = path.replace(/\/+$/, '');
  if (`/${slug.replace(/-/g, '/')}` === p) return slug;
  let h = 5381;
  for (const c of p) h = (Math.imul(h, 33) ^ c.codePointAt(0)!) >>> 0;
  return `${slug}-${h.toString(36)}`;
}

/** $ID: the repository's deploy script; older app versions named it without the hash. */
const resolveId = (path: string) => {
  const id = deployId(path);
  const old = slugOf(path);
  return old === id
    ? `ID=${id}`
    : `ID=${id}; [ ! -f ${DEPLOY_DIR}/${id}.sh ] && grep -qxF ${shq(`# ServerMonitor autodeploy: ${path}`)} ${DEPLOY_DIR}/${old}.sh 2>/dev/null && ID=${old}`;
};

// ---------- autodeploy ----------

export type DeployConfig = {
  /** Minutes between checks. */
  every: 1 | 5 | 15 | 60;
  /** Shell command run in the repository after a pull ('' = pull only). */
  command: string;
};

export const DEFAULT_COMPOSE_CMD = 'docker compose up -d --build';

/** Rebuilds the project the way it was started: its own files and name, if it runs already. */
export function composeCommandFor(projects: ComposeProject[]) {
  if (projects.length !== 1) return DEFAULT_COMPOSE_CMD;
  const p = projects[0];
  const own = p.files.length === 1 && /\/(docker-)?compose\.ya?ml$/.test(p.files[0]);
  if ((own && !p.envFiles) || p.mixed) return DEFAULT_COMPOSE_CMD;
  return composeScript(p, ['up -d --build'])
    .split('\n')
    .at(-1)!
    .replace(/ 2>&1$/, '');
}

export type DeployState = {
  enabled: boolean;
  every: number | null;
  command: string;
  /** Recent log lines (newest last). */
  log: string[];
  /** Last run: time (unix s), result and commits. */
  last: { time: number; ok: boolean; from: string; to: string } | null;
  /** Why the last check could not even look at the repository. */
  error?: string;
};

/** The script cron runs: fetch, and on new commits fast-forward + command, logged. */
export function deployScript(path: string, cmd: string) {
  const id = deployId(path);
  return `#!/bin/sh
# ServerMonitor autodeploy: ${path}
# SM_CMD_B64=${base64Encode(cmd)}
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin:$PATH"
L=${DEPLOY_LOG_DIR}/${id}.log
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
say() { [ -z "$SM_MANUAL" ] || printf '%s\\n' "$1"; }
# The check itself failed: kept apart, or it would push the deploys out of the log.
bad() { printf '%s\\n' "$1" > "$L.err"; say "$1"; exit 1; }
LOCK="$L.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  p=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null && { [ ! -d /proc/self ] || grep -q "${id}" "/proc/$p/cmdline" 2>/dev/null; }; then
    say "${tr('Деплой уже выполняется', 'A deploy is already running')}"; [ -z "$SM_MANUAL" ]; exit
  fi
  # Left from a crash or a reboot.
  rm -f "$LOCK/pid"
fi
echo $$ > "$LOCK/pid"
trap 'rm -f "$LOCK/pid" "$SMG" "$M"; rmdir "$LOCK" 2>/dev/null' EXIT
trap 'exit 1' HUP INT TERM
${GIT_ENV}
${OWN}
cd ${shq(path)} 2>/dev/null || bad "${tr('Папки репозитория нет', 'The repository folder is gone')}"
own_start
F=$(${G} fetch -q 2>&1) || bad "$(printf '%s' "$F" | tail -n 3)"
own_git
B=$(${G} rev-parse --short '@{u}' 2>/dev/null) || bad "${tr('У ветки нет связи с удалённой', 'The branch has no remote one')}"
rm -f "$L.err"
A=$(${G} rev-parse --short HEAD)
# Commits of the server's own are not news: only what it doesn't have yet.
if [ "$(${G} rev-list --count 'HEAD..@{u}')" = 0 ] && [ -z "$SM_FORCE" ]; then
  say "${tr('Новых коммитов нет', 'No new commits')}: $A"; exit 0
fi
OUT=$(${G} merge --ff-only '@{u}' 2>&1); R=$?
own_tree
# The same failure again: it is in the log already.
[ $R != 0 ] && [ -z "$SM_MANUAL" ] && tail -n 1 "$L" 2>/dev/null | grep -q " FAIL $A $B$" && exit 1
run() {
  echo "--- $(date '+%Y-%m-%d %H:%M:%S') $A -> $B"
  printf '%s\\n' "$OUT"
  if [ $R = 0 ]; then
    C=$(sed -n 's/^# SM_CMD_B64=//p' "$SELF" | base64 -d 2>/dev/null)
    if [ -n "$C" ]; then printf '$ %s\\n' "$C"; (unset GIT_CONFIG_GLOBAL; sh -c "$C") </dev/null || R=$?; fi
  fi
  if [ $R = 0 ]; then echo "=== $(date +%s) OK $A $B"; else echo "=== $(date +%s) FAIL $A $B"; fi
}
if [ -n "$SM_MANUAL" ]; then run 2>&1 | tee -a "$L"; else run >> "$L" 2>&1; fi
tail -n 1 "$L" | grep -q '^=== [0-9]* OK '; R=$?
tail -n 1000 "$L" > "$L.tmp" && mv "$L.tmp" "$L"
exit $R
`;
}

export function deployStateCommand(path: string) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  return `${resolveId(path)}
S=${DEPLOY_DIR}/$ID.sh; L=${DEPLOY_LOG_DIR}/$ID.log
if [ -f "$S" ]; then echo "script=1"; sed -n 's/^# SM_CMD_B64=//p' "$S" | sed 's/^/cmd=/'; fi
crontab -l 2>/dev/null | grep -v '^#' | grep "# sm-deploy:$ID\$" | head -n 1 | sed 's/^/cron=/'
[ -f "$S" ] && [ -s "$L.err" ] && head -n 4 "$L.err" | sed 's/^/err=/'
echo "@@LOG"
tail -n 80 "$L" 2>/dev/null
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
  const error = [...head.matchAll(/^err=(.*)$/gm)].map((x) => x[1]).join('\n');
  return {
    ...(error && { error }),
    enabled: /^script=1/m.test(head) && !!cron,
    every: min ? Number(min) : null,
    command,
    log,
    last: m ? { time: Number(m[1]), ok: m[2] === 'OK', from: m[3], to: m[4] } : null,
  };
}

const cronLine = (id: string, every: number) =>
  `${every === 60 ? '0 *' : every === 1 ? '* *' : `*/${every} *`} * * * ${DEPLOY_DIR}/${id}.sh >/dev/null 2>&1 # sm-deploy:${id}`;

/** Which script is the repository's now, when there is one. */
async function currentId(server: Server, path: string) {
  const r = await runShell(
    server,
    `${resolveId(path)}; [ -f ${DEPLOY_DIR}/$ID.sh ] && echo "id=$ID"; echo __ID_OK__`,
    { root: true },
  );
  if (!r.stdout.includes('__ID_OK__'))
    throw new Error(r.stderr.trim() || tr('Сервер не ответил', 'The server did not answer'));
  return r.stdout.match(/^id=([\w-]+)/m)?.[1] ?? deployId(path);
}

const notJob = (id: string) => (l: string) => !l.trimEnd().endsWith(`# sm-deploy:${id}`);

export function enableDeploy(server: Server, path: string, cfg: DeployConfig) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  if (/[\n\r]/.test(cfg.command))
    throw new Error(tr('Команда должна быть одной строкой', 'The command must be one line'));
  const id = deployId(path);
  const file = `${DEPLOY_DIR}/${id}.sh`;
  const script = deployScript(path, cfg.command.trim());
  return logged(server, tr(`Автодеплой ${path}`, `Autodeploy ${path}`), async () => {
    const old = await currentId(server, path);
    const r = await runShell(
      server,
      // The log has the commands' output, the command may have secrets: root only.
      `umask 077; mkdir -p ${DEPLOY_DIR} ${DEPLOY_LOG_DIR} && chmod 700 ${DEPLOY_DIR} ${DEPLOY_LOG_DIR} && echo ${base64Encode(script)} | base64 -d > ${file}.new && sh -n ${file}.new && chmod 700 ${file}.new && mv ${file}.new ${file} && echo __DONE__`,
      { root: true },
    );
    if (!r.stdout.includes('__DONE__'))
      throw new Error(
        r.stderr.trim().split('\n').slice(-3).join('\n') || tr('Не получилось', "Didn't work"),
      );
    await startCron(server);
    await editCrontab(server, 'root', (lines) => [
      ...lines.filter(notJob(id)).filter(notJob(old)),
      cronLine(id, cfg.every),
    ]);
    if (old !== id) await runShell(server, `rm -f ${DEPLOY_DIR}/${old}.sh`, { root: true });
  });
}

export function disableDeploy(server: Server, path: string) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  return logged(server, tr(`Автодеплой выключен: ${path}`, `Autodeploy off: ${path}`), async () => {
    const id = await currentId(server, path);
    await editCrontab(server, 'root', (lines) => lines.filter(notJob(id)));
    await runShell(server, `rm -f ${DEPLOY_DIR}/${id}.sh ${DEPLOY_LOG_DIR}/${id}.log.err`, {
      root: true,
    });
  });
}

/** Runs the deploy script now; `force` runs the command even without new commits. */
export function runDeployNow(
  server: Server,
  path: string,
  force: boolean,
  onProgress?: (j: JobProgress) => void,
) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  return gitJob(
    server,
    tr(`Деплой ${path}`, `Deploy ${path}`),
    `${resolveId(path)}\nSM_MANUAL=1 ${force ? 'SM_FORCE=1 ' : ''}sh ${DEPLOY_DIR}/$ID.sh`,
    onProgress,
    { maxMinutes: 60 },
  );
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

/** Sets origin and its SSH command; puts the old ones back when fetch doesn't work with them. */
const SWITCH = String.raw`switch_origin() {
  OU=$(${G} remote get-url origin); OC=$(${G} config --local --get core.sshCommand)
  ${G} remote set-url origin "$1"
  if [ -n "$2" ]; then ${G} config core.sshCommand "$2"; else ${G} config --unset core.sshCommand; fi
  ${G} fetch -q origin 2>&1; rc=$?
  if [ $rc != 0 ]; then
    ${G} remote set-url origin "$OU"
    if [ -n "$OC" ]; then ${G} config core.sshCommand "$OC"; else ${G} config --unset core.sshCommand; fi
    echo "${tr('Проверка не прошла, адрес репозитория оставлен прежним', 'The check failed, the repository’s address is left as it was')}"
  fi
  own_git
  return $rc
}`;

/** Back to https with the account's token. The key stays in the forge's settings. */
export function removeDeployKey(
  server: Server,
  path: string,
  r: RemoteRef,
  onProgress?: (j: JobProgress) => void,
) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  return gitJob(
    server,
    tr(`Ключ развёртывания убран: ${r.slug}`, `Deploy key off: ${r.slug}`),
    `${GIT_ENV}
${OWN}
${SWITCH}
trap 'rm -f "$SMG" "$M"' EXIT
cd ${shq(path)} || exit 1
own_start
K=$(${G} config --local --get core.sshCommand | grep -oE '[^ "]*/\\.ssh/sm-deploy-[A-Za-z0-9-]+' | head -n 1)
switch_origin ${shq(`https://${r.host}/${r.slug}.git`)} "" || exit 1
[ -n "$K" ] && rm -f "$K" "$K.pub"
echo "${tr('Готово: репозиторий тянется по токену', 'Done: the repository pulls with the token')}"`,
    onProgress,
    { maxMinutes: 5 },
  );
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
  const script = `${GIT_ENV}
${OWN}
${SWITCH}
trap 'rm -f "$SMG" "$M"' EXIT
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
set +e
own_start
U=${shq(`git@${r.host.replace(/:\d+$/, '')}:${r.slug}.git`)}
${
  // A GitLab of one's own may listen for SSH on another port.
  r.forge === 'gitlab'
    ? `X=$(glab api --hostname ${shq(r.host)} "projects/${encodeURIComponent(r.slug)}" 2>/dev/null | grep -o '"ssh_url_to_repo":"[^"]*"' | head -n 1 | cut -d'"' -f4); [ -n "$X" ] && U=$X`
    : ':'
}
switch_origin "$U" "ssh -i $K -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new" || exit 1
echo "${tr('Готово: репозиторий тянется по ключу', 'Done: the repository pulls with the key')}"`;
  return gitJob(
    server,
    tr(`Ключ развёртывания ${r.slug}`, `Deploy key ${r.slug}`),
    script,
    onProgress,
    {
      maxMinutes: 5,
    },
  );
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
    ? `${HOME}; timeout 30 gh api --hostname ${shq(r.host)} "repos/${r.slug}/releases?per_page=30" --jq 'map({tag_name,name,published_at,created_at,prerelease,draft,html_url,assets:(.assets|map({name,size,download_count}))})' 2>&1`
    : `${HOME}; timeout 30 glab api --hostname ${shq(r.host)} "projects/${enc}/releases?per_page=30" 2>&1`;
}

export function parseReleases(forge: Forge, stdout: string): Release[] {
  const i = stdout.indexOf('[');
  if (i < 0)
    throw new Error(
      forgeError(stdout) || tr('Не удалось получить релизы', 'Could not get releases'),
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
const EXTRACT = String.raw`# What is there already may be in use: it stays, the new one goes next to it.
[ -e "$X" ] && X="$X-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$X.sm-tmp"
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
mv "$S" "$X"; rm -rf "$X.sm-tmp"
echo "__DIR__$X"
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
  let lines: string[] = [];
  try {
    const job = await runJob(
      server,
      tr(`Релиз ${tag}: ${asset}`, `Release ${tag}: ${asset}`),
      script,
      (j) => {
        lines = j.lines;
        onProgress?.(j);
      },
      { maxMinutes: 60 },
    );
    lines = job.lines;
  } catch (e) {
    const text = lines.join('\n');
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
    throw e;
  }
  return opts.extract && isArchive(asset)
    ? (lines.find((l) => l.startsWith('__DIR__'))?.slice(7) ?? extractDir(dir, asset))
    : `${dir.replace(/\/+$/, '')}/${asset}`;
}
