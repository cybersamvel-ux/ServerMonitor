import fs from 'fs';
import path from 'path';

import { parseRuntimes } from '@/lib/runtimes';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'runtimes', name), 'utf8');

// Real output of RUNTIMES_COMMAND in a debian:12 container with fake installs:
// stub executables in /usr/local/bin (supervisorctl, podman, docker printing
// "coolify" and "captain-captain.1.k3j2" container names, incus, lxc-ls, pvesh,
// pveversion, dokku), /root/.pm2, Laravel projects in /var/www/shop and "/srv/my app",
// a Django manage.py in /opt/api, a non-Django manage.py and an artisan inside node_modules.
const DEBIAN = fixture('debian-fake.txt');
// Real output in alpine:3 with a process whose command line holds "PM2 v5.4.2: God Daemon".
const ALPINE = fixture('alpine-pm2.txt');

describe('parseRuntimes', () => {
  test('debian with fake installs', () => {
    const rt = parseRuntimes(DEBIAN);
    expect(rt.map((r) => r.id)).toEqual([
      'pm2',
      'supervisor',
      'podman',
      'incus',
      'lxc',
      'proxmox',
      'laravel',
      'django',
      'dokku',
      'coolify',
      'caprover',
    ]);
    const d = Object.fromEntries(rt.map((r) => [r.id, r.detail]));
    expect(d.supervisor).toBe('');
    expect(d.podman).toBe('docker=1 shim=0');
    expect(d.proxmox).toBe('pve-manager/8.2.4/faa83925c9641325 (running kernel: 6.8.8-2-pve)');
    expect(d.django).toBe('1');
  });

  // Fixed: /root/.pm2 alone is detected (ls output counted; ps when pgrep is missing). Fixture lines for pm2 and laravel re-checked with the fixed command in debian:12.
  test('debian: /root/.pm2 alone is detected as pm2', () => {
    expect(parseRuntimes(DEBIAN).map((r) => r.id)).toContain('pm2');
  });

  // Fixed: project paths are read line by line, so "/srv/my app/artisan" counts.
  test('debian: both Laravel projects are counted, one has a space in its path', () => {
    const laravel = parseRuntimes(DEBIAN).find((r) => r.id === 'laravel');
    expect(laravel?.detail).toBe('2');
  });

  test('alpine: running PM2 daemon is counted', () => {
    expect(parseRuntimes(ALPINE)).toEqual([{ id: 'pm2', detail: '1' }]);
  });

  test('nothing installed: only the marker', () => {
    expect(parseRuntimes('__RT_OK__\n')).toEqual([]);
  });

  test('throws without the success marker', () => {
    expect(() => parseRuntimes('')).toThrow(/Сервер не ответил|did not answer/);
    expect(() => parseRuntimes('rt=pm2\t1\n')).toThrow(/Сервер не ответил|did not answer/);
  });

  test('CRLF line endings', () => {
    const rt = parseRuntimes(DEBIAN.replace(/\n/g, '\r\n'));
    expect(rt).toHaveLength(11);
    expect(rt.find((r) => r.id === 'podman')?.detail).toBe('docker=1 shim=0');
    expect(rt.find((r) => r.id === 'supervisor')?.detail).toBe('');
  });

  test('odd but real: unknown runtime, line without tab, noise from the login shell', () => {
    const out = [
      'stty: standard input: Inappropriate ioctl for device',
      'rt=nomad\t1',
      'rt=dokku',
      'rt=podman\tdocker=0 shim=1',
      '  rt=pm2\t3',
      '__RT_OK__',
    ].join('\n');
    expect(parseRuntimes(out)).toEqual([
      { id: 'dokku', detail: '' },
      { id: 'podman', detail: 'docker=0 shim=1' },
    ]);
  });
});
