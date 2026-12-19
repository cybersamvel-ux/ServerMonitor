/**
 * Database dumps by schedule: a script of the server's own in /etc/servermonitor/dumps, started
 * by root's cron. It dumps every database it finds (new ones too), keeps the last N of each in
 * a folder of its own, and leaves a mark when all went well: the agent alerts when the mark
 * gets old. Dumps made by hand are never touched.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { cronPeriod, MARKS_DIR, unwatch, watchFile } from './backups';
import { DUMP_EXT, DUMP_OK, dumpBody, DUMPS_DIR, dumpTag, inDb, type Db } from './databases';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { editCrontab, startCron, validCronSchedule } from './schedule';
import type { Server } from './servers';

export const DUMP_SCRIPTS = '/etc/servermonitor/dumps';
export const AUTO_DIR = `${DUMPS_DIR}/auto`;
const LOGS = '/var/log/servermonitor';

type Where = Pick<Db, 'kind' | 'where' | 'name'>;

/** "docker-a-chat-postgres-1": the names of the script, the folder and the mark. */
export const dumpJobId = (db: Pick<Db, 'where' | 'name'>) => dumpTag(db).slice(0, -1);

const scriptPath = (id: string) => `${DUMP_SCRIPTS}/${id}.sh`;
const markPath = (id: string) => `${MARKS_DIR}/dumps-${id}`;

/** The shell command listing the databases to dump, one per line. */
function listCommand(db: Where): string {
  switch (db.kind) {
    case 'postgres':
      return inDb(
        db,
        'psql -wAtX -U "$U" -d postgres -c "select datname from pg_database where not datistemplate and datallowconn order by 1"',
      );
    case 'mysql':
      return `${inDb(db, '$B $A -NB -e "show databases"')} | grep -vxE 'information_schema|performance_schema|sys|mysql'`;
    case 'mongo':
      return `${inDb(db, '$M --quiet "$@" --eval "db.adminCommand({listDatabases:1}).databases.forEach(function(d){print(d.name)})"')} | grep -vxE 'admin|config|local'`;
    case 'redis':
      return 'echo all';
  }
}

/** The whole script the server runs. `kb`: the databases' size now, for the first free space check. */
export function dumpJobScript(db: Where, keep: number, kb: number): string {
  if (!/^[\w@.:-]+$/.test(db.name)) throw new Error(tr('Некорректное имя', 'Invalid name'));
  if (!Number.isInteger(keep) || keep < 1 || keep > 365)
    throw new Error(tr('Сколько копий хранить: от 1 до 365', 'Copies to keep: from 1 to 365'));
  const id = dumpJobId(db);
  // The name is put in by the shell: it closes the quotes around the command, if there are any.
  const name = db.where === 'docker' || db.kind === 'postgres' ? `'"$N"'` : '"$N"';
  const body = dumpBody(db as Db, '@@DB@@')
    .split('@@DB@@')
    .join(name);
  return `#!/bin/sh
# ServerMonitor: database dumps by schedule. Changed and switched off in the app.
# job kind=${db.kind} where=${db.where} keep=${keep} name=${db.name}
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin
umask 077
D=${AUTO_DIR}/${id}
KEEP=${keep}
LOG=${LOGS}/dumps-${id}.log
mkdir -p "$D" ${LOGS} && chmod 700 ${DUMPS_DIR} "$D" || exit 1
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOG.lock"
  flock -n 9 || { echo "${tr('Дамп уже выполняется', 'A dump is already running')}"; exit 1; }
fi
ok() { ${DUMP_OK[db.kind]}; }
list() { ${listCommand(db)}; }
# The files of one database, newest first.
copies() { ls -1 "$D/${dumpTag(db)}$1"-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].${DUMP_EXT[db.kind]} 2>/dev/null | sort -r; }
dump() {
  N=$1
  LAST=$(copies "$N" | head -n 1)
  if [ -n "$LAST" ]; then NEED=$(( $(du -k "$LAST" | cut -f1) * 3 / 2 )); else NEED=${Math.ceil(kb)}; fi
  FREE=$(df -Pk "$D" | awk 'NR==2 {print $4}')
  # 200 MB stay free: a full disk would bring the databases down.
  if [ "\${FREE:-0}" -lt $((NEED + 204800)) ]; then echo "$N: ${tr('не хватает места на диске', 'not enough disk space')} ($((\${FREE:-0} / 1024)) MB)"; return 1; fi
  F="$D/${dumpTag(db)}$N-$(date +%Y%m%d-%H%M%S).${DUMP_EXT[db.kind]}"
  if ( ${body} ) </dev/null > "$F.part" 2>"$F.err" && ok "$F.part" && mv "$F.part" "$F"; then
    rm -f "$F.err" "$F.rc"
    echo "$N: ${tr('готово', 'done')}, $(du -k "$F" | cut -f1) KB"
    # Old copies go only after a new one is there.
    copies "$N" | tail -n +$((KEEP + 1)) | while IFS= read -r old; do rm -f "$old"; done
  else
    echo "$N: ${tr('не получилось', 'failed')}"; tail -n 3 "$F.err"
    rm -f "$F.part" "$F.err" "$F.rc"
    return 1
  fi
}
main() {
  rm -f "$D"/*.part "$D"/*.err "$D"/*.rc
  # Nothing was listed and no error: there are no databases yet.
  OUT=$(list 2>"$D/list.err" </dev/null); R=$?
  if [ -z "$OUT" ] && [ -s "$D/list.err" ]; then cat "$D/list.err" | tail -n 3; rm -f "$D/list.err"; return 1; fi
  if [ -z "$OUT" ] && [ $R -gt 1 ]; then echo "${tr('База не отвечает', 'The database does not answer')}"; return 1; fi
  rm -f "$D/list.err"
  BAD=0
  set -f
  for X in $(printf '%s\\n' "$OUT" | tr ' \\t' '??'); do
    case "$X" in
      -*|*[!A-Za-z0-9_.-]*) echo "$X: ${tr('необычные символы в имени, пропущена', 'unusual characters in the name, skipped')}"; BAD=1; continue;;
    esac
    set +f
    dump "$X" || BAD=1
    set -f
  done
  set +f
  return $BAD
}
main > "$LOG" 2>&1
R=$?
echo "__RC__$R" >> "$LOG"
[ $R = 0 ] && mkdir -p ${MARKS_DIR} && chmod 755 ${MARKS_DIR} && touch ${markPath(id)}
exit $R
`;
}

