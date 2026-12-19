/**
 * Scheduled jobs over SSH: cron (system files, users' crontabs,
 * cron.daily & co.) and systemd timers - what runs when, in words,
 * when it last ran and how it ended. Users' crontabs can be edited:
 * add, delete, switch off (commented with a marker), run now.
 */
import { base64Encode, runShell, shq } from './agent';
import { logged } from './action-log';
import { isEn, tr } from './i18n';
import { CRON_PKG, cronService, installScript, svc } from './os-packages';
import { ensurePlatform } from './platform';
import type { Server } from './servers';

// ---------- reading ----------

export const SCHEDULE_COMMAND = String.raw`export LC_ALL=C
ts() { case "$1" in ""|n/a|0) echo 0;; @*) echo "${'$'}{1#@}";; *) date -d "$1" +%s 2>/dev/null || echo 0;; esac; }
echo "me=${'$'}{SUDO_USER:-$(id -un)} now=$(date +%s) tz=$(date +%Z) up=$(cut -d' ' -f1 /proc/uptime 2>/dev/null)"
# cron daemon
c=0; for s in cron crond cronie; do [ "$(systemctl is-active $s 2>/dev/null)" = active ] && c=1; done
{ pgrep -x cron || pgrep -x crond || pgrep -x cronie; } >/dev/null 2>&1 && c=1
echo "crond=$c"
command -v crontab >/dev/null 2>&1 && echo crontab=1
# system crontabs: minute hour dom mon dow user command
for f in /etc/crontab /etc/cron.d/*; do
  [ -f "$f" ] || continue
  grep -vE '^[[:space:]]*(#|$)' "$f" | grep -vE '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=' | sed "s|^|S	$f	|"
done
# users' crontabs (with our switched-off lines)
for u in $(cut -d: -f1 /etc/passwd); do
  crontab -u "$u" -l 2>/dev/null | grep -vE '^[[:space:]]*$' | grep -vE '^[[:space:]]*#([^S]|$)' | grep -vE '^[[:space:]]*#S[^M]' | grep -vE '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=' | sed "s|^|U	$u	|"
done
for d in hourly daily weekly monthly; do
  for f in /etc/cron.$d/*; do [ -f "$f" ] && [ -x "$f" ] && printf 'D\t%s\t%s\t%s\n' "$d" "$(basename "$f")" "/etc/cron.$d"; done
done
# Alpine: BusyBox crond runs /etc/periodic/<period> from root's crontab
for d in 15min hourly daily weekly monthly; do
  for f in /etc/periodic/$d/*; do [ -f "$f" ] && [ -x "$f" ] && printf 'D\t%s\t%s\t%s\n' "$d" "$(basename "$f")" "/etc/periodic/$d"; done
done
for d in daily weekly monthly; do [ -f /var/spool/anacron/cron.$d ] && echo "anacron_$d=$(cat /var/spool/anacron/cron.$d)"; done
# last cron runs: when and what
# journald logs cron's commands as _COMM=sh on Debian 12: the identifier finds them.
R=
if command -v journalctl >/dev/null 2>&1; then
  R=$(journalctl -q --no-pager -o short-unix --since "-3 days" _COMM=cron _COMM=crond _COMM=CROND _COMM=CRON + SYSLOG_IDENTIFIER=CRON + SYSLOG_IDENTIFIER=crond + SYSLOG_IDENTIFIER=cron 2>/dev/null | grep -F ' CMD (' | tail -n 400)
fi
if [ -n "$R" ]; then printf '%s\n' "$R" | sed 's/^/R	/'
else
  for f in /var/log/cron /var/log/cron.log /var/log/syslog /var/log/messages; do [ -r "$f" ] && grep -qF ' CMD (' "$f" && { grep -F ' CMD (' "$f" | tail -n 400 | sed 's/^/R	/'; break; }; done
fi
echo "tzoff=$(date +%z)"
# systemd timers: loaded ones and installed ones (a switched-off timer is often not loaded)
[ -d /run/systemd/system ] && for t in $({ systemctl list-units --type=timer --all --no-legend --plain 2>/dev/null; systemctl list-unit-files --type=timer --no-legend 2>/dev/null; } | awk '{print $1}' | grep '\.timer$' | grep -v '@\.timer$' | sort -u); do
  echo "T	== $t"
  P="-p Id -p Description -p Unit -p LoadState -p ActiveState -p UnitFileState -p NextElapseUSecRealtime -p NextElapseUSecMonotonic -p LastTriggerUSec -p TimersCalendar -p TimersMonotonic"
  { systemctl show "$t" $P --timestamp=unix 2>/dev/null || systemctl show "$t" $P; } | while IFS= read -r l; do
    case "$l" in NextElapseUSecRealtime=*|LastTriggerUSec=*) echo "T	${'$'}{l%%=*}=$(ts "${'$'}{l#*=}")";; *) echo "T	$l";; esac
  done
  u=$(systemctl show "$t" -p Unit --value 2>/dev/null)
  [ -n "$u" ] && { systemctl show "$u" -p Result -p ExecMainStatus -p ActiveState --timestamp=unix 2>/dev/null || systemctl show "$u" -p Result -p ExecMainStatus -p ActiveState; } | sed 's/^/T	svc_/'
done
echo __SCHED_OK__`;

