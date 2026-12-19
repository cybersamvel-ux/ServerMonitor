import { dumpSource, parseDumps, type Db } from '@/lib/databases';
import {
  dumpCron,
  dumpJobScript,
  fromDumpCron,
  parseDumpJobs,
  parseTime,
} from '@/lib/dump-schedule';

const pg = { kind: 'postgres', where: 'docker', name: 'a-chat-postgres-1' } as const;

test('schedule there and back', () => {
  expect(dumpCron('day', '3:30')).toBe('30 3 * * *');
  expect(dumpCron('week', '04:05')).toBe('5 4 * * 0');
  expect(dumpCron('6h', '19:15')).toBe('15 1,7,13,19 * * *');
  expect(fromDumpCron('30 3 * * *')).toEqual({ period: 'day', time: '03:30' });
  expect(fromDumpCron('5 4 * * 0')).toEqual({ period: 'week', time: '04:05' });
  expect(fromDumpCron('15 1,7,13,19 * * *')).toEqual({ period: '6h', time: '01:15' });
  expect(fromDumpCron('15 1,2 * * *')).toBeNull();
  expect(fromDumpCron('*/5 * * * *')).toBeNull();
  expect([parseTime('24:00'), parseTime('3:5'), parseTime('')]).toEqual([null, null, null]);
  expect(() => dumpCron('day', 'x')).toThrow(/03:30/);
});

describe('the script', () => {
  const s = dumpJobScript(pg, 7, 100);
  test('old copies go only after a new one is in place, and only its own files', () => {
    expect(s.indexOf('mv "$F.part" "$F"')).toBeLessThan(s.indexOf('rm -f "$old"'));
    expect(s).toContain('D=/var/backups/databases/auto/docker-a-chat-postgres-1\n');
    expect(s).not.toMatch(/rm -r|@@DB@@|undefined/);
  });
  test('wrong input is refused', () => {
    expect(() => dumpJobScript(pg, 0, 1)).toThrow();
    expect(() => dumpJobScript({ ...pg, name: 'a; reboot' }, 7, 1)).toThrow();
  });
});

test('state of the jobs', () => {
  const r = parseDumpJobs(
    `== docker-pg\njob kind=postgres where=docker keep=7 name=pg\ncron 30 3 * * * /bin/sh /etc/servermonitor/dumps/docker-pg.sh >/dev/null 2>&1\nok 100\nrun 200\nlog shop: не получилось\nlog __RC__1\n` +
      `== host-mariadb\njob kind=mysql where=host keep=3 name=mariadb\ncron #SM-OFF# 30 3 * * * /bin/sh /etc/servermonitor/dumps/host-mariadb.sh\nrunning\n__JOBS_OK__`,
  );
  expect(r).toMatchObject([
    {
      name: 'pg',
      keep: 7,
      schedule: '30 3 * * *',
      lastOk: 100,
      lastRun: 200,
      rc: 1,
      log: ['shop: не получилось'],
    },
    { name: 'mariadb', kind: 'mysql', schedule: null, running: true, rc: null },
  ]);
  expect(parseDumpJobs('__JOBS_OK__')).toEqual([]);
  expect(() => parseDumpJobs('')).toThrow();
});

test('a scheduled dump is known by its folder', () => {
  const dbs = ['x', 'x-a'].map(
    (name) => ({ kind: 'postgres', where: 'docker', name, active: true, sizes: [] }) as Db,
  );
  const [f] = parseDumps('auto/docker-x/docker-x-a-b-20261219-033000.dump\t4\t1\n__DUMPS_OK__');
  expect(f.path).toBe('/var/backups/databases/auto/docker-x/docker-x-a-b-20261219-033000.dump');
  expect(dumpSource(f.file, dbs)).toMatchObject({ db: { name: 'x' }, name: 'a-b' });
});
