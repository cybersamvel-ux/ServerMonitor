/**
 * Backups watched by the agent (0.2.9+): each is an alert rule
 * "backup_age" whose target is "file:/path" (newest mtime of a file or of a
 * folder's entries) or "unit:name.service" (last successful run). The app
 * also suggests candidates it finds on the server.
 */
import { base64Encode, runAgent, runShell, shq } from './agent';
import { logged } from './action-log';
import { newRuleId, type AlertRule } from './alerts';
import { tr } from './i18n';
import { changeCronJob, nextCron, validCronSchedule } from './schedule';
import type { Server } from './servers';

export type BackupStatus = {
  id: string;
  name: string;
  target: string;
  enabled: boolean;
  hours: number;
  /** unix sec; 0 = never. */
  last: number;
  detail?: string;
};

/** What a folder (or file) of copies really holds. */
export type Copies = {
  path: string;
  missing?: boolean;
  /** A single file, perhaps an empty mark: its date is all that matters. */
  single?: boolean;
  /** Files with something in them, and their total size. */
  count: number;
  bytes: number;
  /** unix sec; 0: not one. */
  last: number;
  /** Newest first, empty files included. */
  files: { name: string; bytes: number; at: number }[];
};

export type Candidate = { target: string; name: string; why: string; copies?: Copies };

/** A cron job that looks like a backup: from a user's crontab or from a system file. */
export type BackupCron = { line: string; user?: string; file?: string };

/** Folders the app itself puts copies into. */
export const APP_FOLDERS: { path: string; title: string; screen: string }[] = [
  {
    path: '/var/backups/databases',
    title: tr('Дампы баз данных', 'Database dumps'),
    screen: 'databases',
  },
  { path: '/var/backups/wordpress', title: 'WordPress', screen: 'wp' },
  {
    path: '/var/backups/docker-volumes',
    title: tr('Тома Docker', 'Docker volumes'),
    screen: 'docker-volumes',
  },
];

/**
 * copies PATH: its files, newest first. The same rules the agent follows: three levels
 * deep, empty files are not copies, a subfolder of folders alone (rsnapshot) counts by
 * its own date ("D time"). "P path", then "M" (missing) or "S count bytes last"
 * and up to N lines "L time size name".
 */
const COPIES_FN = String.raw`copies() {
  printf 'P\t%s\n' "$1"
  [ -e "$1" ] || { printf 'M\n'; return; }
  [ -d "$1" ] || printf 'F\n'
  if stat -c %Y / >/dev/null 2>&1; then set -- "$1" "$2" -c '%Y %s %n'; else set -- "$1" "$2" -f '%m %z %N'; fi
  for d in "$1"/*/; do
    [ -d "$d" ] && [ -z "$(find "$d" -maxdepth 1 ! -type d 2>/dev/null | head -n 1)" ] && [ -n "$(ls -A "$d" 2>/dev/null)" ] && printf 'D\t%s\n' "$(stat "$3" "$4" "$d" 2>/dev/null | cut -d' ' -f1)"
  done
  find "$1" -maxdepth 3 -type f -exec stat "$3" "$4" {} + 2>/dev/null | sort -rn | awk -v base="$1" -v max="$2" '
    { at = $1; size = $2; name = $0; sub(/^[0-9]+ [0-9]+ /, "", name)
      if (index(name, base "/") == 1) name = substr(name, length(base) + 2); else sub(/.*\//, "", name)
      if (size > 0) { n++; sum += size; if (!last) last = at }
      if (NR <= max) printf "L\t%d\t%.0f\t%s\n", at, size, name }
    END { printf "S\t%d\t%.0f\t%d\n", n, sum, last }'
}`;

export function copiesCommand(paths: string[], max = 1) {
  return `export LC_ALL=C\n${COPIES_FN}\n${paths.map((p) => `copies ${shq(p)} ${max}`).join('\n')}\necho __COPIES_OK__`;
}