export type CronJob = {
  key: string;
  kind: 'user' | 'system' | 'dir';
  /** For user: crontab owner. For system: the file. For dir: hourly/daily/… */
  where: string;
  user: string;
  schedule: string;
  command: string;
  enabled: boolean;
  /** Raw line as in the crontab (to edit the user's crontab). */
  raw: string;
  lastRun?: number;
};

export type Timer = {
  id: string;
  description: string;
  unit: string;
  enabled: boolean;
  /** No start-at-boot setting of its own (static, generated): it can't be switched off for good. */
  fixed: boolean;
  active: boolean;
  next: number;
  last: number;
  schedule: string;
  result: string;
  status: number;
  running: boolean;
};

export type Schedule = {
  me: string;
  /** Seconds since boot: monotonic timers count from it. */
  uptime: number;
  now: number;
  tz: string;
  /** Seconds the server's clock is ahead of UTC. */
  tzOffset: number;
  crond: boolean;
  /** The crontab command exists (minimal Arch, some containers lack it). */
  crontab: boolean;
  cron: CronJob[];
  timers: Timer[];
};

const OFF = '#SM-OFF# ';
const SPECIAL = /^@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)$/;

/** Splits "m h dom mon dow [user] command" (or "@daily [user] command"). */
function splitCron(line: string, withUser: boolean) {
  const f = line.trim().split(/\s+/);
  const n = SPECIAL.test(f[0]) ? 1 : 5;
  if (f.length < n + (withUser ? 2 : 1)) return null;
  const schedule = f.slice(0, n).join(' ');
  const user = withUser ? f[n] : '';
  // Command: the rest of the line as written (spaces kept).
  let rest = line.trim();
  for (let i = 0; i < n + (withUser ? 1 : 0); i++) rest = rest.replace(/^\S+\s+/, '');
  return { schedule, user, command: rest };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Seconds since the epoch from a cron log line's time; `tzOff` is the server's UTC offset. */
function logTime(t: string, now: number, tzOff: number): number {
  if (/^\d+(\.\d+)?$/.test(t)) return Math.floor(Number(t));
  if (/^\d{4}-\d\d-\d\dT/.test(t)) return Math.floor(Date.parse(t) / 1000) || 0;
  const m = t.match(/^(\w{3})\s+(\d{1,2})\s+(\d\d):(\d\d):(\d\d)$/);
  const mon = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  if (!m || mon < 0) return 0;
  const year = new Date(now * 1000).getUTCFullYear();
  const at = (y: number) =>
    Date.UTC(y, mon, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])) / 1000 - tzOff;
  // No year in the line: a date ahead of now is from last year (a log across New Year).
  return at(year) > now + 86_400 ? at(year - 1) : at(year);
}

