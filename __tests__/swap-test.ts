/// <reference types="jest" />
/**
 * src/lib/swap.ts: the scan parser (fixture: real output of S3 baraholka's commands), the
 * checks before swap is taken away, and the scripts run in sh against stub
 * swapon/swapoff/mkswap with their own /proc/swaps, /etc/fstab and root folder.
 */
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  canEmpty,
  canTurnOff,
  createScript,
  emptyScript,
  enableScript,
  parseSwapInfo,
  removeScript,
  resizeScript,
  safeSwapPath,
  swapBusy,
} from '@/lib/swap';

const SCAN = `MemTotal:         924252 kB
MemFree:           85192 kB
MemAvailable:     487392 kB
Cached:           400000 kB
SwapTotal:       6291448 kB
SwapFree:        6201944 kB
swappiness=10
dev|file|4194300|89504||/swapfile
dev|partition|2097148|0||/dev/vda2
dev|partition|500000|100|123456|/dev/zram0
idle|file|1073741824|/swap.img
disk|ext4|12664332
container=
rate|0|2097152
oom=2
proc|9464|unattended-upgr
proc|6812|node
proc|5480|node
__SWAP_OK__
`;

describe('parseSwapInfo', () => {
  const s = parseSwapInfo(SCAN);
  test('memory, devices, idle swap, programs', () => {
    expect(s.ram).toEqual({ total: 924252 * 1024, available: 487392 * 1024 });
    expect(s.used).toBe(89504 * 1024);
    expect(s.devices.map((d) => [d.path, d.kind])).toEqual([
      ['/swapfile', 'file'],
      ['/dev/vda2', 'partition'],
      ['/dev/zram0', 'zram'],
    ]);
    expect(s.devices[2].stored).toBe(123456);
    expect(s.idle).toEqual([{ kind: 'file', size: 1073741824, path: '/swap.img' }]);
    expect(s.top[0]).toEqual({ name: 'node', size: (6812 + 5480) * 1024 });
    expect(s.oomKills).toBe(2);
    expect(s.disk).toEqual({ fs: 'ext4', free: 12664332 * 1024 });
    expect(swapBusy(s)).toBe(true);
  });
  test('old kernel without MemAvailable, no end marker, escaped path', () => {
    const old = parseSwapInfo(SCAN.replace(/MemAvailable.*\n/, ''));
    expect(old.ram.available).toBe((85192 + 400000) * 1024);
    expect(() => parseSwapInfo('MemTotal: 1 kB')).toThrow();
    const esc = parseSwapInfo(SCAN.replace('||/swapfile', '||/my\\040swap'));
    expect(esc.devices[0].path).toBe('/my swap');
  });
  test('taking swap away needs room in memory', () => {
    expect(canEmpty(s)).toBe(true);
    const full = { ...s, used: 450000 * 1024 };
    expect(canEmpty(full)).toBe(false);
    const alone = { ...s.devices[0], used: 450000 * 1024 };
    expect(canTurnOff({ ...full, devices: [alone] }, alone)).toBe(false);
    expect(canTurnOff({ ...full, devices: [alone, s.devices[1]] }, alone)).toBe(true);
  });
  test('paths the scripts accept', () => {
    expect(safeSwapPath('/var/swapfile')).toBe(true);
    for (const p of ['/dev/vda2', '/my swap', "/a'b", '/a/../etc/passwd', 'swap', '/a;b'])
      expect(safeSwapPath(p)).toBe(false);
    expect(() => removeScript('/a b')).toThrow();
    expect(() => createScript(10)).toThrow();
    expect(() => resizeScript('/swapfile', 100000)).toThrow();
  });
});

const haveSh = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v awk dd mktemp']);
    return true;
  } catch {
    return false;
  }
})();

