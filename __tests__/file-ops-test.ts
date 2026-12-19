/** The scripts run in a real shell against a throwaway folder. */
import { spawnSync } from 'child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  checkerFor,
  containerChecker,
  parseBackups,
  parseConfigs,
  parseUses,
  saveScript,
} from '@/lib/config-edit';
import {
  eachScript,
  modeProblem,
  ownerProblem,
  parseEach,
  pasteBody,
  unpackBody,
} from '@/lib/file-ops';
import { dataGuard, decodeText, encodeText, finishUpload, isProtected } from '@/lib/files';
import { plainTyped } from '@/lib/plain-text';

const posix = (p: string) =>
  process.platform === 'win32'
    ? p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
    : p;
let dir = '';
let D = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sm-files-'));
  D = posix(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (f: string, text: string) => {
  mkdirSync(join(dir, f, '..'), { recursive: true });
  writeFileSync(join(dir, f), text);
};
const get = (f: string) => readFileSync(join(dir, f), 'utf8');
const has = (f: string) => existsSync(join(dir, f));
/** No docker in there; backups stay in the throwaway folder. */
const sh = (script: string) => {
  const head = `docker() { return 1; }\nid() { echo 1000; }\nexport HOME='${D}/home'\n`;
  const r = spawnSync('bash', ['-c', head + script], { encoding: 'utf8' });
  return r.stdout + r.stderr;
};

describe('saving a config', () => {
  const stamp = (f: string) => sh(`stat -L -c '%Y %s' -- '${D}/${f}'`).trim();
  const save = (f: string, text: string, check?: string, st = stamp(f)) =>
    sh(
      saveScript(
        `${D}/${f}`,
        st,
        `printf %s '${text}' > "$N"`,
        '',
        check ? { label: 'x', check } : null,
      ),
    );
  const backups = () =>
    has('home/.servermonitor-backups') ? readdirSync(join(dir, 'home/.servermonitor-backups')) : [];

  test('writes the same file in place and keeps the old text', () => {
    put('a.conf', 'old');
    const ino = sh(`stat -c %i '${D}/a.conf'`);
    expect(save('a.conf', 'new', 'grep -q new "$F"')).toContain('__SAVED__');
    expect(get('a.conf')).toBe('new');
    expect(sh(`stat -c %i '${D}/a.conf'`)).toBe(ino);
    expect(backups()).toHaveLength(1);
    expect(readFileSync(join(dir, 'home/.servermonitor-backups', backups()[0]), 'utf8')).toBe(
      'old',
    );
  });

  test('a failed check brings the old text back, and tells an older error apart', () => {
    put('a.conf', 'old');
    const out = save('a.conf', 'bad', 'echo broken; grep -q old "$F"');
    expect(out).toContain('__CHECKFAIL__\nbroken');
    expect(out).not.toContain('__WASBROKEN__');
    expect(get('a.conf')).toBe('old');
    expect(save('a.conf', 'bad', 'false')).toContain('__WASBROKEN__');
    expect(backups()).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(['a.conf', 'home']);
  });

  test('changed meanwhile: nothing is written', () => {
    put('a.conf', 'old');
    expect(save('a.conf', 'new', undefined, '1 1')).toContain('__CHANGED__');
    expect(get('a.conf')).toBe('old');
  });

  test('a new file appears, and goes away if it fails its check', () => {
    expect(save('b.conf', 'x', undefined, 'none')).toContain('__SAVED__');
    expect(get('b.conf')).toBe('x');
    expect(save('c.conf', 'x', 'false', 'none')).toContain('__CHECKFAIL__');
    expect(has('c.conf')).toBe(false);
  });
});

describe('file operations', () => {
  const each = (paths: string[], body: string) => {
    const full = paths.map((p) => `${D}/${p}`);
    return parseEach(full, sh(eachScript(full, body))).map((r) => r.error);
  };

  test('deletes files with odd names, never a database', () => {
    put("it's a $(file).txt", 'x');
    put('pg/data/PG_VERSION', '16');
    put('pg/data/base/1/123', 'x');
    const body = `${dataGuard('delete')}\nrm -rf -- "$P"`;
    const r = each(["it's a $(file).txt", 'pg', 'pg/data/base/1'], body);
    expect(r[0]).toBeNull();
    expect(r[1]).toMatch(/файлы базы/);
    expect(r[2]).toMatch(/файлы базы/);
    expect(has("it's a $(file).txt")).toBe(false);
    expect(has('pg/data/base/1/123')).toBe(true);
  });

  test('copy and move overwrite nothing', () => {
    put('a/x.txt', '1');
    put('b/x.txt', '2');
    put('c/y.txt', '3');
    expect(each(['a/x.txt', 'c'], pasteBody(`${D}/b`, 'copy'))[0]).toMatch(/уже есть/);
    expect(get('b/x.txt')).toBe('2');
    expect(get('b/c/y.txt')).toBe('3');
    expect(each(['a/x.txt'], pasteBody(`${D}/a`, 'copy'))).toEqual([null]);
    expect(get('a/copy1-x.txt')).toBe('1');
    expect(each(['c/y.txt'], pasteBody(`${D}/a`, 'move'))).toEqual([null]);
    expect(has('c/y.txt')).toBe(false);
    expect(get('a/y.txt')).toBe('3');
    expect(each(['a'], pasteBody(`${D}/a/in`, 'move'))[0]).toBeTruthy();
    mkdirSync(join(dir, 'a/in'));
    expect(each(['a'], pasteBody(`${D}/a/in`, 'move'))[0]).toMatch(/саму себя/);
  });

  test('unpacks into a new folder', () => {
    put('s/x.txt', '1');
    sh(`cd '${D}' && tar -czf s.tar.gz s`);
    expect(each(['s.tar.gz'], unpackBody())).toEqual([null]);
    expect(get('s-1/s/x.txt')).toBe('1');
    put('bad.tar.gz', 'no');
    expect(each(['bad.tar.gz'], unpackBody())[0]).toBeTruthy();
    expect(has('bad')).toBe(false);
  });

  test('an upload that came short does not replace the file', () => {
    put('t.txt', 'old');
    put('.t', 'ne');
    expect(sh(finishUpload(`${D}/.t`, `${D}/t.txt`, 3))).toMatch(/не полностью/);
    expect(get('t.txt')).toBe('old');
    sh(finishUpload(`${D}/.t`, `${D}/t.txt`, 2));
    expect(get('t.txt')).toBe('ne');
  });

  test('system folders and database data are protected, ordinary ones are not', () => {
    for (const p of [
      '/',
      '/etc',
      '/opt',
      '/home',
      '/usr/lib',
      '/usr/local/bin',
      '/var/lib',
      '/var/lib/docker/volumes/x',
      '/var/lib/mysql',
      '/etc/ssh',
      '/C:/Windows',
    ])
      expect(isProtected(p)).toBe(true);
    for (const p of [
      '/opt/app',
      '/home/anna',
      '/var/www/site',
      '/etc/nginx/conf.d/a.conf',
      '/var/log/nginx',
      '/C:/www',
    ])
      expect(isProtected(p)).toBe(false);
    expect(modeProblem('644')).toBeNull();
    expect(modeProblem('8; rm')).toBeTruthy();
    expect(ownerProblem('www-data:www-data')).toBeNull();
    expect(ownerProblem('a b')).toBeTruthy();
    expect(ownerProblem('-R')).toBeTruthy();
  });
});

describe('text', () => {
  const b = (s: string) => new TextEncoder().encode(s);
  test('line ends, BOM and foreign encodings', () => {
    const win = decodeText(b('\uFEFFa\r\nб\r\n'));
    expect(win).toEqual({ text: 'a\nб\n', crlf: true, bom: true, lossy: false });
    expect(encodeText('a\nб\nc', win)).toBe('\uFEFFa\r\nб\r\nc');
    expect(decodeText(b('a\r\nb\n'))).toMatchObject({ text: 'a\r\nb\n', crlf: false });
    expect(decodeText(new Uint8Array([0xcf, 0xf0, 0xe8])).lossy).toBe(true);
    expect(decodeText(b('ok \uFFFD')).lossy).toBe(false);
  });
  test('typed quotes become plain, pasted text stays', () => {
    expect(plainTyped('a ', 'a “')).toBe('a "');
    expect(plainTyped('x -', 'x —')).toBe('x --');
    expect(plainTyped('', '“hello there”')).toBe('“hello there”');
    expect(plainTyped('“old” a', '“old” ab')).toBe('“old” ab');
  });
});

describe('configs', () => {
  test('lists files, folders and what containers read', () => {
    expect(parseConfigs('F|/etc/hosts\nD|/etc/cron.d\nC|/edge|/opt/x/Caddyfile\n__OK__')).toEqual([
      { path: '/etc/hosts', dir: false },
      { path: '/etc/cron.d', dir: true },
      { path: '/opt/x/Caddyfile', dir: false, container: 'edge' },
    ]);
  });
  test('a container checks its own file', () => {
    const uses = parseUses(
      '/opt/x/Caddyfile',
      '/edge|caddy:2|/opt/x/Caddyfile|/etc/caddy/Caddyfile\n/db|postgres|/opt/data|/x',
    );
    expect(uses).toEqual([
      { name: 'edge', image: 'caddy:2', inside: '/etc/caddy/Caddyfile', exact: true },
    ]);
    const c = containerChecker(uses)!;
    expect(c.check).toContain('caddy validate');
    expect(c.reload).toContain('caddy reload');
    // Inside a mounted folder, a file of some program: no offer to restart it.
    expect(containerChecker(parseUses('/opt/data/a.txt', '/db|postgres|/opt/data|/x'))).toBeNull();
    expect(
      containerChecker(
        parseUses('/o/i.sh', '/db|postgres|/o/i.sh|/docker-entrypoint-initdb.d/i.sh'),
      ),
    ).toBeNull();
    expect(checkerFor('/etc/docker/daemon.json')?.reload).toBeUndefined();
  });
  test('earlier versions, newest first', () => {
    const r = parseBackups(
      'B|10|/b/etc__hosts.20261201-101112-9\nB|12|/b/etc__hosts.20261202-090000-11\n',
    );
    expect(r.map((x) => x.at)).toEqual(['02.12.2026 09:00', '01.12.2026 10:11']);
  });
});