export function parseSchedule(stdout: string): Schedule {
  if (!stdout.includes('__SCHED_OK__'))
    throw new Error(tr('Сервер не вернул расписание', 'The server did not return the schedule'));
  const head = stdout.match(/^me=(\S*) now=(\d+) tz=(\S*)(?: up=([\d.]+))?/m);
  const now = Number(head?.[2]) || Math.floor(Date.now() / 1000);
  const uptime = Number(head?.[4]) || 0;
  const tzOff = stdout.match(/^tzoff=([+-])(\d\d)(\d\d)/m);
  const tzOffSec = tzOff
    ? (tzOff[1] === '-' ? -1 : 1) * (Number(tzOff[2]) * 3600 + Number(tzOff[3]) * 60)
    : 0;
  stdout = stdout.replace(/\r/g, '');
  const cron: CronJob[] = [];
  const runs: { ts: number; user: string; cmd: string }[] = [];
  const anacron: Record<string, string> = {};
  const timers: Timer[] = [];
  let t: Record<string, string> | null = null;
  const flush = () => {
    if (!t || t.LoadState === 'not-found') {
      t = null;
      return;
    }
    const cal = t.TimersCalendar ?? '';
    const mono = t.TimersMonotonic ?? '';
    // Monotonic timers: "38min 59.1s" after boot.
    const monoNext = uptime ? spanSeconds(t.NextElapseUSecMonotonic ?? '') : 0;
    timers.push({
      id: t.Id ?? '',
      description: t.Description ?? '',
      unit: t.Unit ?? '',
      enabled: /^(enabled|static|enabled-runtime|alias|indirect|generated)$/.test(
        t.UnitFileState ?? '',
      ),
      fixed: /^(static|generated|transient)$/.test(t.UnitFileState ?? ''),
      active: t.ActiveState === 'active',
      next:
        Number(t.NextElapseUSecRealtime) ||
        (monoNext > 0 ? Math.round(now - uptime + monoNext) : 0),
      last: Number(t.LastTriggerUSec) || 0,
      schedule:
        [...cal.matchAll(/OnCalendar=([^;}]+?)\s*;/g)].map((m) => m[1].trim()).join(' | ') ||
        [...mono.matchAll(/(On\w+?)U?Sec=([^;}]+?)\s*;/g)]
          .map((m) => `${m[1]}Sec=${m[2].trim()}`)
          .join(' | '),
      result: t.svc_Result ?? '',
      status: Number(t.svc_ExecMainStatus) || 0,
      running: t.svc_ActiveState === 'activating' || t.svc_ActiveState === 'active',
    });
    t = null;
  };

  for (const line of stdout.split('\n')) {
    const tab = line.split('\t');
    if (tab[0] === 'S' || tab[0] === 'U') {
      const system = tab[0] === 'S';
      let raw = tab.slice(2).join('\t');
      let enabled = true;
      if (raw.startsWith(OFF)) {
        enabled = false;
        raw = raw.slice(OFF.length);
      } else if (raw.trimStart().startsWith('#')) continue;
      const p = splitCron(raw, system);
      if (!p) continue;
      cron.push({
        key: `${tab[0]}:${tab[1]}:${raw}`,
        kind: system ? 'system' : 'user',
        where: tab[1],
        user: system ? p.user : tab[1],
        schedule: p.schedule,
        command: p.command,
        enabled,
        raw: (enabled ? '' : OFF) + raw,
      });
    } else if (tab[0] === 'D') {
      const dir = tab[3]?.trim() || `/etc/cron.${tab[1]}`;
      cron.push({
        key: `D:${dir}:${tab[2]}`,
        kind: 'dir',
        where: tab[1],
        user: 'root',
        schedule: `@${tab[1]}`,
        command: `${dir}/${tab[2]}`,
        enabled: true,
        raw: '',
      });
    } else if (tab[0] === 'R') {
      // journal: "1734400000.123 host CRON[123]: (root) CMD (command)"; log files start with
      // "2026-12-18T09:10:01.444277+00:00" (rsyslog) or "Dec 18 09:10:01" (server time).
      const m = line.match(/^R\t(.+?)\s+\S+\s+\S*CRON\S*:?\s.*?\((\S+)\) CMD \((.*)\)\s*$/i);
      const ts = m ? logTime(m[1], now, tzOffSec) : 0;
      if (m && ts) runs.push({ ts, user: m[2], cmd: m[3].trim() });
    } else if (tab[0] === 'T') {
      const body = tab.slice(1).join('\t');
      if (body.startsWith('== ')) {
        flush();
        t = {};
      } else if (t) {
        const i = body.indexOf('=');
        if (i > 0) {
          const k = body.slice(0, i);
          // A timer with several OnCalendar/OnBootSec lines prints one line for each.
          t[k] = /^Timers/.test(k) && t[k] ? `${t[k]} ${body.slice(i + 1)}` : body.slice(i + 1);
        }
      }
    } else {
      const a = line.match(/^anacron_(\w+)=(\d{8})/);
      if (a) anacron[a[1]] = a[2];
    }
  }
  flush();

  // The same line twice in one crontab: the keys must still differ.
  const seen = new Map<string, number>();
  for (const j of cron) {
    const n = (seen.get(j.key) ?? 0) + 1;
    seen.set(j.key, n);
    if (n > 1) j.key += `#${n}`;
  }

  // Last run: the newest log line with the same user and command.
  for (const j of cron) {
    if (j.kind === 'dir') {
      const d = anacron[j.where];
      if (d) j.lastRun = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) / 1000;
      continue;
    }
    const cmd = j.command.trim();
    for (let i = runs.length - 1; i >= 0; i--) {
      if (runs[i].user === j.user && runs[i].cmd === cmd) {
        j.lastRun = runs[i].ts;
        break;
      }
    }
  }

  return {
    me: head?.[1] ?? '',
    uptime,
    now,
    tz: head?.[3] ?? '',
    tzOffset: tzOffSec,
    crond: /^crond=1/m.test(stdout),
    crontab: /^crontab=1/m.test(stdout),
    cron,
    timers: timers.filter((x) => x.id),
  };
}

/** systemd time span ("1d 2h 38min 59.102707s", "500ms") in seconds; 0 if not one. */
function spanSeconds(v: string) {
  const unit: Record<string, number> = {
    us: 1e-6,
    ms: 1e-3,
    s: 1,
    min: 60,
    h: 3600,
    d: 86400,
    w: 604800,
    M: 2629800,
    y: 31557600,
  };
  let total = 0;
  for (const m of v.trim().matchAll(/([\d.]+)\s*(us|ms|min|s|h|d|w|M|y)\b/g))
    total += Number(m[1]) * unit[m[2]];
  return total;
}

// ---------- in words ----------

const DOW = isEn
  ? ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
  : ['воскресенье', 'понедельник', 'вторник', 'среду', 'четверг', 'пятницу', 'субботу'];
/** Joins times: «03:00 и 15:00». */
const AND = tr(' и ', ' and ');
const pad = (n: string) => n.padStart(2, '0');

// ---------- cron fields ----------

const FIELD = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTHS },
  { min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
] as const;

