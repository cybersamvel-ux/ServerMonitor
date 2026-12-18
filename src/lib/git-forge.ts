/**
 * GitHub and GitLab on the server: gh / glab install, token login and
 * logout, the account's repositories, git repositories on the server
 * (status, pull, branches, log), CI runs and pull/merge requests.
 *
 * Everything runs as root (like Docker), so credentials live in root's home
 * and git works on repositories of any owner (safe.directory=*); after a
 * pull or clone the files get the directory's owner back.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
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

const G = "git -c safe.directory='*' -c core.quotepath=off";
const HOME = 'export HOME="${HOME:-/root}"';

// ---------- status ----------

export type ForgeAccount = { host: string; user: string | null };
export type ForgeState = { installed: boolean; version: string; accounts: ForgeAccount[] };
export type GitStatus = {
  git: string;
  github: ForgeState;
  gitlab: ForgeState;
};

/** CLI versions and logged-in hosts (with the user name, checked online). */
export const GIT_STATUS_COMMAND = String.raw`${HOME}
command -v git >/dev/null 2>&1 && echo "git=$(git --version | awk '{print $3}')"
if command -v gh >/dev/null 2>&1; then
  echo "gh=$(gh --version 2>/dev/null | head -n 1 | awk '{print $3}')"
  GD="$GH_CONFIG_DIR"; [ -n "$GD" ] || GD="$HOME/.config/gh"
  for h in $(sed -n 's/^\([^ #][^:]*\):[[:space:]]*$/\1/p' "$GD/hosts.yml" 2>/dev/null); do
    echo "gh_host=$h $(timeout 15 gh api --hostname "$h" user --jq .login 2>/dev/null)"
  done
fi
if command -v glab >/dev/null 2>&1; then
  echo "glab=$(glab --version 2>/dev/null | head -n 1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)"
  LC="$GLAB_CONFIG_DIR"; [ -n "$LC" ] || LC="$HOME/.config/glab-cli"; LC="$LC/config.yml"
  for h in $(awk '/^hosts:/{f=1;next} f&&/^[^ ]/{f=0} f&&/^    [^ #][^:]*:[[:space:]]*$/{sub(/^ +/,"");sub(/:[[:space:]]*$/,"");print}' "$LC" 2>/dev/null); do
    if grep -A8 "^    $h:" "$LC" | grep -qE '^ +token: *[^ ]'; then
      echo "glab_host=$h $(timeout 15 glab api --hostname "$h" user 2>/dev/null | grep -o '"username":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    fi
  done
fi
echo __GIT_OK__`;

