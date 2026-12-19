/**
 * GitHub and GitLab on the server: gh / glab install, token login and
 * logout, the account's repositories, git repositories on the server
 * (status, pull, branches, log), CI runs and pull/merge requests.
 *
 * Everything runs as root (like Docker), so credentials live in root's home
 * and git works on repositories of any owner (GIT_ENV); what git wrote as root
 * gets the directory's owner back, and nothing else in the folder is touched:
 * databases and uploads often live there with owners of their own.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { composeCommand, composeScript, parseCompose, type ComposeProject } from './docker-tools';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { installScript } from './os-packages';
import type { ServerPlatform } from './platform';
import type { Server } from './servers';

export type Forge = 'github' | 'gitlab';

export const FORGE_NAME: Record<Forge, string> = { github: 'GitHub', gitlab: 'GitLab' };
export const FORGE_CLI: Record<Forge, string> = { github: 'gh', gitlab: 'glab' };
export const DEFAULT_HOST: Record<Forge, string> = { github: 'github.com', gitlab: 'gitlab.com' };

/** Where to create a token, with the scopes the app needs pre-selected. */
export function tokenUrl(forge: Forge, host: string) {
  const h = host || DEFAULT_HOST[forge];
  return forge === 'github'
    ? `https://${h}/settings/tokens/new?scopes=repo,read:org,workflow&description=ServerMonitor`
    : `https://${h}/-/user_settings/personal_access_tokens?name=ServerMonitor&scopes=api,write_repository`;
}

export const TOKEN_SCOPES: Record<Forge, string> = {
  github: 'repo, read:org, workflow',
  gitlab: 'api, write_repository',
};

const RE_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/i;
export const validHost = (h: string) => RE_HOST.test(h.trim());

export const G = 'git -c core.quotepath=off -c core.fsmonitor=false';
export const HOME = 'export HOME="${HOME:-/root}"';

/**
 * Root works on repositories of other users. `git -c safe.directory=*` is ignored by
 * patched older versions (Ubuntu 22.04), so it comes from a config file of our own that
 * includes root's. Remove "$SMG" at the end.
 */
export const GIT_ENV = String.raw`${HOME}
export GIT_TERMINAL_PROMPT=0
SMG=$(mktemp) && printf '[include]\n\tpath = "%s/git/config"\n[include]\n\tpath = "%s/.gitconfig"\n[safe]\n\tdirectory = *\n' "${'$'}{XDG_CONFIG_HOME:-$HOME/.config}" "$HOME" > "$SMG" && export GIT_CONFIG_GLOBAL="$SMG"`;
/** For commands that only read: don't even refresh the index. */
const READ = `${GIT_ENV}\nexport GIT_OPTIONAL_LOCKS=0\ntrap 'rm -f "$SMG"' EXIT`;

/**
 * Run in the repository: `own_start` before git, `own_git` after a fetch, `own_tree` after
 * files changed ("-o" — new ones too). Gives the folder's owner only what git has just
 * written as root. The whole folder must not be chown-ed: a database in ./data would lose
 * its files.
 */
export const OWN = String.raw`own_start() {
  O=$(stat -c %u:%g . 2>/dev/null || stat -f %u:%g .)
  GD=$(${G} rev-parse --git-common-dir 2>/dev/null); GO=$(stat -c %u:%g "$GD" 2>/dev/null || stat -f %u:%g "$GD")
  M=
  case "$O" in 0:*) ;; *) M=$(mktemp); sleep 1 ;; esac
  export O M
}
own_git() { case "$GO" in 0:*|"") ;; *) find "$GD" -user 0 -exec chown -h "$GO" {} + 2>/dev/null ;; esac; true; }
own_tree() {
  own_git
  [ -n "$M" ] || return 0
  ${G} ls-files -z -c $1 --exclude-standard | xargs -0 sh -c 'for f do
    [ -h "$f" ] && { chown -h "$O" "$f"; continue; }
    [ -O "$f" ] && [ "$f" -nt "$M" ] || continue
    chown -h "$O" "$f"
    d=$(dirname "$f")
    while [ "$d" != . ] && [ -O "$d" ] && [ "$d" -nt "$M" ]; do chown -h "$O" "$d"; d=$(dirname "$d"); done
  done' sh
  rm -f "$M"
}`;

// ---------- status ----------

export type ForgeAccount = {
  host: string;
  /** null: could not be checked; `bad`: the forge refused the token. */
  user: string | null;
  bad?: boolean;
};
export type ForgeState = { installed: boolean; version: string; accounts: ForgeAccount[] };
export type GitStatus = {
  git: string;
  github: ForgeState;
  gitlab: ForgeState;
};

/** Hosts gh / glab have a login for. */
const HOSTS = String.raw`gh_hosts() { sed -n 's/^\([^ #][^:]*\(:[0-9]*\)\{0,1\}\):[[:space:]]*$/\1/p' "${'$'}{GH_CONFIG_DIR:-$HOME/.config/gh}/hosts.yml" 2>/dev/null; }
LC="${'$'}{GLAB_CONFIG_DIR:-$HOME/.config/glab-cli}/config.yml"
glab_hosts() {
  awk '/^hosts:/{f=1;next} f&&/^[^ ]/{f=0} f&&/^    [^ #].*:[[:space:]]*$/{sub(/^ +/,"");sub(/:[[:space:]]*$/,"");print}' "$LC" 2>/dev/null | while read -r h; do
    grep -A8 "^    $h:" "$LC" | grep -qE '^ +token: *[^ ]' && echo "$h"
  done
}`;

/** CLI versions and logged-in hosts (with the user name, checked online). */
export const GIT_STATUS_COMMAND = String.raw`${HOME}
${HOSTS}
command -v git >/dev/null 2>&1 && echo "git=$(git --version | awk '{print $3}')"
if command -v gh >/dev/null 2>&1; then
  echo "gh=$(gh --version 2>/dev/null | head -n 1 | awk '{print $3}')"
  for h in $(gh_hosts); do
    if o=$(timeout 15 gh api --hostname "$h" user --jq .login 2>&1); then echo "gh_host=$h $o"
    else echo "gh_host=$h"; case "$o" in *401*|*redential*) echo "gh_bad=$h" ;; esac; fi
  done
fi
if command -v glab >/dev/null 2>&1; then
  echo "glab=$(glab --version 2>/dev/null | head -n 1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)"
  for h in $(glab_hosts); do
    o=$(timeout 15 glab api --hostname "$h" user 2>&1); u=$(printf '%s' "$o" | grep -o '"username":"[^"]*"' | head -n 1 | cut -d'"' -f4)
    echo "glab_host=$h $u"
    [ -n "$u" ] || case "$o" in *401*) echo "glab_bad=$h" ;; esac
  done
fi
echo __GIT_OK__`;

