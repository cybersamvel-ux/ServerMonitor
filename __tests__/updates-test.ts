/// <reference types="jest" />
/// <reference types="node" />
/**
 * Parsers of src/lib/updates.ts: parseUpdates (LIST_COMMAND / listCommand),
 * parseStatus (STATUS_COMMAND), parseRebootPreflight (REBOOT_PREFLIGHT), upgradable.
 *
 * Fixtures:
 * - fixtures/updates/apt.txt — REAL: LIST_COMMAND in debian:12 after `apt-get update`
 *   (plus a fake backup dir and /var/run/reboot-required.pkgs to exercise those lines).
 * - fixtures/updates/dnf.txt — REAL: listCommand({pm:'dnf'}) in rockylinux:9 after `dnf makecache`.
 * - APK_* — REAL: LIST_COMMAND in alpine:3 (repositories switched to edge to get upgrades).
 * - ZYPPER / PACMAN / PKG bodies — the module's REAL shell+awk pipelines run in debian:12
 *   over fake `zypper` / `pacman` / `pkg` / `freebsd-version` binaries printing the tools'
 *   documented output; the os=/osid= header lines are hand-written for the right distro.
 * - STATUS_* and REBOOT_PREFLIGHT empty result — REAL: STATUS_COMMAND / REBOOT_PREFLIGHT run
 *   in debian:12 over a hand-made /var/lib/servermonitor job dir (log text written by hand).
 * - WIN_* — hand-written from WIN_LIST / WIN_STATUS (no Windows in Docker), CRLF endings.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  jobScript,
  LIST_COMMAND,
  parseRollbackPlan,
  restartableNow,
  securityUpdates,
  parseRebootPreflight,
  parseStatus,
  parseUpdates,
  STATUS_COMMAND,
  upgradable,
} from '@/lib/updates';

// babel-jest hoists these above the imports. updates.ts pulls in the SSH / monitor / UI layers; the parsers need none of them.
jest.mock('@/lib/monitor', () => ({ refreshServer: jest.fn() }));
jest.mock('@/lib/agent', () => ({ agentChanged: jest.fn(), runShell: jest.fn() }));
jest.mock('@/lib/ssh/connection-manager', () => ({ closeServer: jest.fn(), connectTo: jest.fn() }));
jest.mock('@/lib/maintenance', () => ({ muteForReboot: jest.fn() }));
jest.mock('@/lib/action-log', () => ({ logged: jest.fn() }));
jest.mock('@/lib/servers', () => ({ getServer: jest.fn() }));
jest.mock('@/lib/secrets', () => ({ loadSecret: jest.fn() }));
jest.mock('@/lib/reboot-state', () => ({ setRebooting: jest.fn() }));

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'updates', name), 'utf8');
const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
const byName = (info: ReturnType<typeof parseUpdates>, name: string) =>
  info.packages.find((p) => p.name === name);

describe('commands', () => {
  test('list and status commands end with the markers the parsers look for', () => {
    expect(LIST_COMMAND).toContain('echo __UPDATES_OK__');
    expect(STATUS_COMMAND).toContain('echo __LOG__');
    expect(STATUS_COMMAND).toContain('echo __NOJOB__');
  });
});

describe('parseUpdates — apt (real debian:12)', () => {
  const info = parseUpdates(fixture('apt.txt'));

  test('header fields', () => {
    expect(info.pm).toBe('apt');
    expect(info.os).toBe('Debian GNU/Linux 12 (bookworm)');
    expect(info.osId).toBe('debian');
    expect(info.osVersion).toBe('12');
    expect(info.kernel).toBe('6.18.58.1-microsoft-standard-WSL2');
    // Docker's debian image deletes pkgcache.bin, there is no update-success-stamp.
    expect(info.listsAt).toBeNull();
    expect(info.neverChecked).toBe(false);
    expect(info.fsSnap).toBeNull();
    expect(info.freebsd).toBeUndefined();
  });

  test('reboot flag and sorted unique reboot packages', () => {
    expect(info.reboot).toBe(true);
    expect(info.rebootPkgs).toEqual(['libc6', 'linux-image-6.1.0-28-amd64']);
  });

  test('backup line', () => {
    expect(info.backup).toEqual({ at: 1797584656000, kind: 'upgrade-all', rolledBack: true });
  });

  test('packages with suite, epoch versions, arch and old version', () => {
    expect(info.packages).toHaveLength(18);
    expect(byName(info, 'bsdutils')).toEqual({
      name: 'bsdutils',
      source: 'oldstable-security',
      version: '1:2.38.1-5+deb12u4',
      arch: 'amd64',
      from: '1:2.38.1-5+deb12u3',
      security: true,
    });
    expect(byName(info, 'libpam-runtime')?.arch).toBe('all');
    expect(byName(info, 'login')?.from).toBe('1:4.13+dfsg1-1+deb12u2');
    expect(info.packages.every((p) => p.security)).toBe(true);
    // Sorted by name inside the same security group.
    expect(info.packages[0].name).toBe('bsdutils');
    expect(info.packages[17].name).toBe('zlib1g');
  });

  test('CRLF gives the same result', () => {
    expect(parseUpdates(crlf(fixture('apt.txt')))).toEqual(info);
  });

  test('regular suites are not security; several suites are kept', () => {
    const r = parseUpdates(
      [
        'pm=apt',
        'P curl/jammy-updates 7.81.0-1ubuntu1.16 amd64 [upgradable from: 7.81.0-1ubuntu1.15]',
        'P openssl/jammy-updates,jammy-security 3.0.2-0ubuntu1.18 amd64 [upgradable from: 3.0.2-0ubuntu1.15]',
        'P snapd/jammy-updates 2.63+22.04 amd64',
        '__UPDATES_OK__',
      ].join('\n'),
    );
    expect(r.packages.map((p) => [p.name, p.security])).toEqual([
      ['openssl', true],
      ['curl', false],
      ['snapd', false],
    ]);
    expect(byName(r, 'openssl')?.source).toBe('jammy-updates,jammy-security');
    expect(byName(r, 'snapd')?.from).toBeUndefined();
  });

  test('fresh image without package lists: never=1, nothing listed', () => {
    const r = parseUpdates(
      'os=Debian GNU/Linux 12 (bookworm)\nosid=debian 12\nkernel=6.1.0-28-amd64\npm=apt\nnever=1\n__UPDATES_OK__\n',
    );
    expect(r.neverChecked).toBe(true);
    expect(r.packages).toEqual([]);
    expect(r.reboot).toBe(false);
    expect(r.backup).toBeNull();
  });
});

describe('parseUpdates — dnf (real rockylinux:9)', () => {
  const info = parseUpdates(fixture('dnf.txt'));

  test('header', () => {
    expect(info.pm).toBe('dnf');
    expect(info.os).toBe('Rocky Linux 9.9 (Blue Onyx)');
    expect(info.osId).toBe('rocky');
    expect(info.osVersion).toBe('9.9');
    expect(info.listsAt).toBe(1797584705000);
    expect(info.reboot).toBe(false);
  });

  test('packages get installed versions and advisory severity', () => {
    expect(info.packages).toHaveLength(27);
    expect(byName(info, 'openssl')).toEqual({
      name: 'openssl',
      arch: 'x86_64',
      version: '1:3.5.10-1.el9_9',
      source: 'baseos',
      from: '3.5.9-1.el9_9',
      security: true,
      severity: 'Important',
    });
    expect(byName(info, 'gnupg2')?.severity).toBe('Low');
    expect(byName(info, 'glib2')?.severity).toBe('Moderate');
    // Two advisories for expat: the first one listed wins.
    expect(byName(info, 'expat')?.severity).toBe('Important');
    // noarch package, no advisory.
    expect(byName(info, 'rocky-release')).toMatchObject({
      arch: 'noarch',
      from: '9.9-1.0.el9',
      security: false,
    });
    expect(byName(info, 'rocky-release')?.severity).toBeUndefined();
    expect(byName(info, 'openssl-fips-provider')?.security).toBe(false);
    expect(byName(info, 'libxml2')?.security).toBe(false);
    expect(byName(info, 'systemd-libs')?.security).toBe(false);
  });

  test('security packages come first', () => {
    const sec = info.packages.filter((p) => p.security).length;
    expect(sec).toBe(21);
    expect(info.packages.slice(0, sec).every((p) => p.security)).toBe(true);
    expect(info.packages[sec].name).toBe('libxml2');
  });

  test('CRLF gives the same result', () => {
    expect(parseUpdates(crlf(fixture('dnf.txt')))).toEqual(info);
  });

  test('dotted package name (python3.11) keeps name/arch apart', () => {
    const r = parseUpdates(
      [
        'pm=dnf',
        'P python3.11.x86_64        3.11.9-1.el9_5     appstream',
        'I python3.11.x86_64 3.11.7-1.el9',
        'S Important/Sec. python3.11-3.11.9-1.el9_5.x86_64',
        '__UPDATES_OK__',
      ].join('\n'),
    );
    expect(r.packages).toEqual([
      {
        name: 'python3.11',
        arch: 'x86_64',
        version: '3.11.9-1.el9_5',
        source: 'appstream',
        from: '3.11.7-1.el9',
        security: true,
        severity: 'Important',
      },
    ]);
  });

  test('an advisory for another arch does not mark the package', () => {
    const r = parseUpdates(
      [
        'pm=yum',
        'P kernel.x86_64    3.10.0-1160.119.1.el7    updates',
        'S Important/Sec. kernel-3.10.0-1160.119.1.el7.aarch64',
        '__UPDATES_OK__',
      ].join('\n'),
    );
    expect(r.pm).toBe('yum');
    expect(r.packages[0].security).toBe(false);
  });

  // Was a bug (fixed): advisory lookup is `nevra.startsWith(name + '-')`, so a package inherits the advisory
  // of any longer-named sibling (nss ← nss-util-…, python3 ← python3-libs-…).
  test('an advisory for a longer-named package does not mark a shorter one', () => {
    const r = parseUpdates(
      [
        'pm=dnf',
        'P nss.x86_64         3.101.0-7.el9_5    appstream',
        'P nss-util.x86_64    3.101.0-7.el9_5    appstream',
        'S Important/Sec. nss-util-3.101.0-7.el9_5.x86_64',
        '__UPDATES_OK__',
      ].join('\n'),
    );
    expect(byName(r, 'nss-util')?.security).toBe(true);
    expect(byName(r, 'nss')?.security).toBe(false);
  });
});

describe('parseUpdates — apk (real alpine:3)', () => {
  const APK = [
    'os=Alpine Linux v3.25',
    'osid=alpine 3.25.1',
    'kernel=6.18.58.1-microsoft-standard-WSL2',
    'pm=apk',
    'lists_at=1797584724',
    'N\tbusybox\t1.38.0-r9\t1.38.0-r13\t',
    'N\tbusybox-binsh\t1.38.0-r9\t1.38.0-r13\t',
    'N\tssl_client\t1.38.0-r9\t1.38.0-r13\t',
    '__UPDATES_OK__',
    '',
  ].join('\n');

  test('N lines', () => {
    const r = parseUpdates(APK);
    expect(r.pm).toBe('apk');
    expect(r.osVersion).toBe('3.25.1');
    expect(r.listsAt).toBe(1797584724000);
    expect(r.packages).toEqual([
      { name: 'busybox', from: '1.38.0-r9', version: '1.38.0-r13', source: '', security: false },
      {
        name: 'busybox-binsh',
        from: '1.38.0-r9',
        version: '1.38.0-r13',
        source: '',
        security: false,
      },
      { name: 'ssl_client', from: '1.38.0-r9', version: '1.38.0-r13', source: '', security: false },
    ]);
    expect(upgradable(r)).toHaveLength(3);
  });

  test('CRLF gives the same result', () => {
    expect(parseUpdates(crlf(APK))).toEqual(parseUpdates(APK));
  });
});

describe('parseUpdates — zypper (real awk over documented zypper tables)', () => {
  const ZYPPER = [
    'os=openSUSE Leap 15.6',
    'osid=opensuse-leap 15.6',
    'kernel=6.4.0-150600.23.25-default',
    'fs_snap=snapper',
    'pm=zypper',
    'lists_at=1797584792',
    'N\tlibopenssl3\t3.1.4-150600.5.7.1\t3.1.4-150600.5.10.1\tMain Update Repository',
    'N\topenssh\t9.6p1-150600.6.6.1\t9.6p1-150600.6.9.1\tMain Update Repository',
    'N\ttar\t1.34-150000.3.31.1\t1.34-150000.3.34.1\tUpdate repository with updates from SUSE Linux Enterprise 15',
    'Z\topenSUSE-SLE-15.6-2024-3851\timportant\tSecurity update for openssh',
    'Z\topenSUSE-SLE-15.6-2024-3900\tmoderate\tSecurity update for tar',
    'Z\topenSUSE-SLE-15.6-2024-4000\t-\tSecurity update for curl',
    '__UPDATES_OK__',
  ].join('\n');
  const info = parseUpdates(ZYPPER);

  test('packages with repo names containing spaces, and patches', () => {
    expect(info.pm).toBe('zypper');
    expect(info.osId).toBe('opensuse-leap');
    expect(info.fsSnap).toBe('snapper');
    expect(info.packages).toHaveLength(6);
    expect(byName(info, 'tar')).toEqual({
      name: 'tar',
      from: '1.34-150000.3.31.1',
      version: '1.34-150000.3.34.1',
      source: 'Update repository with updates from SUSE Linux Enterprise 15',
      security: false,
    });
    expect(byName(info, 'openSUSE-SLE-15.6-2024-3851')).toEqual({
      name: 'openSUSE-SLE-15.6-2024-3851',
      version: 'Security update for openssh',
      source: 'patch',
      security: true,
      severity: 'important',
      patch: true,
    });
    // "-" severity means none.
    expect(byName(info, 'openSUSE-SLE-15.6-2024-4000')?.severity).toBeUndefined();
  });

  test('upgradable() skips patches', () => {
    expect(upgradable(info).map((p) => p.name)).toEqual(['libopenssl3', 'openssh', 'tar']);
    expect(upgradable(null)).toEqual([]);
  });

  test('CRLF gives the same result', () => {
    expect(parseUpdates(crlf(ZYPPER))).toEqual(info);
  });
});

describe('parseUpdates — pacman (real awk over documented pacman -Qu)', () => {
  test('N lines, arch has no VERSION_ID', () => {
    const r = parseUpdates(
      [
        'os=Arch Linux',
        'osid=arch ',
        'kernel=6.9.7-arch1-1',
        'pm=pacman',
        'lists_at=1797584792',
        'N\tlinux\t6.9.7.arch1-1\t6.9.8.arch1-1\t',
        'N\topenssl\t3.3.0-1\t3.3.1-1\t',
        'N\tvim\t9.1.0-1\t9.1.0500-1\t',
        '__UPDATES_OK__',
      ].join('\r\n'),
    );
    expect(r.pm).toBe('pacman');
    expect(r.osId).toBe('arch');
    expect(r.osVersion).toBe('');
    expect(r.packages.map((p) => `${p.name} ${p.from}→${p.version}`)).toEqual([
      'linux 6.9.7.arch1-1→6.9.8.arch1-1',
      'openssl 3.3.0-1→3.3.1-1',
      'vim 9.1.0-1→9.1.0500-1',
    ]);
  });
});

describe('parseUpdates — FreeBSD pkg (real awk over documented pkg version / audit)', () => {
  const PKG = [
    'os=FreeBSD 14.1-RELEASE-p5',
    'osid= ',
    'fs_snap=bectl',
    'kernel=14.1-RELEASE-p5',
    'reboot=1',
    'pm=pkg',
    'lists_at=1797584792',
    'N\tcurl\t8.7.1\t8.8.0\t',
    'N\tnginx\t1.24.0_1,3\t1.26.0,3\t',
    'N\tpy311-certifi\t2024.2.2\t2024.6.2\t',
    'A curl-8.7.1',
    'fbsd=14.1-RELEASE-p5 14.1-RELEASE-p6',
    'backup=1797584000 upgrade-all',
    'backup_fs=bectl sm-20261218-120000',
    '__UPDATES_OK__',
  ].join('\n');
  const info = parseUpdates(PKG);

  test('audit marks vulnerable packages, freebsd versions, backup with fs snapshot', () => {
    expect(info.pm).toBe('pkg');
    expect(info.osId).toBe('');
    expect(info.fsSnap).toBe('bectl');
    expect(info.reboot).toBe(true);
    expect(info.packages.map((p) => [p.name, p.security])).toEqual([
      ['curl', true],
      ['nginx', false],
      ['py311-certifi', false],
    ]);
    expect(byName(info, 'nginx')).toMatchObject({ from: '1.24.0_1,3', version: '1.26.0,3' });
    expect(info.freebsd).toEqual({
      kernel: '14.1-RELEASE-p5',
      user: '14.1-RELEASE-p6',
      canUpdate: true,
    });
    expect(info.backup).toEqual({
      at: 1797584000000,
      kind: 'upgrade-all',
      rolledBack: false,
      fs: { kind: 'bectl', ref: 'sm-20261218-120000' },
    });
  });

  test('CURRENT branch cannot use freebsd-update; empty fbsd= is ignored', () => {
    expect(parseUpdates('pm=pkg\nfbsd=15.0-CURRENT 15.0-CURRENT\n__UPDATES_OK__').freebsd).toEqual({
      kernel: '15.0-CURRENT',
      user: '15.0-CURRENT',
      canUpdate: false,
    });
    expect(parseUpdates('pm=pkg\nfbsd= \n__UPDATES_OK__').freebsd).toBeUndefined();
  });

  test('CRLF gives the same result', () => {
    expect(parseUpdates(crlf(PKG))).toEqual(info);
  });
});

describe('parseUpdates — Windows Update (hand-written from WIN_LIST)', () => {
  // WIN_LIST prints the header, then wu-list.txt lines "W<TAB>sec<TAB>severity<TAB>KB<TAB>title".
  const WIN = crlf(
    [
      'os=Windows Server 2022 Datacenter',
      'osid=windows 10.0.20348',
      'kernel=10.0.20348.2655',
      'pm=winupdate',
      'reboot=1',
      'lists_at=1797584000',
      'W\t1\tCritical\tKB5041160\t2024-08 Cumulative Update for Microsoft server operating system version 21H2 for x64-based Systems (KB5041160)',
      'W\t0\t\tKB2267602\tSecurity Intelligence Update for Microsoft Defender Antivirus - KB2267602 (Version 1.417.155.0) - Current Channel (Broad)',
      'W\t0\t\t\tWindows Malicious Software Removal Tool x64 - v5.127',
      '__UPDATES_OK__',
      '',
    ].join('\n'),
  );

  test('W lines', () => {
    const r = parseUpdates(WIN);
    expect(r.pm).toBe('winupdate');
    expect(r.os).toBe('Windows Server 2022 Datacenter');
    expect(r.osId).toBe('windows');
    expect(r.osVersion).toBe('10.0.20348');
    expect(r.kernel).toBe('10.0.20348.2655');
    expect(r.reboot).toBe(true);
    expect(r.listsAt).toBe(1797584000000);
    expect(r.packages).toHaveLength(3);
    expect(r.packages[0]).toEqual({
      name: '2024-08 Cumulative Update for Microsoft server operating system version 21H2 for x64-based Systems (KB5041160)',
      version: 'KB5041160',
      source: 'Windows Update',
      security: true,
      severity: 'Critical',
    });
    const mrt = r.packages.find((p) => p.name.startsWith('Windows Malicious'));
    expect(mrt).toMatchObject({ version: '', security: false });
    expect(mrt?.severity).toBeUndefined();
  });

  test('never searched yet', () => {
    const r = parseUpdates(
      crlf(
        'os=Windows Server 2019 Standard\nosid=windows 10.0.17763\npm=winupdate\nnever=1\n__UPDATES_OK__\n',
      ),
    );
    expect(r.neverChecked).toBe(true);
    expect(r.packages).toEqual([]);
  });
});

describe('parseUpdates — edge cases', () => {
  test('throws without the success marker (and on empty output)', () => {
    expect(() => parseUpdates('')).toThrow(/update list|список обновлений/);
    expect(() => parseUpdates('os=Debian\npm=apt\nP foo/stable 1 amd64\n')).toThrow(
      /update list|список обновлений/,
    );
  });

  test('only the marker: empty info', () => {
    expect(parseUpdates('__UPDATES_OK__')).toEqual({
      auto: null,
      stale: [],
      pm: null,
      os: '',
      kernel: '',
      packages: [],
      listsAt: null,
      neverChecked: false,
      reboot: false,
      rebootPkgs: [],
      backup: null,
      osId: '',
      osVersion: '',
      fsSnap: null,
      freebsd: undefined,
    });
  });

  test('unknown package manager → pm null', () => {
    expect(parseUpdates('pm=emerge\n__UPDATES_OK__').pm).toBeNull();
  });

  test('backup without a readable time is dropped; lvm snapshot ref is kept', () => {
    expect(parseUpdates('backup= upgrade-all\n__UPDATES_OK__').backup).toBeNull();
    const r = parseUpdates(
      'backup=1797584000 upgrade-security\nbackup_fs=lvm vg0/sm-pre-update\n__UPDATES_OK__',
    );
    expect(r.backup).toEqual({
      at: 1797584000000,
      kind: 'upgrade-security',
      rolledBack: false,
      fs: { kind: 'lvm', ref: 'vg0/sm-pre-update' },
    });
  });

  test('unicode OS name and a very long package line', () => {
    const long = 'x'.repeat(5000);
    const r = parseUpdates(
      `os=Astra Linux «Орёл» 2.12\npm=apt\nP ${long}/stable 1.0 amd64 [upgradable from: 0.9]\n__UPDATES_OK__`,
    );
    expect(r.os).toBe('Astra Linux «Орёл» 2.12');
    expect(r.packages[0].name).toHaveLength(5000);
    expect(r.packages[0].from).toBe('0.9');
  });
});

describe('parseStatus (real STATUS_COMMAND output from debian:12)', () => {
  const DONE = [
    'kind=upgrade-all',
    'start=1797580000',
    'exit=0',
    'reboot=1',
    '__LOG__',
    '== Pre-update check',
    'disk space and sshd config are fine',
    '== Backup',
    'saved: /var/backups/servermonitor/20261218-120000 (/etc and package versions)',
    '== Update',
    'Reading package lists...',
    'Setting up libc6:amd64 (2.36-9+deb12u15) ...',
    '== Post-update access check',
    '__POSTCHECK_OK__',
    '',
  ].join('\n');

  test('finished job', () => {
    expect(parseStatus(DONE)).toEqual({
      kind: 'upgrade-all',
      startedAt: 1797580000000,
      running: false,
      exit: 0,
      log: [
        '== Pre-update check',
        'disk space and sshd config are fine',
        '== Backup',
        'saved: /var/backups/servermonitor/20261218-120000 (/etc and package versions)',
        '== Update',
        'Reading package lists...',
        'Setting up libc6:amd64 (2.36-9+deb12u15) ...',
        '== Post-update access check',
        '',
      ].join('\n'),
      reboot: true,
      preflight: undefined,
      sshRestored: false,
      partial: undefined,
    });
  });

  test('CRLF gives the same result', () => {
    expect(parseStatus(crlf(DONE))).toEqual(parseStatus(DONE));
  });

  test('no job, empty output, missing __LOG__, unknown kind → null', () => {
    expect(parseStatus('__NOJOB__\n')).toBeNull();
    expect(parseStatus('')).toBeNull();
    expect(parseStatus('kind=upgrade-all\nstart=1797580000\nrunning=1\n')).toBeNull();
    expect(parseStatus('kind=dist-upgrade\nexit=0\n__LOG__\n')).toBeNull();
  });

  test('running job', () => {
    const st = parseStatus(
      'kind=refresh\nstart=1797580000\nrunning=1\n__LOG__\nHit:1 http://deb.debian.org/debian bookworm InRelease\n',
    );
    expect(st).toMatchObject({ kind: 'refresh', running: true, exit: null, reboot: false });
    expect(st?.log).toBe('Hit:1 http://deb.debian.org/debian bookworm InRelease\n');
  });

  test('lost job → exit -1', () => {
    expect(parseStatus('kind=refresh\nstart=1797580000\nexit=lost\n__LOG__\n')).toMatchObject({
      kind: 'refresh',
      running: false,
      exit: -1,
      log: '',
    });
  });

  test('preflight refusal', () => {
    const st = parseStatus(
      [
        'kind=upgrade-security',
        'start=1797580000',
        'exit=10',
        '__PREFLIGHT__ Less than 1 GB of free disk space',
        '__LOG__',
        '== Pre-update check',
        '__PREFLIGHT__ Less than 1 GB of free disk space',
        '',
      ].join('\n'),
    );
    expect(st).toMatchObject({
      kind: 'upgrade-security',
      exit: 10,
      preflight: 'Less than 1 GB of free disk space',
      log: '== Pre-update check\n',
    });
  });

  test('rollback: partial packages, SSH restored, unicode log, markers removed from log', () => {
    const st = parseStatus(
      [
        'kind=rollback',
        'start=1797580000',
        'exit=0',
        '__ROLLBACK_PARTIAL__ zlib1g:amd64=1:1.2.13.dfsg-1 libssl3:amd64=3.0.15-1~deb12u1',
        '__SSH_RESTORED__',
        '__LOG__',
        'Rolling back to the state before 20261218-120000',
        'not all old versions are in the repository — trying one by one',
        '__ROLLBACK_PARTIAL__ zlib1g:amd64=1:1.2.13.dfsg-1 libssl3:amd64=3.0.15-1~deb12u1',
        '== Post-update access check',
        'sshd config is broken — restoring /etc/ssh from the backup',
        '__SSH_RESTORED__',
        '__POSTCHECK_OK__',
        '',
      ].join('\n'),
    );
    expect(st?.partial).toEqual(['zlib1g:amd64=1:1.2.13.dfsg-1', 'libssl3:amd64=3.0.15-1~deb12u1']);
    expect(st?.sshRestored).toBe(true);
    expect(st?.log).toBe(
      [
        'Rolling back to the state before 20261218-120000',
        'not all old versions are in the repository — trying one by one',
        '== Post-update access check',
        'sshd config is broken — restoring /etc/ssh from the backup',
        '',
      ].join('\n'),
    );
  });

  test('Windows (hand-written from WIN_STATUS): CRLF and lone CR', () => {
    const st = parseStatus(
      crlf('kind=upgrade-all\nstart=1797580000\nexit=2\nreboot=1\n__LOG__\n') +
        '== Searching Windows Update\r\nfound: 2\r\n== Installing\rDone\r\n',
    );
    expect(st).toMatchObject({ kind: 'upgrade-all', exit: 2, reboot: true });
    expect(st?.log).toBe('== Searching Windows Update\nfound: 2\n== Installing\nDone\n');
  });

  // Was a bug (fixed): the log is `stdout.slice(i + 7)`, which starts with the newline after __LOG__, so
  // `.replace(/^\uFEFF/, '')` runs before that newline is dropped and never strips a BOM.
  // (Latent: Get-Content -Encoding UTF8 in WIN_STATUS normally eats the BOM already.)
  test('Windows: a BOM at the start of the log is stripped', () => {
    const st = parseStatus(
      crlf('kind=upgrade-all\nstart=1797580000\nexit=2\nreboot=1\n__LOG__\n') +
        '\uFEFF== Searching Windows Update\r\nfound: 2\r\n== Installing\rDone\r\n',
    );
    expect(st).toMatchObject({ kind: 'upgrade-all', exit: 2, reboot: true });
    expect(st?.log).toBe('== Searching Windows Update\nfound: 2\n== Installing\nDone\n');
  });
});

describe('parseRebootPreflight', () => {
  test('real debian:12 output with no problems', () => {
    expect(parseRebootPreflight('__RB__\n')).toEqual([]);
  });

  test('problems split by |, CRLF, noise lines before', () => {
    expect(
      parseRebootPreflight(
        'Warning: something\r\n__RB__|The sshd config has an error (sshd -t) — SSH may not start after a reboot|The package manager (dpkg) is running\r\n',
      ),
    ).toEqual([
      'The sshd config has an error (sshd -t) — SSH may not start after a reboot',
      'The package manager (dpkg) is running',
    ]);
    // Windows joins with -join '|' and no leading separator.
    expect(
      parseRebootPreflight('__RB__Updates are being installed — a reboot will interrupt it'),
    ).toEqual(['Updates are being installed — a reboot will interrupt it']);
  });

  test('throws without the marker', () => {
    expect(() => parseRebootPreflight('')).toThrow(/before rebooting|перед перезагрузкой/);
    expect(() => parseRebootPreflight('sh: 1: sshd: not found\n')).toThrow();
  });
});

describe('what the manager itself puts off', () => {
  // The shape apt 2.8 gives: `apt list`, `apt-mark showhold`, `apt-get -s upgrade`.
  const LIST = [
    'pm=apt',
    'P curl/noble-updates,noble-security 8.5.0-2ubuntu10.17 amd64 [upgradable from: 8.5.0-2ubuntu10.16]',
    'P nginx/noble-security 1.24.0-2ubuntu7.6 amd64 [upgradable from: 1.24.0-2ubuntu7.5]',
    'P mutter/noble-updates 46.2-1ubuntu0.24.04.13 amd64 [upgradable from: 46.2-1ubuntu0.24.04.12]',
    'P libc6/noble-updates 2.39-0ubuntu8.14 i386 [upgradable from: 2.39-0ubuntu8.13]',
    'P docker-ce/noble 5:29.1.0-1 amd64 [upgradable from: 5:28.0.0-1]',
    'H nginx',
  ];
  const ANSWER = ['sim=1', 'U curl', 'U libc6:i386', 'L mutter'];

  test('held, phased and kept packages count neither for «all» nor for «security»', () => {
    const r = parseUpdates([...LIST, ...ANSWER, '__UPDATES_OK__'].join('\n'));
    expect(Object.fromEntries(r.packages.map((p) => [p.name, p.wait]))).toEqual({
      curl: undefined,
      libc6: undefined,
      nginx: 'held',
      mutter: 'phased',
      'docker-ce': 'kept',
    });
    expect(upgradable(r).map((p) => p.name)).toEqual(['curl', 'libc6']);
    expect(securityUpdates(r).map((p) => p.name)).toEqual(['curl']);
  });

  test('without an answer from apt nothing is marked', () => {
    const r = parseUpdates([...LIST, '__UPDATES_OK__'].join('\n'));
    expect(upgradable(r)).toHaveLength(5);
  });

  test('automatic updates and services on old libraries', () => {
    const r = parseUpdates(
      'auto=1 1797650924\nV ssh.service\nV cron.service\nV ssh.service\n__UPDATES_OK__',
    );
    expect(r.auto).toEqual({ on: true, lastAt: 1797650924000 });
    expect(r.stale).toEqual(['cron.service', 'ssh.service']);
    expect(parseUpdates('auto=0 \n__UPDATES_OK__').auto).toEqual({ on: false, lastAt: null });
  });

  test('services that only a reboot renews', () => {
    expect(['ssh.service', 'nginx.service', 'cron', 'rsyslog.service'].every(restartableNow)).toBe(
      true,
    );
    expect(
      ['dbus.service', 'systemd-logind.service', 'getty@tty1.service', 'docker.service'].some(
        restartableNow,
      ),
    ).toBe(false);
  });
});

describe('jobs', () => {
  test('the end time and the repositories that failed', () => {
    const st = parseStatus(
      'kind=refresh\nstart=1797580000\nexit=0\nend=1797583700\nrepo_err=https://ppa.example.com noble InRelease\n__LOG__\nErr:5 x\n',
    );
    expect(st?.endedAt).toBe(1797583700000);
    expect(st?.repoErrors).toEqual(['https://ppa.example.com noble InRelease']);
  });

  test('a chosen package never removes others', () => {
    expect(jobScript('apt', 'upgrade-packages', true, ['curl'])).toContain(
      '$APT install --only-upgrade --no-remove curl',
    );
  });

  test('rollback plan', () => {
    expect(parseRollbackPlan('B curl:amd64=8.5.0-2\nM perl:amd64=1:5.38.2-3\n__PLAN__\n')).toEqual({
      back: ['curl'],
      gone: ['perl'],
    });
    expect(parseRollbackPlan('__PLAN__')).toEqual({ back: [], gone: [] });
    expect(() => parseRollbackPlan('')).toThrow();
  });
});
