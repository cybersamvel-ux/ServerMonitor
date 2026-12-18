import fs from 'fs';
import path from 'path';

import {
  checkSpec,
  envFileText,
  envFileToText,
  parseApps,
  parseDirInfo,
  parseEnvText,
  startScript,
  suggestCommands,
  unitText,
  type AppSpec,
} from '@/lib/apps';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'apps', name), 'utf8');

// Real output from debian:12 under systemd: one project "demo" running python on 4100,
// and the folder check of "/opt/demo app" (package.json and app.py).
const LIST = fixture('debian-systemd.txt');
const DIR = fixture('dir.txt');

const spec: AppSpec = {
  name: 'demo',
  dir: '/opt/demo app',
  cmd: 'python3 app.py',
  user: 'web',
  port: 4100,
  restart: 'always',
  memMb: 256,
};

describe('parseApps', () => {
  test('a running project', () => {
    const now = 1_000_000_000;
    const { apps, systemd } = parseApps(LIST, now);
    expect(systemd).toBe(true);
    expect(apps).toHaveLength(1);
    const a = apps[0];
    expect(a.spec).toEqual(spec);
    expect(a).toMatchObject({
      unit: 'sm-app-demo.service',
      active: 'active',
      sub: 'running',
      enabled: true,
      pid: 4169,
    });
    expect(a.memBytes).toBe(13639680);
    // uptime 664.02 s, started at 659.996 s → about 4 s ago.
    expect(now - a.since).toBeGreaterThan(3500);
    expect(now - a.since).toBeLessThan(4500);
  });

  test('stopped, unreadable spec, no systemd', () => {
    const out = parseApps(
      [
        '== sm-app-x.service',
        'not-base64!',
        'ActiveState=inactive',
        '== sm-app-y.service',
        Buffer.from(JSON.stringify({ ...spec, name: 'y' })).toString('base64'),
        'ActiveState=failed',
        'MemoryCurrent=[not set]',
        'ExecMainStartTimestampMonotonic=0',
        'uptime_us=100',
        '__APPS_OK__',
      ].join('\r\n'),
    );
    expect(out.apps.map((a) => [a.spec.name, a.active, a.since, a.memBytes])).toEqual([
      ['y', 'failed', 0, 0],
    ]);
    expect(parseApps('__NO_SYSTEMD__')).toEqual({ apps: [], systemd: false });
    expect(() => parseApps('')).toThrow();
  });
});

describe('env', () => {
  test('parse the editor text', () => {
    const { env, bad } = parseEnvText(
      '# db\nDB_URL=postgres://u:p@h/db\nexport TOKEN="a b"\n\n1BAD=x\nnoequals\nEMPTY=\n',
    );
    expect(env).toEqual([
      ['DB_URL', 'postgres://u:p@h/db'],
      ['TOKEN', 'a b'],
      ['EMPTY', ''],
    ]);
    expect(bad).toEqual(['1BAD=x', 'noequals']);
  });

  test('file for systemd and back', () => {
    const env: [string, string][] = [
      ['SECRET', 'a"b$c\\d'],
      ['PORT', '1'],
      ['MULTI', 'x\ny'],
    ];
    const file = envFileText(env, 4100);
    // The real file read back by systemd gave SECRET=a"b$c\d (see the fixture run).
    expect(file).toBe('PORT=4100\nSECRET="a\\"b\\$c\\\\d"\nMULTI="x y"\n');
    expect(envFileToText(file)).toBe('PORT=4100\nSECRET=a"b$c\\d\nMULTI=x y');
    // No port: PORT from the list stays.
    expect(envFileText([['PORT', '8080']], 0)).toBe('PORT="8080"\n');
  });
});

describe('spec', () => {
  test('checks', () => {
    expect(checkSpec(spec)).toBeNull();
    expect(checkSpec({ ...spec, name: 'Bad_Name' })).toBeTruthy();
    expect(checkSpec({ ...spec, dir: 'relative' })).toBeTruthy();
    expect(checkSpec({ ...spec, dir: '/opt/../etc' })).toBeTruthy();
    expect(checkSpec({ ...spec, dir: "/opt/it's" })).toBeTruthy();
    expect(checkSpec({ ...spec, cmd: ' ' })).toBeTruthy();
    expect(checkSpec({ ...spec, cmd: 'a\nb' })).toBeTruthy();
    expect(checkSpec({ ...spec, user: 'r oot' })).toBeTruthy();
    expect(checkSpec({ ...spec, port: 70000 })).toBeTruthy();
    expect(checkSpec({ ...spec, port: 0 })).toBeNull();
  });

  test('unit and start script', () => {
    const u = unitText(spec);
    expect(u.split('\n')[0]).toMatch(/^# ServerMonitor app: [A-Za-z0-9+/=]+$/);
    expect(u).toContain('User=web');
    expect(u).toContain('MemoryMax=256M');
    expect(u).toContain('Restart=always');
    expect(unitText({ ...spec, memMb: 0 })).not.toContain('MemoryMax');
    const s = startScript(spec);
    expect(s).toContain("cd '/opt/demo app' || exit 1");
    expect(s).toContain('exec python3 app.py');
  });
});

test('folder info and command suggestions', () => {
  const info = parseDirInfo(DIR);
  expect(info).toEqual({
    exists: true,
    owner: 'web',
    has: ['package.json', 'app.py'],
    scripts: [],
  });
  const cmds = suggestCommands(info);
  expect(cmds).toContain('node server.js');
  expect(cmds).toContain('python3 app.py');
  expect(cmds).not.toContain('npm start');
  expect(suggestCommands({ ...info, scripts: ['start', 'dev'] }).slice(0, 2)).toEqual([
    'npm start',
    'npm run dev',
  ]);
  expect(suggestCommands(null)).toContain('npm start');
});
