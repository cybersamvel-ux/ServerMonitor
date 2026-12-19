/// <reference types="jest" />
/**
 * Several users at once (src/lib/bulk-users.ts) and the account scripts of
 * src/lib/server-users.ts: captured from runShell and run in sh against a folder standing
 * in for "/", with stub userdel, pkill and the like that write down their calls.
 */
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { parseNewUsers, runEach } from '@/lib/bulk-users';
import {
  addUser,
  addUserKey,
  databaseOf,
  deleteUser,
  parseUserDetail,
  parseUsers,
  removeUserKey,
  setBlocked,
  setSudo,
  sshRefuses,
  userDetailCommand,
  USERS_COMMAND,
  type ServerUser,
} from '@/lib/server-users';
import type { Server } from '@/lib/servers';

const mockScripts: string[] = [];
jest.mock('@/lib/agent', () => ({
  ...jest.requireActual('@/lib/agent'),
  runShell: async (_s: unknown, script: string) => {
    mockScripts.push(script);
    return { stdout: '__OK__', stderr: '', exitCode: 0 };
  },
}));

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';

const OUT = `me=deploy
esc=sudo
sgroup=sudo
dockergroup=1
sshd passwordauthentication no
sshd allowusers deploy
sshd allowusers ann*
P\t1001\tnode\t2
P\t1001\tbash\t1
P\t1001\tsystemd\t1
P\t1002\tpostgres\t7
lastlog=1
U\troot\t0\t/bin/bash\t/root\tL\t0\troot\tnever\t\troot\t
U\tdeploy\t1000\t/bin/bash\t/home/deploy\tL\t1\tdeploy,sudo\tnever\t\t\t
U\tanna\t1001\t/bin/bash\t/home/anna\tL\t2\tanna,docker,sudo\tnever\t\t\t/etc/sudoers.d/90-anna,
U\tbob\t1002\t/bin/bash\t/home/bob\tP\t0\tbob\tnever\t\t\t
__USERS_OK__
`;
const info = parseUsers(OUT);
const user = (n: string) => info.users.find((u) => u.name === n)!;
const server = { id: 's', name: 's', username: 'deploy', host: 'h' } as unknown as Server;

describe('parseUsers: programs, docker, sshd', () => {
  test('programs without login shells; a database is recognised', () => {
    expect(user('anna').programs).toEqual(['node']);
    expect(databaseOf(user('anna'))).toBeNull();
    expect(databaseOf(user('bob'))).toBe('postgres');
  });
  test('docker group and who sshd lets in', () => {
    expect(info.dockerGroup).toBe(true);
    expect(info.sshd.passwords).toBe(false);
    expect([user('anna').docker, user('bob').docker]).toEqual([true, false]);
    expect([user('anna').sshDenied, user('bob').sshDenied]).toEqual([false, true]);
  });
  test('sshd patterns', () => {
    const a = { allowUsers: [], allowGroups: [], denyUsers: [], denyGroups: [], passwords: null };
    expect(sshRefuses(a, 'x', [])).toBe(false);
    expect(sshRefuses({ ...a, allowUsers: ['x@10.0.0.1'] }, 'x', [])).toBe(false);
    expect(sshRefuses({ ...a, denyUsers: ['x@10.0.0.1'] }, 'x', [])).toBe(false);
    expect(sshRefuses({ ...a, denyUsers: ['x'] }, 'x', [])).toBe(true);
    expect(sshRefuses({ ...a, allowGroups: ['ssh'] }, 'x', ['x'])).toBe(true);
    expect(sshRefuses({ ...a, allowGroups: ['ssh'] }, 'x', ['x', 'ssh'])).toBe(false);
  });
});

describe('parseNewUsers', () => {
  test('names in a line, keys after a name, comments', () => {
    const r = parseNewUsers(`anna, Petr\n# note\ndeploy ${KEY} a@b c\n\nivan;olga`, []);
    expect(r.map((x) => x.name)).toEqual(['anna', 'petr', 'deploy', 'ivan', 'olga']);
    expect(r[2].key).toBe(`${KEY} a@b c`);
    expect(r.every((x) => !x.problem)).toBe(true);
  });
  test('taken, reserved, repeated, malformed', () => {
    const r = parseNewUsers('anna bob bob www-data 1st Иван', ['anna']);
    expect(r.map((x) => !!x.problem)).toEqual([true, false, true, true, true, true]);
  });
});

test('runEach goes on after a failure', async () => {
  const seen: string[] = [];
  const r = await runEach(
    ['a', 'b', 'c'],
    async (x) => {
      if (x === 'b') throw new Error('no');
    },
    (d, n, x) => seen.push(`${d}/${n}${x}`),
  );
  expect(r.map((x) => x.error)).toEqual([null, 'no', null]);
  expect(seen).toEqual(['0/3a', '1/3b', '2/3c']);
});

