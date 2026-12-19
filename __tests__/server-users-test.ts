import { tr } from '@/lib/i18n';
import { lastLoginDate, nameProblem, parseUsers } from '@/lib/server-users';

// REAL: USERS_COMMAND run as root in a debian:12 container (shadow-utils, sudo, lastlog).
// alice: sudo group + 2 authorized keys + one SSH login; bob: rule in /etc/sudoers.d;
// svc1: nologin shell; carol: `usermod -e 1` (expired). \t are the real tab separators.
const DEBIAN = `me=root
esc=sudo
sgroup=sudo
lastlog=1
U\troot\t0\t/bin/bash\t/root\tL\t0\troot\tnever\t\troot\t/etc/sudoers,
U\talice\t1000\t/bin/bash\t/home/alice\tP\t2\talice,sudo\tnever\tpts/1 ::1 Fri Dec 18 09:06:55 +0000 2026\tAlice Admin\t
U\tbob\t1001\t/bin/bash\t/home/bob\tP\t0\tbob\tnever\t\t\t/etc/sudoers.d/90-bob,
U\tsvc1\t1002\t/usr/sbin/nologin\t/home/svc1\tL\t0\tsvc1\tnever\t\t\t
U\tcarol\t1003\t/bin/bash\t/home/carol\tL\t0\tcarol\t86400\t\t\t
__USERS_OK__
`;

// REAL: same command in alpine:3 (BusyBox adduser, doas, no usermod -> NOUSERMOD;
// eve was `passwd -l`, so the shadow "!" turns into expiry 1).
const ALPINE = `me=root
esc=doas
sgroup=wheel
lastlog=1
U\troot\t0\t/bin/sh\t/root\tL\t0\troot,bin,daemon,sys,adm,disk,wheel,floppy,dialout,tape,video\tnever\t\troot\t
U\tdave\t1000\t/bin/ash\t/home/dave\tP\t0\tdave,wheel\tnever\t\tDave Ops\t
U\teve\t1001\t/bin/ash\t/home/eve\tL\t0\teve\t1\t\t\t
__USERS_OK__
`;

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

