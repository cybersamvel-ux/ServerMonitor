import fs from 'fs';
import path from 'path';

import {
  cmpVersion,
  installArg,
  langDefaultScript,
  langInstallScript,
  lineOf,
  parseLangs,
  parseLines,
  supported,
  updateFor,
  validVersion,
} from '@/lib/langs';

const fixture = (n: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'langs', n), 'utf8');

// Every install script was run for real (scratchpad lang1…lang5): Debian 12, Alpine 3.21
// and Rocky 9 — Node (two versions, switch, pnpm/yarn/PM2), Python via uv (two, switch,
// Poetry), Go, Java, .NET, Rust (cargo builds hello world), Bun, Deno, PHP via Surý.

describe('parseLangs', () => {
  test('everything installed by the app (Debian)', () => {
    const d = parseLangs(fixture('debian-all.txt'));
    expect(d.apt).toBe(true);
    expect(d.musl).toBe(false);
    const node = d.langs.node;
    expect(node.ours).toBe(true);
    expect(node.versions.map((v) => [v.version, v.isDefault])).toEqual([
      ['26.15.1', true],
      ['24.24.0', false],
    ]);
    expect(d.langs.python.versions[0]).toMatchObject({
      version: '3.13.18',
      isDefault: true,
      managed: true,
    });
    expect(d.langs.rust.versions[0]).toMatchObject({
      version: '1.100.1',
      isDefault: true,
      name: '1.100.1-x86_64-unknown-linux-gnu',
    });
    // .NET: the one dotnet runs the newest SDK.
    expect(d.langs.dotnet.versions[0]).toMatchObject({ version: '10.0.405', isDefault: true });
    expect(d.langs.java.current?.version).toBe('21.0.13.1');
    expect(d.langs.php.versions[0]).toMatchObject({ version: '8.4.29', isDefault: true });
    expect(d.tools.poetry).toBe('/usr/local/bin/poetry');
  });

  test('system packages and a user nvm (nothing from the app)', () => {
    const d = parseLangs(fixture('debian-system.txt'));
    const node = d.langs.node;
    expect(node.ours).toBe(false);
    expect(node.current?.version).toBe('18.20.4');
    // /usr/bin/node and /usr/bin/nodejs: one row.
    expect(node.versions.map((v) => [v.version, v.where, v.isDefault])).toEqual([
      ['18.20.4', 'пакет системы', true],
      ['18.20.4', 'nvm · deploy', false],
    ]);
    expect(d.langs.python.versions).toHaveLength(1);
    expect(d.langs.go.versions[0]).toMatchObject({
      version: '1.19.8',
      isDefault: true,
      managed: false,
    });
    expect(d.langs.php.versions[0]).toMatchObject({ version: '8.2.37', isDefault: true });
    expect(d.langs.rust.versions).toEqual([]);
    expect(d.langs.rust.current).toBeNull();
  });

  test('no answer', () => {
    expect(() => parseLangs('arch=x86_64')).toThrow();
  });
});

const lines = parseLines([
  {
    cycle: '26',
    latest: '26.15.1',
    releaseDate: '2026-05-05',
    eol: '2029-04-30',
    lts: '2026-10-28',
  },
  { cycle: '25', latest: '25.9.0', releaseDate: '2025-10-15', eol: '2026-06-01', lts: false },
  {
    cycle: '24',
    latest: '24.24.0',
    releaseDate: '2025-05-06',
    eol: '2028-04-30',
    lts: '2025-10-28',
  },
  { bad: true },
]);

describe('version lines', () => {
  test('parse and support', () => {
    expect(lines.map((l) => [l.cycle, l.lts])).toEqual([
      ['26', true],
      ['25', false],
      ['24', true],
    ]);
    expect(lines.filter((l) => supported(l, '2026-12-18')).map((l) => l.cycle)).toEqual([
      '26',
      '24',
    ]);
  });

  test('line of a version, updates', () => {
    expect(lineOf('24.11.1', lines)?.cycle).toBe('24');
    expect(lineOf('2.4.0', lines)).toBeUndefined();
    expect(updateFor('node', '24.11.1', lines)).toBe('24.24.0');
    expect(updateFor('node', '24.24.0', lines)).toBeNull();
    const py = parseLines([
      { cycle: '3.13', latest: '3.13.18', eol: '2029-10-31' },
      { cycle: '3.1', latest: '3.1.5', eol: '2012-04-09' },
    ]);
    // "3.13.4" belongs to 3.13, not 3.1.
    expect(lineOf('3.13.4', py)?.cycle).toBe('3.13');
  });

  test('rust moves to the newest stable', () => {
    const rust = parseLines([
      { cycle: '1.100', latest: '1.100.1', eol: false },
      { cycle: '1.99', latest: '1.99.1', eol: '2026-11-12' },
    ]);
    expect(updateFor('rust', '1.99.1', rust)).toBe('1.100.1');
    expect(updateFor('rust', '1.100.1', rust)).toBeNull();
  });

  test('java versions carry a build', () => {
    const j = parseLines([{ cycle: '21', latest: '21.0.13.1+2', eol: '2031-12-31', lts: true }]);
    expect(updateFor('java', '21.0.5', j)).toBe('21.0.13.1');
    expect(updateFor('java', '21.0.13.1', j)).toBeNull();
    expect(installArg('java', j[0])).toBe('21');
  });

  test('install argument', () => {
    expect(installArg('node', lines[0])).toBe('26.15.1');
    expect(
      installArg('dotnet', {
        cycle: '10',
        latest: '10.0.16',
        releaseDate: '',
        eol: false,
        lts: true,
      }),
    ).toBe('10.0');
    expect(
      installArg('dotnet', {
        cycle: '3.1',
        latest: '3.1.32',
        releaseDate: '',
        eol: true,
        lts: true,
      }),
    ).toBe('3.1');
    expect(
      installArg('php', {
        cycle: '8.4',
        latest: '8.4.29',
        releaseDate: '',
        eol: false,
        lts: false,
      }),
    ).toBe('8.4');
  });

  test('compare', () => {
    expect(cmpVersion('1.100.1', '1.99.9')).toBeGreaterThan(0);
    expect(cmpVersion('3.12.10', '3.12.9')).toBeGreaterThan(0);
    expect(cmpVersion('21.0.5', '21.0.5')).toBe(0);
  });
});

describe('scripts', () => {
  test('versions are checked before they reach the shell', () => {
    expect(validVersion('22.12.0')).toBe(true);
    expect(validVersion('21.0.5+11')).toBe(true);
    expect(validVersion('1; rm -rf /')).toBe(false);
    expect(() => langInstallScript(undefined, 'node', '$(id)', true)).toThrow();
    expect(() => langDefaultScript('go', '1.27;x')).toThrow();
    expect(() => langDefaultScript('rust', 'stable;x')).toThrow();
  });

  test('main version links, the old file kept', () => {
    const s = langDefaultScript('node', '24.24.0');
    expect(s).toContain(`ln -sfn "$R/node/"'24.24.0' "$R/node/current"`);
    expect(s).toContain('.sm-orig');
    expect(s).toContain('/etc/profile.d/sm-lang.sh');
  });
});
