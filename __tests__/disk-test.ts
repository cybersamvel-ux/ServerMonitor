import {
  cleanupScript,
  holdsData,
  isDataPackage,
  parseCleanup,
  parseCleanupResult,
  parseDockerSize,
  parseDu,
  parseFilesystems,
  type CleanupItem,
} from '@/lib/disk';
import { forecast, type DiskSample } from '@/lib/disk-history';

// ---------- filesystems ----------

// Real FS_COMMAND output, GNU df branch: privileged debian:12 container on Docker
// Desktop (WSL2) with a Windows folder bind-mounted (9p, device "C:\") and an ext4
// loop image mounted and bind-mounted again (df shows the bind).
const GNU_DF = `F C:\\            9p     477426684 417788156  59638528      88% /cmds
F /dev/sdd       ext4  1055762868   6969752 995089644       1% /etc/hosts
F /dev/loop2     ext4       56037        14     51437       1% /srv/bind
I C:\\                 999 -999001  1000000     - /cmds
I /dev/sdd       67108864  101124 67007740    1% /etc/hosts
I /dev/loop2        16384      11    16373    1% /srv/bind
__FS_OK__
`;

// Real output, BusyBox branch (alpine:3): no df -T, the same device bind-mounted
// three times; overlay "/" and tmpfs are dropped by the awk filter.
const BUSYBOX = `F /dev/sdd ext4 1055762868 6830000 995229396 1% /etc/hostname
F /dev/sdd ext4 1055762868 6830000 995229396 1% /etc/hosts
F /dev/sdd ext4 1055762868 6830000 995229396 1% /etc/resolv.conf
I overlay               67108864     98480  67010384   0% /
I tmpfs                  2028014        16   2027998   0% /dev
I /dev/sdd              67108864     98480  67010384   0% /etc/hostname
I /dev/sdd              67108864     98480  67010384   0% /etc/hosts
I /dev/sdd              67108864     98480  67010384   0% /etc/resolv.conf
I tmpfs                        1         1         0 100% /proc/acpi
__FS_OK__
`;

// Hand-written in the format of the FreeBSD branch (df -kP + mount -p through the
// awk, inodes from `df -ik` re-ordered by awk), plus a mount point with spaces.
const FREEBSD = `F zroot/ROOT/default zfs 98765432 2345678 96419754 3% /
F zroot/var/log zfs 96500000 80246 96419754 0% /var/log
F /dev/ada1p1 ufs 1015024 600000 333824 64% /mnt/my disk
F devfs - 1 1 0 100% /dev/null-ignored-total-is-1
I zroot/ROOT/default 13000000 400000 12600000 3% /
I zroot/var/log 12600100 100 12600000 0% /var/log
I /dev/ada1p1 131070 1070 130000 1% /mnt/my disk
__FS_OK__
`;

