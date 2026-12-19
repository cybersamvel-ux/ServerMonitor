/**
 * File manager actions on one or many entries: delete, copy, move, pack, unpack, rights.
 * Nothing existing is ever overwritten, and data a server lives on is refused (see dataGuard).
 */
import { useSyncExternalStore } from 'react';

import { logged } from './action-log';
import { runShell, shq } from './agent';
import { dataGuard, fileSize, guardPaths, isProtected, join, sh } from './files';
import { pl, tr } from './i18n';
import { runJob } from './jobs';
import type { Server } from './servers';

export type OpResult = { path: string; error: string | null };

/** Runs `body` ($P: the path) for each path on its own; one failure doesn't stop the others. */
export function eachScript(paths: string[], body: string) {
  return [
    `one() { P=$1; ( ${'\n'}${body}${'\n'}); }`,
    ...paths.map(
      (p, i) =>
        `if o=$(one ${shq(p)} 2>&1 </dev/null); then echo "R|${i}|0|"; else printf 'R|${i}|1|%s\\n' "$(printf '%s\\n' "$o" | grep . | tail -n 1)"; fi`,
    ),
  ].join('\n');
}

export function parseEach(paths: string[], stdout: string): OpResult[] {
  const got = new Map<number, string | null>();
  for (const l of stdout.split('\n')) {
    const m = l.replace(/\r$/, '').match(/^R\|(\d+)\|([01])\|(.*)$/);
    if (m) got.set(Number(m[1]), m[2] === '0' ? null : m[3] || tr('не получилось', 'failed'));
  }
  return paths.map((path, i) => ({
    path,
    error: got.has(i) ? got.get(i)! : tr('сервер не ответил', 'no answer from the server'),
  }));
}

/**
 * As root in the background of the server, so it isn't cut off with the connection; without
 * root over the connection.
 */
async function run(server: Server, root: boolean, title: string, paths: string[], body: string) {
  const script = eachScript(paths, body);
  // A background job's log is read from its end: long lists keep to the connection.
  if (root && paths.length <= 30) {
    const r = await runJob(server, title, script, undefined, { maxMinutes: 60 });
    return parseEach(paths, r.lines.join('\n'));
  }
  return parseEach(paths, (await runShell(server, script, { root })).stdout);
}

const names = (paths: string[]) =>
  paths.length === 1
    ? paths[0]
    : `${paths.length} ${pl(paths.length, 'объект', 'объекта', 'объектов', 'item', 'items')}`;

const refused = (path: string): OpResult => ({
  path,
  error: tr('системная папка или данные базы и Docker', 'a system folder, database or Docker data'),
});

/** Splits off what must not be touched before anything is sent. */
async function guarded(paths: string[], go: (ok: string[]) => Promise<OpResult[]>) {
  const ok = paths.filter((p) => !isProtected(p));
  return [...paths.filter(isProtected).map(refused), ...(ok.length ? await go(ok) : [])];
}

/** How much would go: shown before deleting. */
export async function measure(server: Server, root: boolean, paths: string[]) {
  const r = await runShell(
    server,
    `t() { if command -v timeout >/dev/null 2>&1; then timeout 15 "$@"; else "$@"; fi; }
t du -skc -- ${paths.map(shq).join(' ')} 2>/dev/null | tail -n 1 | awk '{ print "K " $1 }'
echo "N $(t find ${paths.map(shq).join(' ')} ! -type d 2>/dev/null | wc -l | tr -d ' ')"`,
    { root },
  );
  const kb = Number(r.stdout.match(/^K (\d+)/m)?.[1] ?? NaN);
  const files = Number(r.stdout.match(/^N (\d+)/m)?.[1] ?? NaN);
  if (!Number.isFinite(kb) || !Number.isFinite(files)) return null;
  return `${files} ${pl(files, 'файл', 'файла', 'файлов', 'file', 'files')}, ${fileSize(kb * 1024)}`;
}