describe('parseUsers', () => {
  test('debian: header, sudo via group and via sudoers.d, expiry, nologin', () => {
    const r = parseUsers(DEBIAN, NOW);
    expect(r.me).toBe('root');
    expect(r.sudoGroup).toBe('sudo');
    expect(r.escalation).toBe('sudo');
    expect(r.users.map((u) => u.name)).toEqual(['root', 'alice', 'bob', 'svc1', 'carol']);

    const [root, alice, bob, svc1, carol] = r.users;
    expect(root).toMatchObject({
      uid: 0,
      isMe: true,
      sudo: true,
      passwordState: 'L',
      sudoFiles: ['/etc/sudoers'],
      fullName: 'root',
      canLogin: true,
    });
    expect(alice).toMatchObject({
      uid: 1000,
      shell: '/bin/bash',
      home: '/home/alice',
      passwordState: 'P',
      keys: 2,
      groups: ['alice', 'sudo'],
      sudo: true,
      sudoFiles: [],
      expired: false,
      canLogin: true,
      lastLogin: 'pts/1 ::1 Fri Dec 18 09:06:55 +0000 2026',
      fullName: 'Alice Admin',
      isMe: false,
      lastLoginKnown: true,
    });
    expect(bob).toMatchObject({ sudo: true, sudoFiles: ['/etc/sudoers.d/90-bob'], groups: ['bob'] });
    expect(svc1).toMatchObject({ sudo: false, canLogin: false, expired: false });
    expect(carol).toMatchObject({ expired: true, canLogin: false, sudo: false });
  });

  test('alpine (BusyBox, doas, wheel): locked password = blocked', () => {
    const r = parseUsers(ALPINE, NOW);
    expect(r.escalation).toBe('doas');
    expect(r.sudoGroup).toBe('wheel');
    const dave = r.users.find((u) => u.name === 'dave')!;
    const eve = r.users.find((u) => u.name === 'eve')!;
    expect(dave).toMatchObject({ sudo: true, fullName: 'Dave Ops', shell: '/bin/ash', canLogin: true });
    expect(eve).toMatchObject({ expired: true, canLogin: false, sudo: false });
    expect(r.users[0].name).toBe('root');
    expect(r.users[0].groups).toContain('wheel');
  });

  test('isMe user sorts first, then by uid', () => {
    const r = parseUsers(DEBIAN.replace('me=root', 'me=bob'), NOW);
    expect(r.users.map((u) => u.name)).toEqual(['bob', 'root', 'alice', 'svc1', 'carol']);
    expect(r.users[0].isMe).toBe(true);
  });

  test('CRLF line endings', () => {
    const r = parseUsers(DEBIAN.replace(/\n/g, '\r\n'), NOW);
    expect(r.me).toBe('root');
    expect(r.users).toHaveLength(5);
    const bob = r.users.find((u) => u.name === 'bob')!;
    expect(bob.sudoFiles).toEqual(['/etc/sudoers.d/90-bob']);
    expect(r.users.find((u) => u.name === 'alice')!.fullName).toBe('Alice Admin');
  });

  test('empty output and missing marker throw', () => {
    const msg = tr('Сервер не вернул список пользователей', 'The server returned no user list');
    expect(() => parseUsers('')).toThrow(msg);
    expect(() => parseUsers(DEBIAN.replace('__USERS_OK__', ''))).toThrow(msg);
  });

  test('marker only: no users, no sudo group, no escalation', () => {
    const r = parseUsers('me=deploy\n__USERS_OK__\n', NOW);
    expect(r).toMatchObject({ me: 'deploy', sudoGroup: null, escalation: null, users: [] });
  });

  test('odd: no lastlog, FreeBSD expiry in the future, sudoers path outside the allowed set ignored', () => {
    // Hand-written in the master.passwd branch's shape (FreeBSD: expiry is epoch seconds).
    const future = Math.floor(NOW / 1000) + 86400 * 30;
    const out = `me=admin
esc=sudo
sgroup=wheel
U\tadmin\t1001\t/usr/local/bin/bash\t/home/admin\tP\t1\tadmin,wheel\t${future}\t\tAdmin, Ops\t/tmp/evil,/usr/local/etc/sudoers.d/admin,
__USERS_OK__`;
    const [u] = parseUsers(out, NOW).users;
    expect(u).toMatchObject({
      expired: false,
      canLogin: true,
      lastLoginKnown: false,
      lastLogin: '',
      fullName: 'Admin, Ops',
      sudoFiles: ['/usr/local/etc/sudoers.d/admin'],
      isMe: true,
    });
  });
});

describe('lastLoginDate', () => {
  test('lastlog line with zone (real, debian alice) matches the auth.log time', () => {
    // auth.log: "Accepted publickey for alice from ::1" at unix 1797584815.
    expect(lastLoginDate('pts/1 ::1 Fri Dec 18 09:06:55 +0000 2026')).toBe(1797584815000);
  });
  test('zone offset is applied', () => {
    expect(lastLoginDate('pts/0 10.0.0.1 Mon Dec 16 13:20:01 +0300 2024')).toBe(
      Date.UTC(2024, 11, 16, 10, 20, 1),
    );
  });
  test('FreeBSD lastlogin without zone, single-digit day padded', () => {
    // Hand-written from lastlogin(8) format; no zone = local time of the runner.
    expect(lastLoginDate('pts/0 10.0.0.1 Sat Dec  5 09:06:55 2026')).toBe(
      new Date(2026, 11, 5, 9, 6, 55).getTime(),
    );
  });
  test('empty / never / garbage → null', () => {
    expect(lastLoginDate('')).toBeNull();
    expect(lastLoginDate('**Never logged in**')).toBeNull();
    expect(lastLoginDate('yesterday')).toBeNull();
  });
});

describe('nameProblem', () => {
  test('valid, reserved, taken, malformed', () => {
    expect(nameProblem('deploy', ['alice'])).toBeNull();
    expect(nameProblem('www-data', [])).toBe(tr('Это имя занято системой', 'This name is reserved by the system'));
    expect(nameProblem('alice', ['alice'])).toBe(tr('Такой пользователь уже есть', 'This user already exists'));
    expect(nameProblem('Alice', [])).not.toBeNull();
    expect(nameProblem('1abc', [])).not.toBeNull();
    expect(nameProblem('', [])).toBe(tr('Введите имя', 'Enter a name'));
  });
});