/** One cron field as its values ("1-5", "*\/10", "mon,wed", "0-30/5"); null when cron would refuse it. */
function cronField(text: string, at: number): number[] | null {
  const f: { min: number; max: number; names?: readonly string[] } = FIELD[at];
  const value = (s: string) => {
    if (/^\d{1,2}$/.test(s)) return Number(s);
    const k = f.names?.indexOf(s.toLowerCase()) ?? -1;
    return k < 0 ? NaN : k + f.min;
  };
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = part.match(/^(\*|\w+)(?:-(\w+))?(?:\/(\d{1,2}))?$/);
    if (!m) return null;
    const [, a, b, s] = m;
    const step = s == null ? 1 : Number(s);
    if (!step || (a === '*' && b != null)) return null;
    const from = a === '*' ? f.min : value(a);
    const to = a === '*' ? (at === 4 ? 6 : f.max) : b != null ? value(b) : s == null ? from : f.max;
    if (!(from >= f.min && to <= f.max && from <= to)) return null;
    for (let v = from; v <= to; v += step) out.add(at === 4 && v === 7 ? 0 : v);
  }
  return [...out].sort((x, y) => x - y);
}

/** The five fields of a schedule as lists of values, or null. */
function cronFields(schedule: string) {
  const f = schedule.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const v = f.map(cronField);
  return v.some((x) => !x) ? null : (v as number[][]);
}

const AS_FIELDS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

/**
 * When cron runs the job next (seconds), by the server's clock; 0 when never or at boot.
 * With both a day of the month and a weekday given, either one is enough: cron's own rule.
 */
export function nextCron(schedule: string, now: number, tzOffset = 0): number {
  const text = AS_FIELDS[schedule] ?? schedule;
  const v = cronFields(text);
  if (!v) return 0;
  const [mi, h, dom, mon, dow] = v;
  const f = text.trim().split(/\s+/);
  const either = !f[2].startsWith('*') && !f[4].startsWith('*');
  const local = now + tzOffset;
  const today = Math.floor(local / 86_400);
  // Four years and a day: "29 February" comes too.
  for (let d = today; d < today + 1462; d++) {
    const date = new Date(d * 86_400_000);
    if (!mon.includes(date.getUTCMonth() + 1)) continue;
    const a = dom.includes(date.getUTCDate());
    const b = dow.includes(date.getUTCDay());
    if (either ? !a && !b : !a || !b) continue;
    for (const hh of h)
      for (const mm of mi) {
        const at = d * 86_400 + hh * 3600 + mm * 60;
        if (at > local) return at - tzOffset;
      }
  }
  return 0;
}

function dowList(s: string) {
  const v = cronField(s, 4);
  if (!v) return null;
  const key = v.join();
  if (key === '1,2,3,4,5') return tr('по будням', 'on weekdays');
  if (key === '0,6') return tr('по выходным', 'on weekends');
  if (v.length === 7) return tr('каждый день', 'every day');
  // Monday first.
  const days = [...v].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => DOW[d]);
  const list =
    days.length > 1 ? `${days.slice(0, -1).join(', ')}${AND}${days[days.length - 1]}` : days[0];
  if (isEn) return `on ${list}`;
  return `в ${list}`.replace(/^в вторник/, 'во вторник');
}

const MONTH_OF = isEn
  ? 'January February March April May June July August September October November December'.split(
      ' ',
    )
  : 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');

/** Which days, in words; '' for every day, null when there is no short way to say it. */
function dayText(dom: string, mon: string, dow: string): string | null {
  if (mon === '*' && dom === '*') return dow === '*' ? '' : dowList(dow);
  if (dow !== '*' || !/^\d+(,\d+)*$/.test(dom)) return null;
  const days = cronField(dom, 2);
  if (!days) return null;
  if (mon === '*') {
    const list = days.map((d) => (isEn ? String(d) : `${d}-го`)).join(AND);
    return tr(
      `${list} числа каждого месяца`,
      `on day${days.length > 1 ? 's' : ''} ${list} of every month`,
    );
  }
  const months = cronField(mon, 3);
  if (!months || months.length * days.length > 4) return null;
  return months
    .flatMap((m) =>
      days.map((d) => (isEn ? `on ${MONTH_OF[m - 1]} ${d}` : `${d} ${MONTH_OF[m - 1]}`)),
    )
    .join(AND);
}

