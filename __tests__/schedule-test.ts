import * as fs from 'fs';
import * as path from 'path';

import { tr } from '@/lib/i18n';
import { cronText, parseSchedule, timerText, validCronSchedule } from '@/lib/schedule';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'schedule', name), 'utf8');

/**
 * REAL: SCHEDULE_COMMAND as root in debian:12 booted with systemd (cron, a user crontab for alice,
 * custom timers sm-ok (two OnCalendar), sm-fail (OnBootSec + OnUnitActiveSec, service exits 3),
 * sm-off (disabled), plus Debian's own timers; logrotate.timer is listed but not-found).
 * The two "R" lines are real `journalctl -o short-unix` output for cron's CMD messages; they were
 * taken with SYSLOG_IDENTIFIER=CRON because the command's _COMM=cron filter missed them there
 * (journald recorded _COMM=sh for those entries).
 */
const SYSTEMD = fixture('debian12-systemd.txt');
/** REAL: debian:12 without systemd (sysvinit cron + rsyslog), /etc/cron.d file, user crontabs, #SM-OFF# line. */
const SYSV = fixture('debian12-sysvinit-cron.txt');
/** REAL: alpine:3 — BusyBox root crontab (tab-separated), crond not running. */
const ALPINE = fixture('alpine3-busybox.txt');

describe('parseSchedule: debian + systemd', () => {
  const s = parseSchedule(SYSTEMD);

  test('header', () => {
    expect(s).toMatchObject({
      me: 'root',
      now: 1797584990,
      tz: 'UTC',
      uptime: 373.59,
      crond: true,
      crontab: true,
    });
  });

  test('cron jobs from /etc/crontab (tabs), cron.d, user crontab, cron.daily', () => {
    expect(s.cron).toHaveLength(10);
    const hourly = s.cron[0];
    expect(hourly).toMatchObject({
      kind: 'system',
      where: '/etc/crontab',
      user: 'root',
      schedule: '17 * * * *',
      command: 'cd / && run-parts --report /etc/cron.hourly',
      enabled: true,
    });
    const scrub = s.cron.find((j) => j.where === '/etc/cron.d/e2scrub_all' && j.schedule === '10 3 * * *')!;
    expect(scrub.command).toBe('test -e /run/systemd/system || SERVICE_MODE=1 /sbin/e2scrub_all -A -r');
    expect(s.cron.filter((j) => j.kind === 'dir').map((j) => j.command)).toEqual([
      '/etc/cron.daily/apt-compat',
      '/etc/cron.daily/dpkg',
      '/etc/cron.daily/exim4-base',
    ]);
    expect(s.cron.find((j) => j.kind === 'dir')).toMatchObject({ where: 'daily', schedule: '@daily', user: 'root' });
  });

  test('last cron run from the journal: newest CMD line with same user and command', () => {
    const tick = s.cron.find((j) => j.kind === 'user')!;
    expect(tick).toMatchObject({
      user: 'alice',
      where: 'alice',
      schedule: '* * * * *',
      command: 'echo "tick tock" > /tmp/tick',
      raw: '* * * * * echo "tick tock" > /tmp/tick',
      key: 'U:alice:* * * * * echo "tick tock" > /tmp/tick',
      lastRun: 1797585001,
    });
    expect(s.cron[0].lastRun).toBeUndefined();
  });

  test('timers: not-found dropped, calendar / monotonic / disabled / failed', () => {
    expect(s.timers.map((t) => t.id)).toEqual([
      'apt-daily-upgrade.timer',
      'apt-daily.timer',
      'dpkg-db-backup.timer',
      'e2scrub_all.timer',
      'exim4-base.timer',
      'fstrim.timer',
      'sm-fail.timer',
      'sm-off.timer',
      'sm-ok.timer',
      'systemd-tmpfiles-clean.timer',
    ]);
    const by = (id: string) => s.timers.find((t) => t.id === id)!;
    expect(by('apt-daily.timer')).toEqual({
      id: 'apt-daily.timer',
      description: 'Daily apt download activities',
      unit: 'apt-daily.service',
      enabled: true,
      active: true,
      next: 1797654759,
      last: 0,
      schedule: '*-*-* 06,18:00:00',
      result: 'success',
      status: 0,
      running: false,
    });
    expect(by('sm-ok.timer').schedule).toBe('Mon..Fri *-*-* 12:00:00 | *-*-* 03:30:00');
    expect(by('sm-ok.timer').next).toBe(1797595200);
    // Monotonic: now - uptime + "19min 37.084794s".
    expect(by('sm-fail.timer')).toMatchObject({
      schedule: 'OnUnitActiveSec=1h 30min | OnBootSec=15min',
      next: Math.round(1797584990 - 373.59 + 19 * 60 + 37.084794),
      result: 'exit-code',
      status: 3,
      running: false,
      enabled: true,
      active: true,
    });
    expect(by('sm-off.timer')).toMatchObject({
      enabled: false,
      active: false,
      next: 0,
      unit: 'sm-ok.service',
      schedule: 'Mon *-*-* 00:00:00',
    });
    expect(by('fstrim.timer')).toMatchObject({ enabled: true, active: false, next: 0 });
    expect(by('systemd-tmpfiles-clean.timer')).toMatchObject({
      enabled: true, // static
      schedule: 'OnUnitActiveSec=1d | OnBootSec=15min',
    });
  });
});

