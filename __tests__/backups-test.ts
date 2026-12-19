import {
  ageText,
  backupTarget,
  copiesProblem,
  cronPeriod,
  markedCommand,
  markFile,
  markProblem,
  parseCandidates,
  parseCopies,
  splitCron,
} from '@/lib/backups';

// Real output of DETECT_COMMAND in a debian:12 container with a restic repository
// (/backups/restic-repo with config + snapshots/), a Borg repository in a folder
// with a space, /var/backups/postgresql, /srv/backup, /etc/cron.d/nightly-backup
// (one active line, one commented out) and a root crontab with pg_dump.
const DEBIAN = `R restic /backups/restic-repo/snapshots
R borg /srv/borg repo
P	/backups
L	1700000000	155	restic-repo/config
S	3	900	1700000000
P	/var/backups/postgresql
L	1700000500	2048	app.sql.gz
S	1	2048	1700000500
P	/srv/backup
L	1700000100	10	a
S	1	10	1700000100
C		/etc/cron.d/nightly-backup	30 3 * * * root /usr/local/bin/backup.sh >/var/log/backup.log 2>&1
C	root		15 2 * * * pg_dump -U app app | gzip > /var/backups/postgresql/app.sql.gz
__DETECT_OK__
`;

// Real output on alpine:3 (no systemd, no cron.d): /etc/periodic script + /var/backups/mysql.
const ALPINE = `P	/var/backups/mysql
L	1700000000	5	x.sql
S	1	5	1700000000
C		/etc/periodic/daily/restic-backup	/etc/periodic/daily/restic-backup
__DETECT_OK__
`;

// Hand-written: the "U" lines need systemd (no container here). Format is
// `systemctl list-unit-files --no-legend --plain | awk '{print $1}'` with "U " prepended.
const SYSTEMD = `U backup-db.service
U restic-backup.service
U restic-backup.timer
U borgmatic.timer
P	/var/backups/db
L	1700000000	5	x.sql
S	1	5	1700000000
__DETECT_OK__
`;

describe('parseCandidates', () => {
  test('debian: restic, borg, folders and cron lines', () => {
    const { found, cron } = parseCandidates(DEBIAN, []);
    expect(found.map(({ copies, ...c }) => c)).toEqual([
      {
        target: 'file:/backups/restic-repo/snapshots',
        name: 'restic /backups/restic-repo',
        why: 'репозиторий restic',
      },
      { target: 'file:/srv/borg repo', name: 'borg /srv/borg repo', why: 'репозиторий Borg' },
      { target: 'file:/backups', name: '/backups', why: 'папка бэкапов' },
      {
        target: 'file:/var/backups/postgresql',
        name: '/var/backups/postgresql',
        why: 'папка бэкапов',
      },
      { target: 'file:/srv/backup', name: '/srv/backup', why: 'папка бэкапов' },
    ]);
    expect(cron).toEqual([
      {
        file: '/etc/cron.d/nightly-backup',
        line: '30 3 * * * root /usr/local/bin/backup.sh >/var/log/backup.log 2>&1',
      },
      {
        user: 'root',
        line: '15 2 * * * pg_dump -U app app | gzip > /var/backups/postgresql/app.sql.gz',
      },
    ]);
  });

  test('alpine: /etc/periodic script goes to cron', () => {
    const { found, cron } = parseCandidates(ALPINE, []);
    expect(found.map((f) => f.target)).toEqual(['file:/var/backups/mysql']);
    expect(cron.map((c) => c.line)).toEqual(['/etc/periodic/daily/restic-backup']);
  });

  test('systemd units: timer maps to its service, duplicates merged', () => {
    const { found } = parseCandidates(SYSTEMD, []);
    expect(found.map(({ copies, ...c }) => c)).toEqual([
      { target: 'unit:backup-db.service', name: 'backup-db', why: 'служба systemd' },
      { target: 'unit:restic-backup.service', name: 'restic-backup', why: 'служба systemd' },
      { target: 'unit:borgmatic.service', name: 'borgmatic', why: 'служба systemd' },
      { target: 'file:/var/backups/db', name: '/var/backups/db', why: 'папка бэкапов' },
    ]);
  });

  test('already watched targets are skipped', () => {
    const { found } = parseCandidates(DEBIAN, ['file:/backups', 'file:/srv/borg repo']);
    expect(found.map((f) => f.target)).toEqual([
      'file:/backups/restic-repo/snapshots',
      'file:/var/backups/postgresql',
      'file:/srv/backup',
    ]);
  });

  test('empty output: nothing found', () => {
    expect(parseCandidates('', [])).toEqual({ found: [], cron: [], app: [] });
    expect(parseCandidates('__DETECT_OK__\n', [])).toEqual({ found: [], cron: [], app: [] });
  });

  test('no success marker: does not throw, parses what came (no marker check)', () => {
    const { found } = parseCandidates('P\t/backups\nL\t1\t2\ta\nS\t1\t2\t1\n', []);
    expect(found.map((f) => f.target)).toEqual(['file:/backups']);
  });

  test('CRLF: folders, units and cron lines are trimmed', () => {
    const { found, cron } = parseCandidates((SYSTEMD + ALPINE).replace(/\n/g, '\r\n'), []);
    expect(found.map((f) => f.target)).toEqual([
      'unit:backup-db.service',
      'unit:restic-backup.service',
      'unit:borgmatic.service',
      'file:/var/backups/db',
      'file:/var/backups/mysql',
    ]);
    expect(cron.map((c) => c.line)).toEqual(['/etc/periodic/daily/restic-backup']);
  });

  // Was a bug (fixed): "R" lines are not trimmed: with CRLF the target ends with "\r" and the name keeps "/snapshots\r".
  test('CRLF: restic repository line keeps no trailing \\r', () => {
    const { found } = parseCandidates(DEBIAN.replace(/\n/g, '\r\n'), []);
    expect(found[0]).toEqual({
      target: 'file:/backups/restic-repo/snapshots',
      name: 'restic /backups/restic-repo',
      why: 'репозиторий restic',
    });
  });
});