export function parseCopies(stdout: string): Copies[] {
  const out: Copies[] = [];
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    const [tag, a, b, ...c] = line.split('\t');
    const cur = out[out.length - 1];
    if (tag === 'P') out.push({ path: a, count: 0, bytes: 0, last: 0, files: [] });
    else if (!cur) continue;
    else if (tag === 'M') cur.missing = true;
    else if (tag === 'F') cur.single = true;
    else if (tag === 'L') {
      cur.files.push({ at: Number(a) || 0, bytes: Number(b) || 0, name: c.join('\t') });
      if (cur.single) cur.last = cur.files[0].at;
    } else if (tag === 'D') cur.last = Math.max(cur.last, Number(a) || 0);
    else if (tag === 'S') {
      cur.count = Number(a) || 0;
      cur.bytes = Number(b) || 0;
      cur.last = Math.max(cur.last, Number(c[0]) || 0);
    }
  }
  return out;
}

/** restic and Borg keep their own records there: their sizes say nothing about the backup. */
export const isRepository = (name: string, target: string) =>
  /\/snapshots$/.test(target) || /^(restic|borg) /.test(name);

/**
 * What looks wrong with the copies themselves: the newest file is empty, or far smaller
 * than the one of the same kind before it.
 */
export function copiesProblem(c: Copies): string | null {
  const [first] = c.files;
  if (!first || c.single) return null;
  if (!first.bytes)
    return tr(`Последний файл пустой: ${first.name}`, `The newest file is empty: ${first.name}`);
  const kind = (n: string) => n.replace(/\d+/g, '#');
  const before = c.files.slice(1).find((f) => f.bytes && kind(f.name) === kind(first.name));
  if (before && before.bytes > 10_240 && first.bytes < before.bytes / 2)
    return tr(
      'Последняя копия меньше половины предыдущей. Проверьте, всё ли в неё попало.',
      'The newest copy is less than half of the one before. Check that nothing is missing.',
    );
  return null;
}

/** Copy folders people usually have; the app's own ones are asked about separately. */
const FOLDERS =
  '/backup /backups /root/backup /root/backups /home/*/backup /home/*/backups /srv/backup /srv/backups /srv/*/backup /srv/*/backups /opt/*/backup /opt/*/backups /data/backup /data/backups /data/*/backups /var/backups/mysql /var/backups/postgresql /var/backups/db /var/lib/*/backups';

export const DETECT_COMMAND = String.raw`export LC_ALL=C
${COPIES_FN}
# systemd services and timers that look like backups (dpkg-db-backup keeps the package list only)
[ -d /run/systemd/system ] && systemctl list-unit-files --type=service --type=timer --no-legend --plain 2>/dev/null | awk '{print $1}' | grep -Ei 'backup|restic|borg|duplicity|kopia|rsnapshot|pgbackrest|bacula|rclone|autorestic|borgmatic' | grep -v '@' | grep -vE '^(dpkg-db-backup|systemd-)' | sed 's/^/U /'
# restic and borg repositories
for base in /backup /backups /srv /mnt /var/backups /home /root /opt /data; do
  [ -d "$base" ] || continue
  find "$base" -maxdepth 4 \( -name snapshots -path '*/snapshots' -o -name README \) 2>/dev/null | head -n 50 | while read -r f; do
    d=$(dirname "$f")
    if [ "$(basename "$f")" = snapshots ] && [ -f "$d/config" ]; then echo "R restic $d/snapshots"; fi
    if [ "$(basename "$f")" = README ] && grep -q 'Borg Backup repository' "$f" 2>/dev/null; then echo "R borg $d"; fi
  done
done
# folders with copies
for d in ${FOLDERS}; do [ -d "$d" ] && copies "$d" 1; done
for d in ${APP_FOLDERS.map((f) => f.path).join(' ')}; do [ -d "$d" ] && copies "$d" 1; done
# cron jobs that mention a backup tool
K='restic|borg|backup|duplicity|rclone|mysqldump|mariadb-dump|pg_dump|mongodump'
for f in /etc/crontab /etc/cron.d/*; do [ -f "$f" ] && grep -vE '^[[:space:]]*(#|[A-Za-z_]+[[:space:]]*=)' "$f" 2>/dev/null | grep -Ei "$K" | head -n 10 | while read -r l; do printf 'C\t\t%s\t%s\n' "$f" "$l"; done; done
for f in /etc/periodic/*/* /etc/cron.daily/* /etc/cron.weekly/* /etc/cron.hourly/* /etc/cron.monthly/*; do [ -f "$f" ] && echo "$f" | grep -qEi "$K" && printf 'C\t\t%s\t%s\n' "$f" "$f"; done
for u in $(cut -d: -f1 /etc/passwd); do crontab -u "$u" -l 2>/dev/null | grep -vE '^[[:space:]]*(#|[A-Za-z_]+[[:space:]]*=)' | grep -Ei "$K" | head -n 10 | while IFS= read -r l; do printf 'C\t%s\t\t%s\n' "$u" "$l"; done; done
echo __DETECT_OK__`;