describe('parseFilesystems', () => {
  test('GNU df: sizes in bytes, inodes by mount, biggest first', () => {
    const fs = parseFilesystems(GNU_DF);
    expect(fs).toEqual([
      {
        device: '/dev/sdd',
        type: 'ext4',
        total: 1055762868 * 1024,
        used: 6969752 * 1024,
        avail: 995089644 * 1024,
        mount: '/etc/hosts',
        inodesPct: 1,
      },
      {
        device: 'C:\\',
        type: '9p',
        total: 477426684 * 1024,
        used: 417788156 * 1024,
        avail: 59638528 * 1024,
        mount: '/cmds',
        // "-" in IUse%: no inode count
        inodesPct: undefined,
      },
      {
        device: '/dev/loop2',
        type: 'ext4',
        total: 56037 * 1024,
        used: 14 * 1024,
        avail: 51437 * 1024,
        mount: '/srv/bind',
        inodesPct: 1,
      },
    ]);
  });

  test('BusyBox: bind mounts of one device collapse to the shortest mount', () => {
    const fs = parseFilesystems(BUSYBOX);
    expect(fs).toHaveLength(1);
    expect(fs[0]).toMatchObject({
      device: '/dev/sdd',
      type: 'ext4',
      mount: '/etc/hosts',
      inodesPct: 0,
    });
  });

  test('FreeBSD-style: "/" first, mount point with spaces kept', () => {
    const fs = parseFilesystems(FREEBSD);
    expect(fs.map((f) => f.mount)).toEqual([
      '/',
      '/var/log',
      '/mnt/my disk',
      '/dev/null-ignored-total-is-1',
    ]);
    expect(fs[0]).toMatchObject({ device: 'zroot/ROOT/default', type: 'zfs', inodesPct: 3 });
    expect(fs[2]).toMatchObject({ device: '/dev/ada1p1', type: 'ufs', inodesPct: 1 });
    expect(fs[3].total).toBe(1024);
  });

  test('a zero-size filesystem is skipped', () => {
    const fs = parseFilesystems('F proc - 0 0 0 - /proc\n__FS_OK__\n');
    expect(fs).toEqual([]);
  });

  test('empty list with marker', () => {
    expect(parseFilesystems('__FS_OK__\n')).toEqual([]);
  });

  test('no marker: throws', () => {
    expect(() => parseFilesystems('')).toThrow('Сервер не вернул список дисков');
    expect(() => parseFilesystems(GNU_DF.replace('__FS_OK__', ''))).toThrow(
      'Сервер не вернул список дисков',
    );
  });

  test('CRLF', () => {
    const fs = parseFilesystems(GNU_DF.replace(/\n/g, '\r\n'));
    expect(fs.map((f) => [f.mount, f.inodesPct])).toEqual([
      ['/etc/hosts', 1],
      ['/cmds', undefined],
      ['/srv/bind', 1],
    ]);
  });
});

// ---------- du ----------

// Real duCommand('/srv/data dir') output on debian:12 (GNU du), including a file
// with a TAB in its name.
const DU_GNU = `d\t2684\t/srv/data dir
f\t2048\t/srv/data dir/big file.bin
d\t516\t/srv/data dir/sub dir
d\t104\t/srv/data dir/logs
f\t8\t/srv/data dir/tab\tname.txt
f\t4\t/srv/data dir/small
__DU_OK__
`;

// Real output on alpine:3 (BusyBox du -d 1 + find for files).
const DU_BUSYBOX = `d\t372\t/srv/data dir
f\t300\t/srv/data dir/f1
d\t68\t/srv/data dir/sub
__DU_OK__
`;

describe('parseDu', () => {
  test('GNU du: total from the folder line, entries with types', () => {
    const r = parseDu('/srv/data dir', DU_GNU);
    expect(r.path).toBe('/srv/data dir');
    expect(r.total).toBe(2684 * 1024);
    expect(r.partial).toBe(false);
    expect(r.entries).toEqual([
      { path: '/srv/data dir/big file.bin', name: 'big file.bin', size: 2048 * 1024, dir: false },
      { path: '/srv/data dir/sub dir', name: 'sub dir', size: 516 * 1024, dir: true },
      { path: '/srv/data dir/logs', name: 'logs', size: 104 * 1024, dir: true },
      { path: '/srv/data dir/tab\tname.txt', name: 'tab\tname.txt', size: 8 * 1024, dir: false },
      { path: '/srv/data dir/small', name: 'small', size: 4 * 1024, dir: false },
    ]);
  });

  test('BusyBox du; trailing slash in the asked path', () => {
    const r = parseDu('/srv/data dir/', DU_BUSYBOX);
    expect(r.path).toBe('/srv/data dir');
    expect(r.total).toBe(372 * 1024);
    expect(r.entries.map((e) => [e.name, e.dir])).toEqual([
      ['f1', false],
      ['sub', true],
    ]);
  });

  test('root folder', () => {
    const r = parseDu(
      '/',
      'd\t9000\t/\nd\t5000\t/usr\nd\t3000\t/var\nf\t1\t/swap img\n__DU_OK__\n',
    );
    expect(r.path).toBe('/');
    expect(r.total).toBe(9000 * 1024);
    expect(r.entries.map((e) => e.name)).toEqual(['usr', 'var', 'swap img']);
  });

  test('timeout: partial, total summed from entries when the folder line is missing', () => {
    const r = parseDu('/var', 'd\t5000\t/var/lib\nf\t20\t/var/x.log\n__PARTIAL__\n__DU_OK__\n');
    expect(r.partial).toBe(true);
    expect(r.total).toBe(5020 * 1024);
  });

  test('empty folder', () => {
    expect(parseDu('/empty', '__DU_OK__\n')).toEqual({
      path: '/empty',
      total: 0,
      entries: [],
      partial: false,
    });
  });

  test('missing folder and missing marker throw', () => {
    expect(() => parseDu('/gone', '__NODIR__\n')).toThrow('Такой папки больше нет');
    expect(() => parseDu('/x', '')).toThrow('Не удалось посчитать размер');
    expect(() => parseDu('/x', DU_GNU.replace('__DU_OK__', ''))).toThrow(
      'Не удалось посчитать размер',
    );
  });

  // Was a bug (fixed): lines are split on "\n" only; with CRLF the folder's own line ("/srv/data dir\r") is not recognised as the total and becomes an entry.
  test('CRLF', () => {
    const r = parseDu('/srv/data dir', DU_BUSYBOX.replace(/\n/g, '\r\n'));
    expect(r.total).toBe(372 * 1024);
    expect(r.entries.map((e) => e.path)).toEqual(['/srv/data dir/f1', '/srv/data dir/sub']);
  });
});