/** "30 3 * * *" → «каждый день в 03:30»; anything unusual is shown as is. */
export function cronText(schedule: string): string {
  const special: Record<string, string> = {
    '@reboot': tr('при загрузке сервера', 'at server boot'),
    '@15min': tr('каждые 15 мин', 'every 15 min'),
    '@yearly': tr('раз в год', 'yearly'),
    '@annually': tr('раз в год', 'yearly'),
    '@monthly': tr('раз в месяц', 'monthly'),
    '@weekly': tr('раз в неделю', 'weekly'),
    '@daily': tr('раз в день', 'daily'),
    '@midnight': tr('раз в день, в полночь', 'daily at midnight'),
    '@hourly': tr('раз в час', 'hourly'),
  };
  if (special[schedule]) return special[schedule];
  const f = schedule.trim().split(/\s+/);
  if (f.length !== 5 || !cronFields(schedule)) return schedule;
  const [mi, h, dom, mon, dow] = f;
  const day = dayText(dom, mon, dow);
  if (day == null) return schedule;
  const num = /^\d+$/;
  const list = /^\d+(,\d+)*$/;
  const tail = day ? `, ${day}` : '';

  // At given times.
  if (num.test(mi) && list.test(h)) {
    const times = h
      .split(',')
      .map((x) => `${pad(x)}:${pad(mi)}`)
      .join(AND);
    const on = day || tr('каждый день', 'every day');
    return tr(`${on} в ${times}`, `${on} at ${times}`);
  }

  // Between given hours.
  const range = h.match(/^(\d+)-(\d+)$/);
  const hours = range
    ? (last: string) =>
        tr(
          ` с ${pad(range[1])}:00 до ${pad(range[2])}:${last}`,
          ` from ${pad(range[1])}:00 to ${pad(range[2])}:${last}`,
        )
    : null;
  if (h === '*' || hours) {
    if (mi === '*' || mi === '*/1')
      return tr('каждую минуту', 'every minute') + (hours?.('59') ?? '') + tail;
    const step = mi.match(/^\*\/(\d+)$/);
    if (step)
      return (
        tr(`каждые ${step[1]} мин`, `every ${step[1]} min`) +
        (hours?.(String(Math.floor(59 / Number(step[1])) * Number(step[1])).padStart(2, '0')) ??
          '') +
        tail
      );
    if (range && num.test(mi))
      return (
        tr(
          `каждый час с ${pad(range[1])}:${pad(mi)} до ${pad(range[2])}:${pad(mi)}`,
          `every hour from ${pad(range[1])}:${pad(mi)} to ${pad(range[2])}:${pad(mi)}`,
        ) + tail
      );
    if (list.test(mi) && !range) {
      const at = mi
        .split(',')
        .map((x) => `:${pad(x)}`)
        .join(AND);
      return tr(`каждый час в ${at}`, `every hour at ${at}`) + tail;
    }
  }
  const hstep = h.match(/^\*\/(\d+)$/);
  if (num.test(mi) && hstep)
    return (
      (hstep[1] === '1'
        ? tr(`каждый час в :${pad(mi)}`, `every hour at :${pad(mi)}`)
        : tr(`каждые ${hstep[1]} ч в :${pad(mi)}`, `every ${hstep[1]} h at :${pad(mi)}`)) + tail
    );
  return schedule;
}

/** «сегодня в 03:00», «завтра в 03:00», «24.12 в 03:00» by the server's clock. */
export function whenText(sec: number, now: number, tzOffset: number) {
  const at = new Date((sec + tzOffset) * 1000);
  const time = `${pad(String(at.getUTCHours()))}:${pad(String(at.getUTCMinutes()))}`;
  const days = Math.floor((sec + tzOffset) / 86_400) - Math.floor((now + tzOffset) / 86_400);
  const day =
    days === 0
      ? tr('сегодня', 'today')
      : days === 1
        ? tr('завтра', 'tomorrow')
        : days === -1
          ? tr('вчера', 'yesterday')
          : `${pad(String(at.getUTCDate()))}.${pad(String(at.getUTCMonth() + 1))}${Math.abs(days) > 300 ? `.${at.getUTCFullYear()}` : ''}`;
  return tr(`${day} в ${time}`, `${day} at ${time}`);
}

/**
 * System jobs as people think of them: the files of cron.daily & co. get the hour their
 * "run-parts" line gives them, and those lines themselves go.
 */
export function readableSystemJobs(cron: CronJob[]): CronJob[] {
  const dirs = new Map<string, string>();
  const dirOf = (j: CronJob) =>
    j.command.match(
      /run-parts\b.*?(\/etc\/(?:cron\.|periodic\/)(?:15min|hourly|daily|weekly|monthly))/,
    )?.[1];
  for (const j of cron) {
    const d = j.kind !== 'dir' && dirOf(j);
    if (d) dirs.set(d, j.schedule);
  }
  return cron
    .filter((j) => {
      if (j.kind === 'user') return false;
      const d = j.kind === 'system' && dirOf(j);
      return !d;
    })
    .map((j) => {
      const at = j.kind === 'dir' ? dirs.get(j.command.replace(/\/[^/]+$/, '')) : undefined;
      return at ? { ...j, schedule: at } : j;
    });
}

const CAL_DAILY = /^(\*-\*-\*|daily)\s+(\d{1,2}(?:,\d{1,2})*):(\d{2})(?::00)?$/;
const CAL_DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
/** "Sun *-*-* 03:10:00", "Mon..Fri *-*-* 09:00:00". */
const CAL_WEEK =
  /^([A-Z][a-z]{2}(?:(?:,|\.\.)[A-Z][a-z]{2})*)\s+\*-\*-\*\s+(\d{1,2}):(\d{2})(?::00)?$/;
/** "*-*-01 00:00:00": a day of every month. */
const CAL_MONTH = /^\*-\*-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::00)?$/;
/** "*-*-* *:09,39:00": at given minutes of every hour. */
const CAL_MINUTES = /^\*-\*-\*\s+\*:(\d{1,2}(?:,\d{1,2})*)(?::00)?$/;
/** "*-*-* *:00/15:00": every N minutes. */
const CAL_EVERY_MIN = /^\*-\*-\*\s+\*:(\d{1,2})\/(\d{1,2})(?::00)?$/;