export function parseCandidates(
  stdout: string,
  existing: string[],
): { found: Candidate[]; cron: BackupCron[]; app: Copies[] } {
  stdout = stdout.replace(/\r/g, '');
  const found: Candidate[] = [];
  const cron: BackupCron[] = [];
  const known = existing.map((t) => t.replace(/\/snapshots$/, ''));
  const add = (c: Candidate) => {
    if (!existing.includes(c.target) && !found.some((f) => f.target === c.target)) found.push(c);
  };
  for (const line of stdout.split('\n')) {
    if (line.startsWith('C\t')) {
      const [, user, file, ...rest] = line.split('\t');
      const text = rest.join('\t').trim();
      // Its marker file is already watched.
      if (text && !known.some((t) => t.startsWith('file:') && text.includes(t.slice(5))))
        cron.push({ line: text, ...(user ? { user } : {}), ...(file ? { file } : {}) });
      continue;
    }
    const [tag, ...rest] = line.split(' ');
    const v = rest.join(' ').trim();
    if (!v) continue;
    if (tag === 'U') {
      // A timer starts a service of the same name: watch the service's result.
      const svc = v.replace(/\.timer$/, '.service');
      add({
        target: `unit:${svc}`,
        name: svc.replace(/\.service$/, ''),
        why: tr('служба systemd', 'systemd service'),
      });
    } else if (tag === 'R') {
      const [kind, ...p] = rest;
      const path = p.join(' ');
      add({
        target: `file:${path}`,
        name: `${kind} ${path.replace(/\/snapshots$/, '')}`,
        why:
          kind === 'restic'
            ? tr('репозиторий restic', 'restic repository')
            : tr('репозиторий Borg', 'Borg repository'),
      });
    }
  }
  const copies = parseCopies(stdout).filter((c) => !c.missing);
  const isApp = (c: Copies) => APP_FOLDERS.some((f) => f.path === c.path);
  for (const c of copies)
    // An empty folder is no backup, and a repository is already there by its own name.
    if (
      !isApp(c) &&
      c.files.length &&
      !found.some((f) => f.name === `borg ${c.path}` || f.name === `restic ${c.path}`)
    )
      add({
        target: `file:${c.path}`,
        name: c.path,
        why: tr('папка бэкапов', 'backup folder'),
        copies: c,
      });
  return { found, cron, app: copies.filter((c) => isApp(c) && c.files.length) };
}

export function backupStatus(server: Server) {
  return runAgent<{ now: number; backups: BackupStatus[] }>(server, ['backups', 'status'], {
    root: true,
  });
}

async function updateRules(server: Server, change: (rules: AlertRule[]) => AlertRule[]) {
  const cur = await runAgent<{ rules: AlertRule[] }>(server, ['alerts', 'get'], { root: true });
  const rules = change(cur.rules);
  await runAgent(server, ['alerts', 'set', base64Encode(JSON.stringify({ rules }))], {
    root: true,
  });
}

/** What was typed or picked → the rule's target. Throws in words. */
export function backupTarget(text: string): string {
  const s = text.trim().replace(/^file:/, '');
  if (s.startsWith('/')) {
    if (s.length > 390 || /[\r\n]/.test(s))
      throw new Error(tr('Слишком длинный путь', 'The path is too long'));
    return `file:${s.length > 1 ? s.replace(/\/+$/, '') : s}`;
  }
  let u = s.replace(/^unit:/, '').replace(/\.timer$/, '.service');
  if (u && !/\.\w+$/.test(u)) u += '.service';
  if (!/^[\w@.:-]+\.service$/.test(u))
    throw new Error(
      tr(
        'Укажите путь, который начинается с /, или имя службы',
        'Enter a path that starts with / or a service name',
      ),
    );
  return `unit:${u}`;
}

