import fs from 'fs';
import path from 'path';

import { panelsOwning, parsePanels, type Panel } from '@/lib/panels';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'panels', name), 'utf8');

// Real output of PANELS_COMMAND in a debian:12 container with fake installs: every
// file/dir each detector looks for was created by hand (ISPmanager mgrctl/core stubs,
// version files, hestia.conf, aaPanel port.pl/admin_path.pl/ssl.pl/common.py, cPanel,
// Plesk, CyberPanel, Webmin miniserv.conf) and a listener on 8083. No ss/netstat in
// the image, so "running" came from the /proc/net/tcp fallback.
const DEBIAN = fixture('debian-all.txt');
// Real output in alpine:3 (BusyBox netstat): Vesta, an aaPanel dir without any data
// files, and Webmin with ssl=0 on port 12321 (listening via `nc -lk`).
const ALPINE = fixture('alpine-vesta.txt');

const byId = (list: Panel[]) => Object.fromEntries(list.map((p) => [p.id, p]));

describe('parsePanels', () => {
  test('reads every panel from a debian server with fake installs', () => {
    const list = parsePanels(DEBIAN);
    expect(list.map((p) => p.id)).toEqual([
      'ispmanager',
      'fastpanel',
      'hestia',
      'aapanel',
      'cpanel',
      'plesk',
      'cyberpanel',
      'webmin',
    ]);
    const p = byId(list);
    expect(p.ispmanager).toEqual({
      id: 'ispmanager',
      name: 'ISPmanager',
      version: '6.104.0-2024.07.15_12:30',
      port: 1500,
      https: true,
      path: '/ispmgr',
      running: false,
    });
    // "2.1.30 (build 4521)": only the number is kept.
    expect(p.fastpanel.version).toBe('2.1.30');
    expect(p.fastpanel.port).toBe(8888);
    expect(p.hestia).toMatchObject({
      version: '1.8.12',
      port: 8083,
      running: true,
    });
    expect(p.aapanel).toMatchObject({
      version: '7.0.13',
      port: 7800,
      https: true,
      path: '/a1b2c3d4',
      running: false,
    });
    expect(p.cpanel).toMatchObject({
      name: 'cPanel / WHM',
      version: '11.124.0.21',
      port: 2087,
    });
    expect(p.plesk).toMatchObject({ version: '18.0.63', port: 8443 });
    expect(p.cyberpanel).toMatchObject({ version: '2.3', port: 8090 });
    expect(p.webmin).toMatchObject({
      version: '2.202',
      port: 10000,
      https: true,
      path: '/',
    });
  });

  test('alpine: vesta, aaPanel defaults with empty version, webmin without ssl', () => {
    const p = byId(parsePanels(ALPINE));
    expect(Object.keys(p)).toEqual(['vesta', 'aapanel', 'webmin']);
    expect(p.vesta).toMatchObject({
      name: 'Vesta',
      version: '0.9.8',
      port: 8083,
      https: true,
    });
    expect(p.aapanel).toMatchObject({
      version: '',
      port: 7800,
      https: false,
      path: '/',
    });
    expect(p.webmin).toMatchObject({
      version: '',
      port: 12321,
      https: false,
      running: true,
    });
  });

  test('no panels: only the marker', () => {
    expect(parsePanels('__PANELS_OK__\n')).toEqual([]);
  });

  test('throws without the success marker', () => {
    expect(() => parsePanels('')).toThrow(/Сервер не ответил|did not answer/);
    expect(() => parsePanels(DEBIAN.replace('__PANELS_OK__', ''))).toThrow(
      /Сервер не ответил|did not answer/,
    );
  });

  test('CRLF line endings', () => {
    const list = parsePanels(DEBIAN.replace(/\n/g, '\r\n'));
    expect(list).toHaveLength(8);
    expect(byId(list).webmin.running).toBe(false);
    expect(byId(list).hestia.running).toBe(true);
  });

  test('odd but real: JSON version file, path without slash, unknown panel, garbage lines', () => {
    // Hand-written: CyberPanel's version.txt is JSON on newer installs; an aaPanel
    // admin_path.pl without the leading slash; a line from a panel the app doesn't know.
    const out = [
      'bash: warning: setlocale: LC_ALL: cannot change locale (C)',
      'panel=cyberpanel\t{"version":"2.3","build":7}\t8090\t1\t/\t1',
      'panel=aapanel\t7.0.13\t8888\t0\tsecret_entry\t0',
      'panel=froxlor\t2.1\t80\t0\t/\t1',
      'panel=hestia\t1.8.12\tnot-a-port\t1\t/\t0',
      '__PANELS_OK__',
    ].join('\n');
    const list = parsePanels(out);
    expect(list.map((p) => p.id)).toEqual(['cyberpanel', 'aapanel']);
    expect(list[0]).toMatchObject({ version: '2.3', running: true });
    expect(list[1]).toMatchObject({
      path: '/secret_entry',
      https: false,
      port: 8888,
    });
  });
});

describe('panelsOwning', () => {
  test('webmin owns nothing, hestia owns mail and firewall', () => {
    const list = parsePanels(DEBIAN);
    expect(panelsOwning(list, 'mail').map((p) => p.id)).toEqual([
      'ispmanager',
      'hestia',
      'cpanel',
      'plesk',
      'cyberpanel',
    ]);
    expect(panelsOwning(list, 'firewall').map((p) => p.id)).not.toContain('webmin');
    expect(panelsOwning(null, 'sites')).toEqual([]);
  });
});