// ---------- cleanup ----------

// Real CLEANUP_SCAN output on debian:12 after `apt-mark auto jq libjq1 libonig5`
// and two rotated syslog files.
const CLEAN_APT = `pm apt
pkgcache 8
autoremove 1143 jq libjq1 libonig5
oldlogs 32
cores 0
__CLEAN_OK__
`;

// Real output on rockylinux:9 (no kernels in a container) and alpine:3.
const CLEAN_DNF = 'pm dnf\npkgcache 4\noldlogs 0\ncores 0\n__CLEAN_OK__\n';
const CLEAN_APK = 'pm apk\npkgcache 4\noldlogs 0\ncores 0\n__CLEAN_OK__\n';

// Real output in a docker:cli container talking to Docker Desktop (volume list trimmed to two).
const CLEAN_DOCKER = `pm apk
oldlogs 0
cores 0
docker=1
D Images|1.397GB (69%)
D Containers|20.48kB (0%)
D Local Volumes|1.321GB (100%)
D Build Cache|526.2MB
V 0ea403925c0e121347de9155edc0d5d4ad1d4f95ba2ec13c31e8aba585947775 smt-b-empty
__CLEAN_OK__
`;

describe('parseCleanup', () => {
  test('apt: package cache, autoremove list, old logs', () => {
    const s = parseCleanup(CLEAN_APT);
    expect(s.pm).toBe('apt');
    expect(s.docker).toBe(false);
    expect(s.items.map((i) => [i.id, i.size])).toEqual([
      ['pkgcache', 8 * 1024],
      ['autoremove', 1143 * 1024],
      ['oldlogs', 32 * 1024],
      ['cores', 0],
    ]);
    const auto = s.items.find((i) => i.id === 'autoremove')!;
    expect(auto.names).toEqual(['jq', 'libjq1', 'libonig5']);
    expect(auto.title).toBe('Ненужные пакеты');
    expect(auto.hint).toContain('apt autoremove');
  });

  test('dnf with old kernels (hand-written autoremove line in the dnf branch format)', () => {
    const s = parseCleanup(
      CLEAN_DNF.replace(
        'oldlogs',
        'autoremove 245760 kernel-core-5.14.0-427.13.1.el9_4.x86_64 kernel-modules-5.14.0-427.13.1.el9_4.x86_64\noldlogs',
      ),
    );
    expect(s.pm).toBe('dnf');
    const auto = s.items.find((i) => i.id === 'autoremove')!;
    expect(auto.size).toBe(245760 * 1024);
    expect(auto.title).toBe('Старые ядра и ненужные пакеты');
    expect(auto.hint).toBe('Старые ядра, кроме двух последних и текущего');
  });

  test('apk and real dnf without autoremove', () => {
    expect(parseCleanup(CLEAN_APK).pm).toBe('apk');
    const s = parseCleanup(CLEAN_DNF);
    expect(s.items.map((i) => i.id)).toEqual(['pkgcache', 'oldlogs', 'cores']);
  });

  test('journald (hand-written line): keeps 200 MB', () => {
    const s = parseCleanup('journal 1048576\njournal-ignored\n__CLEAN_OK__\n');
    expect(s.items).toHaveLength(1);
    expect(s.items[0].id).toBe('journal');
    expect(s.items[0].size).toBe((1048576 - 200 * 1024) * 1024);
    // under 200 MB: nothing to free
    expect(parseCleanup('journal 4096\n__CLEAN_OK__').items[0].size).toBe(0);
  });

  test('docker: images and build cache, never volumes', () => {
    const s = parseCleanup(CLEAN_DOCKER);
    expect(s.docker).toBe(true);
    const by = Object.fromEntries(s.items.map((i) => [i.id, i]));
    expect(by['docker-images'].size).toBe(1_397_000_000);
    expect(by['docker-build'].size).toBe(526_200_000);
    expect(by['docker-images'].warn).toBeTruthy();
  });

  test('docker: volumes are not offered', () => {
    const s = parseCleanup(CLEAN_DOCKER);
    expect(s.items.map((i) => i.id)).toEqual(['oldlogs', 'cores', 'docker-images', 'docker-build']);
  });

  test('unknown package manager → null', () => {
    expect(parseCleanup('pm brew\n__CLEAN_OK__').pm).toBeNull();
  });

  test('empty scan with marker', () => {
    expect(parseCleanup('__CLEAN_OK__')).toEqual({ items: [], pm: null, docker: false, held: [] });
  });

  test('no marker: throws', () => {
    expect(() => parseCleanup('')).toThrow('Сервер не ответил на проверку');
    expect(() => parseCleanup(CLEAN_APT.replace('__CLEAN_OK__', ''))).toThrow(
      'Сервер не ответил на проверку',
    );
  });

  test('CRLF', () => {
    const s = parseCleanup(CLEAN_DOCKER.replace(/\n/g, '\r\n'));
    expect(s.pm).toBe('apk');
    expect(s.docker).toBe(true);
    const by = Object.fromEntries(s.items.map((i) => [i.id, i]));
    expect(by['docker-build'].size).toBe(526_200_000);
    expect(by['docker-images'].size).toBe(1_397_000_000);
  });
});