/** The target must exist: otherwise the alert would come at once. */
async function checkTarget(server: Server, target: string) {
  const file = target.startsWith('file:');
  const v = target.slice(5);
  const r = await runShell(
    server,
    file
      ? `[ -e ${shq(v)} ] && echo __YES__; echo __DONE__`
      : `systemctl cat ${shq(v)} >/dev/null 2>&1 && echo __YES__; echo __DONE__`,
    { root: true },
  );
  if (!r.stdout.includes('__DONE__'))
    throw new Error(r.stderr.trim() || tr('Сервер не ответил', 'The server did not answer'));
  if (!r.stdout.includes('__YES__'))
    throw new Error(
      file
        ? tr(`На сервере нет ${v}`, `There is no ${v} on the server`)
        : tr(`На сервере нет службы ${v}`, `There is no service ${v} on the server`),
    );
}

export function addBackup(server: Server, name: string, target: string, hours: number) {
  return logged(
    server,
    tr(`Бэкап под присмотром: ${name}`, `Backup watched: ${name}`),
    async () => {
      await checkTarget(server, target);
      await updateRules(server, (rules) => {
        if (rules.some((r) => r.metric === 'backup_age' && r.target === target))
          throw new Error(tr('За этим уже следим', 'This is already watched'));
        return [
          ...rules,
          {
            id: newRuleId(),
            name: name.trim().slice(0, 100) || target.slice(5),
            enabled: true,
            metric: 'backup_age',
            op: '>',
            threshold: hours,
            forSeconds: 0,
            target,
          },
        ];
      });
    },
  );
}

/** Watches a file the app itself makes, or changes how often it is expected. */
export function watchFile(server: Server, name: string, target: string, hours: number) {
  return updateRules(server, (rules) =>
    rules.some((r) => r.metric === 'backup_age' && r.target === target)
      ? rules.map((r) =>
          r.metric === 'backup_age' && r.target === target ? { ...r, threshold: hours } : r,
        )
      : [
          ...rules,
          {
            id: newRuleId(),
            name: name.slice(0, 100),
            enabled: true,
            metric: 'backup_age',
            op: '>',
            threshold: hours,
            forSeconds: 0,
            target,
          },
        ],
  );
}

export function unwatch(server: Server, target: string) {
  return updateRules(server, (rules) =>
    rules.filter((r) => r.metric !== 'backup_age' || r.target !== target),
  );
}

// ---------- cron jobs ----------

/** Marker files of cron jobs; everyone may enter, each file belongs to its job's user. */
export const MARKS_DIR = '/var/backups/servermonitor-marks';