(haveSh ? describe : describe.skip)('scripts against a stub system', () => {
  type Sys = {
    avail?: number;
    free?: number;
    swaps?: string;
    fstab?: string;
    noFallocate?: boolean;
  };

  /** A folder standing in for "/", with commands that act on its own /proc/swaps. */
  function system(o: Sys) {
    const R = mkdtempSync(join(tmpdir(), 'swt-')).replace(/\\/g, '/');
    for (const d of ['proc', 'etc', 'run', 'var']) mkdirSync(`${R}/${d}`);
    const sub = (x: string) => x.replace(/@/g, R);
    writeFileSync(
      `${R}/proc/meminfo`,
      `MemTotal: 1000000 kB\nMemFree: 1 kB\nMemAvailable: ${o.avail ?? 500000} kB\n`,
    );
    writeFileSync(`${R}/proc/swaps`, `Filename Type Size Used Priority\n${sub(o.swaps ?? '')}`);
    writeFileSync(
      `${R}/etc/fstab`,
      sub(o.fstab ?? 'UUID=abc / ext4 defaults 0 1\n# @/swapfile none swap sw 0 0'),
    );
    const stubs = `
swapon() { echo "swapon $1" >> '${R}/calls'; [ "$(dd if="$1" bs=1 skip=4086 count=10 2>/dev/null)" = SWAPSPACE2 ] || return 1; echo "$1 file $(( $(stat -c %s "$1") / 1024 )) 0 -2" >> '${R}/proc/swaps'; }
swapoff() { echo "swapoff $1" >> '${R}/calls'; awk -v d="$1" '$1 != d' '${R}/proc/swaps' > '${R}/proc/s' && mv '${R}/proc/s' '${R}/proc/swaps'; }
mkswap() { printf SWAPSPACE2 | dd of="$1" bs=1 seek=4086 conv=notrunc 2>/dev/null; }
fallocate() { ${o.noFallocate ? 'return 1' : 'n=${2%M}; dd if=/dev/zero of="$3" bs=1048576 count=0 seek="$n" 2>/dev/null'}; }
df() { echo head; case "$1" in -kPT) ;; -PT) echo "x ext4 1 1 1";; *) echo "x 1 1 ${o.free ?? 99999999} 1%";; esac; }
systemctl() { :; }
chcon() { :; }
`;
    return {
      R,
      file(name: string, mb: number, swap = true) {
        execFileSync('sh', [
          '-c',
          `${stubs}\ndd if=/dev/zero of='${R}/${name}' bs=1048576 count=${mb} 2>/dev/null; ${swap ? `mkswap '${R}/${name}'` : ':'}`,
        ]);
      },
      run(script: string) {
        // Every absolute path of the script moves into the stub root.
        const body = script
          .replace(/\/proc\/|\/etc\/|\/run\/|\/sys\//g, (m) => `${R}${m}`)
          .replace(/base=\/;/, `base=${R}/;`)
          .replace('mktemp /.sm', `mktemp ${R}/.sm`);
        const r = spawnSync('sh', ['-c', stubs + body], { encoding: 'utf8' });
        return { rc: r.status, out: r.stdout + r.stderr };
      },
      read: (f: string) => (existsSync(`${R}/${f}`) ? readFileSync(`${R}/${f}`, 'utf8') : ''),
      has: (f: string) => existsSync(`${R}/${f}`),
    };
  }
  const strip = (x: string, R: string) => x.split(R).join('');
  // The path check wants a plain absolute path; a Windows temp folder has a drive letter.
  const at = (script: string, R: string, name: string) =>
    script.split(`'/${name}'`).join(`'${R}/${name}'`);

  test('create: file on, fstab line added, the rest of fstab kept', () => {
    const y = system({});
    const r = y.run(createScript(64));
    expect(r).toMatchObject({ rc: 0 });
    expect(strip(y.read('proc/swaps'), y.R)).toContain('/swapfile file 65536');
    expect(strip(y.read('etc/fstab'), y.R)).toBe(
      'UUID=abc / ext4 defaults 0 1\n# /swapfile none swap sw 0 0\n/swapfile none swap sw 0 0\n',
    );
  });

  test('create: written out in full when fallocate does not work; a taken name is skipped', () => {
    const y = system({ noFallocate: true });
    y.file('swapfile', 1, false);
    expect(y.run(createScript(64)).rc).toBe(0);
    expect(strip(y.read('proc/swaps'), y.R)).toContain('/swapfile2 file 65536');
    expect(y.has('swapfile')).toBe(true);
  });

  test('create: refuses a full disk', () => {
    const y = system({ free: 1000000 });
    expect(y.run(createScript(64)).rc).toBe(1);
    expect(y.has('swapfile')).toBe(false);
  });

  test('resize: the new file is on before the old one goes', () => {
    const y = system({
      swaps: '@/swapfile file 65536 1000 -2\n',
      fstab: 'UUID=abc / ext4 defaults 0 1\n@/swapfile none swap sw 0 0\n',
    });
    y.file('swapfile', 64);
    const r = y.run(at(resizeScript('/swapfile', 128), y.R, 'swapfile'));
    expect(r).toMatchObject({ rc: 0 });
    expect(strip(y.read('calls'), y.R)).toBe('swapon /swapfile2\nswapoff /swapfile\n');
    expect(y.has('swapfile')).toBe(false);
    expect(strip(y.read('etc/fstab'), y.R)).toBe(
      'UUID=abc / ext4 defaults 0 1\n/swapfile2 none swap sw 0 0\n',
    );
  });

  test('resize: no room for both, the old one goes first', () => {
    const y = system({ swaps: '@/swapfile file 65536 0 -2\n', free: 1048576 + 70000 });
    y.file('swapfile', 64);
    const r = y.run(at(resizeScript('/swapfile', 100), y.R, 'swapfile'));
    expect(r).toMatchObject({ rc: 0 });
    expect(strip(y.read('calls'), y.R)).toBe('swapoff /swapfile\nswapon /swapfile\n');
    expect(strip(y.read('etc/fstab'), y.R)).toMatch(/\n\/swapfile none swap sw 0 0\n$/);
  });

  test('remove: refused when the data does not fit into memory', () => {
    const y = system({ swaps: '@/swapfile file 2097148 600000 -2\n' });
    y.file('swapfile', 1);
    expect(y.run(at(removeScript('/swapfile'), y.R, 'swapfile')).rc).toBe(1);
    expect(y.has('swapfile')).toBe(true);
    expect(y.read('calls')).toBe('');
  });

  test('remove: another swap takes the data; fstab line gone', () => {
    const y = system({
      swaps: '@/swapfile file 2097148 600000 -2\n/dev/vda2 partition 2097148 0 -3\n',
      fstab: '/dev/vda2 none swap sw 0 0\n@/swapfile none swap sw 0 0\n',
    });
    y.file('swapfile', 1);
    expect(y.run(at(removeScript('/swapfile'), y.R, 'swapfile')).rc).toBe(0);
    expect(y.has('swapfile')).toBe(false);
    expect(y.read('etc/fstab')).toBe('/dev/vda2 none swap sw 0 0\n');
  });

  test('remove: a file that is not swap stays', () => {
    const y = system({});
    y.file('data.db', 1, false);
    expect(y.run(at(removeScript('/data.db'), y.R, 'data.db')).rc).toBe(1);
    expect(y.has('data.db')).toBe(true);
  });

  test('enable an existing file; empty turns swap off and on only when it fits', () => {
    const y = system({});
    y.file('swapfile', 1);
    const on = enableScript({ path: '/swapfile', kind: 'file', size: 1 });
    expect(y.run(at(on, y.R, 'swapfile'))).toMatchObject({ rc: 0 });
    expect(strip(y.read('etc/fstab'), y.R)).toMatch(/\n\/swapfile none swap sw 0 0\n$/);

    const z = system({ swaps: '@/swapfile file 2097148 300000 -2\n' });
    z.file('swapfile', 1);
    expect(z.run(emptyScript())).toMatchObject({ rc: 0 });
    expect(strip(z.read('calls'), z.R)).toBe('swapoff /swapfile\nswapon /swapfile\n');

    const full = system({ swaps: '@/swapfile file 2097148 490000 -2\n' });
    full.file('swapfile', 1);
    expect(full.run(emptyScript()).rc).toBe(1);
    expect(full.read('calls')).toBe('');
  });
});
