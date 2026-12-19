/**
 * Files on the server over the app's one SSH connection (no SFTP in the
 * SSH library, and a second connection is not wanted): listing with stat,
 * transfer as base64 in chunks through exec. Works in Expo Go and in a
 * dev build alike. GNU/BusyBox stat or BSD stat -f, picked on the server.
 * Windows: PowerShell; paths are shown SFTP-style ("/C:/Users/me", "/" =
 * the drives) so joining and breadcrumbs work the same.
 */
import { File, Paths } from 'expo-file-system';

import { isAccessPath, withAccess } from './access-guard';
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { tr } from './i18n';
import { isWindows, platformOf, psCommand, type ServerPlatform } from './platform';
import type { Server } from './servers';

export type Entry = {
  name: string;
  type: 'dir' | 'file' | 'link' | 'other';
  /** Symlink pointing at a directory: opens like one. */
  linkDir?: boolean;
  size: number;
  mtime: number;
  mode: string;
  owner: string;
};

export type Listing = { path: string; entries: Entry[]; truncated: boolean; writable: boolean };

const MAX_ENTRIES = 3000;

export function listCommand(path: string) {
  const p = shq(path);
  return [
    'export LC_ALL=C',
    `${path === '~' ? 'cd' : `cd -- ${p}`} 2>/dev/null || { echo __NODIR__; exit 0; }`,
    'echo "path=$(pwd -P)"',
    '[ -w . ] && echo writable=1',
    // GNU and BusyBox stat take -c; FreeBSD/macOS stat -f (%HT: "Directory", "Regular File").
    'if stat -c %s / >/dev/null 2>&1; then',
    // Through xargs: a folder of tens of thousands of files doesn't fit one command line.
    `  printf '%s\\0' * .[!.]* ..?* | xargs -0 stat -c '%s|%Y|%A|%U|%F|%n' -- 2>/dev/null | head -n ${MAX_ENTRIES + 1}`,
    'else',
    `  printf '%s\\0' * .[!.]* ..?* | xargs -0 stat -f '%z|%m|%Sp|%Su|%HT|%N' -- 2>/dev/null | head -n ${MAX_ENTRIES + 1}`,
    'fi',
    'for f in * .[!.]* ..?*; do [ -L "$f" ] && [ -d "$f" ] && printf "LD|%s\\n" "$f"; done',
    'echo __LS_OK__',
  ].join('\n');
}

export function parseListing(stdout: string): Listing {
  if (stdout.includes('__NODIR__'))
    throw new Error(
      tr(
        'Папка не открывается: её нет или нет прав',
        'Can’t open the folder: it doesn’t exist or access is denied',
      ),
    );
  if (!stdout.includes('__LS_OK__'))
    throw new Error(tr('Сервер не вернул список файлов', 'The server didn’t return a file list'));
  const path = stdout.match(/^path=(.*?)\r?$/m)?.[1] ?? '/';
  const linkDirs = new Set<string>();
  const entries: Entry[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('LD|')) {
      linkDirs.add(line.slice(3));
      continue;
    }
    const m = line.match(/^(\d+)\|(\d+)\|([^|]{10,11})\|([^|]*)\|([^|]+)\|(.+)$/);
    if (!m) continue;
    const kind = m[5].toLowerCase();
    entries.push({
      name: m[6],
      type:
        kind === 'directory'
          ? 'dir'
          : kind === 'symbolic link'
            ? 'link'
            : kind.includes('regular')
              ? 'file'
              : 'other',
      size: Number(m[1]),
      mtime: Number(m[2]),
      mode: m[3],
      owner: m[4],
    });
  }
  for (const e of entries) if (e.type === 'link' && linkDirs.has(e.name)) e.linkDir = true;
  const truncated = entries.length > MAX_ENTRIES;
  return {
    path,
    entries: entries.slice(0, MAX_ENTRIES),
    truncated,
    writable: /^writable=1/m.test(stdout),
  };
}