// ---------- schedule ----------

export type DumpPeriod = '6h' | 'day' | 'week';

/** "03:30" → [3, 30]; null: not a time. */
export function parseTime(s: string): [number, number] | null {
  const m = s.trim().match(/^(\d{1,2})[:.](\d{2})$/);
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? [Number(m[1]), Number(m[2])] : null;
}

export function dumpCron(period: DumpPeriod, time: string): string {
  const t = parseTime(time);
  if (!t) throw new Error(tr('Время в виде 03:30', 'Time as 03:30'));
  const [h, m] = t;
  if (period === '6h')
    return `${m} ${[0, 6, 12, 18]
      .map((x) => (x + h) % 24)
      .sort((a, b) => a - b)
      .join(',')} * * *`;
  return `${m} ${h} * * ${period === 'week' ? '0' : '*'}`;
}

/** Back from the cron line; null: somebody wrote a schedule of their own. */
export function fromDumpCron(cron: string): { period: DumpPeriod; time: string } | null {
  const m = cron.trim().match(/^(\d+) ([\d,]+) \* \* (\*|0)$/);
  if (!m) return null;
  const hours = m[2].split(',');
  const time = `${hours[0].padStart(2, '0')}:${m[1].padStart(2, '0')}`;
  const period: DumpPeriod = hours.length > 1 ? '6h' : m[3] === '0' ? 'week' : 'day';
  return dumpCron(period, time) === cron.trim() ? { period, time } : null;
}

// ---------- state ----------

export type DumpJob = {
  id: string;
  kind: Db['kind'];
  where: Db['where'];
  name: string;
  keep: number;
  /** null: the cron job is gone or switched off. */
  schedule: string | null;
  /** unix sec; 0 = not yet. */
  lastOk: number;
  lastRun: number;
  /** null: not run yet, or running now. */
  rc: number | null;
  running: boolean;
  log: string[];
};

export const DUMP_JOBS_COMMAND = `mt() { date -r "$1" +%s 2>/dev/null || stat -c %Y "$1" 2>/dev/null || echo 0; }
C=$(crontab -u root -l 2>/dev/null)
for f in ${DUMP_SCRIPTS}/*.sh; do
  [ -f "$f" ] || continue
  id=$(basename "$f" .sh); L=${LOGS}/dumps-$id.log; M=${MARKS_DIR}/dumps-$id
  echo "== $id"
  sed -n 's/^# job /job /p' "$f" | head -n 1
  echo "cron $(printf '%s\\n' "$C" | grep -F -- "$f" | head -n 1)"
  [ -e "$M" ] && echo "ok $(mt "$M")"
  if [ -f "$L" ]; then echo "run $(mt "$L")"; command -v flock >/dev/null 2>&1 && ! flock -n "$L.lock" true 2>/dev/null && echo running; tail -n 40 "$L" | sed 's/^/log /'; fi
done
echo __JOBS_OK__`;