export function parseGitStatus(stdout: string): GitStatus {
  if (!stdout.includes('__GIT_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const val = (k: string) => stdout.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const accounts = (k: string): ForgeAccount[] =>
    [...stdout.matchAll(new RegExp(`^${k}_host=(\\S+) ?(\\S*)`, 'gm'))].map((m) => ({
      host: m[1],
      user: m[2] || null,
      ...(stdout.replace(/\r/g, '').split('\n').includes(`${k}_bad=${m[1]}`) && { bad: true }),
    }));
  return {
    git: val('git'),
    github: { installed: /^gh=/m.test(stdout), version: val('gh'), accounts: accounts('gh') },
    gitlab: {
      installed: /^glab=/m.test(stdout),
      version: val('glab'),
      accounts: accounts('glab'),
    },
  };
}

// ---------- install ----------

const GIT_TOOLS = 'git ca-certificates curl tar';
const GIT_PKG = {
  apt: GIT_TOOLS,
  dnf: 'git curl tar',
  yum: 'git curl tar',
  apk: GIT_TOOLS,
  pacman: GIT_TOOLS,
  zypper: GIT_TOOLS,
  pkg: 'git curl ca_root_nss',
};

export function installGit(
  server: Server,
  p: ServerPlatform | undefined,
  onProgress?: (j: JobProgress) => void,
) {
  return runJob(
    server,
    tr('Установка git', 'Install git'),
    `set -e\n${installScript(p, GIT_PKG, { what: 'git' })}\ngit --version`,
    onProgress,
    { maxMinutes: 15 },
  );
}

/**
 * Installs git and the CLI: the system package when there is one, else the
 * release tarball for the server's CPU, checked against the release's
 * checksums, into /usr/local/bin.
 */
export function installForgeScript(p: ServerPlatform | undefined, forge: Forge) {
  const cli = FORGE_CLI[forge];
  const pkgs =
    forge === 'github'
      ? 'apk:github-cli pacman:github-cli pkg:gh dnf:gh zypper:gh'
      : 'apk:glab pacman:glab pkg:glab';
  return String.raw`set -e
echo "==> git"
if ! command -v git >/dev/null 2>&1; then
  ${installScript(p, GIT_PKG, { what: 'git' })}
fi
echo "==> ${cli}"
PM=""
for x in apk pacman pkg dnf zypper; do command -v $x >/dev/null 2>&1 && { PM=$x; break; }; done
NAME=""
for e in ${pkgs}; do case "$e" in "$PM":*) NAME=$(echo "$e" | cut -d: -f2) ;; esac; done
if [ -n "$NAME" ]; then
  case "$PM" in
    apk) apk add -q "$NAME" || NAME="" ;;
    pacman) pacman -S --noconfirm "$NAME" || NAME="" ;;
    pkg) pkg install -y "$NAME" || NAME="" ;;
    dnf) dnf install -y -q "$NAME" || NAME="" ;;
    zypper) zypper -n install "$NAME" || NAME="" ;;
  esac
fi
if ! command -v ${cli} >/dev/null 2>&1; then
  case "$(uname -m)" in
    x86_64|amd64) A=amd64 ;;
    aarch64|arm64) A=arm64 ;;
    armv7l|armv6l) A=armv6 ;;
    i386|i686) A=386 ;;
    *) echo "${tr('Нет сборки для процессора', 'No build for the CPU')} $(uname -m)"; exit 1 ;;
  esac
  OS=$(uname -s | tr 'A-Z' 'a-z')
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  # curl or wget, whichever the server has.
  get() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"; else wget -qO- "$1"; fi; }
  save() { if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$1" "$2"; else wget -qO "$1" "$2"; fi; }
  command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || { echo "${tr('Нет curl и wget — поставьте curl', 'Neither curl nor wget — install curl')}"; exit 1; }
  ${
    forge === 'github'
      ? String.raw`V=$(get https://api.github.com/repos/cli/cli/releases/latest | grep -o '"tag_name": *"v[^"]*"' | head -n 1 | grep -o '[0-9][0-9.]*')
  [ -n "$V" ] || { echo "${tr('Не удалось узнать последнюю версию gh', 'Could not get the latest gh version')}"; exit 1; }
  F=$(printf 'gh_%s_%s_%s.tar.gz' "$V" "$OS" "$A")
  BASE="https://github.com/cli/cli/releases/download/v$V"
  SUMS=$(printf 'gh_%s_checksums.txt' "$V")`
      : String.raw`V=$(get "https://gitlab.com/api/v4/projects/34675721/releases?per_page=1" | grep -o '"tag_name":"v[^"]*"' | head -n 1 | grep -o '[0-9][0-9.]*')
  [ -n "$V" ] || { echo "${tr('Не удалось узнать последнюю версию glab', 'Could not get the latest glab version')}"; exit 1; }
  F=$(printf 'glab_%s_%s_%s.tar.gz' "$V" "$OS" "$A")
  BASE="https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/packages/generic/glab/$V"
  SUMS="checksums.txt"`
  }
  echo "${tr('Скачиваю', 'Downloading')} $F"
  save "$T/$F" "$BASE/$F" || { echo "${tr('Не скачался', 'Could not download')} $F — ${tr('для этой системы может не быть сборки', 'there may be no build for this system')}"; exit 1; }
  save "$T/sums" "$BASE/$SUMS" || { echo "${tr('Не скачался список контрольных сумм', 'Could not download the checksums')}"; exit 1; }
  W=$(awk -v f="$F" '{ n = $2; sub(/^\*/, "", n) } n == f { print $1; exit }' "$T/sums")
  if command -v sha256sum >/dev/null 2>&1; then H=$(sha256sum "$T/$F" | awk '{print $1}')
  elif command -v sha256 >/dev/null 2>&1; then H=$(sha256 -q "$T/$F")
  else H=$(openssl dgst -sha256 "$T/$F" | awk '{print $NF}'); fi
  [ -n "$W" ] && [ "$W" = "$H" ] || { echo "${tr('Контрольная сумма не совпала — не ставлю', 'Checksum mismatch — not installing')}"; exit 1; }
  tar -xzf "$T/$F" -C "$T" || { echo "${tr('Архив не распаковался', 'The archive did not extract')}"; exit 1; }
  B=$(find "$T" -type f -name ${cli} -path '*bin*' | head -n 1)
  [ -n "$B" ] || { echo "${tr('В архиве нет', 'Not in the archive:')} ${cli}"; exit 1; }
  install -m 0755 "$B" /usr/local/bin/${cli}
fi
${cli} --version | head -n 1`;
}

export async function installForge(
  server: Server,
  p: ServerPlatform | undefined,
  forge: Forge,
  onProgress?: (j: JobProgress) => void,
) {
  await runJob(
    server,
    tr(`Установка ${FORGE_CLI[forge]}`, `Install ${FORGE_CLI[forge]}`),
    installForgeScript(p, forge),
    onProgress,
    { maxMinutes: 15 },
  );
}

// ---------- login / logout ----------

const clean = (s: string) =>
  s
    .replace(/__(RC|FAIL|LIST_OK)__\d*/g, '')
    .replace(/\b(gh[pousr]_|github_pat_|glpat-)[\w-]+/g, '$1***')
    .trim()
    .split('\n')
    .filter((l) => l.trim() && !/^\s*(!|hint:|tip:)/i.test(l))
    .slice(-3)
    .join('\n');

/** What gh / glab say about a refused login or request, in plain words. */
export function forgeError(raw: string): string {
  const scope = raw.match(/missing required scopes? ([^\n]+)/i)?.[1];
  if (scope)
    return tr(
      `Токену не хватает прав: ${scope.replace(/['"]/g, '')}. Создайте новый с этими правами.`,
      `The token lacks scopes: ${scope.replace(/['"]/g, '')}. Create a new one with them.`,
    );
  if (/\b401\b|bad credentials|unauthorized/i.test(raw))
    return tr(
      'Токен не подошёл: он неверный, отозван или просрочен.',
      'The token was refused: it is wrong, revoked or expired.',
    );
  if (/not accessible by personal access token|insufficient_scope|\b403\b/i.test(raw))
    return tr('У токена нет прав на это.', 'The token has no rights for this.');
  if (/no such host|could not resolve|dial tcp|i\/o timeout|connection refused/i.test(raw))
    return tr(
      'Сервер не может соединиться с этим адресом. Проверьте адрес и интернет на сервере.',
      'The server cannot reach this address. Check the address and the server’s internet.',
    );
  return clean(raw);
}

/** Git's own message, with what to do about it first. */
export function gitError(raw: string): string {
  const hint = /untracked working tree files would be overwritten/i.test(raw)
    ? tr(
        'На сервере уже лежат файлы, которые есть в новой версии. Переименуйте или уберите их.',
        'Files that come with the new version already exist on the server. Rename or move them.',
      )
    : /would be overwritten by/i.test(raw)
      ? tr(
          'Обновление меняет файлы, которые изменены на сервере. Отложите изменения и повторите.',
          'The update touches files changed on the server. Stash the changes and try again.',
        )
      : /not possible to fast-forward|diverg/i.test(raw)
        ? tr(
            'На сервере есть свои коммиты, которых нет в удалённой ветке. Их нужно объединить вручную в терминале.',
            'The server has commits that are not in the remote branch. Merge them by hand in the terminal.',
          )
        : /no tracking information|no upstream|not currently on a branch/i.test(raw)
          ? tr(
              'Ветка не связана с удалённой. Смените ветку на ту, что есть в удалённом репозитории.',
              'The branch has no remote one. Switch to a branch that exists in the remote repository.',
            )
          : /could not read username|authentication failed|invalid username|repository not found|access denied/i.test(
                raw,
              )
            ? tr(
                'Нет доступа к репозиторию. Войдите в GitHub или GitLab на экране раздела.',
                'No access to the repository. Log in to GitHub or GitLab on the section’s screen.',
              )
            : /permission denied \(publickey/i.test(raw)
              ? tr(
                  'SSH-ключ сервера не подходит к этому репозиторию.',
                  'The server’s SSH key has no access to this repository.',
                )
              : /host key verification failed/i.test(raw)
                ? tr(
                    'Ключ сервера с репозиторием не совпал с сохранённым в known_hosts.',
                    'The repository host’s key differs from the one in known_hosts.',
                  )
                : /could not resolve host|connection (refused|timed out)/i.test(raw)
                  ? tr(
                      'Сервер не может соединиться с адресом репозитория. Проверьте адрес и интернет на нём.',
                      'The server cannot reach the repository’s address. Check it and the server’s internet.',
                    )
                  : /conflict/i.test(raw)
                    ? tr(
                        'Изменения пересеклись. Конфликт отмечен прямо в файлах, отложенная копия сохранена.',
                        'The changes collide. The conflict is marked in the files; the stashed copy is kept.',
                      )
                    : '';
  // Git's reason is on its "fatal:" line; what follows is general advice.
  const why = raw
    .split('\n')
    .filter((l) => /^(fatal|error|ssh|CONFLICT)\b/i.test(l.trim()))
    .join('\n');
  const text = clean(why) || clean(raw);
  return hint ? `${hint}\n\n${text}` : text;
}

/** Runs a git job; its failure is explained from the whole output, not only the last lines. */
export async function gitJob(
  server: Server,
  title: string,
  script: string,
  onProgress?: (j: JobProgress) => void,
  opts: { maxMinutes?: number } = {},
) {
  let last: JobProgress | undefined;
  try {
    return await runJob(
      server,
      title,
      script,
      (j) => {
        last = j;
        onProgress?.(j);
      },
      opts,
    );
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    throw new Error(gitError(last?.done ? last.lines.join('\n') : text) || text);
  }
}

/** Token over stdin; also makes git use the CLI for https credentials. */
export function forgeLogin(server: Server, forge: Forge, host: string, token: string) {
  const h = (host || DEFAULT_HOST[forge]).trim().toLowerCase();
  if (!validHost(h)) throw new Error(tr('Некорректный адрес', 'Invalid address'));
  if (!token.trim()) throw new Error(tr('Нужен токен', 'A token is required'));
  const stdin = `printf %s ${base64Encode(token.trim())} | base64 -d`;
  const cmd =
    forge === 'github'
      ? `${HOME}; ${stdin} | gh auth login --hostname ${shq(h)} --git-protocol https --with-token 2>&1 && gh auth setup-git --hostname ${shq(h)} 2>&1; echo "__RC__$?"`
      : // glab keeps any token without checking it.
        `${HOME}; umask 077; ${stdin} | glab auth login --hostname ${shq(h)} --git-protocol https --stdin 2>&1 && { R=$(timeout 30 glab api --hostname ${shq(h)} user 2>&1) || { echo "$R"; glab auth logout --hostname ${shq(h)} >/dev/null 2>&1; false; }; } && { f="$HOME/.git-credentials"; touch "$f"; grep -v "@${h}\$" "$f" > "$f.sm" 2>/dev/null; mv "$f.sm" "$f"; printf 'https://oauth2:%s@%s\\n' "$(${stdin})" ${shq(h)} >> "$f"; git config --global --replace-all credential.https://${h}.helper store; } 2>&1; echo "__RC__$?"`;
  return logged(
    server,
    tr(`Вход в ${FORGE_NAME[forge]} (${h})`, `Log in to ${FORGE_NAME[forge]} (${h})`),
    async () => {
      const r = await runShell(server, cmd, { root: true });
      const rc = Number(r.stdout.match(/__RC__(\d+)/)?.[1] ?? 1);
      if (rc !== 0)
        throw new Error(
          forgeError(r.stdout.split(token.trim()).join('***')) ||
            tr('Вход не удался', 'Login failed'),
        );
    },
  );
}

/** Shell functions forgetting one host: every account of it and git's helper. */
const LOGOUT = String.raw`${HOSTS}
gh_out() {
  HY="${'$'}{GH_CONFIG_DIR:-$HOME/.config/gh}/hosts.yml"
  # Several accounts on one host: gh wants each by name.
  U=$(awk -v h="$1:" '$0==h{f=1;next} /^[^ ]/{f=0} f&&/^    users:/{u=1;next} f&&/^    [^ ]/{u=0} u&&/^        [^ ][^:]*:/{sub(/^ +/,"");sub(/:.*/,"");print}' "$HY" 2>/dev/null)
  if [ -n "$U" ]; then for u in $U; do gh auth logout --hostname "$1" --user "$u" 2>&1; done; else gh auth logout --hostname "$1" 2>&1; fi
  for x in "$1" "gist.$1"; do git config --global --unset-all "credential.https://$x.helper" 2>/dev/null; done
  ! gh_hosts | grep -qxF "$1"
}
glab_out() {
  glab auth logout --hostname "$1" 2>&1
  f="$HOME/.git-credentials"; umask 077
  [ -f "$f" ] && { grep -vF "@$1" "$f" > "$f.sm"; mv "$f.sm" "$f"; }
  git config --global --unset-all "credential.https://$1.helper" 2>/dev/null
  ! glab_hosts | grep -qxF "$1"
}`;

export function forgeLogout(server: Server, forge: Forge, host: string) {
  if (!validHost(host)) throw new Error(tr('Некорректный адрес', 'Invalid address'));
  return logged(
    server,
    tr(`Выход из ${FORGE_NAME[forge]} (${host})`, `Log out of ${FORGE_NAME[forge]} (${host})`),
    async () => {
      const r = await runShell(
        server,
        `${HOME}\n${LOGOUT}\n${FORGE_CLI[forge]}_out ${shq(host)} && echo __OUT_OK__`,
        { root: true },
      );
      if (!r.stdout.includes('__OUT_OK__'))
        throw new Error(clean(r.stdout) || tr('Выйти не получилось', 'Could not log out'));
    },
  );
}

/**
 * Removes gh / glab: its package or the binary we put in /usr/local/bin, and
 * (optionally) its login data: config folder and our git credential lines.
 */
export function uninstallForge(server: Server, forge: Forge, withLogin: boolean) {
  const cli = FORGE_CLI[forge];
  const conf = forge === 'github' ? '"$HOME/.config/gh"' : '"$HOME/.config/glab-cli"';
  const login = withLogin
    ? `${LOGOUT}
for h in $(${cli}_hosts); do ${cli}_out "$h" >/dev/null; done
rm -rf ${conf}`
    : '';
  const pkg = forge === 'github' ? 'gh github-cli' : 'glab';
  const cmd = `${HOME}
${login}
for p in ${pkg}; do
  if command -v dpkg >/dev/null 2>&1 && dpkg -s $p >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq $p >/dev/null 2>&1
  elif command -v rpm >/dev/null 2>&1 && rpm -q $p >/dev/null 2>&1; then (dnf remove -y -q $p || yum remove -y -q $p || zypper -n rm $p) >/dev/null 2>&1
  elif command -v apk >/dev/null 2>&1 && apk info -e $p >/dev/null 2>&1; then apk del -q $p
  elif command -v pacman >/dev/null 2>&1 && pacman -Q $p >/dev/null 2>&1; then pacman -R --noconfirm $p >/dev/null
  elif command -v pkg >/dev/null 2>&1 && pkg info -e $p >/dev/null 2>&1; then pkg delete -y $p >/dev/null; fi
done
rm -f /usr/local/bin/${cli}
command -v ${cli} >/dev/null 2>&1 && { echo "${tr('Остался', 'Still present:')} $(command -v ${cli})"; exit 1; }
echo __RM_OK__`;
  return logged(server, tr(`${cli} удалён`, `${cli} removed`), async () => {
    const r = await runShell(server, cmd, { root: true });
    if (!r.stdout.includes('__RM_OK__'))
      throw new Error(
        r.stdout.trim().split('\n').slice(-3).join('\n') ||
          tr('Не удалось удалить', 'Could not remove'),
      );
  });
}

// ---------- account repositories ----------

export type RemoteRepo = {
  /** owner/name (GitLab: full path with groups). */
  path: string;
  description: string;
  private: boolean;
  updated: number;
  url: string;
};

/** Up to 300 repositories the account can reach: its own, shared ones and organizations'. */
export function remoteReposCommand(forge: Forge, host: string) {
  const h = shq(host);
  const get =
    forge === 'github'
      ? `gh api --hostname ${h} "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=$p" --jq '.[]|{nameWithOwner:.full_name,description,isPrivate:.private,updatedAt:.pushed_at,url:.html_url}'`
      : `glab api --hostname ${h} "projects?membership=true&simple=true&per_page=100&order_by=last_activity_at&page=$p"`;
  const count = forge === 'github' ? `grep -c '^{'` : `grep -o '"path_with_namespace":' | wc -l`;
  return `${HOME}
for p in 1 2 3; do
  o=$(timeout 30 ${get} 2>&1); rc=$?
  printf '%s\\n' "$o"
  [ $rc = 0 ] || { echo "__FAIL__$rc"; break; }
  [ "$(printf '%s\\n' "$o" | ${count})" -ge 100 ] || break
done
echo __LIST_OK__`;
}

/** JSON rows in a CLI's output: one array, an array per line, or an object per line. */
function jsonRows(text: string): Record<string, unknown>[] | null {
  const start = text.search(/^\s*[[{]/m);
  if (start < 0) return null;
  try {
    const all = JSON.parse(text.slice(start)) as unknown;
    if (Array.isArray(all)) return all as Record<string, unknown>[];
  } catch {
    // line by line below
  }
  let found = false;
  const rows = text.split('\n').flatMap((l): Record<string, unknown>[] => {
    if (!/^\s*[[{]/.test(l)) return [];
    try {
      const v = JSON.parse(l) as Record<string, unknown> | Record<string, unknown>[];
      // {"message":"401 Unauthorized"} is an error, not a row.
      if (!Array.isArray(v) && 'message' in v) return [];
      found = true;
      return Array.isArray(v) ? v : [v];
    } catch {
      return [];
    }
  });
  return found ? rows : null;
}

export function parseRemoteRepos(forge: Forge, stdout: string): RemoteRepo[] {
  const text = stdout.replace(/\r/g, '');
  const body = text.replace(/__(FAIL__\d+|LIST_OK__)\s*/g, '');
  const rows = jsonRows(body);
  if (!rows && (text.includes('__FAIL__') || !text.includes('__LIST_OK__') || body.trim()))
    throw new Error(forgeError(body) || tr('Не удалось получить список', 'Could not get the list'));
  if (forge === 'github')
    return (rows ?? []).map((r) => ({
      path: String(r.nameWithOwner ?? r.fullName ?? ''),
      description: String(r.description ?? ''),
      private: !!r.isPrivate,
      updated: Date.parse(String(r.updatedAt ?? '')) || 0,
      url: String(r.url ?? ''),
    }));
  return (rows ?? []).map((r) => ({
    path: String(r.path_with_namespace ?? ''),
    description: String(r.description ?? ''),
    private: r.visibility !== 'public',
    updated: Date.parse(String(r.last_activity_at ?? '')) || 0,
    url: String(r.web_url ?? ''),
  }));
}

// ---------- repositories on the server ----------

export type LocalRepo = {
  path: string;
  branch: string;
  remote: string;
  /** Changed files, new ones included. */
  dirty: number;
  /** How many of them git doesn't track: they don't get in the way of a pull. */
  untracked: number;
  ahead: number;
  behind: number;
  /** -1: no upstream. */
  hasUpstream: boolean;
  lastCommit: number;
  subject: string;
  compose: boolean;
};

export const SEARCH_DIRS = ['/opt', '/srv', '/var/www', '/home', '/root', '/usr/local/src'];

const repoInfo = String.raw`d="$1"
b=$(${G} -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null)
r=$(${G} -C "$d" remote get-url origin 2>/dev/null | sed -E 's#://[^/@]+@#://#')
n=$(${G} -C "$d" status --porcelain 2>/dev/null | awk '/^\?\?/{u++} END{print NR+0"/"u+0}')
ab=$(${G} -C "$d" rev-list --left-right --count 'HEAD...@{u}' 2>/dev/null | tr '\t' ' ')
lc=$(${G} -C "$d" log -1 --format='%ct %s' 2>/dev/null)
c=0; for f in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do [ -f "$d/$f" ] && c=1; done
[ -n "$ab" ] || ab=-
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$d" "$b" "$r" "$n" "$ab" "$c" "$lc"`;

export const LOCAL_REPOS_COMMAND = String.raw`${READ}
command -v git >/dev/null 2>&1 || { echo __NOGIT__; exit 0; }
info() { ${repoInfo}
}
{ for base in ${SEARCH_DIRS.join(' ')}; do
  [ -d "$base" ] || continue
  # Hidden folders hold tools' own copies (.nvm, .oh-my-zsh), not projects.
  timeout 20 find "$base" -maxdepth 4 \( -name node_modules -o -name vendor \) -prune -o -name .git -print -prune -o -name '.?*' -prune 2>/dev/null
done | sed 's#/\.git$##'
# Where running compose projects live, whatever the folder.
docker ps -a --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null | sort -u | while read -r d; do [ -d "$d" ] && ${G} -C "$d" rev-parse --show-toplevel 2>/dev/null; done
} | sort -u | head -n 100 | while read -r d; do info "$d"; done
echo __REPOS_OK__`;

function parseRepoLine(l: string): LocalRepo | null {
  // The commit subject is last and may itself contain tabs.
  const [path, branch, remote, dirty, ab, compose, ...rest] = l.replace(/\r$/, '').split('\t');
  const last = rest.join('\t');
  if (!path?.startsWith('/')) return null;
  const [ahead, behind] = ab && ab !== '-' ? ab.split(' ').map(Number) : [0, 0];
  const sp = (last ?? '').indexOf(' ');
  return {
    path,
    branch: branch || '?',
    remote: remote ?? '',
    dirty: parseInt(dirty, 10) || 0,
    untracked: Number(dirty?.split('/')[1]) || 0,
    ahead: ahead || 0,
    behind: behind || 0,
    hasUpstream: !!ab && ab !== '-',
    lastCommit: Number(sp > 0 ? last.slice(0, sp) : last) || 0,
    subject: sp > 0 ? last.slice(sp + 1) : '',
    compose: compose === '1',
  };
}

export function parseLocalRepos(stdout: string): LocalRepo[] | null {
  if (stdout.includes('__NOGIT__')) return null;
  if (!stdout.includes('__REPOS_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  return stdout
    .replace(/\r/g, '')
    .split('\n')
    .map(parseRepoLine)
    .filter((r): r is LocalRepo => !!r);
}

export const validPath = (p: string) => /^\/[^\0\n'"`$\\]*$/.test(p) && !/\/\.\.(\/|$)/.test(p);

// ---------- one repository ----------

export type RepoDetails = {
  repo: LocalRepo;
  changes: { code: string; file: string }[];
  log: { hash: string; time: number; author: string; subject: string }[];
  branches: { name: string; current: boolean; remote: boolean }[];
  stashes: number;
};

export function repoDetailsCommand(path: string) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  const d = shq(path);
  return String.raw`${READ}
info() { ${repoInfo}
}
[ -e ${d}/.git ] || { echo __NOREPO__; exit 0; }
echo "@@INFO"; info ${d}
echo "@@CHANGES"; ${G} -C ${d} status --porcelain 2>/dev/null | head -n 200
echo "@@LOG"; ${G} -C ${d} log -30 --format='%h%x09%ct%x09%an%x09%s' 2>/dev/null
echo "@@BRANCHES"; ${G} -C ${d} branch -a --sort=-committerdate --format='%(HEAD)%09%(refname)' 2>/dev/null | head -n 100
echo "@@STASH"; ${G} -C ${d} stash list 2>/dev/null | wc -l | tr -d ' '
echo __REPO_OK__`;
}

export function parseRepoDetails(stdout: string): RepoDetails | null {
  if (stdout.includes('__NOREPO__')) return null;
  if (!stdout.includes('__REPO_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const lines = stdout.replace(/\r/g, '').split('\n');
  // A section runs from its @@NAME line to the next @@ marker or the end marker;
  // an empty section is just two markers in a row.
  const sec = (name: string) => {
    const i = lines.indexOf(`@@${name}`);
    if (i < 0) return [];
    const out: string[] = [];
    for (const l of lines.slice(i + 1)) {
      if (/^@@[A-Z]+$/.test(l) || l === '__REPO_OK__') break;
      if (l.length) out.push(l);
    }
    return out;
  };
  // git status quotes names with spaces or special characters: "a b.txt".
  const unquote = (f: string) => {
    const m = f.match(/^"(.*)"$/);
    if (!m) return f;
    // C-style escapes; \ooo are UTF-8 bytes, decoded together through percent-encoding.
    const C: Record<string, string> = {
      n: '\n',
      t: '\t',
      '"': '"',
      '\\': '\\',
      a: '\x07',
      b: '\b',
      f: '\f',
      r: '\r',
      v: '\v',
    };
    const enc = m[1].replace(/\\([0-7]{3}|.)|([^\\])/gu, (_, e?: string, lit?: string) =>
      lit !== undefined
        ? encodeURIComponent(lit)
        : e!.length === 3
          ? `%${parseInt(e!, 8).toString(16).padStart(2, '0')}`
          : encodeURIComponent(C[e!] ?? e!),
    );
    try {
      return decodeURIComponent(enc);
    } catch {
      return m[1];
    }
  };
  const repo = parseRepoLine(sec('INFO')[0] ?? '');
  if (!repo)
    throw new Error(tr('Не удалось прочитать репозиторий', 'Could not read the repository'));
  return {
    repo,
    changes: sec('CHANGES').map((l) => ({
      code: l.slice(0, 2).trim() || '?',
      // A rename reads "old -> new"; each side may be quoted.
      file: l.slice(3).split(' -> ').map(unquote).join(' -> '),
    })),
    log: sec('LOG').map((l) => {
      const [hash, t, author, ...s] = l.split('\t');
      return { hash, time: Number(t) || 0, author, subject: s.join('\t') };
    }),
    branches: sec('BRANCHES')
      .map((l) => {
        const [head, ref] = l.split('\t');
        const remote = ref?.startsWith('refs/remotes/');
        const name = (ref ?? '').replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, '');
        return { name, current: head === '*', remote };
      })
      .filter((b) => b.name && !b.name.endsWith('/HEAD')),
    stashes: Number(sec('STASH')[0]) || 0,
  };
}

export type RepoAction =
  | { kind: 'fetch' }
  | { kind: 'pull' }
  | { kind: 'switch'; branch: string }
  | { kind: 'stash' }
  | { kind: 'stash-pop' }
  | { kind: 'compose-up'; project?: ComposeProject };

// Any name git allows, less what a shell could take for its own.
const RE_BRANCH = /^(?!-)[^\s~^:?*[\]\\'"`$;&|<>()\0-\x1f]+$/;

/** Compose projects started from the repository's folder (or a folder in it). */
export const projectsIn = (path: string, all: ComposeProject[]) =>
  all.filter((p) =>
    [...p.files, p.dir ?? ''].some(
      (f) => f === path || f.startsWith(`${path.replace(/\/$/, '')}/`),
    ),
  );

export const composeProjects = (stdout: string) => parseCompose(stdout);
export const COMPOSE_PROJECTS_COMMAND = composeCommand();

export function repoActionScript(path: string, a: RepoAction) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  if (a.kind === 'compose-up')
    return `${HOME}\necho "==> docker compose up -d --build"\n${
      a.project
        ? composeScript(a.project, ['up -d --build'])
        : `cd ${shq(path)} && docker compose up -d --build 2>&1`
    }`;
  /** `tree`: how to find the files git wrote; null: only .git changes. */
  const git = (title: string, cmd: string, tree: string | null, after = '') => `${GIT_ENV}
${OWN}
trap 'rm -f "$SMG" "$M"' EXIT
cd ${shq(path)} || exit 1
own_start
echo "==> ${title}"
rc=0
${cmd} || rc=$?
${tree == null ? 'own_git' : `own_tree ${tree}`}${after ? `\n[ $rc = 0 ] && ${after}` : ''}
exit $rc`;
  switch (a.kind) {
    case 'fetch':
      return git('git fetch', `${G} fetch --all --prune 2>&1`, null);
    case 'pull':
      return git('git pull', `${G} pull --ff-only 2>&1`, '', `${G} log -1 --format='%h %s' 2>&1`);
    case 'switch': {
      if (!RE_BRANCH.test(a.branch)) throw new Error(tr('Некорректная ветка', 'Invalid branch'));
      const local = a.branch.replace(/^origin\//, '');
      return git(
        `git switch ${local}`,
        `if ${G} switch -h 2>&1 | grep -q usage; then ${G} switch ${shq(local)} 2>&1; else ${G} checkout ${shq(local)} 2>&1; fi`,
        '',
      );
    }
    case 'stash':
      // Without -u: an untracked folder may be a running database's data.
      return git(
        'git stash',
        `${G} stash push -m "ServerMonitor $(date '+%Y-%m-%d %H:%M')" 2>&1`,
        '',
      );
    case 'stash-pop':
      return git('git stash pop', `${G} stash pop 2>&1`, '-o');
  }
}

export function repoAction(
  server: Server,
  path: string,
  a: RepoAction,
  onProgress?: (j: JobProgress) => void,
) {
  const label: Record<RepoAction['kind'], string> = {
    fetch: tr('Обновить статус', 'Fetch'),
    pull: tr('Подтянуть изменения', 'Pull'),
    switch: tr('Сменить ветку', 'Switch branch'),
    stash: tr('Отложить изменения', 'Stash changes'),
    'stash-pop': tr('Вернуть изменения', 'Restore changes'),
    'compose-up': tr('Пересобрать и запустить', 'Rebuild and start'),
  };
  return (a.kind === 'compose-up' ? runJob : gitJob)(
    server,
    `${label[a.kind]}: ${path.split('/').pop()}`,
    repoActionScript(path, a),
    onProgress,
    { maxMinutes: a.kind === 'compose-up' ? 60 : 10 },
  );
}

// ---------- clone ----------

export function cloneTarget(dir: string, repo: string) {
  const name = repo
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split(/[/:]/)
    .pop()!
    .replace(/[^A-Za-z0-9._-]/g, '-');
  return `${dir.replace(/\/+$/, '')}/${name}`;
}

const RE_URL = /^(https?:\/\/[^\s'"`$\\]+|git@[A-Za-z0-9.-]+:[^\s'"`$\\]+|ssh:\/\/[^\s'"`$\\]+)$/;
const RE_SLUG = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)+$/;

/** `source`: an URL, or owner/name of the account's repo on `host`. */
export async function cloneRepo(
  server: Server,
  o: { forge?: Forge; host?: string; source: string; target: string; branch?: string },
  onProgress?: (j: JobProgress) => void,
) {
  // A link copied from a page inside the repository: …/owner/name/tree/main.
  const src = o.source
    .trim()
    .replace(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/(tree|blob|issues|pulls?|actions)\b.*$/, '$1')
    .replace(/^(https?:\/\/.+?)\/-\/.*$/, '$1');
  const target = o.target.trim();
  if (!validPath(target) || target === '/')
    throw new Error(tr('Некорректная папка', 'Invalid folder'));
  if (o.branch && !RE_BRANCH.test(o.branch))
    throw new Error(tr('Некорректная ветка', 'Invalid branch'));
  let url: string;
  if (RE_URL.test(src)) url = src;
  else if (RE_SLUG.test(src) && o.forge)
    url = `https://${o.host || DEFAULT_HOST[o.forge]}/${src}.git`;
  else
    throw new Error(
      tr('Укажите ссылку на репозиторий или владелец/имя', 'Enter a repository URL or owner/name'),
    );
  const script = `${GIT_ENV}
trap 'rm -f "$SMG"' EXIT
set -e
command -v git >/dev/null 2>&1 || { echo "${tr('На сервере нет git — поставьте его на экране GitHub / GitLab', 'No git on the server — install it on the GitHub / GitLab screen')}"; exit 1; }
# The first connection over SSH: nobody is here to say yes.
[ -n "$(git config --global --includes core.sshCommand)" ] || export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
T=${shq(target)}
if [ -e "$T" ] && [ -n "$(ls -A "$T" 2>/dev/null)" ]; then echo "${tr('Папка уже есть и не пустая', 'The folder exists and is not empty')}: $T"; exit 1; fi
mkdir -p "$(dirname "$T")"
echo "==> git clone"
${G} clone --progress ${o.branch ? `--branch ${shq(o.branch)} ` : ''}${shq(url)} "$T" 2>&1 | tr '\\r' '\\n' | grep -vE '^(remote: )?(Counting|Compressing|Receiving|Resolving|Enumerating|Updating files).*[0-9]+%' || true
[ -d "$T/.git" ] || { echo "${tr('Клонирование не удалось (нет доступа или неверная ссылка)', 'Clone failed (no access or a wrong URL)')}"; exit 1; }
P=$(dirname "$T"); O=$(stat -c %u:%g "$P" 2>/dev/null || stat -f %u:%g "$P"); [ "$O" = "0:0" ] || chown -R "$O" "$T"
cd "$T"; ${G} log -1 --format='%h %s'
for f in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do [ -f "$f" ] && echo "__COMPOSE__"; done
true`;
  // A token in the link must not get into the action log.
  const shown = src.replace(/:\/\/[^/@]+@/, '://');
  const job = await gitJob(
    server,
    tr(`Клонирование ${shown}`, `Clone ${shown}`),
    script,
    onProgress,
    {
      maxMinutes: 60,
    },
  );
  return { job, compose: job.lines.some((l) => l.includes('__COMPOSE__')) };
}

// ---------- CI and pull/merge requests ----------

/** The forge and owner/name for an https or ssh remote URL. */
export function parseRemote(
  remote: string,
  hosts: { github: string[]; gitlab: string[] },
): { forge: Forge; host: string; slug: string } | null {
  const m =
    remote.match(/^https?:\/\/([^/]+)\/(.+?)(\.git)?\/?$/) ??
    remote.match(/^git@([^:]+):(.+?)(\.git)?$/) ??
    remote.match(/^ssh:\/\/(?:[^@]+@)?([^/:]+)(?::\d+)?\/(.+?)(\.git)?$/);
  if (!m) return null;
  const host = m[1].toLowerCase();
  const slug = m[2];
  if (host === 'github.com' || hosts.github.includes(host)) return { forge: 'github', host, slug };
  if (host === 'gitlab.com' || hosts.gitlab.includes(host) || /gitlab/.test(host))
    return { forge: 'gitlab', host, slug };
  return null;
}

export type CiRun = {
  id: string;
  title: string;
  status: 'ok' | 'fail' | 'running' | 'other';
  label: string;
  branch: string;
  time: number;
  url: string;
};
export type MergeRequest = {
  id: number;
  title: string;
  author: string;
  branch: string;
  url: string;
  draft: boolean;
};

export function forgeInfoCommand(r: { forge: Forge; host: string; slug: string }) {
  const h = shq(r.host);
  const s = shq(r.slug);
  if (r.forge === 'github')
    return `${HOME}
echo "@@RUNS"; GH_HOST=${h} timeout 30 gh run list -R ${s} -L 15 --json databaseId,displayTitle,status,conclusion,headBranch,createdAt,url 2>&1
echo; echo "@@PRS"; GH_HOST=${h} timeout 30 gh pr list -R ${s} -L 20 --json number,title,author,headRefName,url,isDraft 2>&1
echo; echo __FORGE_OK__`;
  const enc = encodeURIComponent(r.slug);
  return `${HOME}
echo "@@RUNS"; timeout 30 glab api --hostname ${h} "projects/${enc}/pipelines?per_page=15" 2>&1
echo; echo "@@PRS"; timeout 30 glab api --hostname ${h} "projects/${enc}/merge_requests?state=opened&per_page=20" 2>&1
echo; echo __FORGE_OK__`;
}

export function parseForgeInfo(
  forge: Forge,
  stdout: string,
): { runs: CiRun[] | string; prs: MergeRequest[] | string } {
  stdout = stdout.replace(/\r/g, '');
  if (!stdout.includes('__FORGE_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const part = (name: string) =>
    (stdout.split(`@@${name}\n`)[1] ?? '').split(/\n@@|\n__FORGE_OK__/)[0].trim();
  const json = (t: string): Record<string, unknown>[] | string => {
    const i = t.indexOf('[');
    if (i < 0) return forgeError(t) || tr('Нет данных', 'No data');
    try {
      return JSON.parse(t.slice(i)) as Record<string, unknown>[];
    } catch {
      return forgeError(t) || tr('Нет данных', 'No data');
    }
  };
  const runsRaw = json(part('RUNS'));
  const prsRaw = json(part('PRS'));
  const st = (s: string, c: string): CiRun['status'] => {
    if (/^(success)$/.test(c) || s === 'success') return 'ok';
    if (/^(failure|timed_out|startup_failure)$/.test(c) || s === 'failed') return 'fail';
    if (/^(in_progress|queued|waiting|pending|requested|running|created|preparing)$/.test(s))
      return 'running';
    return 'other';
  };
  const runs =
    typeof runsRaw === 'string'
      ? runsRaw
      : runsRaw.map((r) =>
          forge === 'github'
            ? {
                id: String(r.databaseId),
                title: String(r.displayTitle ?? ''),
                status: st(String(r.status), String(r.conclusion ?? '')),
                label: String(r.conclusion || r.status || ''),
                branch: String(r.headBranch ?? ''),
                time: Date.parse(String(r.createdAt)) || 0,
                url: String(r.url ?? ''),
              }
            : {
                id: String(r.id),
                title: `#${r.id} ${String(r.source ?? '')}`.trim(),
                status: st(String(r.status), ''),
                label: String(r.status ?? ''),
                branch: String(r.ref ?? ''),
                time: Date.parse(String(r.created_at)) || 0,
                url: String(r.web_url ?? ''),
              },
        );
  const prs =
    typeof prsRaw === 'string'
      ? prsRaw
      : prsRaw.map((p) =>
          forge === 'github'
            ? {
                id: Number(p.number),
                title: String(p.title ?? ''),
                author: String((p.author as { login?: string })?.login ?? ''),
                branch: String(p.headRefName ?? ''),
                url: String(p.url ?? ''),
                draft: !!p.isDraft,
              }
            : {
                id: Number(p.iid),
                title: String(p.title ?? ''),
                author: String((p.author as { username?: string })?.username ?? ''),
                branch: String(p.source_branch ?? ''),
                url: String(p.web_url ?? ''),
                draft: !!p.draft,
              },
        );
  return { runs, prs };
}

const CI_LABEL: Record<string, string> = {
  success: tr('успешно', 'success'),
  failure: tr('ошибка', 'failed'),
  failed: tr('ошибка', 'failed'),
  cancelled: tr('отменён', 'cancelled'),
  canceled: tr('отменён', 'cancelled'),
  skipped: tr('пропущен', 'skipped'),
  timed_out: tr('вышло время', 'timed out'),
  startup_failure: tr('не запустился', 'did not start'),
  action_required: tr('ждёт подтверждения', 'needs approval'),
  in_progress: tr('выполняется', 'running'),
  running: tr('выполняется', 'running'),
  queued: tr('в очереди', 'queued'),
  pending: tr('в очереди', 'queued'),
  created: tr('в очереди', 'queued'),
  waiting: tr('ждёт', 'waiting'),
  manual: tr('запускается вручную', 'manual'),
};
export const ciLabel = (s: string) => CI_LABEL[s] ?? s;

/** Re-run the failed jobs of a run (GitHub) or retry a pipeline (GitLab). */
export function rerunCi(
  server: Server,
  r: { forge: Forge; host: string; slug: string },
  id: string,
) {
  if (!/^\d+$/.test(id)) throw new Error('bad id');
  const cmd =
    r.forge === 'github'
      ? `${HOME}; GH_HOST=${shq(r.host)} gh run rerun ${id} --failed -R ${shq(r.slug)} 2>&1; echo "__RC__$?"`
      : `${HOME}; glab api --hostname ${shq(r.host)} -X POST "projects/${encodeURIComponent(r.slug)}/pipelines/${id}/retry" 2>&1; echo "__RC__$?"`;
  return logged(server, tr(`Перезапуск CI ${r.slug}`, `Re-run CI ${r.slug}`), async () => {
    const res = await runShell(server, cmd, { root: true });
    if (!/__RC__0/.test(res.stdout))
      throw new Error(forgeError(res.stdout) || tr('Не получилось', "Didn't work"));
  });
}