/** Why a mark can't be added to the end of this command, or null. */
export function markProblem(command: string): string | null {
  if (/(^|[^\\])%/.test(command))
    return tr(
      'В команде есть знак %: cron обрежет её на нём, и отметка не сработает.',
      'The command has a % sign: cron cuts it there, so the mark would not work.',
    );
  if (/(^|\s)#|[&;]\s*$/.test(command))
    return tr(
      'Команда заканчивается комментарием, «&» или «;». Отметку нужно добавить вручную.',
      'The command ends with a comment, “&” or “;”. The mark has to be added by hand.',
    );
  return null;
}

export const markedCommand = (command: string, mark: string) => `${command} && touch ${mark}`;

/** The mark file for a job: named after its command, so a second try finds the same one. */
export function markFile(user: string, command: string) {
  const word =
    command
      .split(/\s+/)
      .map((w) => w.replace(/^.*\//, '').replace(/\.\w+$/, ''))
      .find((w) => /restic|borg|backup|duplicity|rclone|dump/i.test(w)) ?? 'backup';
  let h = 0;
  for (const ch of `${user} ${command}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${MARKS_DIR}/${word.replace(/[^\w-]/g, '').slice(0, 30) || 'backup'}-${h.toString(36)}`;
}

/** Makes the mark file (dated now: the countdown starts here) so the job's user can touch it. */
export async function createMark(server: Server, user: string, mark: string) {
  const r = await runShell(
    server,
    `mkdir -p ${MARKS_DIR} && chmod 755 ${MARKS_DIR} && touch ${shq(mark)} && chown ${shq(user)} ${shq(mark)} && chmod 644 ${shq(mark)} && echo __OK__`,
    { root: true },
  );
  if (!r.stdout.includes('__OK__'))
    throw new Error(r.stderr.trim() || tr('Не удалось создать отметку', 'Could not make the mark'));
}

/** Starts the backup's service and does not wait: it may work for hours. */
export function startBackup(server: Server, unit: string) {
  return logged(server, tr(`Бэкап запущен: ${unit}`, `Backup started: ${unit}`), async () => {
    const r = await runShell(
      server,
      `systemctl start --no-block ${shq(unit)} 2>&1 && echo __OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(r.stdout.trim() || tr('Не удалось запустить', 'Could not start'));
  });
}

/** "30 3 * * * cmd" → its schedule and command; null for anything else. */
export function splitCron(line: string): { schedule: string; command: string } | null {
  const m = line.trim().match(/^(@\w+|(?:\S+\s+){4}\S+)\s+(\S.*)$/);
  return m && validCronSchedule(m[1]) ? { schedule: m[1], command: m[2].trim() } : null;
}

/** The longest pause between two runs, in hours, and two more to finish; 0: can't tell. */
export function cronPeriod(schedule: string, now: number): number {
  let at = nextCron(schedule, now);
  let gap = 0;
  for (let i = 0; i < 12 && at; i++) {
    const next = nextCron(schedule, at);
    gap = Math.max(gap, next - at);
    at = next;
  }
  return gap ? Math.ceil(gap / 3600) + 2 : 0;
}

/**
 * Watches a job of a user's crontab: the job leaves a mark when it ends well, the agent
 * looks at the mark's date. The rule goes first: if the job can't be changed, it is taken
 * back.
 */
export async function watchCronJob(server: Server, user: string, line: string, hours: number) {
  const job = splitCron(line);
  const problem = job ? markProblem(job.command) : tr('Не понял эту строку', 'Unclear line');
  if (!job || problem) throw new Error(problem ?? '');
  const mark = markFile(user, job.command);
  await createMark(server, user, mark);
  const target = `file:${mark}`;
  await addBackup(server, mark.slice(MARKS_DIR.length + 1).replace(/-\w+$/, ''), target, hours);
  try {
    await changeCronJob(
      server,
      { key: line, kind: 'user', where: user, user, ...job, enabled: true, raw: line },
      job.schedule,
      markedCommand(job.command, mark),
    );
  } catch (e) {
    await updateRules(server, (rules) =>
      rules.filter((r) => r.metric !== 'backup_age' || r.target !== target),
    ).catch(() => {});
    throw e;
  }
}

export function changeBackup(
  server: Server,
  id: string,
  patch: Partial<Pick<AlertRule, 'enabled' | 'threshold' | 'name'>>,
) {
  return logged(server, tr('Бэкап: изменены настройки', 'Backup: settings changed'), () =>
    updateRules(server, (rules) => rules.map((r) => (r.id === id ? { ...r, ...patch } : r))),
  );
}

export function removeBackup(server: Server, id: string) {
  return logged(server, tr('Бэкап снят с присмотра', 'Backup no longer watched'), () =>
    updateRules(server, (rules) => rules.filter((r) => r.id !== id)),
  );
}

export function ageText(sec: number) {
  const h = Math.floor(sec / 3600);
  if (sec < 3600)
    return tr(
      `${Math.max(1, Math.round(sec / 60))} мин`,
      `${Math.max(1, Math.round(sec / 60))} min`,
    );
  if (h < 72) return tr(`${h} ч`, `${h} h`);
  return tr(`${Math.round(h / 24)} дн.`, `${Math.round(h / 24)} d`);
}