export const isDir = (e: Entry) => e.type === 'dir' || !!e.linkDir;

// ---------- Windows ----------

/** "/C:/Users/me" → "C:\\Users\\me"; "/" → "" (the drive list); "~" stays. */
export function winNative(path: string) {
  if (path === '~') return '~';
  const p = path.replace(/^\/+/, '').replace(/\//g, '\\');
  if (!p) return '';
  return /^[A-Za-z]:$/.test(p) ? `${p}\\` : p;
}

const psq = (v: string) => `'${v.replace(/'/g, "''")}'`;

const WIN_HEAD =
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$ErrorActionPreference = 'Stop'\n";

function winList(path: string) {
  const p = winNative(path);
  return psCommand(
    WIN_HEAD +
      `$p = ${psq(p)}
if ($p -eq '~') { $p = $env:USERPROFILE }
if ($p -eq '') { 'path=/'; Get-PSDrive -PSProvider FileSystem | ForEach-Object { '0|0|d---------||directory|' + $_.Name + ':' }; '__LS_OK__'; exit 0 }
try { $it = Get-Item -LiteralPath $p -Force } catch { '__NODIR__'; exit 0 }
if (-not $it.PSIsContainer) { '__NODIR__'; exit 0 }
'path=/' + $it.FullName.TrimEnd('\\').Replace('\\', '/')
try { $t = Join-Path $it.FullName ('.sm-w-' + [guid]::NewGuid()); [IO.File]::Create($t, 1, 'DeleteOnClose').Dispose(); 'writable=1' } catch {}
Get-ChildItem -LiteralPath $it.FullName -Force -ErrorAction SilentlyContinue | Select-Object -First ${MAX_ENTRIES + 1} | ForEach-Object {
  $k = 'regular file'; $n = $_.Length
  if ($_.PSIsContainer) { $k = 'directory'; $n = 0 } elseif ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { $k = 'symbolic link' }
  @($n, ([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeSeconds(), ([string]$_.Mode).PadRight(10, '-'), '', $k, $_.Name) -join '|'
}
'__LS_OK__'`,
  );
}

/** The listing command for this server's OS. */
export function listCommandFor(p: ServerPlatform | undefined, path: string) {
  return isWindows(p) ? winList(path) : listCommand(path);
}

const win = (server: Server) => isWindows(platformOf(server));

/** Runs a PowerShell snippet; errors come back as text, success prints __OK__. */
async function ps(server: Server, script: string, fallback: string) {
  const r = await runShell(
    server,
    psCommand(`${WIN_HEAD}try {\n${script}\n'__OK__' } catch { $_.Exception.Message; exit 1 }`),
  );
  if (!r.stdout.includes('__OK__'))
    throw new Error((r.stdout || r.stderr).trim().split('\n').slice(-2).join('\n') || fallback);
  return r.stdout.replace(/__OK__\s*$/, '');
}

export function sortEntries(list: Entry[], by: 'name' | 'size' | 'date', showHidden: boolean) {
  return list
    .filter((e) => showHidden || !e.name.startsWith('.'))
    .sort((a, b) => {
      const d = Number(isDir(b)) - Number(isDir(a));
      if (d) return d;
      if (by === 'size') return b.size - a.size;
      if (by === 'date') return b.mtime - a.mtime;
      return a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' });
    });
}

export const join = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
export const parent = (p: string) => (p === '/' ? '/' : p.replace(/\/[^/]+\/?$/, '') || '/');

export function nameProblem(name: string) {
  if (!name.trim()) return tr('Пустое имя', 'Name is empty');
  if (name.includes('/')) return tr('Без символа /', 'Name can’t contain /');
  if (name === '.' || name === '..') return tr('Недопустимое имя', 'Invalid name');
  return null;
}

// ---------- operations ----------

export async function sh(server: Server, root: boolean, script: string, fallback: string) {
  const r = await runShell(server, `${script}\necho __OK__`, { root });
  if (!r.stdout.includes('__OK__'))
    throw new Error((r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') || fallback);
  return r.stdout.replace(/__OK__\s*$/, '');
}

export function makeDir(server: Server, root: boolean, dir: string, name: string) {
  if (win(server))
    return logged(server, tr(`Файлы: создана папка ${name}`, `Files: created folder ${name}`), () =>
      ps(
        server,
        `New-Item -ItemType Directory -Path ${psq(winNative(join(dir, name)))} | Out-Null`,
        tr('Не удалось создать папку', 'Couldn’t create the folder'),
      ),
    );
  return logged(server, tr(`Файлы: создана папка ${name}`, `Files: created folder ${name}`), () =>
    sh(
      server,
      root,
      `set -e\nmkdir -- ${shq(join(dir, name))}`,
      tr('Не удалось создать папку', 'Couldn’t create the folder'),
    ),
  );
}

/** Keys, the home folder, PAM: the app makes sure it can still log in, or all is put back. */
export const guardPaths = <T>(
  server: Server,
  root: boolean,
  paths: string[],
  work: () => Promise<T>,
) =>
  paths.some((p) => isAccessPath(p, server)) ? withAccess(server, work, { soft: !root }) : work();

export function rename(server: Server, root: boolean, dir: string, from: string, to: string) {
  refuseProtected(join(dir, from), 'move');
  if (win(server))
    return logged(server, tr(`Файлы: ${from} → ${to}`, `Files: ${from} → ${to}`), () =>
      ps(
        server,
        `if (Test-Path -LiteralPath ${psq(winNative(join(dir, to)))}) { throw ${psq(tr('Такое имя уже есть', 'That name is already taken'))} }
Rename-Item -LiteralPath ${psq(winNative(join(dir, from)))} -NewName ${psq(to)}`,
        tr('Не удалось переименовать', 'Couldn’t rename'),
      ),
    );
  return logged(server, tr(`Файлы: ${from} → ${to}`, `Files: ${from} → ${to}`), () =>
    guardPaths(server, root, [join(dir, from)], () =>
      sh(
        server,
        root,
        `set -e\n[ ! -e ${shq(join(dir, to))} ] && [ ! -L ${shq(join(dir, to))} ] || { echo "${tr('Такое имя уже есть', 'That name is already taken')}" >&2; exit 1; }\nmv -- ${shq(join(dir, from))} ${shq(join(dir, to))}`,
        tr('Не удалось переименовать', 'Couldn’t rename'),
      ),
    ),
  );
}

/** Folders a server can't live without: never deleted, moved or renamed from here. */
const PROTECTED = [
  /^\/(bin|boot|dev|etc|home|lib|lib32|lib64|libx32|media|mnt|opt|proc|root|run|sbin|srv|sys|tmp|usr|var)?$/,
  /^\/(dev|proc|sys)\//,
  /^\/usr\/(local\/)?[^/]+$/,
  /^\/var\/(backups|cache|db|lib|local|lock|log|mail|run|snap|spool|tmp|www)$/,
  // Data of Docker and databases: they have their own screens, with backups.
  /^\/var\/lib\/(docker|containerd|containers|rancher|kubelet|etcd|mysql|mariadb|postgresql|pgsql|mongodb|mongo|redis|valkey|clickhouse|elasticsearch|opensearch|influxdb|cassandra)(\/|$)/,
  /^\/var\/db\/(mysql|postgres|redis|mongodb)[^/]*(\/|$)/,
  /^\/var\/lib\/(dpkg|rpm|apt|apk|pacman|systemd)$/,
  /^\/etc\/(ssh|systemd|pam\.d|passwd|shadow|group|gshadow|sudoers|fstab|sudoers\.d)$/,
];

export const isProtected = (path: string) => {
  const p = path.replace(/\/+$/, '') || '/';
  return PROTECTED.some((r) => r.test(p)) || WIN_PROTECTED.test(path);
};

function refuseProtected(path: string, what: 'delete' | 'move') {
  if (!isProtected(path)) return;
  throw new Error(
    what === 'delete'
      ? tr(
          `${path} — системная папка или данные базы и Docker. Отсюда её не удалить.`,
          `${path} is a system folder, or database or Docker data. It can’t be deleted from here.`,
        )
      : tr(
          `${path} — системная папка или данные базы и Docker. Отсюда её не переместить.`,
          `${path} is a system folder, or database or Docker data. It can’t be moved from here.`,
        ),
  );
}

/**
 * Stops the script ($P: the path) before anything is touched when there is data behind it that
 * a server lives on: a mounted disk, a database's files, something a container uses.
 */
export function dataGuard(what: 'delete' | 'move') {
  const no = (ru: string, en: string) =>
    `{ echo "${what === 'delete' ? tr(`Не удалено: ${ru}`, `Not deleted: ${en}`) : tr(`Не перемещено: ${ru}`, `Not moved: ${en}`)}" >&2; exit 1; }`;
  const inside = `awk -v h="$P" '$0 == h || index($0, h "/") == 1 { f = 1 } END { exit !f }'`;
  const db = 'PG_VERSION ibdata1 WiredTiger appendonlydir';
  return [
    // A link itself holds nothing: what it points at stays.
    'if [ ! -L "$P" ]; then',
    `  ! { awk '{ print $2 }' /proc/mounts 2>/dev/null || mount | sed 's/^.* on //; s/ (.*$//'; } | ${inside} || ${no('внутри подключён диск', 'a disk is mounted inside')}`,
    `  [ ! -d "$P" ] || [ -z "$(find "$P" \\( -name PG_VERSION -o -name ibdata1 -o -name WiredTiger -o -name dump.rdb -o -name appendonlydir \\) 2>/dev/null | head -n 1)" ] || ${no('внутри файлы базы данных', 'there are database files inside')}`,
    `  d=$P; while [ -n "$d" ] && [ "$d" != / ]; do for x in ${db}; do [ ! -e "$d/$x" ] || ${no('это файлы базы данных', 'these are database files')}; done; d=\${d%/*}; done`,
    '  if command -v docker >/dev/null 2>&1; then',
    `    ! { docker ps -aq 2>/dev/null | xargs docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' 2>/dev/null | ${inside}; } || ${no('этим пользуются контейнеры Docker', 'Docker containers use it')}`,
    '  fi',
    'fi',
  ].join('\n');
}
const WIN_PROTECTED =
  /^\/[A-Za-z]:(\/(Windows|Program Files|Program Files \(x86\)|ProgramData|Users|Users\/[^/]+|System Volume Information|Recovery|Boot))?\/?$/i;

export function remove(server: Server, root: boolean, dir: string, e: Entry) {
  const p = join(dir, e.name);
  refuseProtected(p, 'delete');
  if (win(server))
    return logged(server, tr(`Файлы: удалено ${p}`, `Files: deleted ${p}`), () =>
      ps(
        server,
        `Remove-Item -LiteralPath ${psq(winNative(p))} -Recurse -Force`,
        tr('Не удалось удалить', 'Couldn’t delete'),
      ),
    );
  return logged(server, tr(`Файлы: удалено ${p}`, `Files: deleted ${p}`), () =>
    sh(
      server,
      root,
      `P=${shq(p)}\n${dataGuard('delete')}\nset -e\nrm -rf -- "$P"`,
      tr('Не удалось удалить', 'Couldn’t delete'),
    ),
  );
}

// ---------- transfer ----------

const DOWN_CHUNK = 1024 * 1024; // raw bytes per exec (≈1.4 MB of base64)
export const MAX_DOWNLOAD = 300 * 1024 * 1024;
const UP_CHUNK = 72 * 1024; // the base64 must fit one shell argument (128 KB)
export const MAX_UPLOAD = 100 * 1024 * 1024;

export type Progress = (done: number, total: number) => void;

function safeLocalName(name: string) {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) || 'file';
}

/** The size behind a link too; refuses what can't be read, which would come as an empty file. */
async function realSize(server: Server, root: boolean, path: string) {
  const r = await runShell(
    server,
    `f=${shq(path)}; [ -f "$f" ] || { echo __NOFILE__; exit 0; }; [ -r "$f" ] || { echo __NOREAD__; exit 0; }; echo "__SIZE__ $(stat -L -c %s -- "$f" 2>/dev/null || stat -L -f %z -- "$f")"`,
    { root },
  );
  const size = Number(r.stdout.match(/__SIZE__ (\d+)/)?.[1] ?? NaN);
  if (r.stdout.includes('__NOREAD__'))
    throw new Error(tr('Нет прав на чтение', 'No read permission'));
  if (!Number.isFinite(size))
    throw new Error(
      tr('Это не файл, или его уже нет', 'This isn’t a file, or it is no longer there'),
    );
  if (size > MAX_DOWNLOAD)
    throw new Error(
      tr(
        `Файл больше ${MAX_DOWNLOAD / 1024 / 1024} МБ — такой лучше скачать с компьютера`,
        `The file is over ${MAX_DOWNLOAD / 1024 / 1024} MB — better download it from a computer`,
      ),
    );
  return size;
}

/** Earlier downloads were already shared or saved: they'd only pile up in the cache. */
function dropOldDownloads() {
  try {
    const old = Date.now() - 60 * 60 * 1000;
    for (const x of Paths.cache.list()) {
      const at = x.name.match(/^dl-([0-9a-z]+)$/)?.[1];
      if (at && parseInt(at, 36) < old) x.delete();
    }
  } catch {
    // the cache is the system's to clean too
  }
}

/** Downloads a server file into the app cache; returns the local file. */
export async function download(
  server: Server,
  root: boolean,
  path: string,
  size: number,
  onProgress?: Progress,
  signal?: { cancelled: boolean },
) {
  if (size > MAX_DOWNLOAD)
    throw new Error(
      tr(
        `Файл больше ${MAX_DOWNLOAD / 1024 / 1024} МБ — такой лучше скачать с компьютера`,
        `The file is over ${MAX_DOWNLOAD / 1024 / 1024} MB — better download it from a computer`,
      ),
    );
  if (!win(server)) size = await realSize(server, root, path);
  dropOldDownloads();
  const name = safeLocalName(path.split('/').pop() ?? 'file');
  const file = new File(Paths.cache, `dl-${Date.now().toString(36)}`, name);
  file.parentDirectory.create({ intermediates: true, idempotent: true });
  file.create({ overwrite: true });
  const blocks = Math.max(1, Math.ceil(size / DOWN_CHUNK));
  const bs = 64 * 1024;
  const per = DOWN_CHUNK / bs;
  for (let i = 0; i < blocks; i++) {
    if (signal?.cancelled) {
      file.delete();
      throw new Error(tr('Отменено', 'Cancelled'));
    }
    const r = await runShell(
      server,
      win(server)
        ? psCommand(
            `${WIN_HEAD}$f = [IO.File]::Open(${psq(winNative(path))}, 'Open', 'Read', 'ReadWrite')
try { [void]$f.Seek(${i * DOWN_CHUNK}, 'Begin'); $b = New-Object byte[] ${DOWN_CHUNK}; $n = 0
while ($n -lt $b.Length) { $k = $f.Read($b, $n, $b.Length - $n); if ($k -le 0) { break }; $n += $k }
[Convert]::ToBase64String($b, 0, $n) } finally { $f.Close() }
'__OK__'`,
          )
        : `dd if=${shq(path)} bs=${bs} skip=${i * per} count=${per} 2>/dev/null | base64 | tr -d '\\n'; echo; echo __OK__`,
      { root },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        r.stderr.trim().split('\n').pop() ||
          tr('Не удалось прочитать файл', 'Couldn’t read the file'),
      );
    const b64 = r.stdout.slice(0, r.stdout.lastIndexOf('__OK__')).trim();
    if (b64) await file.write(b64, { encoding: 'base64', append: true });
    onProgress?.(Math.min(size, (i + 1) * DOWN_CHUNK), size);
  }
  if (file.size < size) {
    file.delete();
    throw new Error(
      tr('Файл скачался не полностью — попробуйте ещё раз', 'The file came incomplete — try again'),
    );
  }
  await logged(server, tr(`Файлы: скачан ${path}`, `Files: downloaded ${path}`), async () => {});
  return file;
}

export const MAX_TEXT = 512 * 1024;

export type TextFile = {
  text: string;
  /** Kept aside for saving: the editor works with plain \\n and no BOM. */
  crlf: boolean;
  bom: boolean;
  /** Not UTF-8 (cp1251…): saving it from here would ruin the letters. */
  lossy: boolean;
};

/** Bytes of a text file → what the editor shows. */
export function decodeText(bytes: Uint8Array): TextFile {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const body = bom ? bytes.subarray(3) : bytes;
  let text = new TextDecoder().decode(body);
  const back = text.includes('\uFFFD') ? new TextEncoder().encode(text) : body;
  const lossy = back.length !== body.length || back.some((b, i) => b !== body[i]);
  const ends = text.split('\n').length - 1;
  const crlf = ends > 0 && text.split('\r\n').length - 1 === ends;
  if (crlf) text = text.replace(/\r\n/g, '\n');
  return { text, crlf, bom, lossy };
}

/** The editor's text as it has to be in the file. */
export function encodeText(text: string, f: Pick<TextFile, 'crlf' | 'bom'>) {
  return (f.bom ? '\uFEFF' : '') + (f.crlf ? text.replace(/\r?\n/g, '\r\n') : text);
}

/** The end of a large file (a log): read-only. */
export async function readTail(
  server: Server,
  root: boolean,
  path: string,
  max = 256 * 1024,
): Promise<TextFile> {
  const r = await runShell(
    server,
    `f=${shq(path)}; [ -f "$f" ] && [ -r "$f" ] || { echo __NOREAD__; exit 0; }; echo __TEXT__; tail -c ${max} "$f" | base64 | tr -d '\\n'; echo; echo __OK__`,
    { root },
  );
  const m = r.stdout.match(/__TEXT__\r?\n([A-Za-z0-9+/=]*)\r?\n__OK__/);
  if (!m) throw new Error(tr('Нет прав на чтение', 'No read permission'));
  const t = decodeText(b64Bytes(m[1]));
  // The cut falls in the middle of a line.
  const cut = t.text.length > max / 4 ? t.text.indexOf('\n') + 1 : 0;
  return { ...t, text: t.text.slice(cut).replace(/\0/g, '') };
}

/** Reads a small text file (for viewing/editing). */
export async function readText(
  server: Server,
  root: boolean,
  path: string,
  max = MAX_TEXT,
): Promise<TextFile> {
  const r = await runShell(
    server,
    win(server)
      ? psCommand(
          `${WIN_HEAD}$f = ${psq(winNative(path))}
try { $b = [IO.File]::ReadAllBytes($f) } catch { '__NOREAD__'; exit 0 }
if ($b.Length -gt ${max}) { '__BIG__ ' + $b.Length; exit 0 }
if ([Array]::IndexOf($b, [byte]0, 0, [Math]::Min($b.Length, 8000)) -ge 0) { '__BINARY__'; exit 0 }
'__TEXT__'; [Convert]::ToBase64String($b); '__OK__'`,
        )
      : `f=${shq(path)}; [ -f "$f" ] || { echo __NOFILE__; exit 0; }; [ -r "$f" ] || { echo __NOREAD__; exit 0; }; s=$(wc -c < "$f"); [ "$s" -le ${max} ] || { echo "__BIG__ $s"; exit 0; }; n=$(head -c 8000 "$f" | tr -dc '\\000' | wc -c); [ "$n" -eq 0 ] || { echo __BINARY__; exit 0; }; echo __TEXT__; base64 "$f" | tr -d '\\n'; echo; echo __OK__`,
    { root },
  );
  r.stdout = r.stdout.replace(/\r/g, '');
  if (r.stdout.includes('__NOFILE__'))
    throw new Error(
      tr('Это не обычный файл — его нельзя открыть', 'Not a regular file — it can’t be opened'),
    );
  if (r.stdout.includes('__NOREAD__'))
    throw new Error(tr('Нет прав на чтение', 'No read permission'));
  const big = r.stdout.match(/__BIG__ (\d+)/);
  if (big)
    throw new Error(
      tr(
        `Файл слишком большой для просмотра (${Math.round(Number(big[1]) / 1024)} КБ) — скачайте его`,
        `The file is too large to view (${Math.round(Number(big[1]) / 1024)} KB) — download it instead`,
      ),
    );
  if (r.stdout.includes('__BINARY__'))
    throw new Error(
      tr('Это не текстовый файл — скачайте его', 'This isn’t a text file — download it instead'),
    );
  const m = r.stdout.match(/__TEXT__\n([A-Za-z0-9+/=]*)\n__OK__/);
  if (!m)
    throw new Error(r.stderr.trim() || tr('Не удалось прочитать файл', 'Couldn’t read the file'));
  return decodeText(b64Bytes(m[1]));
}

function b64Bytes(b64: string) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToB64(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Puts an upload in place of the old file: nothing lost on the way, the old owner and rights
 * kept, a link still pointing at the file it did.
 */
export function finishUpload(tmp: string, target: string, size: number) {
  return [
    `N=${shq(tmp)}; T=${shq(target)}`,
    `[ "$(wc -c < "$N" | tr -d ' ')" = ${size} ] || { echo "${tr('Файл дошёл не полностью (мало места?)', 'The file came incomplete (no space left?)')}" >&2; exit 1; }`,
    'if [ -L "$T" ]; then R=$(readlink -f -- "$T" 2>/dev/null); [ -z "$R" ] || T=$R; fi',
    'if [ -f "$T" ]; then',
    '  m=$(stat -c %a -- "$T" 2>/dev/null || stat -f %Lp -- "$T" 2>/dev/null); o=$(stat -c %u:%g -- "$T" 2>/dev/null || stat -f %u:%g -- "$T" 2>/dev/null)',
    '  [ -z "$o" ] || chown "$o" "$N" 2>/dev/null; [ -z "$m" ] || chmod "$m" "$N" 2>/dev/null',
    'fi',
    'set -e\nmv -f -- "$N" "$T"',
  ].join('\n');
}

/**
 * Uploads a local file into `dir`. Written to a temp name and moved into
 * place at the end, so a broken upload never leaves half a file.
 */
export async function upload(
  server: Server,
  root: boolean,
  dir: string,
  local: File,
  name: string,
  onProgress?: Progress,
  signal?: { cancelled: boolean },
) {
  const size = local.size ?? 0;
  if (size > MAX_UPLOAD)
    throw new Error(
      tr(
        `Файл больше ${MAX_UPLOAD / 1024 / 1024} МБ — его лучше загрузить с компьютера`,
        `The file is over ${MAX_UPLOAD / 1024 / 1024} MB — better upload it from a computer`,
      ),
    );
  const target = join(dir, name);
  const tmp = join(dir, `.${name}.sm-upload`);
  if (win(server)) return uploadWindows(server, target, tmp, local, size, onProgress, signal);
  return logged(server, tr(`Файлы: загружен ${target}`, `Files: uploaded ${target}`), async () => {
    await sh(
      server,
      root,
      `set -e\n: > ${shq(tmp)}`,
      tr('Нет прав на запись в эту папку', 'No write permission for this folder'),
    );
    const handle = local.open();
    try {
      let done = 0;
      while (done < size) {
        if (signal?.cancelled) throw new Error(tr('Отменено', 'Cancelled'));
        handle.offset = done;
        const bytes = await handle.readBytes(Math.min(UP_CHUNK, size - done));
        if (!bytes.length) break;
        await sh(
          server,
          root,
          `set -e\nprintf %s ${shq(bytesToB64(bytes))} | base64 -d >> ${shq(tmp)}`,
          tr('Ошибка записи', 'Write error'),
        );
        done += bytes.length;
        onProgress?.(done, size);
      }
      await sh(
        server,
        root,
        finishUpload(tmp, target, size),
        tr('Не удалось сохранить', 'Couldn’t save'),
      );
    } catch (e) {
      await runShell(server, `rm -f -- ${shq(tmp)}`, { root }).catch(() => {});
      throw e;
    } finally {
      handle.close();
    }
  });
}

/**
 * Windows: cmd.exe takes at most 8191 characters per command, so chunks
 * are appended as base64 text without -EncodedCommand (no $ or quotes in
 * them), and PowerShell decodes the whole file at the end.
 */
async function uploadWindows(
  server: Server,
  target: string,
  tmp: string,
  local: File,
  size: number,
  onProgress?: Progress,
  signal?: { cancelled: boolean },
) {
  const p = platformOf(server);
  // Multiples of 3: base64 pieces then join without padding in between.
  const chunk = p?.shell === 'powershell' ? 18 * 1024 : 5115;
  const b64 = winNative(`${tmp}.b64`);
  if (/[%"$`]/.test(b64))
    throw new Error(
      tr(
        'В пути есть символы %, ", $ или ` — загрузите файл в другую папку',
        'The path contains %, ", $ or ` — upload into another folder',
      ),
    );
  return logged(server, tr(`Файлы: загружен ${target}`, `Files: uploaded ${target}`), async () => {
    await ps(
      server,
      `[IO.File]::WriteAllText(${psq(b64)}, '')`,
      tr('Нет прав на запись в эту папку', 'No write permission for this folder'),
    );
    const handle = local.open();
    try {
      let done = 0;
      while (done < size) {
        if (signal?.cancelled) throw new Error(tr('Отменено', 'Cancelled'));
        handle.offset = done;
        const bytes = await handle.readBytes(Math.min(chunk, size - done));
        if (!bytes.length) break;
        const r = await runShell(
          server,
          `powershell -NoProfile -NonInteractive -Command "[IO.File]::AppendAllText(${psq(b64)}, '${bytesToB64(bytes)}'); 'OK__CHUNK'"`,
        );
        if (!r.stdout.includes('OK__CHUNK'))
          throw new Error(
            (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') ||
              tr('Ошибка записи', 'Write error'),
          );
        done += bytes.length;
        onProgress?.(done, size);
      }
      await ps(
        server,
        `[IO.File]::WriteAllBytes(${psq(winNative(target))}, [Convert]::FromBase64String([IO.File]::ReadAllText(${psq(b64)})))
Remove-Item -LiteralPath ${psq(b64)} -Force`,
        tr('Не удалось сохранить', 'Couldn’t save'),
      );
    } catch (e) {
      await ps(server, `Remove-Item -LiteralPath ${psq(b64)} -Force`, '').catch(() => {});
      throw e;
    } finally {
      handle.close();
    }
  });
}

export function fileSize(n: number) {
  if (n < 1024) return tr(`${n} Б`, `${n} B`);
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} ${tr('КБ', 'KB')}`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} ${tr('МБ', 'MB')}`;
  return `${(n / 1024 ** 3).toFixed(1)} ${tr('ГБ', 'GB')}`;
}
