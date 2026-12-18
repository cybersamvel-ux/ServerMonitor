import { ageText, parseCandidates } from '@/lib/backups';

// Real output of DETECT_COMMAND in a debian:12 container with a restic repository
// (/backups/restic-repo with config + snapshots/), a Borg repository in a folder
// with a space, /var/backups/postgresql, /srv/backup, /etc/cron.d/nightly-backup
// (one active line, one commented out) and a root crontab with pg_dump.
const DEBIAN = `R restic /backups/restic-repo/snapshots
R borg /srv/borg repo
F /backups
F /var/backups/postgresql
F /srv/backup
C 30 3 * * * root /usr/local/bin/backup.sh >/var/log/backup.log 2>&1
C 15 2 * * * pg_dump -U app app | gzip > /var/backups/postgresql/app.sql.gz
__DETECT_OK__
`;

// Real output on alpine:3 (no systemd, no cron.d): /etc/periodic script + /var/backups/mysql.
const ALPINE = `F /var/backups/mysql
C /etc/periodic/daily/restic-backup
__DETECT_OK__
`;

// Hand-written: the "U" lines need systemd (no container here). Format is
// `systemctl list-unit-files --no-legend --plain | awk '{print $1}'` with "U " prepended.
const SYSTEMD = `U backup-db.service
U restic-backup.service
U restic-backup.timer
U borgmatic.timer
F /var/backups/db
__DETECT_OK__
`;

describe('parseCandidates', () => {
  test('debian: restic, borg, folders and cron lines', () => {
    const { found, cron } = parseCandidates(DEBIAN, []);
    expect(found).toEqual([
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
      '30 3 * * * root /usr/local/bin/backup.sh >/var/log/backup.log 2>&1',
      '15 2 * * * pg_dump -U app app | gzip > /var/backups/postgresql/app.sql.gz',
    ]);
  });

  test('alpine: /etc/periodic script goes to cron', () => {
    const { found, cron } = parseCandidates(ALPINE, []);
    expect(found.map((f) => f.target)).toEqual(['file:/var/backups/mysql']);
    expect(cron).toEqual(['/etc/periodic/daily/restic-backup']);
  });

  test('systemd units: timer maps to its service, duplicates merged', () => {
    const { found } = parseCandidates(SYSTEMD, []);
    expect(found).toEqual([
      { target: 'unit:backup-db.service', name: 'backup-db', why: 'сервис systemd' },
      { target: 'unit:restic-backup.service', name: 'restic-backup', why: 'сервис systemd' },
      { target: 'unit:borgmatic.service', name: 'borgmatic', why: 'сервис systemd' },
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
    expect(parseCandidates('', [])).toEqual({ found: [], cron: [] });
    expect(parseCandidates('__DETECT_OK__\n', [])).toEqual({ found: [], cron: [] });
  });

  test('no success marker: does not throw, parses what came (no marker check)', () => {
    const { found } = parseCandidates('F /backups\n', []);
    expect(found.map((f) => f.target)).toEqual(['file:/backups']);
  });

  test('CRLF: folders, units and cron lines are trimmed', () => {
    const { found, cron } = parseCandidates(
      (SYSTEMD + ALPINE).replace(/\n/g, '\r\n'),
      [],
    );
    expect(found.map((f) => f.target)).toEqual([
      'unit:backup-db.service',
      'unit:restic-backup.service',
      'unit:borgmatic.service',
      'file:/var/backups/db',
      'file:/var/backups/mysql',
    ]);
    expect(cron).toEqual(['/etc/periodic/daily/restic-backup']);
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