describe('ageText', () => {
  test('minutes, hours, days', () => {
    expect(ageText(0)).toBe('1 мин');
    expect(ageText(59)).toBe('1 мин');
    expect(ageText(29 * 60)).toBe('29 мин');
    expect(ageText(3600)).toBe('1 ч');
    expect(ageText(71 * 3600 + 3599)).toBe('71 ч');
    expect(ageText(72 * 3600)).toBe('3 дн.');
    expect(ageText(10 * 86400 + 13 * 3600)).toBe('11 дн.');
  });
});

describe('copies', () => {
  const day = 86_400;
  const files = (...sizes: number[]) =>
    parseCopies(
      `P\t/b\n${sizes.map((s, i) => `L\t${(100 - i) * day}\t${s}\tdb-202612${30 - i}.sql.gz`).join('\n')}\nS\t1\t1\t1\n`,
    )[0];
  test('empty and suddenly small copies are noticed', () => {
    expect(copiesProblem(files(0, 50_000))).toMatch('пустой');
    expect(copiesProblem(files(9_000, 50_000))).toMatch('меньше половины');
    expect(copiesProblem(files(49_000, 50_000))).toBeNull();
    expect(copiesProblem(files(100, 900))).toBeNull();
    expect(copiesProblem(files())).toBeNull();
  });
  test('a missing folder, names with spaces', () => {
    const [a, b] = parseCopies('P\t/x y\nM\nP\t/z\nL\t5\t7\ta b.gz\nS\t1\t7\t5\n');
    expect(a).toMatchObject({ path: '/x y', missing: true });
    expect(b).toMatchObject({ count: 1, bytes: 7, last: 5, files: [{ name: 'a b.gz' }] });
  });
  test("the app's own folders are listed apart, empty ones are not offered", () => {
    const r = parseCandidates(
      'P\t/var/backups/databases\nL\t5\t7\ta\nS\t1\t7\t5\nP\t/backups\nS\t0\t0\t0\n',
      [],
    );
    expect(r.found).toEqual([]);
    expect(r.app.map((c) => c.path)).toEqual(['/var/backups/databases']);
  });
});

test('a single empty mark is judged by its date', () => {
  const [c] = parseCopies('P\t/m/x\nF\nL\t500\t0\tx\nS\t0\t0\t0\n');
  expect(c).toMatchObject({ single: true, last: 500 });
  expect(copiesProblem(c)).toBeNull();
});

test('cron line and its period', () => {
  expect(splitCron('30 3 * * 1-5  /a b  c')).toEqual({
    schedule: '30 3 * * 1-5',
    command: '/a b  c',
  });
  expect(splitCron('@daily x')).toEqual({ schedule: '@daily', command: 'x' });
  expect(splitCron('PATH=/bin')).toBeNull();
  const now = 1797674850;
  expect(cronPeriod('0 3 * * *', now)).toBe(26);
  expect(cronPeriod('0 3 * * 1-5', now)).toBe(74);
  expect(cronPeriod('0 3 * * 0', now)).toBe(170);
  expect(cronPeriod('0 */6 * * *', now)).toBe(8);
  expect(cronPeriod('@reboot', now)).toBe(0);
});

test('backupTarget', () => {
  expect(backupTarget(' /backup/db/ ')).toBe('file:/backup/db');
  expect(backupTarget('/')).toBe('file:/');
  expect(backupTarget('restic-backup')).toBe('unit:restic-backup.service');
  expect(backupTarget('restic-backup.timer')).toBe('unit:restic-backup.service');
  for (const bad of ['', 'C:/backup', 'a b', 'x;rm', 'x.socket'])
    expect(() => backupTarget(bad)).toThrow();
});

test('cron marks', () => {
  const cmd = '/root/backup.sh >/var/log/b.log 2>&1';
  const mark = markFile('root', cmd);
  expect(mark).toMatch(/^\/var\/backups\/servermonitor-marks\/backup-\w+$/);
  expect(markFile('root', cmd)).toBe(mark);
  expect(markFile('bob', cmd)).not.toBe(mark);
  expect(markProblem(cmd)).toBeNull();
  for (const bad of ['tar $(date +%F)', 'a # note', 'a &', 'a;'])
    expect(markProblem(bad)).toBeTruthy();
  // Once watched, the job is not offered again.
  const line = `0 3 * * * ${markedCommand(cmd, mark)}`;
  expect(parseCandidates(`C\troot\t\t${line}\n`, [`file:${mark}`]).cron).toEqual([]);
  expect(parseCandidates(`C\troot\t\t${line}\n`, []).cron).toHaveLength(1);
});