export function removeAll(server: Server, root: boolean, paths: string[]) {
  const title = tr(`Файлы: удалено ${names(paths)}`, `Files: deleted ${names(paths)}`);
  return logged(server, title, () =>
    guarded(paths, async (ok) => {
      const body = `${dataGuard('delete')}\nrm -rf -- "$P"`;
      return guardPaths(server, root, ok, async () =>
        parseEach(ok, (await runShell(server, eachScript(ok, body), { root })).stdout),
      );
    }),
  );
}

const EXISTS = `{ echo "${tr('такое имя там уже есть', 'that name is already there')}" >&2; exit 1; }`;
const SPACE = `need=$(du -sk -- "$P" 2>/dev/null | awk '{ print $1 }'); free=$(df -Pk "$D" | awk 'NR == 2 { print $4 }'); [ "\${need:-0}" -lt "\${free:-0}" ] || { echo "${tr('не хватит места на диске', 'not enough disk space')}" >&2; exit 1; }`;

/** The script for one path: $D is the folder it goes to. */
export function pasteBody(dir: string, mode: 'copy' | 'move') {
  return [
    `D=${shq(dir)}; n=\${P##*/}; T="\${D%/}/$n"`,
    '[ -d "$D" ] || exit 1',
    `case "$D/" in "$P"/*) echo "${tr('нельзя вложить папку в саму себя', 'a folder can’t go into itself')}" >&2; exit 1;; esac`,
    ...(mode === 'copy'
      ? [
          // A copy next to the original gets a name of its own.
          `if [ "\${P%/*}" = "\${D%/}" ]; then i=1; while [ -e "$T" ] || [ -L "$T" ]; do T="\${D%/}/copy$i-$n"; i=$((i + 1)); done; fi`,
          `[ ! -e "$T" ] && [ ! -L "$T" ] || ${EXISTS}`,
          SPACE,
          'cp -a -- "$P" "$T" || { rm -rf -- "$T"; exit 1; }',
        ]
      : [
          `[ ! -e "$T" ] && [ ! -L "$T" ] || ${EXISTS}`,
          dataGuard('move'),
          `[ "$(df -P "$P" | awk 'NR == 2 { print $1 }')" = "$(df -P "$D" | awk 'NR == 2 { print $1 }')" ] || { ${SPACE}; }`,
          'mv -- "$P" "$T"',
        ]),
  ].join('\n');
}

export function pasteInto(
  server: Server,
  root: boolean,
  paths: string[],
  dir: string,
  mode: 'copy' | 'move',
) {
  const title =
    mode === 'copy'
      ? tr(`Файлы: копия ${names(paths)} в ${dir}`, `Files: copied ${names(paths)} to ${dir}`)
      : tr(`Файлы: ${names(paths)} → ${dir}`, `Files: ${names(paths)} → ${dir}`);
  const go = (ok: string[]) => run(server, root, title, ok, pasteBody(dir, mode));
  return logged(server, title, () =>
    mode === 'copy'
      ? go(paths)
      : guarded(paths, (ok) => guardPaths(server, root, ok, () => go(ok))),
  );
}

/** Packs entries of one folder into a new archive there. */
export function pack(server: Server, root: boolean, dir: string, list: string[], name: string) {
  const target = join(dir, /\.(tar\.gz|tgz)$/i.test(name) ? name : `${name}.tar.gz`);
  const title = tr(`Файлы: архив ${target}`, `Files: archive ${target}`);
  const body = [
    `[ ! -e "$P" ] && [ ! -L "$P" ] || ${EXISTS}`,
    `cd -- ${shq(dir)} || exit 1`,
    // tar's 1: a file changed while it was read (a live log); the archive is still good.
    `(umask 077; tar -czf "$P" -- ${list.map((n) => shq(`./${n}`)).join(' ')}); rc=$?; [ $rc -le 1 ] && tar -tzf "$P" >/dev/null || { rm -f -- "$P"; exit 1; }`,
  ].join('\n');
  return logged(server, title, () => run(server, root, title, [target], body));
}