export function parseGitStatus(stdout: string): GitStatus {
  if (!stdout.includes('__GIT_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const val = (k: string) => stdout.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const accounts = (k: string): ForgeAccount[] =>
    [...stdout.matchAll(new RegExp(`^${k}=(\\S+) ?(\\S*)`, 'gm'))].map((m) => ({
      host: m[1],
      user: m[2] || null,
    }));
  return {
    git: val('git'),
    github: { installed: /^gh=/m.test(stdout), version: val('gh'), accounts: accounts('gh_host') },
    gitlab: {
      installed: /^glab=/m.test(stdout),
      version: val('glab'),
      accounts: accounts('glab_host'),
    },
  };
}

// ---------- install ----------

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
  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git ca-certificates curl tar
  elif command -v dnf >/dev/null 2>&1; then dnf install -y -q git curl tar
  elif command -v yum >/dev/null 2>&1; then yum install -y -q git curl tar
  elif command -v apk >/dev/null 2>&1; then apk add -q git curl tar
  elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm git curl tar
  elif command -v zypper >/dev/null 2>&1; then zypper -n install git curl tar
  elif command -v pkg >/dev/null 2>&1; then pkg install -y git curl
  fi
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
  const job = await runJob(
    server,
    tr(`Установка ${FORGE_CLI[forge]}`, `Install ${FORGE_CLI[forge]}`),
    installForgeScript(p, forge),
    onProgress,
    { maxMinutes: 15 },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Установка не удалась', 'Install failed'),
    );
}

// ---------- login / logout ----------

const clean = (s: string) =>
  s
    .replace(/__RC__\d+\s*$/, '')
    .trim()
    .split('\n')
    .filter((l) => l.trim() && !/token|^!/i.test(l))
    .slice(-3)
    .join('\n');

/** Token over stdin; also makes git use the CLI for https credentials. */
export function forgeLogin(server: Server, forge: Forge, host: string, token: string) {
  const h = (host || DEFAULT_HOST[forge]).trim().toLowerCase();
  if (!validHost(h)) throw new Error(tr('Некорректный адрес', 'Invalid address'));
  if (!token.trim()) throw new Error(tr('Нужен токен', 'A token is required'));
  const stdin = `printf %s ${base64Encode(token.trim())} | base64 -d`;
  const cmd =
    forge === 'github'
      ? `${HOME}; ${stdin} | gh auth login --hostname ${shq(h)} --git-protocol https --with-token 2>&1 && gh auth setup-git --hostname ${shq(h)} 2>&1; echo "__RC__$?"`
      : `${HOME}; ${stdin} | glab auth login --hostname ${shq(h)} --git-protocol https --stdin 2>&1 && { umask 077; f="$HOME/.git-credentials"; touch "$f"; grep -v "@${h}\$" "$f" > "$f.sm" 2>/dev/null; mv "$f.sm" "$f"; printf 'https://oauth2:%s@%s\\n' "$(${stdin})" ${shq(h)} >> "$f"; git config --global --replace-all credential.https://${h}.helper store; } 2>&1; echo "__RC__$?"`;
  return logged(
    server,
    tr(`Вход в ${FORGE_NAME[forge]} (${h})`, `Log in to ${FORGE_NAME[forge]} (${h})`),
    async () => {
      const r = await runShell(server, cmd, { root: true });
      const rc = Number(r.stdout.match(/__RC__(\d+)/)?.[1] ?? 1);
      if (rc !== 0) throw new Error(clean(r.stdout) || tr('Вход не удался', 'Login failed'));
    },
  );
}

export function forgeLogout(server: Server, forge: Forge, host: string) {
  if (!validHost(host)) throw new Error(tr('Некорректный адрес', 'Invalid address'));
  const cmd =
    forge === 'github'
      ? `${HOME}; gh auth logout --hostname ${shq(host)} 2>&1; git config --global --unset-all credential.https://${host}.helper 2>/dev/null; true`
      : `${HOME}; glab auth logout --hostname ${shq(host)} 2>&1; f="$HOME/.git-credentials"; [ -f "$f" ] && { grep -v "@${host}\$" "$f" > "$f.sm"; mv "$f.sm" "$f"; chmod 600 "$f"; }; git config --global --unset-all credential.https://${host}.helper 2>/dev/null; true`;
  return logged(
    server,
    tr(`Выход из ${FORGE_NAME[forge]} (${host})`, `Log out of ${FORGE_NAME[forge]} (${host})`),
    () => runShell(server, cmd, { root: true }),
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
    ? forge === 'github'
      ? `gh auth status 2>&1 | grep -oE 'Logged in to [^ ]+' | awk '{print $4}' | while read -r h; do git config --global --unset-all "credential.https://$h.helper" 2>/dev/null; done
rm -rf ${conf}`
      : `for h in $(grep -oE '^ *[a-z0-9.-]+\\.[a-z]+:' "$HOME/.config/glab-cli/config.yml" 2>/dev/null | tr -d ' :'); do git config --global --unset-all "credential.https://$h.helper" 2>/dev/null; f="$HOME/.git-credentials"; [ -f "$f" ] && { grep -v "@$h\$" "$f" > "$f.sm"; mv "$f.sm" "$f"; chmod 600 "$f"; }; done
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

export function remoteReposCommand(forge: Forge, host: string, q = '') {
  const h = shq(host);
  if (forge === 'github')
    return `${HOME}; GH_HOST=${h} gh repo list --limit 200 --json nameWithOwner,description,isPrivate,updatedAt,url 2>&1`;
  return `${HOME}; GITLAB_HOST=${h} glab api --hostname ${h} "projects?membership=true&simple=true&per_page=100&order_by=last_activity_at${q.trim() ? `&search=${encodeURIComponent(q.trim())}` : ''}" 2>&1`;
}

export function parseRemoteRepos(forge: Forge, stdout: string): RemoteRepo[] {
  const start = stdout.indexOf('[');
  if (start < 0)
    throw new Error(clean(stdout) || tr('Не удалось получить список', 'Could not get the list'));
  const rows = JSON.parse(stdout.slice(start)) as Record<string, unknown>[];
  if (forge === 'github')
    return rows.map((r) => ({
      path: String(r.nameWithOwner ?? r.fullName ?? ''),
      description: String(r.description ?? ''),
      private: !!r.isPrivate,
      updated: Date.parse(String(r.updatedAt ?? '')) || 0,
      url: String(r.url ?? ''),
    }));
  return rows.map((r) => ({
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
  /** Changed files (porcelain lines). */
  dirty: number;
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
n=$(${G} -C "$d" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
ab=$(${G} -C "$d" rev-list --left-right --count 'HEAD...@{u}' 2>/dev/null | tr '\t' ' ')
lc=$(${G} -C "$d" log -1 --format='%ct %s' 2>/dev/null)
c=0; for f in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do [ -f "$d/$f" ] && c=1; done
[ -n "$ab" ] || ab=-
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$d" "$b" "$r" "$n" "$ab" "$c" "$lc"`;

export const LOCAL_REPOS_COMMAND = String.raw`${HOME}
command -v git >/dev/null 2>&1 || { echo __NOGIT__; exit 0; }
info() { ${repoInfo}
}
for base in ${SEARCH_DIRS.join(' ')}; do
  [ -d "$base" ] || continue
  timeout 20 find "$base" -maxdepth 4 \( -name node_modules -o -name vendor -o -name .cache \) -prune -o -name .git -print 2>/dev/null
done | sed 's#/\.git$##' | sort -u | head -n 100 | while read -r d; do info "$d"; done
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
    dirty: Number(dirty) || 0,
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

const validPath = (p: string) => /^\/[^\0\n'"`$\\]*$/.test(p) && !p.includes('/../');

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
  return String.raw`${HOME}
info() { ${repoInfo}
}
[ -d ${d}/.git ] || { echo __NOREPO__; exit 0; }
echo "@@INFO"; info ${d}
echo "@@CHANGES"; ${G} -C ${d} status --porcelain 2>/dev/null | head -n 200
echo "@@LOG"; ${G} -C ${d} log -30 --format='%h%x09%ct%x09%an%x09%s' 2>/dev/null
echo "@@BRANCHES"; ${G} -C ${d} branch -a --format='%(HEAD)%09%(refname)' 2>/dev/null | head -n 100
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

/** Owner of the repository directory gets the files back after git ran as root. */
const OWN = String.raw`O=$(stat -c %u:%g . 2>/dev/null || stat -f %u:%g .); [ "$O" = "0:0" ] || chown -R "$O" . 2>/dev/null || true`;

export type RepoAction =
  | { kind: 'fetch' }
  | { kind: 'pull' }
  | { kind: 'switch'; branch: string }
  | { kind: 'stash' }
  | { kind: 'stash-pop' }
  | { kind: 'compose-up' };

const RE_BRANCH = /^[A-Za-z0-9._\-/]+$/;

export function repoActionScript(path: string, a: RepoAction) {
  if (!validPath(path)) throw new Error(tr('Некорректный путь', 'Invalid path'));
  const head = `${HOME}\nset -e\ncd ${shq(path)}`;
  switch (a.kind) {
    case 'fetch':
      return `${head}\necho "==> git fetch"\n${G} fetch --all --prune 2>&1`;
    case 'pull':
      return `${head}\necho "==> git pull"\n${G} pull --ff-only 2>&1\n${OWN}\n${G} log -1 --format='%h %s' 2>&1`;
    case 'switch': {
      if (!RE_BRANCH.test(a.branch) || a.branch.startsWith('-'))
        throw new Error(tr('Некорректная ветка', 'Invalid branch'));
      const local = a.branch.replace(/^origin\//, '');
      return `${head}\necho "==> git switch ${local}"\n${G} switch ${shq(local)} 2>&1 || ${G} checkout ${shq(local)} 2>&1\n${OWN}`;
    }
    case 'stash':
      return `${head}\necho "==> git stash"\n${G} stash push -u -m "ServerMonitor $(date '+%Y-%m-%d %H:%M')" 2>&1`;
    case 'stash-pop':
      return `${head}\necho "==> git stash pop"\n${G} stash pop 2>&1\n${OWN}`;
    case 'compose-up':
      return `${head}\necho "==> docker compose up -d --build"\ndocker compose up -d --build --remove-orphans 2>&1 | grep -vE '^ *#[0-9]+ (sha256|extracting|[0-9.]+ ?[kMG]?B)' | tail -n 60`;
  }
}

export async function repoAction(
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
  const job = await runJob(
    server,
    `${label[a.kind]}: ${path.split('/').pop()}`,
    repoActionScript(path, a),
    onProgress,
    { maxMinutes: a.kind === 'compose-up' ? 30 : 10 },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Не получилось', "Didn't work"),
    );
  return job;
}

// ---------- clone ----------

export function cloneTarget(dir: string, repo: string) {
  const name = repo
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
  const src = o.source.trim();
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
  const script = `${HOME}
set -e
T=${shq(target)}
if [ -e "$T" ] && [ -n "$(ls -A "$T" 2>/dev/null)" ]; then echo "${tr('Папка уже есть и не пустая', 'The folder exists and is not empty')}: $T"; exit 1; fi
mkdir -p "$(dirname "$T")"
echo "==> git clone"
GIT_TERMINAL_PROMPT=0 ${G} clone --progress ${o.branch ? `--branch ${shq(o.branch)} ` : ''}${shq(url)} "$T" 2>&1 | tr '\\r' '\\n' | grep -vE '^(remote: )?(Counting|Compressing|Receiving|Resolving|Enumerating|Updating files).*[0-9]+%' || true
[ -d "$T/.git" ] || { echo "${tr('Клонирование не удалось (нет доступа или неверная ссылка)', 'Clone failed (no access or a wrong URL)')}"; exit 1; }
P=$(dirname "$T"); O=$(stat -c %u:%g "$P" 2>/dev/null || stat -f %u:%g "$P"); [ "$O" = "0:0" ] || chown -R "$O" "$T"
cd "$T"; ${G} log -1 --format='%h %s'
for f in compose.yaml compose.yml docker-compose.yml docker-compose.yaml; do [ -f "$f" ] && echo "__COMPOSE__"; done
true`;
  const job = await runJob(server, tr(`Клонирование ${src}`, `Clone ${src}`), script, onProgress, {
    maxMinutes: 20,
  });
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Клонирование не удалось', 'Clone failed'),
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
    if (i < 0) return clean(t) || tr('Нет данных', 'No data');
    try {
      return JSON.parse(t.slice(i)) as Record<string, unknown>[];
    } catch {
      return clean(t) || tr('Нет данных', 'No data');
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
      : `${HOME}; glab api --hostname ${shq(r.host)} -X POST "projects/${encodeURIComponent(r.slug)}/pipelines/${id}/retry" >/dev/null 2>&1; echo "__RC__$?"`;
  return logged(server, tr(`Перезапуск CI ${r.slug}`, `Re-run CI ${r.slug}`), async () => {
    const res = await runShell(server, cmd, { root: true });
    if (!/__RC__0/.test(res.stdout))
      throw new Error(clean(res.stdout) || tr('Не получилось', "Didn't work"));
  });
}
