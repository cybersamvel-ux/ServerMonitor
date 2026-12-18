import { isDir, listCommand, parseListing } from '@/lib/files';

// Real output of listCommand('/srv/t') in debian:12 (GNU stat; alpine:3 BusyBox stat printed the same),
// directory prepared with: a.txt (640, mtime 2026-01-02 03:04:05 UTC), empty file, .hidden, a name with "|",
// symlinks to a dir / a file / nowhere, a fifo, "sub dir", a Cyrillic name.
const GNU = `path=/srv/t
writable=1
5|1767323045|-rw-r-----|root|regular file|a.txt
12|1797584700|lrwxrwxrwx|root|symbolic link|broken
9|1797584700|lrwxrwxrwx|root|symbolic link|dirlink
0|1797584700|-rw-r--r--|root|regular empty file|empty.txt
0|1797584700|prw-r--r--|root|fifo|fifo
5|1797584700|lrwxrwxrwx|root|symbolic link|filelink
1|1797584700|-rw-r--r--|root|regular file|pipe|name.log
4096|1797584700|drwxr-xr-x|root|directory|sub dir
1|1797584700|-rw-r--r--|root|regular file|имя файла.txt
1|1797584700|-rw-r--r--|root|regular file|.hidden
LD|dirlink
__LS_OK__
`;

// Hand-written from FreeBSD stat(1) -f '%z|%m|%Sp|%Su|%HT|%N' (%HT = "Directory", "Regular File"...).
const FREEBSD = `path=/usr/home/bob
4|1767323045|-rw-r--r--|bob|Regular File|notes.txt
512|1767323000|drwxr-xr-x|bob|Directory|www
7|1767323001|lrwxr-xr-x|bob|Symbolic Link|site
LD|site
__LS_OK__
`;

// Hand-written from the Windows branch (winList): PowerShell Mode padded to 10, empty owner, CRLF.
const WINDOWS = [
  'path=/C:/Users/admin',
  'writable=1',
  '0|1767323045|d-r-------||directory|Documents',
  '1024|1767323046|-a--------||regular file|ntuser.ini',
  '0|1767323047|la--------||symbolic link|Link Folder',
  '__LS_OK__',
  '',
].join('\r\n');

const byName = (l: ReturnType<typeof parseListing>, n: string) =>
  l.entries.find((e) => e.name === n);

describe('listCommand', () => {
  test('cd into the quoted path, "~" means home', () => {
    expect(listCommand("/srv/it's")).toContain(`cd -- '/srv/it'\\''s'`);
    expect(listCommand('~')).toMatch(/^cd 2>\/dev\/null/m);
    expect(listCommand('/x')).toContain('echo __LS_OK__');
  });
});

describe('parseListing', () => {
  test('GNU / BusyBox stat output', () => {
    const l = parseListing(GNU);
    expect(l.path).toBe('/srv/t');
    expect(l.writable).toBe(true);
    expect(l.truncated).toBe(false);
    expect(l.entries).toHaveLength(10);
    expect(byName(l, 'a.txt')).toEqual({
      name: 'a.txt',
      type: 'file',
      size: 5,
      mtime: 1767323045,
      mode: '-rw-r-----',
      owner: 'root',
    });
    expect(byName(l, 'empty.txt')?.type).toBe('file');
    expect(byName(l, 'fifo')?.type).toBe('other');
    expect(byName(l, 'sub dir')?.type).toBe('dir');
    expect(byName(l, '.hidden')?.type).toBe('file');
    expect(byName(l, 'имя файла.txt')?.size).toBe(1);
  });

  test('a "|" inside the file name stays in the name', () => {
    expect(byName(parseListing(GNU), 'pipe|name.log')).toMatchObject({ type: 'file', size: 1 });
  });

  test('symlinks: only the one pointing at a directory opens as a folder', () => {
    const l = parseListing(GNU);
    const dirlink = byName(l, 'dirlink')!;
    expect(dirlink).toMatchObject({ type: 'link', linkDir: true });
    expect(isDir(dirlink)).toBe(true);
    expect(byName(l, 'filelink')?.linkDir).toBeUndefined();
    expect(byName(l, 'broken')?.linkDir).toBeUndefined();
    expect(isDir(byName(l, 'broken')!)).toBe(false);
  });

  test('FreeBSD stat -f output', () => {
    const l = parseListing(FREEBSD);
    expect(l.path).toBe('/usr/home/bob');
    expect(l.writable).toBe(false);
    expect(l.entries.map((e) => [e.name, e.type, e.owner])).toEqual([
      ['notes.txt', 'file', 'bob'],
      ['www', 'dir', 'bob'],
      ['site', 'link', 'bob'],
    ]);
    expect(byName(l, 'site')?.linkDir).toBe(true);
  });

  test('Windows (CRLF, empty owner)', () => {
    const l = parseListing(WINDOWS);
    expect(l.path).toBe('/C:/Users/admin');
    expect(l.writable).toBe(true);
    expect(l.entries.map((e) => [e.name, e.type, e.owner, e.mode])).toEqual([
      ['Documents', 'dir', '', 'd-r-------'],
      ['ntuser.ini', 'file', '', '-a--------'],
      ['Link Folder', 'link', '', 'la--------'],
    ]);
    expect(byName(l, 'ntuser.ini')?.size).toBe(1024);
  });

  test('Windows drive list', () => {
    const l = parseListing('path=/\r\n0|0|d---------||directory|C:\r\n0|0|d---------||directory|D:\r\n__LS_OK__\r\n');
    expect(l.path).toBe('/');
    expect(l.entries.map((e) => e.name)).toEqual(['C:', 'D:']);
  });

  test('empty folder', () => {
    const l = parseListing('path=/srv/empty\nwritable=1\n__LS_OK__\n');
    expect(l).toEqual({ path: '/srv/empty', entries: [], truncated: false, writable: true });
  });

  test('missing folder (__NODIR__) and no marker both throw', () => {
    expect(() => parseListing('__NODIR__\n')).toThrow(/\S/);
    expect(() => parseListing('path=/srv/t\n5|1|-rw-r--r--|root|regular file|a\n')).toThrow(/\S/);
    expect(() => parseListing('')).toThrow(/\S/);
  });

  test('more than 3000 entries: cut to 3000 and flagged as truncated', () => {
    const lines = Array.from({ length: 3001 }, (_, i) => `1|1|-rw-r--r--|root|regular file|f${i}`);
    const l = parseListing(`path=/big\n${lines.join('\n')}\n__LS_OK__\n`);
    expect(l.truncated).toBe(true);
    expect(l.entries).toHaveLength(3000);
    expect(l.entries[2999].name).toBe('f2999');
  });
});