describe('parseSchedule: debian without systemd', () => {
  const s = parseSchedule(SYSV);

  test('no timers, all crontab kinds', () => {
    expect(s.timers).toEqual([]);
    expect(s.uptime).toBe(207.77);
    expect(s.cron).toHaveLength(17);
    expect(s.cron.filter((j) => j.kind === 'system')).toHaveLength(8);
    expect(s.cron.filter((j) => j.kind === 'user')).toHaveLength(5);
    expect(s.cron.filter((j) => j.kind === 'dir')).toHaveLength(4);
  });

  test('cron.d line keeps the command as written (double space) and the user column', () => {
    const j = s.cron.find((x) => x.where === '/etc/cron.d/sm-test' && x.schedule === '*/5 * * * *')!;
    expect(j.user).toBe('root');
    expect(j.command).toBe('/usr/local/bin/backup.sh --full  >/dev/null 2>&1');
    const boot = s.cron.find((x) => x.where === '/etc/cron.d/sm-test' && x.schedule === '@reboot')!;
    expect(boot).toMatchObject({ user: 'root', command: 'echo booted' });
  });

  test('user crontab: switched-off line, @daily with extra spaces, % kept', () => {
    const alice = s.cron.filter((j) => j.user === 'alice');
    expect(alice.map((j) => j.schedule)).toEqual(['* * * * *', '30 3 * * 1-5', '0 4 * * *', '@daily']);
    const off = alice.find((j) => !j.enabled)!;
    expect(off).toMatchObject({
      command: '/usr/bin/old-job',
      raw: '#SM-OFF# 0 4 * * * /usr/bin/old-job',
      key: 'U:alice:0 4 * * * /usr/bin/old-job',
    });
    expect(alice.find((j) => j.schedule === '@daily')!.command).toBe('/usr/bin/true');
    expect(s.cron.find((j) => j.kind === 'user' && j.user === 'root')!.command).toBe(
      '/usr/bin/env printf "%s" x',
    );
  });

  // Was a bug (fixed): on syslog hosts the command falls back to /var/log/syslog, whose lines start with an
  // ISO (rsyslog) or "Dec 18 09:10:01" date, but the R regex only accepts a unix timestamp,
  // so lastRun is never set from file logs. (Lines below are real /var/log/syslog output.)
  test('last run from /var/log/syslog lines (ISO timestamps)', () => {
    const out = SYSV.replace(
      '__SCHED_OK__',
      'R\t2026-12-18T09:09:01.439918+00:00 c5feedf9ddbd CRON[5044]: (alice) CMD (echo "tick tock" > /tmp/tick)\n' +
        'R\t2026-12-18T09:10:01.444277+00:00 c5feedf9ddbd CRON[5048]: (root) CMD (/usr/local/bin/backup.sh --full  >/dev/null 2>&1)\n' +
        '__SCHED_OK__',
    );
    const r = parseSchedule(out);
    expect(r.cron.find((j) => j.user === 'alice' && j.schedule === '* * * * *')!.lastRun).toBe(1797584941);
    expect(r.cron.find((j) => j.schedule === '*/5 * * * *')!.lastRun).toBe(1797585001);
  });

  test('anacron stamp gives cron.daily jobs a last run (hand-written stamp line)', () => {
    const r = parseSchedule(SYSV.replace('__SCHED_OK__', 'anacron_daily=20261217\n__SCHED_OK__'));
    const d = r.cron.filter((j) => j.kind === 'dir');
    expect(d.every((j) => j.lastRun === Date.UTC(2026, 11, 17) / 1000)).toBe(true);
  });
});

describe('parseSchedule: alpine', () => {
  test('BusyBox root crontab with tabs; crond not running', () => {
    const s = parseSchedule(ALPINE);
    expect(s.crond).toBe(false);
    expect(s.crontab).toBe(true);
    expect(s.cron.map((j) => [j.schedule, j.command])).toEqual([
      ['*/15 * * * *', 'run-parts /etc/periodic/15min'],
      ['0 * * * *', 'run-parts /etc/periodic/hourly'],
      ['0 2 * * *', 'run-parts /etc/periodic/daily'],
      ['0 3 * * 6', 'run-parts /etc/periodic/weekly'],
      ['0 5 1 * *', 'run-parts /etc/periodic/monthly'],
    ]);
    expect(s.cron[0].raw).toBe('*/15\t*\t*\t*\t*\trun-parts /etc/periodic/15min');
  });

  test('BusyBox periodic dir job (hand-written D line)', () => {
    const s = parseSchedule(ALPINE.replace('__SCHED_OK__', 'D\t15min\tlogrotate\t/etc/periodic/15min\n__SCHED_OK__'));
    const d = s.cron.find((j) => j.kind === 'dir')!;
    expect(d).toMatchObject({ schedule: '@15min', command: '/etc/periodic/15min/logrotate', where: '15min' });
  });
});