/** systemd OnCalendar / OnUnitActiveSec in words, as far as it goes. */
export function timerText(schedule: string): string {
  if (!schedule) return '—';
  return schedule
    .split(' | ')
    .map((s) => {
      const simple: Record<string, string> = {
        daily: tr('раз в день', 'daily'),
        weekly: tr('раз в неделю', 'weekly'),
        monthly: tr('раз в месяц', 'monthly'),
        hourly: tr('раз в час', 'hourly'),
        yearly: tr('раз в год', 'yearly'),
        '*-*-* 00:00:00': tr('каждый день в 00:00', 'every day at 00:00'),
      };
      if (simple[s]) return simple[s];
      const d = s.match(CAL_DAILY);
      if (d)
        return `${tr('каждый день в', 'every day at')} ${d[2]
          .split(',')
          .map((h) => `${pad(h)}:${d[3]}`)
          .join(AND)}`;
      const w = s.match(CAL_WEEK);
      if (w) {
        const days = w[1]
          .replace(
            /([A-Z][a-z]{2})\.\.([A-Z][a-z]{2})/g,
            (_, a: string, b: string) => `${CAL_DOW[a]}-${CAL_DOW[b]}`,
          )
          .replace(/[A-Z][a-z]{2}/g, (x) => String(CAL_DOW[x] ?? x));
        const list = dowList(days);
        if (list) return tr(`${list} в ${pad(w[2])}:${w[3]}`, `${list} at ${pad(w[2])}:${w[3]}`);
      }
      const mo = s.match(CAL_MONTH);
      if (mo)
        return tr(
          `${Number(mo[1])}-го числа каждого месяца в ${pad(mo[2])}:${mo[3]}`,
          `on day ${Number(mo[1])} of every month at ${pad(mo[2])}:${mo[3]}`,
        );
      const ml = s.match(CAL_MINUTES);
      if (ml) return cronText(`${ml[1]} * * * *`);
      const em = s.match(CAL_EVERY_MIN);
      if (em) return tr(`каждые ${Number(em[2])} мин`, `every ${Number(em[2])} min`);
      const mono = s.match(/^On(UnitActive|UnitInactive|Boot|Startup|Active)Sec=(.+)$/);
      if (mono) {
        const round: Record<string, string> = {
          '1min': tr('каждую минуту', 'every minute'),
          '1h': tr('раз в час', 'hourly'),
          '1d': tr('раз в день', 'daily'),
          '1w': tr('раз в неделю', 'weekly'),
        };
        if (/^Unit/.test(mono[1]) && round[mono[2].trim()]) return round[mono[2].trim()];
        const v = mono[2]
          .replace(/(\d+)\s*(min|m)\b/g, tr('$1 мин', '$1 min'))
          .replace(/(\d+)\s*h\b/g, tr('$1 ч', '$1 h'))
          .replace(/(\d+)\s*d\b/g, tr('$1 д', '$1 d'))
          .replace(/(\d+)\s*(w)\b/g, tr('$1 нед', '$1 wk'))
          .replace(/(\d+)\s*s\b/g, tr('$1 с', '$1 s'));
        return mono[1] === 'Boot' || mono[1] === 'Startup'
          ? tr(`через ${v} после загрузки`, `${v} after boot`)
          : tr(`каждые ${v}`, `every ${v}`);
      }
      return s;
    })
    .join('; ');
}

/** «через 2 ч», «5 мин назад». */
export function relTime(sec: number, now: number) {
  const d = sec - now;
  const a = Math.abs(d);
  if (a < 60)
    return d >= 0
      ? tr('меньше чем через минуту', 'in under a minute')
      : tr('меньше минуты назад', 'under a minute ago');
  const v =
    a < 60
      ? tr('меньше минуты', 'less than a minute')
      : a < 3600
        ? `${Math.round(a / 60)} ${tr('мин', 'min')}`
        : a < 172800
          ? `${Math.round(a / 3600)} ${tr('ч', 'h')}`
          : `${Math.round(a / 86400)} ${tr('д', 'd')}`;
  return d >= 0 ? tr(`через ${v}`, `in ${v}`) : tr(`${v} назад`, `${v} ago`);
}

// ---------- changing users' crontabs ----------

const STALE_JOB = tr(
  'Задача уже изменена на сервере — обновите список',
  'The job has already changed on the server — refresh the list',
);

const USER_RE = /^[a-z_][a-z0-9_.-]*\$?$/i;