export const ARCHIVE = /\.(tar|tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2?|tar\.zst|zip|gz)$/i;

/** Unpacks into a new folder next to the archive, so it can't overwrite anything. */
export function unpackBody() {
  const zip = `${tr('на сервере нет unzip — установите его на экране «Пакеты»', 'the server has no unzip — install it on the Packages screen')}`;
  return [
    'n=\${P##*/}; D=\${P%/*}; b=$(printf %s "$n" | sed -E \'s/\\.(tar\\.[A-Za-z0-9]+|tgz|txz|tbz2?|tar|zip|gz)$//I\' 2>/dev/null); [ -n "$b" ] || b=$n',
    'T="$D/$b"; i=1; while [ -e "$T" ] || [ -L "$T" ]; do T="$D/$b-$i"; i=$((i + 1)); done',
    'case "$n" in',
    `  *.zip|*.ZIP) command -v unzip >/dev/null 2>&1 || { echo "${zip}" >&2; exit 1; }; mkdir -- "$T" && unzip -q "$P" -d "$T" >&2 ;;`,
    '  *.tar|*.tgz|*.txz|*.tbz|*.tbz2|*.tar.*) mkdir -- "$T" && tar -xof "$P" -C "$T" ;;',
    '  *) gzip -dc -- "$P" > "$T" ;;',
    'esac || { rm -rf -- "$T"; exit 1; }',
  ].join('\n');
}

export function unpack(server: Server, root: boolean, path: string) {
  const title = tr(`Файлы: распакован ${path}`, `Files: unpacked ${path}`);
  return logged(server, title, () => run(server, root, title, [path], unpackBody()));
}

export function modeProblem(v: string) {
  return /^[0-7]{3,4}$/.test(v)
    ? null
    : tr('Права — три цифры от 0 до 7, например 644', 'Rights are three digits 0–7, e.g. 644');
}

export function ownerProblem(v: string) {
  return /^[A-Za-z0-9_][\w.-]*(:[A-Za-z0-9_][\w.-]*)?$/.test(v)
    ? null
    : tr('Владелец — пользователь или пользователь:группа', 'The owner is a user or user:group');
}

/** chmod or chown; everything inside too when asked for (never for system folders). */
export function setRights(
  server: Server,
  root: boolean,
  path: string,
  what: 'mode' | 'owner',
  value: string,
  inside: boolean,
) {
  const problem = what === 'mode' ? modeProblem(value) : ownerProblem(value);
  if (problem) throw new Error(problem);
  if (isProtected(path)) throw new Error(refused(path).error!);
  const cmd = what === 'mode' ? 'chmod' : 'chown';
  // Folders need «x» to be entered: 644 on everything inside would lock them.
  const script = !inside
    ? `${cmd} ${value} -- "$P"`
    : what === 'owner'
      ? 'chown -R ' + value + ' -- "$P"'
      : `x=$(printf %s ${value} | sed 's/[4567]/&/g; y/4567/5577/'); find "$P" -type d -exec chmod $x {} + && find "$P" -type f -exec chmod ${value} {} +`;
  return logged(
    server,
    tr(`Файлы: ${cmd} ${value} ${path}`, `Files: ${cmd} ${value} ${path}`),
    () =>
      guardPaths(server, root, [path], () =>
        sh(
          server,
          root,
          `P=${shq(path)}\nset -e\n${script}`,
          tr('Не удалось изменить права', 'Couldn’t change the rights'),
        ),
      ),
  );
}

// ---------- cut and copied entries, waiting to be pasted ----------

export type Clip = { serverId: string; paths: string[]; mode: 'copy' | 'move' };

let clip: Clip | null = null;
const listeners = new Set<() => void>();

export function setClip(next: Clip | null) {
  clip = next;
  listeners.forEach((l) => l());
}

export function useClip(serverId: string) {
  const c = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => clip,
  );
  return c?.serverId === serverId ? c : null;
}