export function parseDumpJobs(stdout: string): DumpJob[] {
  const text = stdout.replace(/\r/g, '');
  if (!text.includes('__JOBS_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const out: DumpJob[] = [];
  for (const line of text.split('\n')) {
    const cur = out[out.length - 1];
    if (line.startsWith('== '))
      out.push({
        id: line.slice(3),
        kind: 'postgres',
        where: 'host',
        name: '',
        keep: 0,
        schedule: null,
        lastOk: 0,
        lastRun: 0,
        rc: null,
        running: false,
        log: [],
      });
    else if (!cur) continue;
    else if (line.startsWith('job ')) {
      const m = line.match(/^job kind=(\w+) where=(\w+) keep=(\d+) name=(.+)$/);
      if (m) {
        cur.kind = m[1] as Db['kind'];
        cur.where = m[2] as Db['where'];
        cur.keep = Number(m[3]);
        cur.name = m[4];
      }
    } else if (line.startsWith('cron ')) {
      const m = line.slice(5).match(/^((?:[^\s#]\S*\s+){4}\S+)\s+\//);
      cur.schedule = m ? m[1] : null;
    } else if (line.startsWith('ok ')) cur.lastOk = Number(line.slice(3)) || 0;
    else if (line.startsWith('run ')) cur.lastRun = Number(line.slice(4)) || 0;
    else if (line === 'running') cur.running = true;
    else if (line.startsWith('log ')) {
      const rc = line.match(/^log __RC__(\d+)/);
      if (rc) cur.rc = Number(rc[1]);
      else cur.log.push(line.slice(4));
    }
  }
  return out.filter((j) => j.name);
}

// ---------- changes ----------

/** Switches the schedule on or changes it. Returns a note when the agent can't watch it. */
export function setDumpJob(
  server: Server,
  db: Db,
  schedule: string,
  keep: number,
): Promise<string | null> {
  if (!validCronSchedule(schedule)) throw new Error(tr('Неверное расписание', 'Invalid schedule'));
  const id = dumpJobId(db);
  const bytes =
    db.kind === 'redis' ? (db.memory ?? 0) : Math.max(0, ...db.sizes.map((x) => x.bytes));
  const script = dumpJobScript(db, keep, bytes / 1024);
  return logged(
    server,
    tr(`Дампы по расписанию: ${db.name}`, `Scheduled dumps: ${db.name}`),
    async () => {
      const path = scriptPath(id);
      const r = await runShell(
        server,
        // The mark is dated now only when it is new: the countdown to the alert starts here.
        `umask 077; mkdir -p ${DUMP_SCRIPTS} ${MARKS_DIR} && chmod 755 ${MARKS_DIR} && echo ${base64Encode(script)} | base64 -d > ${path}.new && sh -n ${path}.new && mv ${path}.new ${path} && chmod 700 ${path} && { [ -e ${markPath(id)} ] || touch ${markPath(id)}; } && echo __OK__`,
        { root: true },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(
          r.stderr.trim() || tr('Не удалось записать скрипт', 'Could not write the script'),
        );
      await startCron(server);
      await editCrontab(server, 'root', (lines) => [
        ...lines.filter((l) => !l.includes(` ${path} `)),
        `${schedule.trim()} /bin/sh ${path} >/dev/null 2>&1`,
      ]);
      try {
        await watchFile(
          server,
          tr(`Дампы ${db.name}`, `Dumps ${db.name}`),
          `file:${markPath(id)}`,
          cronPeriod(schedule, Math.floor(Date.now() / 1000)) || 26,
        );
        return null;
      } catch (e) {
        return tr(
          `Расписание включено, но уведомления о сбоях не придут: ${e instanceof Error ? e.message : e}`,
          `The schedule is on, but there will be no alerts about failures: ${e instanceof Error ? e.message : e}`,
        );
      }
    },
    `${schedule}, ${keep}`,
  );
}

/** Switches the schedule off. The dumps already made stay. */
export function removeDumpJob(server: Server, job: Pick<DumpJob, 'id' | 'name'>) {
  if (!/^[\w.-]+$/.test(job.id)) throw new Error(tr('Некорректное имя', 'Invalid name'));
  return logged(
    server,
    tr(`Дампы по расписанию выключены: ${job.name}`, `Scheduled dumps off: ${job.name}`),
    async () => {
      const path = scriptPath(job.id);
      await editCrontab(server, 'root', (lines) => lines.filter((l) => !l.includes(` ${path} `)));
      // Without the agent there is nothing to take back.
      await unwatch(server, `file:${markPath(job.id)}`).catch(() => {});
      await runShell(
        server,
        `rm -f ${shq(path)} ${shq(markPath(job.id))} ${LOGS}/dumps-${job.id}.log ${LOGS}/dumps-${job.id}.log.lock`,
        { root: true },
      );
    },
  );
}

/** Runs the script now, the same way cron does. */
export function runDumpJob(
  server: Server,
  job: Pick<DumpJob, 'id' | 'name'>,
  onProgress?: (p: JobProgress) => void,
) {
  if (!/^[\w.-]+$/.test(job.id)) throw new Error(tr('Некорректное имя', 'Invalid name'));
  return runJob(
    server,
    tr(`Дампы ${job.name}`, `Dumps ${job.name}`),
    `env -i HOME=/root SHELL=/bin/sh PATH=/usr/bin:/bin /bin/sh ${scriptPath(job.id)}; R=$?; grep -v '^__RC__' ${LOGS}/dumps-${job.id}.log | tail -n 30; exit $R`,
    onProgress,
    { maxMinutes: 240 },
  );
}
