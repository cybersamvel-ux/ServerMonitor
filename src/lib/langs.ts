/**
 * Languages and their versions on a server: Node.js, Python, Go, Rust, Java, .NET, Bun,
 * Deno, PHP. Versions go side by side under /opt/sm-lang/<lang>/<version>; the main one
 * ("default") is linked into /usr/local/bin, which comes before /usr/bin in every PATH:
 * SSH sessions, cron and systemd services all get it. The distro's own packages are left
 * alone. Version lines and their support dates come from endoflife.date.
 */
import { shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { installScript, type PkgSpec } from './os-packages';
import { ensurePlatform, type ServerPlatform } from './platform';
import type { Server } from './servers';

export const LANG_ROOT = '/opt/sm-lang';

export type LangId = 'node' | 'python' | 'go' | 'rust' | 'java' | 'dotnet' | 'bun' | 'deno' | 'php';

export type LangDef = {
  id: LangId;
  title: string;
  /** endoflife.date product. */
  product: string;
  color: string;
  hint: string;
  /** Commands linked into /usr/local/bin for the main version. */
  bins: string[];
};

export const LANGS: LangDef[] = [
  {
    id: 'node',
    title: 'Node.js',
    product: 'nodejs',
    color: '#5FA04E',
    hint: tr('node, npm, npx; pnpm, yarn, PM2', 'node, npm, npx; pnpm, yarn, PM2'),
    bins: ['node', 'npm', 'npx', 'corepack'],
  },
  {
    id: 'python',
    title: 'Python',
    product: 'python',
    color: '#3776AB',
    hint: tr('python3, pip; uv, Poetry, pipx', 'python3, pip; uv, Poetry, pipx'),
    bins: ['python3', 'python', 'pip3', 'pip'],
  },
  {
    id: 'go',
    title: 'Go',
    product: 'go',
    color: '#00ADD8',
    hint: 'go, gofmt',
    bins: ['go', 'gofmt'],
  },
  {
    id: 'rust',
    title: 'Rust',
    product: 'rust',
    color: '#CE422B',
    hint: tr('cargo, rustc через rustup', 'cargo, rustc via rustup'),
    bins: ['cargo', 'rustc', 'rustup', 'rustdoc'],
  },
  {
    id: 'java',
    title: 'Java',
    product: 'eclipse-temurin',
    color: '#E76F00',
    hint: tr('JDK Eclipse Temurin: java, javac', 'Eclipse Temurin JDK: java, javac'),
    bins: ['java', 'javac', 'jar', 'jshell', 'keytool', 'jcmd', 'jps', 'jstack'],
  },
  {
    id: 'dotnet',
    title: '.NET',
    product: 'dotnet',
    color: '#512BD4',
    hint: tr('SDK: dotnet, ASP.NET Core', 'SDK: dotnet, ASP.NET Core'),
    bins: ['dotnet'],
  },
  {
    id: 'bun',
    title: 'Bun',
    product: 'bun',
    color: '#C9A57B',
    hint: tr('bun, bunx — среда и пакетный менеджер', 'bun, bunx — runtime and package manager'),
    bins: ['bun', 'bunx'],
  },
  {
    id: 'deno',
    title: 'Deno',
    product: 'deno',
    color: '#70FFAF',
    hint: 'deno',
    bins: ['deno'],
  },
  {
    id: 'php',
    title: 'PHP',
    product: 'php',
    color: '#777BB4',
    hint: tr('php и PHP-FPM для сайтов', 'php and PHP-FPM for sites'),
    bins: ['php'],
  },
];

export const langDef = (id: string) => LANGS.find((l) => l.id === id);

// ---------- what is on the server ----------

export type LangVersion = {
  version: string;
  /** Installed by the app (removable, can be the main one). */
  managed: boolean;
  isDefault: boolean;
  /** Where it is: path, "nvm · deploy", "system package"… */
  where: string;
  /** rustup toolchain name. */
  name?: string;
};

export type LangState = {
  id: LangId;
  versions: LangVersion[];
  /** What the bare command runs now (PATH of services). */
  current: { path: string; real: string; version: string } | null;
  /** The main one is ours (links in /usr/local/bin). */
  ours: boolean;
};

export type LangsData = {
  arch: string;
  musl: boolean;
  apt: boolean;
  langs: Record<LangId, LangState>;
  /** Extra tools found on PATH: uv, poetry, pnpm… → path. */
  tools: Record<string, string>;
};

const VERSION_RE = /\d+\.\d+(?:\.\d+)*/;
const ver = (s: string) => s.match(VERSION_RE)?.[0] ?? '';

/** Valid version / line for scripts ("22.12.0", "3.12", "21", "1.83.0"). */
export const validVersion = (v: string) => /^[0-9][0-9A-Za-z.+_-]{0,40}$/.test(v);

export const LANGS_COMMAND = String.raw`export LC_ALL=C
R=/opt/sm-lang
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$R/node/current/bin"
T=""; command -v timeout >/dev/null 2>&1 && T="timeout 10"
echo "arch=$(uname -m)"
if ls /lib/ld-musl-* >/dev/null 2>&1; then echo musl=1; fi
command -v apt-get >/dev/null 2>&1 && echo apt=1
first() { $T "$@" 2>&1 | grep -m1 '[0-9]\.[0-9]'; }
for l in node python go java bun deno; do
  [ -d "$R/$l" ] || continue
  cur=$(basename "$(readlink "$R/$l/current" 2>/dev/null)" 2>/dev/null)
  for d in "$R/$l"/*/; do
    [ -d "$d" ] || continue
    n=$(basename "$d"); [ "$n" = current ] && continue
    [ "$n" = "$cur" ] && c=1 || c=0
    printf 'M\t%s\t%s\t%s\t\n' "$l" "$n" "$c"
  done
done
if [ -x "$R/rust/cargo/bin/rustup" ]; then
  def=$(RUSTUP_HOME=$R/rust/rustup CARGO_HOME=$R/rust/cargo "$R/rust/cargo/bin/rustup" default 2>/dev/null | cut -d' ' -f1)
  for t in "$R/rust/rustup/toolchains"/*/; do
    [ -x "$t/bin/rustc" ] || continue
    n=$(basename "$t"); [ "$n" = "$def" ] && c=1 || c=0
    printf 'M\trust\t%s\t%s\t%s\n' "$("$t/bin/rustc" --version 2>/dev/null | cut -d' ' -f2)" "$c" "$n"
  done
fi
if [ -x "$R/dotnet/dotnet" ]; then
  for s in "$R/dotnet/sdk"/*/; do [ -f "$s/dotnet.dll" ] && printf 'M\tdotnet\t%s\t0\t\n' "$(basename "$s")"; done
fi
for b in /usr/bin/php[0-9]*; do
  case "$b" in *[0-9].[0-9]|*[0-9].[0-9][0-9]) ;; *) continue ;; esac
  [ -x "$b" ] && printf 'P\t%s\t%s\n' "$b" "$($T "$b" -r 'echo PHP_VERSION;' 2>/dev/null)"
done
c() { l=$1; shift; p=$(command -v "$1" 2>/dev/null) || return 0; printf 'C\t%s\t%s\t%s\t%s\n' "$l" "$p" "$(readlink -f "$p")" "$(first "$@")"; }
c node node -v; c python python3 --version; c go go version; c rust rustc --version
c java java -version; c dotnet dotnet --version; c bun bun --version; c deno deno --version
c php php -r 'echo PHP_VERSION;'
o() { [ -x "$3" ] && printf 'O\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$(first "$3" $4)"; }
for b in /usr/bin/node /usr/bin/nodejs; do o node system "$b" -v; done
for b in /usr/bin/python3 /usr/bin/python3.[0-9]*; do case "$b" in *[0-9]) o python system "$b" --version ;; esac; done
for b in /usr/bin/go /usr/local/go/bin/go /usr/lib/go-*/bin/go; do o go system "$b" version; done
o rust system /usr/bin/rustc --version
for b in /usr/lib/jvm/*/bin/java; do o java system "$b" -version; done
for b in /usr/bin/dotnet /usr/share/dotnet/dotnet /usr/lib/dotnet/dotnet; do o dotnet system "$b" --version; done
for h in /root /home/*; do
  [ -d "$h" ] || continue; u=$(basename "$h")
  for b in "$h"/.nvm/versions/node/v*/bin/node; do o node "nvm:$u" "$b" -v; done
  for b in "$h"/.pyenv/versions/*/bin/python; do o python "pyenv:$u" "$b" --version; done
  o rust "rustup:$u" "$h/.cargo/bin/rustc" --version
  o bun "user:$u" "$h/.bun/bin/bun" --version
  o deno "user:$u" "$h/.deno/bin/deno" --version
  for b in "$h"/.sdkman/candidates/java/*/bin/java; do o java "sdkman:$u" "$b" -version; done
  for b in "$h"/go/bin/go "$h"/sdk/go*/bin/go; do o go "user:$u" "$b" version; done
done
for t in uv uvx poetry pipx pnpm yarn pm2; do p=$(command -v $t 2>/dev/null) && printf 'T\t%s\t%s\n' $t "$p"; done
echo __LANGS_OK__`;

const userWhere = (w: string) => {
  const [kind, user] = w.split(':');
  if (kind === 'system') return tr('пакет системы', 'system package');
  return user ? `${kind === 'user' ? '' : `${kind} · `}${user === 'root' ? 'root' : user}` : w;
};

export function parseLangs(raw: string): LangsData {
  const s = raw.replace(/\r/g, '');
  if (!s.includes('__LANGS_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const langs = Object.fromEntries(
    LANGS.map((l) => [l.id, { id: l.id, versions: [], current: null, ours: false }]),
  ) as unknown as Record<LangId, LangState>;
  const tools: Record<string, string> = {};
  const lines = s.split('\n').map((l) => l.split('\t'));
  for (const f of lines) {
    if (f[0] === 'C' && langs[f[1] as LangId]) {
      const L = langs[f[1] as LangId];
      L.current = { path: f[2], real: f[3], version: ver(f[4] ?? '') };
      L.ours =
        f[3].startsWith(`${LANG_ROOT}/`) || (f[1] === 'rust' && f[2] === '/usr/local/bin/rustc');
    }
    if (f[0] === 'T' && f[1]) tools[f[1]] = f[2];
  }
  for (const f of lines) {
    if (f[0] === 'M' && langs[f[1] as LangId] && f[2]) {
      const L = langs[f[1] as LangId];
      L.versions.push({
        version: f[2],
        managed: true,
        isDefault: f[3] === '1' && L.ours,
        where: LANG_ROOT,
        name: f[4] || undefined,
      });
    }
    if (f[0] === 'P' && f[2]) {
      const L = langs.php;
      L.versions.push({
        version: f[2],
        managed: true,
        isDefault: L.current?.real === f[1] || L.current?.version === f[2],
        where: f[1],
      });
    }
  }
  // .NET: one dotnet runs the newest SDK.
  const dn = langs.dotnet;
  if (dn.ours && dn.versions.length) {
    const top = [...dn.versions].sort((a, b) => cmpVersion(b.version, a.version))[0];
    top.isDefault = true;
  }
  for (const f of lines) {
    if (f[0] !== 'O' || !langs[f[1] as LangId]) continue;
    const L = langs[f[1] as LangId];
    const v = ver(f[4] ?? '');
    if (!v) continue;
    // The same binary as the current one (or the same version from it): one row.
    const isCur = L.current && (L.current.real === f[3] || L.current.path === f[3]);
    if (L.versions.some((x) => !x.managed && x.version === v && x.where === userWhere(f[2])))
      continue;
    L.versions.push({
      version: v,
      managed: false,
      isDefault: !!isCur && !L.ours,
      where: userWhere(f[2]),
    });
  }
  for (const L of Object.values(langs)) {
    // Something else runs as the bare command (a binary we didn't list): show it.
    if (L.current && !L.ours && !L.versions.some((x) => x.isDefault))
      L.versions.push({
        version: L.current.version,
        managed: false,
        isDefault: true,
        where: L.current.real || L.current.path,
      });
    L.versions.sort(
      (a, b) =>
        Number(b.isDefault) - Number(a.isDefault) ||
        Number(b.managed) - Number(a.managed) ||
        cmpVersion(b.version, a.version),
    );
  }
  return {
    arch: s.match(/^arch=(\S+)/m)?.[1] ?? '',
    musl: /^musl=1/m.test(s),
    apt: /^apt=1/m.test(s),
    langs,
    tools,
  };
}

export function cmpVersion(a: string, b: string) {
  const pa = a.split(/[.+_-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.+_-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

// ---------- version lines (endoflife.date) ----------

export type Line = {
  cycle: string;
  latest: string;
  releaseDate: string;
  /** End of life date, or false (still supported, no date). */
  eol: string | boolean;
  lts: boolean;
};

export function parseLines(json: unknown): Line[] {
  if (!Array.isArray(json)) return [];
  return json
    .filter((x) => x && typeof x.cycle === 'string' && typeof x.latest === 'string')
    .map((x) => ({
      cycle: x.cycle,
      latest: x.latest,
      releaseDate: typeof x.releaseDate === 'string' ? x.releaseDate : '',
      eol: typeof x.eol === 'string' || typeof x.eol === 'boolean' ? x.eol : false,
      lts: !!x.lts,
    }));
}

/** Still supported on `today` (YYYY-MM-DD). */
export const supported = (l: Line, today: string) =>
  l.eol === false || (typeof l.eol === 'string' && l.eol > today);

const cache = new Map<string, { at: number; lines: Line[] }>();

export async function fetchLines(product: string): Promise<Line[]> {
  const hit = cache.get(product);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.lines;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15_000);
  try {
    const r = await fetch(`https://endoflife.date/api/${product}.json`, { signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const lines = parseLines(await r.json());
    cache.set(product, { at: Date.now(), lines });
    return lines;
  } finally {
    clearTimeout(t);
  }
}

/** The line a version belongs to ("22.12.0" → "22", "3.12.8" → "3.12"). */
export function lineOf(version: string, lines: Line[]): Line | undefined {
  return lines
    .filter((l) => version === l.cycle || version.startsWith(`${l.cycle}.`))
    .sort((a, b) => b.cycle.length - a.cycle.length)[0];
}

/** Java packs "21.0.5+11" or "27.0.1.1+4"; the JDK reports "21.0.5". */
const plain = (v: string) => v.replace(/\+.*$/, '');

/**
 * The newer version an installed one should move to, if any. Rust: the newest stable
 * (its lines are monthly); others: the latest patch of the same line.
 */
export function updateFor(lang: LangId, version: string, lines: Line[]): string | null {
  if (!lines.length) return null;
  if (lang === 'rust') {
    const top = [...lines].sort((a, b) => cmpVersion(b.cycle, a.cycle))[0];
    return cmpVersion(top.latest, version) > 0 ? top.latest : null;
  }
  const l = lineOf(version, lines);
  if (!l) return null;
  return cmpVersion(plain(l.latest), version) > 0 ? plain(l.latest) : null;
}

/** What install takes: an exact version, or a line where only the newest can be had. */
export function installArg(lang: LangId, l: Line) {
  if (lang === 'java' || lang === 'php') return l.cycle;
  if (lang === 'dotnet') return l.cycle.includes('.') ? l.cycle : `${l.cycle}.0`;
  return plain(l.latest);
}

// ---------- scripts ----------

const CURL: PkgSpec = {
  apt: ['curl', 'ca-certificates'],
  dnf: 'curl',
  yum: 'curl',
  apk: ['curl', 'ca-certificates'],
  pacman: 'curl',
  zypper: 'curl',
};
const XZ: PkgSpec = {
  apt: 'xz-utils',
  dnf: 'xz',
  yum: 'xz',
  apk: ['xz', 'tar'],
  pacman: 'xz',
  zypper: 'xz',
};
const ATOMIC: PkgSpec = {
  apt: 'libatomic1',
  dnf: 'libatomic',
  yum: 'libatomic',
  apk: 'libatomic',
  zypper: 'libatomic1',
};
const UNZIP: PkgSpec = {
  apt: 'unzip',
  dnf: 'unzip',
  yum: 'unzip',
  apk: 'unzip',
  pacman: 'unzip',
  zypper: 'unzip',
};
const GCC: PkgSpec = {
  apt: ['gcc', 'libc6-dev'],
  dnf: 'gcc',
  yum: 'gcc',
  apk: ['gcc', 'musl-dev'],
  pacman: 'gcc',
  zypper: 'gcc',
};
const DOTNET_DEPS: PkgSpec = {
  apk: ['bash', 'icu-libs', 'krb5-libs', 'libgcc', 'libintl', 'libssl3', 'libstdc++', 'zlib'],
  dnf: ['libicu', 'krb5-libs', 'zlib'],
  yum: ['libicu', 'krb5-libs', 'zlib'],
  zypper: ['libicu', 'krb5', 'zlib'],
  pacman: ['icu', 'krb5', 'zlib'],
};

/** Node and Bun builds for musl link the C++ runtime dynamically. */
const MUSL_CXX = 'if [ $MUSL = 1 ]; then apk add -q libstdc++ libgcc >/dev/null 2>&1; fi';

const quiet = (p: ServerPlatform | undefined, spec: PkgSpec, what: string) =>
  `{ ${installScript(p, spec, { what })}; } >/dev/null 2>&1`;

function prelude(p: ServerPlatform | undefined) {
  return String.raw`export LC_ALL=C
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
R=${LANG_ROOT}; mkdir -p $R
A=$(uname -m); MUSL=0; ls /lib/ld-musl-* >/dev/null 2>&1 && MUSL=1
fail() { echo "$1"; exit 1; }
command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || ${quiet(p, CURL, 'curl')}
[ -d /etc/ssl/certs ] || ${quiet(p, CURL, 'curl')}
fetch() { if command -v curl >/dev/null 2>&1; then curl -fL --retry 2 --connect-timeout 20 -sS -o "$2" "$1"; else wget -q -O "$2" "$1"; fi; }
check() {
  if [ -z "$2" ]; then echo "(${tr('контрольной суммы нет — проверка пропущена', 'no checksum — not verified')})"; return 0; fi
  echo "$2  $1" | sha256sum -c - >/dev/null 2>&1 || fail "${tr('Контрольная сумма не совпала — файл повреждён или подменён', 'Checksum mismatch — the file is damaged or tampered with')}"
}
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
`;
}

/** Links of the main version in /usr/local/bin; a foreign file there is kept as .sm-orig. */
const LINK_FNS = `ours() { case "$(readlink "$1" 2>/dev/null)" in /opt/sm-lang/*) return 0 ;; esac; grep -qs '^# sm-lang-wrapper' "$1"; }
link() {
  t=/usr/local/bin/$1
  if { [ -e "$t" ] || [ -L "$t" ]; } && ! ours "$t"; then
    [ -e "$t.sm-orig" ] || mv "$t" "$t.sm-orig"
    echo "${tr('Прежний', 'Old')} $t ${tr('сохранён как', 'kept as')} $t.sm-orig"
  fi
  ln -sfn "$2" "$t"
}
unlink_bin() { t=/usr/local/bin/$1; if ours "$t"; then rm -f "$t"; [ -e "$t.sm-orig" ] && mv "$t.sm-orig" "$t"; fi; }
`;

/** /etc/profile.d/sm-lang.sh: PATH to the main versions' tool dirs, JAVA_HOME, DOTNET_ROOT. */
const PROFILE_SYNC = String.raw`P=""
for l in node go java python bun deno; do [ -d "$R/$l/current/bin" ] && P="$P$R/$l/current/bin:"; done
F=/etc/profile.d/sm-lang.sh
if [ -n "$P" ] || [ -x /usr/local/bin/dotnet ]; then
  {
    echo '# ServerMonitor: main language versions'
    [ -n "$P" ] && printf 'export PATH="%s$PATH"\n' "$P"
    [ -d "$R/java/current" ] && echo "export JAVA_HOME=$R/java/current"
    ours /usr/local/bin/dotnet && printf 'export DOTNET_ROOT=%s/dotnet\nexport DOTNET_CLI_TELEMETRY_OPTOUT=1\n' "$R"
  } > "$F"
else rm -f "$F"; fi
`;

/** `v`: a shell word with the version (quoted literal or "$PV"). */
const pyLinks = (v: string) =>
  String.raw`for t in /usr/local/bin/python3.[0-9]*; do ours "$t" && rm -f "$t"; done
PM=$(echo ${v} | cut -d. -f1,2)
for b in python3 python pip3 pip; do [ -e "$R/python/current/bin/$b" ] && link $b "$R/python/current/bin/$b"; done
[ -e "$R/python/current/bin/python$PM" ] && link "python$PM" "$R/python/current/bin/python$PM"
[ -e "$R/python/current/bin/python" ] || link python "$R/python/current/bin/python3"
`;

function rustWrappers(bins: string[]) {
  return bins
    .map(
      (
        b,
      ) => String.raw`printf '%s\n' '#!/bin/sh' '# sm-lang-wrapper' 'export RUSTUP_HOME=/opt/sm-lang/rust/rustup' '[ "$(id -u)" = 0 ] && export CARGO_HOME=/opt/sm-lang/rust/cargo' 'exec /opt/sm-lang/rust/cargo/bin/${b} "$@"' > /usr/local/bin/${b}.sm-new && chmod 755 /usr/local/bin/${b}.sm-new
link_file ${b}`,
    )
    .join('\n');
}

const LINK_FILE = String.raw`link_file() {
  t=/usr/local/bin/$1
  if { [ -e "$t" ] || [ -L "$t" ]; } && ! ours "$t"; then [ -e "$t.sm-orig" ] || mv "$t" "$t.sm-orig"; fi
  mv "$t.sm-new" "$t"
}
`;

/** Make `version` the main one (null: back to whatever the system has). */
export function langDefaultScript(lang: LangId, version: string | null) {
  const def = langDef(lang)!;
  const L: string[] = [
    'export LC_ALL=C',
    'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    `R=${LANG_ROOT}`,
    'fail() { echo "$1"; exit 1; }',
    LINK_FNS,
    LINK_FILE,
  ];
  if (version !== null && !validVersion(version) && lang !== 'rust' && lang !== 'dotnet')
    throw new Error('bad version');
  if (lang === 'php') {
    if (version === null) L.push('update-alternatives --auto php >/dev/null 2>&1');
    else
      L.push(
        `PB=/usr/bin/php$(echo ${shq(version)} | cut -d. -f1,2)`,
        `[ -x "$PB" ] || fail "${tr('Нет', 'No')} $PB"`,
        'command -v update-alternatives >/dev/null 2>&1 || fail "update-alternatives?"',
        'update-alternatives --set php "$PB" >/dev/null || fail "update-alternatives --set php $PB"',
        'for x in phar phar.phar; do [ -x "/usr/bin/$x$(basename "$PB" | sed s/php//)" ] && update-alternatives --set $x "/usr/bin/$x$(basename "$PB" | sed s/php//)" >/dev/null 2>&1; done',
      );
    L.push('php -v | head -n 1', 'echo __LANG_OK__');
    return L.join('\n');
  }
  if (version === null) {
    L.push(`for b in ${def.bins.join(' ')}; do unlink_bin $b; done`);
    if (lang === 'python')
      L.push('for t in /usr/local/bin/python3.[0-9]*; do ours "$t" && rm -f "$t"; done');
    if (lang !== 'rust' && lang !== 'dotnet') L.push(`rm -f "$R/${lang}/current"`);
  } else if (lang === 'rust') {
    if (!/^[0-9a-z][0-9a-z._-]{0,80}$/.test(version)) throw new Error('bad toolchain');
    L.push(
      'export RUSTUP_HOME=$R/rust/rustup CARGO_HOME=$R/rust/cargo',
      `$CARGO_HOME/bin/rustup default ${shq(version)} >/dev/null 2>&1 || fail "rustup default ${version}"`,
      rustWrappers(def.bins),
    );
  } else if (lang === 'dotnet') {
    L.push(
      `[ -x "$R/dotnet/dotnet" ] || fail "${tr('.NET не установлен', '.NET is not installed')}"`,
      'link dotnet "$R/dotnet/dotnet"',
    );
  } else {
    L.push(
      `[ -d "$R/${lang}/"${shq(version)} ] || fail "${tr('Версия не установлена', 'Version not installed')}"`,
      `ln -sfn "$R/${lang}/"${shq(version)} "$R/${lang}/current"`,
    );
    if (lang === 'python') L.push(pyLinks(shq(version)));
    else
      L.push(
        `for b in ${def.bins.join(' ')}; do [ -e "$R/${lang}/current/bin/$b" ] && link $b "$R/${lang}/current/bin/$b"; done`,
      );
  }
  L.push(PROFILE_SYNC, 'echo __LANG_OK__');
  return L.join('\n');
}

/** Install `arg` (exact version, or the line for Java / PHP / .NET). */
export function langInstallScript(
  p: ServerPlatform | undefined,
  lang: LangId,
  arg: string,
  makeDefault: boolean,
) {
  if (!validVersion(arg)) throw new Error('bad version');
  const V = shq(arg);
  const L: string[] = [prelude(p), LINK_FNS, LINK_FILE, `V=${V}`];
  const def = (v: string) =>
    makeDefault
      ? `echo "==> ${tr('Делаю основной', 'Making it the main one')}"\n${langDefaultScript(lang, v).replace(/\necho __LANG_OK__$/, '')}`
      : '';
  switch (lang) {
    case 'node':
      L.push(
        String.raw`case $A in x86_64) NA=x64 ;; aarch64|arm64) NA=arm64 ;; armv7l) NA=armv7l ;; ppc64le) NA=ppc64le ;; s390x) NA=s390x ;; *) fail "${tr('Нет сборки Node.js для', 'No Node.js build for')} $A" ;; esac
command -v xz >/dev/null 2>&1 || ${quiet(p, XZ, 'xz')}
ls /usr/lib/*/libatomic.so.1 /usr/lib*/libatomic.so.1 /lib/*/libatomic.so.1 >/dev/null 2>&1 || ${quiet(p, ATOMIC, 'libatomic')}
${MUSL_CXX}
D=$R/node/$V
if [ ! -x "$D/bin/node" ]; then
  if [ $MUSL = 1 ]; then [ $NA = x64 ] || fail "${tr('Для Alpine есть только x64-сборки Node.js — поставьте пакет nodejs', 'Alpine has x64 Node.js builds only — install the nodejs package')}"; B=https://unofficial-builds.nodejs.org/download/release/v$V; F=node-v$V-linux-x64-musl.tar.xz
  else B=https://nodejs.org/dist/v$V; F=node-v$V-linux-$NA.tar.xz; fi
  echo "==> ${tr('Загрузка', 'Downloading')} Node.js $V"
  fetch "$B/$F" "$TMP/$F" || fail "${tr('Не удалось скачать', 'Download failed')} $B/$F"
  fetch "$B/SHASUMS256.txt" "$TMP/sums"; check "$TMP/$F" "$(grep " $F\$" "$TMP/sums" 2>/dev/null | cut -d' ' -f1)"
  mkdir -p "$D.part" && xz -dc "$TMP/$F" | tar -x -C "$D.part" --strip-components=1 || { rm -rf "$D.part"; fail "${tr('Не удалось распаковать', 'Could not unpack')}"; }
  mv "$D.part" "$D"
fi
"$D/bin/node" -v || { "$D/bin/node" -v 2>&1 | tail -n 2; rm -rf "$D"; fail "${tr('Node.js не запускается', 'Node.js does not start')}"; }`,
        def(arg),
      );
      break;
    case 'go':
      L.push(
        String.raw`case $A in x86_64) GA=amd64 ;; aarch64|arm64) GA=arm64 ;; armv6l|armv7l) GA=armv6l ;; i?86) GA=386 ;; ppc64le) GA=ppc64le ;; s390x) GA=s390x ;; riscv64) GA=riscv64 ;; *) fail "${tr('Нет сборки Go для', 'No Go build for')} $A" ;; esac
D=$R/go/$V
if [ ! -x "$D/bin/go" ]; then
  F=go$V.linux-$GA.tar.gz
  echo "==> ${tr('Загрузка', 'Downloading')} Go $V"
  fetch "https://dl.google.com/go/$F" "$TMP/$F" || fail "${tr('Не удалось скачать', 'Download failed')} $F"
  fetch "https://dl.google.com/go/$F.sha256" "$TMP/sum"; check "$TMP/$F" "$(cut -c1-64 "$TMP/sum" 2>/dev/null)"
  mkdir -p "$D.part" && tar -xzf "$TMP/$F" -C "$D.part" --strip-components=1 || { rm -rf "$D.part"; fail "${tr('Не удалось распаковать', 'Could not unpack')}"; }
  mv "$D.part" "$D"
fi
"$D/bin/go" version || { rm -rf "$D"; fail "${tr('Go не запускается', 'Go does not start')}"; }`,
        def(arg),
      );
      break;
    case 'java':
      L.push(
        String.raw`case $A in x86_64) JA=x64 ;; aarch64|arm64) JA=aarch64 ;; armv7l) JA=arm ;; ppc64le) JA=ppc64le ;; s390x) JA=s390x ;; riscv64) JA=riscv64 ;; *) fail "${tr('Нет сборки Java для', 'No Java build for')} $A" ;; esac
OS=linux; [ $MUSL = 1 ] && OS=alpine-linux
echo "==> ${tr('Загрузка', 'Downloading')} Java $V (Eclipse Temurin)"
fetch "https://api.adoptium.net/v3/assets/latest/$V/hotspot?architecture=$JA&image_type=jdk&os=$OS&vendor=eclipse" "$TMP/meta.json" || fail "${tr('Нет сборки Java', 'No Java build')} $V $OS/$JA"
SUM=$(tr -d ' \n' < "$TMP/meta.json" | grep -o '"package":{[^}]*' | grep -o '"checksum":"[0-9a-f]*"' | head -n 1 | cut -d'"' -f4)
fetch "https://api.adoptium.net/v3/binary/latest/$V/ga/$OS/$JA/jdk/hotspot/normal/eclipse" "$TMP/jdk.tar.gz" || fail "${tr('Не удалось скачать JDK', 'JDK download failed')}"
check "$TMP/jdk.tar.gz" "$SUM"
mkdir -p "$TMP/x" && tar -xzf "$TMP/jdk.tar.gz" -C "$TMP/x" --strip-components=1 || fail "${tr('Не удалось распаковать', 'Could not unpack')}"
JV=$(sed -n 's/^JAVA_VERSION="\(.*\)"/\1/p' "$TMP/x/release")
[ -n "$JV" ] || fail "release?"
D=$R/java/$JV
if [ -d "$D" ]; then echo "${tr('Уже установлена', 'Already installed')}: $JV"; else mkdir -p $R/java && mv "$TMP/x" "$D"; fi
"$D/bin/java" -version 2>&1 | head -n 1`,
        makeDefault
          ? String.raw`echo "==> ${tr('Делаю основной', 'Making it the main one')}"
ln -sfn "$D" "$R/java/current"
for b in ${langDef('java')!.bins.join(' ')}; do [ -e "$R/java/current/bin/$b" ] && link $b "$R/java/current/bin/$b"; done
${PROFILE_SYNC}`
          : '',
        'echo "__VERSION__$JV"',
      );
      break;
    case 'python':
      L.push(
        String.raw`case $A in x86_64) UA=x86_64 ;; aarch64|arm64) UA=aarch64 ;; armv7l) UA=armv7 ;; ppc64le) UA=powerpc64le ;; s390x) UA=s390x ;; i?86) UA=i686 ;; *) fail "${tr('Нет сборки Python для', 'No Python build for')} $A" ;; esac
if [ $MUSL = 1 ]; then [ $UA = armv7 ] && UT=armv7-unknown-linux-musleabihf || UT=$UA-unknown-linux-musl
else [ $UA = armv7 ] && UT=armv7-unknown-linux-gnueabihf || UT=$UA-unknown-linux-gnu; fi
if [ ! -x $R/uv/uv ]; then
  echo "==> ${tr('Загрузка uv (установщик Python)', 'Downloading uv (Python installer)')}"
  F=uv-$UT.tar.gz; B=https://github.com/astral-sh/uv/releases/latest/download
  fetch "$B/$F" "$TMP/$F" || fail "${tr('Не удалось скачать', 'Download failed')} uv"
  fetch "$B/$F.sha256" "$TMP/sum"; check "$TMP/$F" "$(cut -c1-64 "$TMP/sum" 2>/dev/null)"
  mkdir -p $R/uv && tar -xzf "$TMP/$F" -C $R/uv --strip-components=1 || fail "uv?"
fi
link uv $R/uv/uv; link uvx $R/uv/uvx
export UV_PYTHON_INSTALL_DIR=$R/python/.uv UV_PYTHON_BIN_DIR=$R/python/.bin UV_CACHE_DIR=$R/python/.cache UV_NO_CONFIG=1
PL=$(echo "$V" | cut -d. -f1,2)
echo "==> ${tr('Установка', 'Installing')} Python $V"
$R/uv/uv python install "$V" > "$TMP/log" 2>&1 || { echo "${tr('Точной', 'Exact')} $V ${tr('у uv пока нет — беру последнюю', 'not in uv yet — taking the newest')} $PL"; $R/uv/uv python install "$PL" > "$TMP/log" 2>&1; } || { tail -n 5 "$TMP/log"; fail "${tr('Не удалось установить Python', 'Could not install Python')}"; }
PD=$(ls -d $R/python/.uv/cpython-$PL.[0-9]*-linux-* 2>/dev/null | grep -v freethreaded | sort -V | tail -n 1)
[ -n "$PD" ] || fail "Python $PL?"
PV=$(basename "$PD" | sed 's/^cpython-\([0-9.]*\)-.*/\1/')
ln -sfn "$PD" "$R/python/$PV"
"$R/python/$PV/bin/python3" --version || fail "${tr('Python не запускается', 'Python does not start')}"
echo "__VERSION__$PV"`,
        makeDefault
          ? String.raw`echo "==> ${tr('Делаю основной', 'Making it the main one')}"
ln -sfn "$R/python/$PV" "$R/python/current"
${pyLinks('"$PV"')}
${PROFILE_SYNC}`
          : '',
      );
      break;
    case 'rust':
      L.push(
        String.raw`case $A in x86_64) RA=x86_64 ;; aarch64|arm64) RA=aarch64 ;; armv7l) RA=armv7 ;; i?86) RA=i686 ;; ppc64le) RA=powerpc64le ;; s390x) RA=s390x ;; riscv64) RA=riscv64gc ;; *) fail "${tr('Нет сборки Rust для', 'No Rust build for')} $A" ;; esac
if [ $MUSL = 1 ]; then [ $RA = armv7 ] && RT=armv7-unknown-linux-musleabihf || RT=$RA-unknown-linux-musl
else [ $RA = armv7 ] && RT=armv7-unknown-linux-gnueabihf || RT=$RA-unknown-linux-gnu; fi
export RUSTUP_HOME=$R/rust/rustup CARGO_HOME=$R/rust/cargo
if [ ! -x $CARGO_HOME/bin/rustup ]; then
  echo "==> ${tr('Загрузка rustup', 'Downloading rustup')}"
  B=https://static.rust-lang.org/rustup/dist/$RT
  fetch "$B/rustup-init" "$TMP/rustup-init" || fail "${tr('Не удалось скачать', 'Download failed')} rustup"
  fetch "$B/rustup-init.sha256" "$TMP/sum"; check "$TMP/rustup-init" "$(cut -c1-64 "$TMP/sum" 2>/dev/null)"
  chmod +x "$TMP/rustup-init"
  "$TMP/rustup-init" -y --no-modify-path --profile minimal --default-toolchain none > "$TMP/log" 2>&1 || { tail -n 5 "$TMP/log"; fail "rustup-init"; }
fi
command -v cc >/dev/null 2>&1 || { echo "==> ${tr('Компилятор C (нужен Rust для сборки)', 'C compiler (Rust needs it to link)')}"; ${quiet(p, GCC, 'gcc')}; }
echo "==> ${tr('Установка', 'Installing')} Rust $V"
$CARGO_HOME/bin/rustup toolchain install "$V" --profile minimal -c clippy -c rustfmt > "$TMP/log" 2>&1 || $CARGO_HOME/bin/rustup toolchain install "$V" --profile minimal > "$TMP/log" 2>&1 || { tail -n 5 "$TMP/log"; fail "${tr('Не удалось установить Rust', 'Could not install Rust')}"; }
TN=$(ls $RUSTUP_HOME/toolchains | grep "^$V-" | head -n 1)
"$RUSTUP_HOME/toolchains/$TN/bin/rustc" --version || fail "rustc?"`,
        makeDefault
          ? String.raw`echo "==> ${tr('Делаю основной', 'Making it the main one')}"
$CARGO_HOME/bin/rustup default "$TN" >/dev/null 2>&1
${rustWrappers(langDef('rust')!.bins)}`
          : '',
      );
      break;
    case 'dotnet':
      L.push(
        String.raw`if command -v apt-get >/dev/null 2>&1; then
  ls /usr/lib/*/libicuuc.so.* /usr/lib/libicuuc.so.* >/dev/null 2>&1 || { ICU=$(apt-cache pkgnames libicu 2>/dev/null | grep -E '^libicu[0-9]+$' | sort -V | tail -n 1); [ -n "$ICU" ] && DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$ICU" >/dev/null 2>&1; }
else ${quiet(p, DOTNET_DEPS, '.NET dependencies')}; fi
command -v bash >/dev/null 2>&1 || ${quiet(p, { apk: 'bash' }, 'bash')}
echo "==> ${tr('Установка', 'Installing')} .NET SDK $V"
fetch https://dot.net/v1/dotnet-install.sh "$TMP/di.sh" || fail "${tr('Не удалось скачать', 'Download failed')} dotnet-install.sh"
bash "$TMP/di.sh" --channel "$V" --install-dir $R/dotnet --no-path > "$TMP/log" 2>&1 || { grep -iv '^dotnet-install: *$' "$TMP/log" | tail -n 5; fail "${tr('Не удалось установить .NET', 'Could not install .NET')}"; }
DOTNET_CLI_TELEMETRY_OPTOUT=1 $R/dotnet/dotnet --list-sdks | tail -n 3`,
        makeDefault
          ? String.raw`link dotnet $R/dotnet/dotnet
${PROFILE_SYNC}`
          : '',
      );
      break;
    case 'bun':
      L.push(
        String.raw`case $A in x86_64) BA=x64; grep -qs avx2 /proc/cpuinfo || BA=x64-baseline ;; aarch64|arm64) BA=aarch64 ;; *) fail "${tr('Нет сборки Bun для', 'No Bun build for')} $A" ;; esac
[ $MUSL = 1 ] && BA=$BA-musl
${MUSL_CXX}
command -v unzip >/dev/null 2>&1 || ${quiet(p, UNZIP, 'unzip')}
D=$R/bun/$V
if [ ! -x "$D/bin/bun" ]; then
  F=bun-linux-$BA.zip; B=https://github.com/oven-sh/bun/releases/download/bun-v$V
  echo "==> ${tr('Загрузка', 'Downloading')} Bun $V"
  fetch "$B/$F" "$TMP/$F" || fail "${tr('Не удалось скачать', 'Download failed')} $F"
  fetch "$B/SHASUMS256.txt" "$TMP/sums"; check "$TMP/$F" "$(grep " $F\$" "$TMP/sums" 2>/dev/null | cut -d' ' -f1)"
  unzip -q "$TMP/$F" -d "$TMP/x" || fail "unzip"
  mkdir -p "$D.part/bin" && mv "$TMP/x/bun-linux-$BA/bun" "$D.part/bin/bun" && ln -s bun "$D.part/bin/bunx" && mv "$D.part" "$D"
fi
"$D/bin/bun" --version || { rm -rf "$D"; fail "${tr('Bun не запускается', 'Bun does not start')}"; }`,
        def(arg),
      );
      break;
    case 'deno':
      L.push(
        String.raw`case $A in x86_64) DA=x86_64 ;; aarch64|arm64) DA=aarch64 ;; *) fail "${tr('Нет сборки Deno для', 'No Deno build for')} $A" ;; esac
[ $MUSL = 1 ] && fail "${tr('Deno не выпускает сборки для Alpine (musl)', 'Deno has no Alpine (musl) builds')}"
command -v unzip >/dev/null 2>&1 || ${quiet(p, UNZIP, 'unzip')}
D=$R/deno/$V
if [ ! -x "$D/bin/deno" ]; then
  F=deno-$DA-unknown-linux-gnu.zip; B=https://github.com/denoland/deno/releases/download/v$V
  echo "==> ${tr('Загрузка', 'Downloading')} Deno $V"
  fetch "$B/$F" "$TMP/$F" || fail "${tr('Не удалось скачать', 'Download failed')} $F"
  fetch "$B/$F.sha256sum" "$TMP/sum"; check "$TMP/$F" "$(cut -c1-64 "$TMP/sum" 2>/dev/null)"
  unzip -q "$TMP/$F" -d "$TMP/x" || fail "unzip"
  mkdir -p "$D.part/bin" && mv "$TMP/x/deno" "$D.part/bin/deno" && mv "$D.part" "$D"
fi
"$D/bin/deno" --version > "$TMP/v" 2>&1 && head -n 1 "$TMP/v" || { rm -rf "$D"; fail "${tr('Deno не запускается', 'Deno does not start')}"; }`,
        def(arg),
      );
      break;
    case 'php':
      L.push(
        String.raw`command -v apt-get >/dev/null 2>&1 || fail "${tr('Версии PHP ставлю только на Debian и Ubuntu (репозиторий Ondřej Surý)', 'PHP versions are installed on Debian and Ubuntu only (Ondřej Surý repository)')}"
export DEBIAN_FRONTEND=noninteractive
if ! apt-cache policy "php$V-cli" 2>/dev/null | grep -q 'Candidate: [0-9]'; then
  echo "==> ${tr('Подключаю репозиторий PHP (Ondřej Surý)', 'Adding the PHP repository (Ondřej Surý)')}"
  . /etc/os-release
  if [ "$ID" = ubuntu ]; then
    apt-get install -y -q software-properties-common >/dev/null 2>&1
    add-apt-repository -y ppa:ondrej/php > "$TMP/log" 2>&1 || { tail -n 3 "$TMP/log"; fail "ppa:ondrej/php"; }
  else
    apt-get install -y -q ca-certificates curl >/dev/null 2>&1
    fetch https://packages.sury.org/debsuryorg-archive-keyring.deb "$TMP/k.deb" && dpkg -i "$TMP/k.deb" >/dev/null || fail "${tr('Не удалось получить ключ репозитория', 'Could not get the repository key')}"
    echo "deb [signed-by=/usr/share/keyrings/debsuryorg-archive-keyring.gpg] https://packages.sury.org/php/ $VERSION_CODENAME main" > /etc/apt/sources.list.d/php.list
  fi
  apt-get update -q > "$TMP/log" 2>&1 || { tail -n 3 "$TMP/log"; fail "apt-get update"; }
fi
apt-cache policy "php$V-cli" | grep -q 'Candidate: [0-9]' || fail "${tr('Для этой системы нет PHP', 'No PHP for this system:')} $V"
echo "==> ${tr('Установка', 'Installing')} PHP $V"
PK="php$V-cli php$V-fpm"
for e in curl mbstring xml zip mysql intl gd bcmath opcache; do apt-cache policy "php$V-$e" | grep -q 'Candidate: [0-9]' && PK="$PK php$V-$e"; done
apt-get install -y -q $PK > "$TMP/log" 2>&1 || { tail -n 5 "$TMP/log"; fail "${tr('Не удалось установить PHP', 'Could not install PHP')}"; }
systemctl enable --now "php$V-fpm" >/dev/null 2>&1 || service "php$V-fpm" start >/dev/null 2>&1
"/usr/bin/php$V" -v | head -n 1`,
        makeDefault ? def(arg) : '',
      );
      break;
  }
  L.push('echo __LANG_OK__');
  return L.join('\n');
}

/** Remove an installed version (the main one falls back to the system's). */
export function langRemoveScript(lang: LangId, v: LangVersion) {
  const def = langDef(lang)!;
  const L = [
    'export LC_ALL=C',
    'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    `R=${LANG_ROOT}`,
    'fail() { echo "$1"; exit 1; }',
    LINK_FNS,
  ];
  if (!validVersion(v.version)) throw new Error('bad version');
  const V = shq(v.version);
  switch (lang) {
    case 'rust': {
      const n = v.name ?? '';
      if (!/^[0-9a-z][0-9a-z._-]{0,80}$/.test(n)) throw new Error('bad toolchain');
      L.push(
        'export RUSTUP_HOME=$R/rust/rustup CARGO_HOME=$R/rust/cargo',
        `$CARGO_HOME/bin/rustup toolchain uninstall ${shq(n)} 2>&1 | tail -n 1`,
        // No toolchains left: rustup and the wrappers go too.
        `if [ -z "$(ls $RUSTUP_HOME/toolchains 2>/dev/null)" ]; then for b in ${def.bins.join(' ')}; do unlink_bin $b; done; rm -rf $R/rust; fi`,
      );
      break;
    }
    case 'dotnet':
      L.push(
        `rm -rf "$R/dotnet/sdk/"${V}`,
        `if [ -z "$(ls "$R/dotnet/sdk" 2>/dev/null)" ]; then unlink_bin dotnet; rm -rf "$R/dotnet"; fi`,
      );
      break;
    case 'php':
      L.push(
        `PV=$(echo ${V} | cut -d. -f1,2)`,
        'export DEBIAN_FRONTEND=noninteractive',
        `apt-get purge -y -q "php$PV-*" > /tmp/sm-php.$$ 2>&1 || { tail -n 3 /tmp/sm-php.$$; rm -f /tmp/sm-php.$$; fail "apt-get purge php$PV"; }`,
        'rm -f /tmp/sm-php.$$',
        'update-alternatives --auto php >/dev/null 2>&1',
      );
      break;
    default:
      L.push(
        `D="$R/${lang}/"${V}`,
        `if [ "$(readlink "$R/${lang}/current")" = "$D" ]; then for b in ${def.bins.join(' ')}; do unlink_bin $b; done; rm -f "$R/${lang}/current"; fi`,
        lang === 'python'
          ? 'T=$(readlink -f "$D"); rm -f "$D"; case "$T" in $R/python/.uv/*) rm -rf "$T" ;; esac; for t in /usr/local/bin/python3.[0-9]*; do ours "$t" && [ ! -e "$t" ] && rm -f "$t"; done'
          : 'rm -rf "$D"',
      );
  }
  L.push(lang === 'php' ? '' : PROFILE_SYNC, 'echo __LANG_OK__');
  return L.join('\n');
}

export type LangTool = 'uv' | 'poetry' | 'pipx' | 'pnpm' | 'yarn' | 'pm2';

export const TOOLS: Record<'python' | 'node', { id: LangTool; title: string; hint: string }[]> = {
  python: [
    {
      id: 'uv',
      title: 'uv',
      hint: tr('Быстрый pip, venv и запуск скриптов', 'Fast pip, venv and script runner'),
    },
    {
      id: 'poetry',
      title: 'Poetry',
      hint: tr('Зависимости и сборка проектов', 'Dependencies and packaging'),
    },
    {
      id: 'pipx',
      title: 'pipx',
      hint: tr('CLI-программы из PyPI отдельно', 'CLI apps from PyPI, isolated'),
    },
  ],
  node: [
    { id: 'pnpm', title: 'pnpm', hint: tr('Через corepack', 'Via corepack') },
    { id: 'yarn', title: 'Yarn', hint: tr('Через corepack', 'Via corepack') },
    { id: 'pm2', title: 'PM2', hint: tr('Менеджер процессов Node', 'Node process manager') },
  ],
};

/** Install (or update) a tool for the main Node / Python. */
export function langToolScript(p: ServerPlatform | undefined, tool: LangTool) {
  const L = [prelude(p), LINK_FNS];
  if (tool === 'uv' || tool === 'poetry' || tool === 'pipx') {
    L.push(
      `[ -x $R/uv/uv ] || fail "${tr('Сначала установите Python отсюда — вместе с ним ставится uv', 'Install Python here first — uv comes with it')}"`,
      'link uv $R/uv/uv; link uvx $R/uv/uvx',
    );
    if (tool === 'uv')
      L.push(
        `echo "==> ${tr('Обновление', 'Updating')} uv"`,
        '$R/uv/uv self update 2>&1 | tail -n 2; $R/uv/uv --version',
      );
    else
      L.push(
        'export UV_PYTHON_INSTALL_DIR=$R/python/.uv UV_TOOL_DIR=$R/python/.tools UV_TOOL_BIN_DIR=/usr/local/bin UV_CACHE_DIR=$R/python/.cache UV_NO_CONFIG=1',
        'PY=""; [ -x $R/python/current/bin/python3 ] && PY="--python $R/python/current/bin/python3"',
        `echo "==> ${tool}"`,
        `$R/uv/uv tool install --upgrade $PY ${tool} > "$TMP/log" 2>&1 || { tail -n 5 "$TMP/log"; fail "${tool}"; }`,
        `/usr/local/bin/${tool} --version 2>&1 | head -n 1`,
      );
  } else {
    L.push('NODE=$(command -v node) || fail "Node.js?"', 'NB=$(dirname "$(readlink -f "$NODE")")');
    if (tool === 'pm2')
      L.push(
        'echo "==> PM2"',
        `"$NB/npm" install -g pm2 > "$TMP/log" 2>&1 || { tail -n 5 "$TMP/log"; fail pm2; }`,
        'case "$NB" in $R/node/*) link pm2 "$R/node/current/bin/pm2" ;; esac',
        '"$NB/pm2" --version 2>/dev/null | tail -n 1',
      );
    else
      L.push(
        `echo "==> ${tool} (corepack)"`,
        `[ -x "$NB/corepack" ] || "$NB/npm" install -g corepack > "$TMP/log" 2>&1 || fail corepack`,
        `"$NB/corepack" enable --install-directory "$NB" ${tool} > "$TMP/log" 2>&1 || { tail -n 3 "$TMP/log"; fail corepack; }`,
        `case "$NB" in $R/node/*) for b in ${tool === 'pnpm' ? 'pnpm pnpx' : 'yarn yarnpkg'}; do [ -e "$NB/$b" ] && link $b "$R/node/current/bin/$b"; done ;; esac`,
        `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 "$NB/${tool}" --version 2>&1 | tail -n 1`,
      );
  }
  L.push('echo __LANG_OK__');
  return L.join('\n');
}

// ---------- running ----------

async function job(
  server: Server,
  title: string,
  script: string,
  onProgress?: (p: JobProgress) => void,
) {
  const j = await runJob(server, title, script, onProgress, { maxMinutes: 30 });
  if (j.rc !== 0 || !j.lines.some((l) => l.includes('__LANG_OK__')))
    throw new Error(
      j.lines
        .filter((l) => !l.startsWith('==> ') && !l.startsWith('__'))
        .slice(-6)
        .join('\n') || tr('Не получилось', "Didn't work"),
    );
  return j;
}

export async function installLang(
  server: Server,
  lang: LangId,
  arg: string,
  makeDefault: boolean,
  onProgress?: (p: JobProgress) => void,
) {
  const p = (await ensurePlatform(server)) ?? undefined;
  return job(
    server,
    tr(`Установка ${langDef(lang)!.title} ${arg}`, `Install ${langDef(lang)!.title} ${arg}`),
    langInstallScript(p, lang, arg, makeDefault),
    onProgress,
  );
}

export function setDefaultLang(
  server: Server,
  lang: LangId,
  version: string | null,
  onProgress?: (p: JobProgress) => void,
) {
  const t = langDef(lang)!.title;
  return job(
    server,
    version
      ? tr(`${t} ${version} — основная`, `${t} ${version} — main`)
      : tr(`${t}: системная`, `${t}: system`),
    langDefaultScript(lang, version),
    onProgress,
  );
}

export function removeLang(
  server: Server,
  lang: LangId,
  v: LangVersion,
  onProgress?: (p: JobProgress) => void,
) {
  return job(
    server,
    tr(
      `Удаление ${langDef(lang)!.title} ${v.version}`,
      `Remove ${langDef(lang)!.title} ${v.version}`,
    ),
    langRemoveScript(lang, v),
    onProgress,
  );
}

export async function installTool(
  server: Server,
  tool: LangTool,
  onProgress?: (p: JobProgress) => void,
) {
  const p = (await ensurePlatform(server)) ?? undefined;
  return job(server, tool, langToolScript(p, tool), onProgress);
}
