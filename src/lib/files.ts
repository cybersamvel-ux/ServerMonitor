/**
 * Files on the server over the app's one SSH connection (no SFTP in the
 * SSH library, and a second connection is not wanted): listing with stat,
 * transfer as base64 in chunks through exec. Works in Expo Go and in a
 * dev build alike.
 */
import { File, Paths } from 'expo-file-system';

import { logged } from './action-log';
import { runShell, shq } from './agent';
import { tr } from './i18n';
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
    `stat -c '%s|%Y|%A|%U|%F|%n' -- * .[!.]* ..?* 2>/dev/null | head -n ${MAX_ENTRIES + 1}`,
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
  const path = stdout.match(/^path=(.*)$/m)?.[1] ?? '/';
  const linkDirs = new Set<string>();
  const entries: Entry[] = [];
  for (const line of stdout.split('\n')) {
    if (line.startsWith('LD|')) {
      linkDirs.add(line.slice(3));
      continue;
    }
    const m = line.match(/^(\d+)\|(\d+)\|([^|]{10,11})\|([^|]*)\|([^|]+)\|(.+)$/);
    if (!m) continue;
    const kind = m[5];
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

async function sh(server: Server, root: boolean, script: string, fallback: string) {
  const r = await runShell(server, `${script}\necho __OK__`, { root });
  if (!r.stdout.includes('__OK__'))
    throw new Error((r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') || fallback);
  return r.stdout.replace(/__OK__\s*$/, '');
}

export function makeDir(server: Server, root: boolean, dir: string, name: string) {
  return logged(server, tr(`Файлы: создана папка ${name}`, `Files: created folder ${name}`), () =>
    sh(
      server,
      root,
      `set -e\nmkdir -- ${shq(join(dir, name))}`,
      tr('Не удалось создать папку', 'Couldn’t create the folder'),
    ),
  );
}

export function rename(server: Server, root: boolean, dir: string, from: string, to: string) {
  return logged(server, tr(`Файлы: ${from} → ${to}`, `Files: ${from} → ${to}`), () =>
    sh(
      server,
      root,
      `set -e\n[ ! -e ${shq(join(dir, to))} ] || { echo "${tr('Такое имя уже есть', 'That name is already taken')}" >&2; exit 1; }\nmv -- ${shq(join(dir, from))} ${shq(join(dir, to))}`,
      tr('Не удалось переименовать', 'Couldn’t rename'),
    ),
  );
}

/** Paths the delete button refuses outright. */
const PROTECTED =
  /^\/(bin|boot|dev|etc|lib|lib32|lib64|libx32|proc|root|run|sbin|sys|usr|var)?\/?$/;

export function remove(server: Server, root: boolean, dir: string, e: Entry) {
  const p = join(dir, e.name);
  if (PROTECTED.test(p) || p === '/home')
    throw new Error(tr('Эту папку удалять нельзя', 'This folder can’t be deleted'));
  return logged(server, tr(`Файлы: удалено ${p}`, `Files: deleted ${p}`), () =>
    sh(server, root, `set -e\nrm -rf -- ${shq(p)}`, tr('Не удалось удалить', 'Couldn’t delete')),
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
      `dd if=${shq(path)} bs=${bs} skip=${i * per} count=${per} 2>/dev/null | base64 | tr -d '\\n'; echo; echo __OK__`,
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
  await logged(server, tr(`Файлы: скачан ${path}`, `Files: downloaded ${path}`), async () => {});
  return file;
}

/** Reads a small text file (for viewing/editing). */
export async function readText(server: Server, root: boolean, path: string, max = 512 * 1024) {
  const r = await runShell(
    server,
    `f=${shq(path)}; [ -r "$f" ] || { echo __NOREAD__; exit 0; }; s=$(wc -c < "$f"); [ "$s" -le ${max} ] || { echo "__BIG__ $s"; exit 0; }; n=$(head -c 8000 "$f" | tr -dc '\\000' | wc -c); [ "$n" -eq 0 ] || { echo __BINARY__; exit 0; }; echo __TEXT__; base64 "$f" | tr -d '\\n'; echo; echo __OK__`,
    { root },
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
  return decodeUtf8(m[1]);
}

function decodeUtf8(b64: string) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function bytesToB64(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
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
          `printf %s ${shq(bytesToB64(bytes))} | base64 -d >> ${shq(tmp)}`,
          tr('Ошибка записи', 'Write error'),
        );
        done += bytes.length;
        onProgress?.(done, size);
      }
      await sh(
        server,
        root,
        `set -e\nmv -f -- ${shq(tmp)} ${shq(target)}`,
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

export function fileSize(n: number) {
  if (n < 1024) return tr(`${n} Б`, `${n} B`);
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} ${tr('КБ', 'KB')}`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} ${tr('МБ', 'MB')}`;
  return `${(n / 1024 ** 3).toFixed(1)} ${tr('ГБ', 'GB')}`;
}