describe('parseDockerSize', () => {
  test('docker system df values (decimal units)', () => {
    expect(parseDockerSize('1.397GB (69%)')).toBe(1_397_000_000);
    expect(parseDockerSize('20.48kB (0%)')).toBe(20_480);
    expect(parseDockerSize('526.2MB')).toBe(526_200_000);
    expect(parseDockerSize('0B')).toBe(0);
    expect(parseDockerSize('  2TB ')).toBe(2e12);
    expect(parseDockerSize('12B')).toBe(12);
  });
  test('garbage', () => {
    expect(parseDockerSize('')).toBe(0);
    expect(parseDockerSize('N/A')).toBe(0);
  });
});

describe('deleted files still open, container logs', () => {
  test('one entry per file, biggest first', () => {
    const s = parseCleanup(
      'H\t20971520\t1:5\t10\tnginx\tnginx.service\t/var/log/a b.log\nH\t20971520\t1:5\t11\tnginx\tnginx.service\t/var/log/a b.log\nH\t90971520\t1:6\t12\tjava\t\t/x\ndocker=1\ndlogs 20480\n__CLEAN_OK__',
    );
    expect(s.held.map((h) => [h.program, h.pid, h.path])).toEqual([
      ['java', 12, '/x'],
      ['nginx', 10, '/var/log/a b.log'],
    ]);
    expect(s.held.map((h) => h.service)).toEqual([undefined, 'nginx.service']);
    expect(s.items.find((i) => i.id === 'docker-logs')).toMatchObject({ size: 20480 * 1024 });
  });
});