describe('parseSchedule: edge cases', () => {
  test('empty output / missing marker throws', () => {
    const msg = tr('Сервер не вернул расписание', 'The server did not return the schedule');
    expect(() => parseSchedule('')).toThrow(msg);
    expect(() => parseSchedule(SYSV.replace('__SCHED_OK__', ''))).toThrow(msg);
  });

  test('marker only: defaults', () => {
    const s = parseSchedule('__SCHED_OK__');
    expect(s).toMatchObject({ me: '', tz: '', uptime: 0, crond: false, crontab: false, cron: [], timers: [] });
    expect(s.now).toBeGreaterThan(1700000000);
  });

  test('CRLF: cron lines still parse', () => {
    const s = parseSchedule(SYSV.replace(/\n/g, '\r\n'));
    expect(s.cron).toHaveLength(17);
    expect(s.tz).toBe('UTC');
    expect(s.cron.find((j) => j.user === 'alice')!.command).toBe('echo "tick tock" > /tmp/tick');
  });

  // Was a bug (fixed): with \r\n the T values keep a trailing \r: Id "apt-daily.timer\r",
  // UnitFileState "enabled\r" → enabled false, ActiveState "active\r" → active false.
  test('CRLF: timers keep id/enabled/active', () => {
    const s = parseSchedule(SYSTEMD.replace(/\n/g, '\r\n'));
    const t = s.timers.find((x) => x.id === 'apt-daily.timer')!;
    expect(t).toMatchObject({ enabled: true, active: true, unit: 'apt-daily.service' });
  });

  test('odd: short / malformed cron lines are skipped, comments in system files ignored', () => {
    const s = parseSchedule(
      ['S\t/etc/cron.d/x\t* * * root', 'S\t/etc/cron.d/x\t# commented', 'U\tbob\t@weekly', 'U\tbob\t@weekly /opt/run me.sh', '__SCHED_OK__'].join('\n'),
    );
    expect(s.cron).toEqual([
      expect.objectContaining({ user: 'bob', schedule: '@weekly', command: '/opt/run me.sh', enabled: true }),
    ]);
  });
});

describe('in words (schedules taken from the fixtures)', () => {
  test('cronText', () => {
    expect(cronText('17 * * * *')).toBe(tr('каждый час в :17', 'every hour at :17'));
    expect(cronText('*/5 * * * *')).toBe(tr('каждые 5 мин', 'every 5 min'));
    expect(cronText('30 3 * * 1-5')).toBe(tr('по будням в 03:30', 'on weekdays at 03:30'));
    expect(cronText('47 6 * * 7')).toBe(tr('в воскресенье в 06:47', 'on Sunday at 06:47'));
    expect(cronText('52 6 1 * *')).toBe(tr('1-го числа каждого месяца в 06:52', 'on day 1 of every month at 06:52'));
    expect(cronText('* * * * *')).toBe(tr('каждую минуту', 'every minute'));
    expect(cronText('@reboot')).toBe(tr('при загрузке сервера', 'at server boot'));
    expect(cronText('0 4 1 1 *')).toBe('0 4 1 1 *');
  });

  test('timerText', () => {
    expect(timerText('*-*-* 06,18:00:00')).toBe(tr('каждый день в 06:00 и 18:00', 'every day at 06:00 and 18:00'));
    expect(timerText('Mon..Fri *-*-* 12:00:00 | *-*-* 03:30:00')).toBe(
      tr('по будням в 12:00; каждый день в 03:30', 'on weekdays at 12:00; every day at 03:30'),
    );
    expect(timerText('Sun *-*-* 03:10:00')).toBe(tr('в воскресенье в 03:10', 'on Sunday at 03:10'));
    expect(timerText('OnUnitActiveSec=1h 30min | OnBootSec=15min')).toBe(
      tr('каждые 1 ч 30 мин; через 15 мин после загрузки', 'every 1 h 30 min; 15 min after boot'),
    );
    expect(timerText('')).toBe('—');
  });

  test('validCronSchedule', () => {
    expect(validCronSchedule('30 3 * * 1-5')).toBe(true);
    expect(validCronSchedule('@daily')).toBe(true);
    expect(validCronSchedule('@15min')).toBe(false);
    expect(validCronSchedule('* * * *')).toBe(false);
    expect(validCronSchedule('* * * * ; rm')).toBe(false);
  });
});