/** Rewrites a user's crontab with `edit` applied to its lines; keeps a backup. */
export async function editCrontab(server: Server, user: string, edit: (lines: string[]) => string[]) {
  if (!USER_RE.test(user)) throw new Error(tr('Некорректный пользователь', 'Invalid user'));
  const u = shq(user);
  // A crontab that could not be read must not look like an empty one: it would be overwritten.
  const cur = await runShell(
    server,
    `export LC_ALL=C; crontab -u ${u} -l; rc=$?; echo "__END__ $rc $(crontab -u ${u} -l 2>/dev/null | cksum | tr ' ' '-')"`,
    { root: true },
  );
  const end = cur.stdout.match(/__END__ (\d+) ([\d-]+)\s*$/);
  if (!end || (end[1] !== '0' && !/no crontab for|can't open|no such file/i.test(cur.stderr)))
    throw new Error(
      cur.stderr.trim() || tr('Не удалось прочитать crontab', 'Could not read the crontab'),
    );
  const text = cur.stdout.slice(0, cur.stdout.lastIndexOf('__END__'));
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const next = edit(lines);
  const body = next.length ? `${next.join('\n')}\n` : '';
  const r = await runShell(
    server,
    [
      'set -e',
      `[ "$(crontab -u ${u} -l 2>/dev/null | cksum | tr ' ' '-')" = ${end[2]} ] || { echo __CHANGED__; exit 0; }`,
      // Not /tmp: a crontab can hold secrets, and a fixed /tmp name can be a planted link.
      'umask 077; mkdir -p /var/backups/servermonitor',
      `crontab -u ${u} -l > /var/backups/servermonitor/crontab-${user}.bak 2>/dev/null || true`,
      `printf %s ${shq(base64Encode(body))} | base64 -d | crontab -u ${u} -`,
      'echo __OK__',
    ].join('\n'),
    { root: true },
  );
  if (r.stdout.includes('__CHANGED__')) throw new Error(STALE_JOB);
  if (!r.stdout.includes('__OK__'))
    throw new Error(
      (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') ||
        tr('crontab не принял изменения', 'crontab rejected the changes'),
    );
}

export function validCronSchedule(s: string) {
  const f = s.trim().split(/\s+/);
  return f.length === 1 ? SPECIAL.test(f[0]) : cronFields(s) != null;
}

function cronLine(schedule: string, command: string) {
  if (!validCronSchedule(schedule)) throw new Error(tr('Неверное расписание', 'Invalid schedule'));
  if (!command.trim() || /[\r\n]/.test(command.trim()))
    throw new Error(tr('Команда должна быть в одну строку', 'The command must be a single line'));
  return `${schedule.trim()} ${command.trim()}`;
}

/** cron cuts the command at an unescaped % (the rest goes to its input). */
export const hasBarePercent = (command: string) => /(^|[^\\])%/.test(command);

/** Returns the new line. */
export async function changeCronJob(
  server: Server,
  job: CronJob,
  schedule: string,
  command: string,
) {
  const line = cronLine(schedule, command);
  await logged(
    server,
    tr(`Cron: изменена задача (${job.user})`, `Cron: job changed (${job.user})`),
    () =>
      editCrontab(server, job.user, (lines) => {
        const i = lines.findIndex((l) => l.trim() === job.raw.trim());
        if (i < 0) throw new Error(STALE_JOB);
        return lines.map((l, k) => (k === i ? (job.enabled ? '' : OFF) + line : l));
      }),
    line,
  );
  return line;
}

export function addCronJob(server: Server, user: string, schedule: string, command: string) {
  const line = cronLine(schedule, command);
  return logged(
    server,
    tr(`Cron: добавлена задача (${user})`, `Cron: job added (${user})`),
    () => editCrontab(server, user, (lines) => [...lines, line]),
    line,
  );
}

export function removeCronJob(server: Server, job: CronJob) {
  return logged(
    server,
    tr(`Cron: удалена задача (${job.user})`, `Cron: job deleted (${job.user})`),
    () =>
      editCrontab(server, job.user, (lines) => {
        const i = lines.findIndex((l) => l.trim() === job.raw.trim());
        if (i < 0) throw new Error(STALE_JOB);
        return lines.filter((_, k) => k !== i);
      }),
    job.raw,
  );
}

export function toggleCronJob(server: Server, job: CronJob, on: boolean) {
  return logged(
    server,
    on
      ? tr(`Cron: задача включена (${job.user})`, `Cron: job enabled (${job.user})`)
      : tr(`Cron: задача выключена (${job.user})`, `Cron: job disabled (${job.user})`),
    () =>
      editCrontab(server, job.user, (lines) => {
        const i = lines.findIndex((l) => l.trim() === job.raw.trim());
        if (i < 0) throw new Error(STALE_JOB);
        const plain = job.raw.startsWith(OFF) ? job.raw.slice(OFF.length) : job.raw;
        return lines.map((l, k) => (k === i ? (on ? plain : OFF + plain) : l));
      }),
    job.raw,
  );
}

/** "NAME = value" lines of a crontab as sh exports; cron doesn't expand $ in them. */
const CRON_VARS_AWK = String.raw`/^[ \t]*[A-Za-z_][A-Za-z0-9_]*[ \t]*=/ { i = index($0, "="); n = substr($0, 1, i - 1); v = substr($0, i + 1);
  gsub(/^[ \t]+|[ \t]+$/, "", n); gsub(/^[ \t]+|[ \t]+$/, "", v);
  if (v ~ /^".*"$/ || v ~ /^'.*'$/) v = substr(v, 2, length(v) - 2);
  gsub(/'/, "'\\''", v); print "export " n "='" v "'" }`;

/**
 * Runs a job's command now as its user (max 2 min): output and exit code. Runs it
 * the way cron does — bare environment (PATH=/usr/bin:/bin), the crontab's own
 * variables, its SHELL — so "works by hand, fails in cron" shows up here too.
 */
export function runCronNow(server: Server, job: CronJob) {
  if (!USER_RE.test(job.user)) throw new Error(tr('Некорректный пользователь', 'Invalid user'));
  // cron treats an unescaped % as the start of stdin; a literal % is \%.
  const cmd =
    job.kind === 'dir'
      ? job.command
      : job.command
          .replace(/\\%/g, '\u0000')
          .split('%')[0]
          .replace(/\u0000/g, '%');
  const u = shq(job.user);
  // Where the job's variables live.
  const vars =
    job.kind === 'user'
      ? `crontab -u ${u} -l 2>/dev/null`
      : job.kind === 'system' && /^\/etc\/(crontab|cron\.d\/[\w.-]+)$/.test(job.where)
        ? `cat ${shq(job.where)}`
        : 'cat /etc/crontab 2>/dev/null';
  const script = [
    'h=$(getent passwd ' + u + ' 2>/dev/null | cut -d: -f6); [ -d "$h" ] || h=/',
    'F=$(mktemp) || exit 1; trap \'rm -f "$F"\' EXIT; chmod 644 "$F"',
    `{ echo 'cd "$HOME" 2>/dev/null || cd /'; ${vars} | awk ${shq(CRON_VARS_AWK)}; echo ${shq(`exec "\${SHELL:-/bin/sh}" -c ${shq(cmd)}`)}; } > "$F"`,
    `E="env -i HOME=$h LOGNAME=${job.user} USER=${job.user} SHELL=/bin/sh PATH=/usr/bin:/bin /bin/sh $F"`,
    // FreeBSD's su has no -s (and -c is a login class): -m keeps root's shell, sh.
    `if [ "$(uname -s)" = FreeBSD ]; then out=$(timeout 120 su -m ${u} -c "$E" 2>&1 </dev/null); else out=$(timeout 120 su -s /bin/sh ${u} -c "$E" 2>&1 </dev/null); fi; rc=$?`,
    `printf '%s\\n' "$out" | tail -c 20000; echo "__RC__ $rc"`,
  ].join('\n');
  return logged(
    server,
    tr(`Cron: запуск вручную (${job.user})`, `Cron: manual run (${job.user})`),
    async () => {
      const r = await runShell(server, script, { root: true });
      const m = r.stdout.match(/__RC__ (\d+)\s*$/);
      if (!m) throw new Error(r.stderr.trim() || tr('Не удалось запустить', 'Could not start'));
      return { output: r.stdout.slice(0, m.index).trim(), code: Number(m[1]) };
    },
    cmd.slice(0, 200),
  );
}

// ---------- the cron daemon ----------

/**
 * Installs the cron daemon when it's missing and starts it at boot with
 * the server's init (cron / crond / cronie, BusyBox crond on Alpine).
 */
export function startCron(server: Server) {
  return logged(server, tr('Запущен cron', 'Started cron'), async () => {
    const p = (await ensurePlatform(server)) ?? undefined;
    const name = cronService(p);
    const r = await runShell(
      server,
      [
        `command -v crontab >/dev/null 2>&1 || { ${installScript(p, CRON_PKG, { what: 'cron' })}; } 2>&1 | tail -n 3`,
        `{ ${svc(p, 'enable', name)}; } >/dev/null 2>&1`,
        `{ ${svc(p, 'start', name)}; } 2>&1 | tail -n 3`,
        'sleep 1',
        '{ pgrep -x cron || pgrep -x crond || pgrep -x cronie; } >/dev/null 2>&1 && echo __OK__',
      ].join('\n'),
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        `${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-3).join('\n') ||
          tr('cron не запустился', 'cron did not start'),
      );
  });
}

// ---------- timers ----------

const UNIT_RE = /^[\w@.:-]+\.(timer|service)$/;

export function runTimerNow(server: Server, t: Timer) {
  if (!UNIT_RE.test(t.unit)) throw new Error(tr('Некорректный сервис', 'Invalid service'));
  return logged(
    server,
    tr(`Таймер ${t.id}: запуск вручную`, `Timer ${t.id}: manual run`),
    async () => {
      const r = await runShell(server, `systemctl start --no-block ${t.unit} 2>&1 && echo __OK__`, {
        root: true,
      });
      if (!r.stdout.includes('__OK__'))
        throw new Error(r.stdout.trim() || tr('Не удалось запустить', 'Could not start'));
    },
  );
}

export function setTimerEnabled(server: Server, t: Timer, on: boolean) {
  if (!UNIT_RE.test(t.id)) throw new Error(tr('Некорректный таймер', 'Invalid timer'));
  return logged(
    server,
    on
      ? tr(`Таймер ${t.id} включён`, `Timer ${t.id} enabled`)
      : tr(`Таймер ${t.id} выключен`, `Timer ${t.id} disabled`),
    async () => {
      const r = await runShell(
        server,
        `systemctl ${on ? 'enable' : 'disable'} --now ${t.id} 2>&1 && echo __OK__`,
        { root: true },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(r.stdout.trim() || tr('Не получилось', 'Failed'));
    },
  );
}