describe('cleanup result', () => {
  const items = ['A', 'B'].map((title) => ({ title })) as CleanupItem[];
  test('freed and failed', () => {
    expect(parseCleanupResult('==> A\n==> B\n__FAIL__ 1\nno space\n__FREED__ 2\n', items)).toEqual({
      freed: 2048,
      failed: [{ title: 'B', error: 'no space' }],
    });
    expect(parseCleanupResult('__FREED__ -5', items)).toEqual({ freed: 0, failed: [] });
  });
  test('busy or broken: throws', () => {
    expect(() => parseCleanupResult('__BUSY__', items)).toThrow();
    expect(() => parseCleanupResult('mktemp: no space', items)).toThrow('no space');
  });
});

describe('forecast', () => {
  const H = 3_600_000;
  const G = 1e9;
  const make = (used: (h: number) => number, hours: number, total = 100 * G) =>
    Array.from({ length: hours }, (_, h) => [h * H, used(h), total] as DiskSample);
  test('grows 1 GB a day; what programs can take decides', () => {
    const s = make((h) => 50 * G + (h / 24) * G, 96);
    const f = forecast(s, 96 * H, 10 * G);
    expect(f?.kind).toBe('filling');
    if (f?.kind === 'filling') expect(Math.round(f.days)).toBe(10);
  });
  test('a cleanup does not hide the growth after it', () => {
    const s = make((h) => (h < 48 ? 80 * G : 40 * G + ((h - 48) / 24) * G), 120);
    expect(forecast(s, 120 * H)?.kind).toBe('filling');
  });
  test('the disk was made bigger: old samples go', () => {
    const s = [...make(() => 10 * G, 48, 20 * G), [49 * H, 10 * G, 100 * G] as DiskSample];
    expect(forecast(s, 50 * H)?.kind).toBe('collecting');
  });
});

describe('cleanup never touches data', () => {
  const all: CleanupItem['id'][] = [
    'journal',
    'pkgcache',
    'oldlogs',
    'cores',
    'autoremove',
    'docker-images',
    'docker-build',
    'docker-logs',
  ];
  const item = (id: CleanupItem['id'], names?: string[]) =>
    ({ id, title: id, hint: '', size: 1, names }) as CleanupItem;

  test('no command removes volumes, containers or purges packages', () => {
    for (const pm of ['apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'pkg', null] as const) {
      const s = cleanupScript(
        all.map((id) => item(id, ['jq'])),
        pm,
      );
      expect(s).not.toMatch(/volume|system prune|container prune|docker rm|--purge|\bpurge\b/);
      expect(s).not.toMatch(/\/var\/lib\/(mysql|postgres|mongo|redis)/);
    }
  });
  test('a database or Docker among the unneeded packages: the list is not offered', () => {
    for (const p of [
      'postgresql-14',
      'mysql-server-8.0',
      'mariadb-server',
      'redis-server',
      'docker.io',
    ])
      expect(parseCleanup(`pm apt\nautoremove 900000 libfoo ${p}\n__CLEAN_OK__`).items).toEqual([]);
    for (const p of ['libmysqlclient21', 'postgresql-client-14', 'linux-image-6.8.0-1'])
      expect(isDataPackage(p)).toBe(false);
  });
  test('data folders, what is inside and above them', () => {
    for (const p of [
      '/var/lib/docker',
      '/var/lib/docker/volumes/x',
      '/var/lib/mysql/app',
      '/var/lib',
      '/var/',
    ])
      expect(holdsData(p)).toBe(true);
    for (const p of ['/var/log/big.log', '/home/bob/old', '/var/lib/mysql-old', '/var/lib/apt'])
      expect(holdsData(p)).toBe(false);
  });
});