test('guards: own account, root and a running database', () => {
  expect(() => deleteUser(server, info, user('deploy'), false)).toThrow();
  expect(() => deleteUser(server, info, user('root'), false)).toThrow();
  expect(() => deleteUser(server, info, user('bob'), false)).toThrow(/postgres/);
  expect(() => setBlocked(server, info, user('bob'), true, true)).toThrow(/postgres/);
  expect(() => setSudo(server, info, user('deploy'), false)).toThrow();
});

const haveSh = spawnSync('sh', ['-c', 'command -v awk grep find mktemp']).status === 0;

(haveSh ? describe : describe.skip)('scripts against a stub system', () => {
  function system(o: { home?: string; passwd?: string; mounts?: string } = {}) {
    const R = mkdtempSync(join(tmpdir(), 'ust-')).replace(/\\/g, '/');
    for (const d of ['etc/sudoers.d', 'home/anna/.ssh', 'srv/data'])
      mkdirSync(`${R}/${d}`, { recursive: true });
    const home = o.home ?? `${R}/home/anna`;
    // Colons separate passwd fields: the drive letter of a Windows folder must not show up.
    const px = (p: string) =>
      p.replace(/(^|:)([A-Za-z]):\//g, (_, b: string, d: string) => `${b}/${d.toLowerCase()}/`);
    writeFileSync(
      `${R}/etc/passwd`,
      `root:x:0:0::/root:/bin/sh\nanna:x:1001:1001::${px(home)}:/bin/sh\n${o.passwd ? px(o.passwd) : ''}`,
    );
    writeFileSync(`${R}/etc/sudoers`, 'root ALL=(ALL) ALL\n');
    writeFileSync(`${R}/etc/sudoers.d/90-anna`, 'anna ALL=(ALL) NOPASSWD:ALL\n');
    const P = px(R);
    const stubs = `
log() { echo "$*" >> '${P}/calls'; }
getent() { [ "$1" = passwd ] && { if [ -n "$2" ]; then grep "^$2:" '${P}/etc/passwd'; else cat '${P}/etc/passwd'; fi; }; }
uname() { echo FreeBSD; }
pkill() { log pkill "$@"; }
sleep() { :; }
usermod() { log usermod "$@"; }
gpasswd() { log gpasswd "$@"; }
crontab() { log crontab "$@"; }
loginctl() { :; }
visudo() { :; }
useradd() { log useradd "$@"; }
chown() { :; }
restorecon() { :; }
id() { echo anna; }
install() { for x in "$@"; do :; done; mkdir -p "$x"; }
docker() { case "$1" in ps) echo c1;; inspect) echo '${P}/home/other';; esac; }
mount() { echo '${o.mounts ?? ''}'; }
userdel() { log userdel "$@"; for x in "$@"; do :; done; [ "$1" = -r ] && rm -rf '${px(home)}'; grep -v "^$x:" '${P}/etc/passwd' > '${P}/p'; mv '${P}/p' '${P}/etc/passwd'; }
pw() { :; }; unset -f pw
`;
    return {
      R,
      P,
      run(script: string) {
        const body = script
          .replace(/(^|[\s"'`=(])\/etc\//gm, (_, a: string) => `${a}${P}/etc/`)
          .replace(/\/home\/\?\*/, `${P}/home/?*`);
        const r = spawnSync('sh', ['-c', `${stubs}\n${body}`], { encoding: 'utf8' });
        return { rc: r.status, out: r.stdout + r.stderr };
      },
      read: (f: string) => (existsSync(`${R}/${f}`) ? readFileSync(`${R}/${f}`, 'utf8') : ''),
      has: (f: string) => existsSync(`${R}/${f}`),
    };
  }
  const script = async (fn: () => Promise<unknown>) => {
    mockScripts.length = 0;
    await fn();
    return mockScripts[0];
  };
  const del = (home: boolean) => script(() => deleteUser(server, info, user('anna'), home));

  test('every script is valid sh', async () => {
    const all = [USERS_COMMAND, userDetailCommand('anna'), await del(true), await del(false)];
    all.push(await script(() => setSudo(server, info, user('anna'), true)));
    for (const s of all) execFileSync('sh', ['-n'], { input: s });
  });

  test('delete with folder: cron and sudo rule go too', async () => {
    const y = system();
    expect(y.run(await del(true))).toMatchObject({ rc: 0 });
    expect(y.read('calls')).toContain('userdel -r anna');
    expect(y.read('calls')).toContain('crontab -u anna -r');
    expect(y.has('home/anna')).toBe(false);
    expect(y.read('etc/sudoers.d/90-anna')).toBe('');
    expect(y.read('etc/sudoers')).toContain('root ALL');
  });

  test.each([
    ['outside /home', (R: string) => ({ home: `${R}/srv/data` })],
    [
      'shared with another user',
      (R: string) => ({ passwd: `other:x:9:9::${R}/home/anna/x:/bin/sh\n` }),
    ],
  ])('delete with folder is refused: %s', async (_n, opts) => {
    const base = system();
    const y = system(opts(base.R));
    // The second system's own root is used for paths, so rebuild the options for it.
    const passwd = y.read('etc/passwd').split(base.P).join(y.P);
    writeFileSync(`${y.R}/etc/passwd`, passwd);
    const r = y.run(await del(true));
    expect(r.rc).toBe(1);
    expect(y.read('calls')).toBe('');
    expect(y.has('home/anna')).toBe(true);
  });

  test('delete with folder is refused when a database lives in it, without it works', async () => {
    const y = system();
    mkdirSync(`${y.R}/home/anna/pg/data`, { recursive: true });
    writeFileSync(`${y.R}/home/anna/pg/data/PG_VERSION`, '16');
    expect(y.run(await del(true)).rc).toBe(1);
    expect(y.read('calls')).toBe('');
    expect(y.run(await del(false))).toMatchObject({ rc: 0 });
    expect(y.has('home/anna/pg/data/PG_VERSION')).toBe(true);
    expect(y.read('calls')).not.toContain('userdel -r');
  });

  test('delete with folder is refused when a container uses it', async () => {
    const y = system();
    const s = (await del(true)).replace(/docker inspect/, `echo '${y.P}/home/anna/db' #`);
    const broken = s.replace(/xargs echo '([^']+)' #[^|]*/, "cat >/dev/null; echo '$1' ");
    const r = y.run(broken.replace(/docker ps -aq 2>\/dev\/null \|/, 'true;'));
    expect(r.rc).toBe(1);
    expect(y.has('home/anna')).toBe(true);
  });

  test('block keeps programs unless asked', async () => {
    const soft = await script(() => setBlocked(server, info, user('anna'), true));
    const y = system();
    expect(y.run(soft).rc).toBe(0);
    expect(y.read('calls')).toContain('usermod -e 1 anna');
    expect(y.read('calls')).toContain('pkill -KILL -j none -u anna -x sshd');
    expect(y.read('calls')).not.toMatch(/pkill -KILL -j none -u anna$/m);
    const hard = await script(() => setBlocked(server, info, user('anna'), true, true));
    const z = system();
    z.run(hard);
    expect(z.read('calls')).toMatch(/pkill -KILL -j none -u anna$/m);
  });

  test('processes in containers with the same UID are left alone', async () => {
    const y = system();
    const proc = (pid: number, uid: number, cgroup: string, ns = 'pid:[1]') => {
      mkdirSync(`${y.R}/proc/${pid}`, { recursive: true });
      writeFileSync(`${y.R}/proc/${pid}/status`, `Name:\tnode\nUid:\t${uid}\t${uid}\n`);
      writeFileSync(`${y.R}/proc/${pid}/comm`, 'node\n');
      writeFileSync(`${y.R}/proc/${pid}/cgroup`, `0::${cgroup}\n`);
      writeFileSync(`${y.R}/proc/${pid}/ns`, ns);
    };
    proc(11, 1001, '/user.slice/user-1001.slice');
    proc(12, 1001, '/system.slice/docker-abc.scope');
    proc(13, 1001, '/other', 'pid:[2]');
    proc(14, 1002, '/user.slice');
    const hard = await script(() => setBlocked(server, info, user('anna'), true, true));
    const linux = `uname() { echo Linux; }
id() { echo 1001; }
readlink() { case "$1" in */self/*) echo 'pid:[1]';; *) cat "\${1%/pid}"; esac; }
kill() { log kill "$@"; }
`;
    const s =
      linux +
      hard.replace(/\/proc\/\[0-9\]\*/, `${y.P}/proc/[0-9]*`).replace('${d#/proc/}', '${d##*/}');
    expect(y.run(s)).toMatchObject({ rc: 0 });
    expect(y.read('calls').match(/^kill .*$/gm)).toEqual(['kill -KILL 11']);
  });

  test('sudo for a key-only user asks for no password; with a password it does', async () => {
    const free = await script(() => setSudo(server, info, user('anna'), true));
    expect(free).toContain('NOPASSWD');
    const other = { ...user('bob'), programs: [] } as ServerUser;
    expect(await script(() => setSudo(server, info, other, true))).not.toContain('NOPASSWD');
  });

  test('a key is added once and removed', async () => {
    const y = system();
    const add = await script(() => addUserKey(server, user('anna'), `${KEY} a@b`));
    expect(y.run(add)).toMatchObject({ rc: 0 });
    y.run(add);
    expect(y.read('home/anna/.ssh/authorized_keys')).toBe(`${KEY} a@b\n`);
    const detail = y.run(userDetailCommand('anna'));
    const [k] = parseUserDetail(detail.out).keys;
    expect(k.comment).toBe('a@b');
    expect(y.run(await script(() => removeUserKey(server, user('anna'), k)))).toMatchObject({
      rc: 0,
    });
    expect(y.read('home/anna/.ssh/authorized_keys')).toBe('');
  });

  test('a new user with Docker', async () => {
    const s = await script(() =>
      addUser(server, info, { name: 'ivan', sudo: false, docker: true, keys: [KEY] }),
    );
    expect(s).toContain("addtogroup 'ivan' docker");
  });
});
