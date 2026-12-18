import { supports, unsupportedText, type Feature } from '@/lib/capabilities';
import type { ServerPlatform } from '@/lib/platform';

// Platforms as detectPlatform would build them (hand-written from real os-release values).
const base = { detectedAt: 0, shell: 'sh' as const, arch: 'amd64' };
const DEBIAN: ServerPlatform = {
  ...base,
  family: 'linux',
  distro: 'debian',
  version: '12',
  pretty: 'Debian GNU/Linux 12 (bookworm)',
  init: 'systemd',
  pm: 'apt',
  sudo: 'sudo',
};
const ALPINE: ServerPlatform = {
  ...base,
  family: 'linux',
  distro: 'alpine',
  version: '3.20.3',
  pretty: 'Alpine Linux v3.20',
  init: 'openrc',
  pm: 'apk',
  busybox: true,
};
const FREEBSD: ServerPlatform = {
  ...base,
  family: 'freebsd',
  distro: 'freebsd',
  version: '14.1-RELEASE',
  pretty: 'FreeBSD 14.1-RELEASE',
  init: 'bsdrc',
  pm: 'pkg',
  shell: 'csh',
};
const WINDOWS: ServerPlatform = {
  ...base,
  family: 'windows',
  distro: 'windows',
  version: '10.0.20348',
  pretty: 'Windows Server 2022 Datacenter',
  init: 'windows',
  pm: 'winget',
  shell: 'powershell',
};
// Linux without a known package manager and with runit (e.g. Void without xbps support).
const VOID: ServerPlatform = {
  ...base,
  family: 'linux',
  distro: 'void',
  version: '',
  pretty: 'Void Linux',
  init: 'runit',
  pm: '',
};

const on = (p: ServerPlatform, features: Feature[]) =>
  Object.fromEntries(features.map((f) => [f, supports(p, f)]));

describe('supports', () => {
  const F: Feature[] = [
    'docker',
    'firewall',
    'services',
    'updates',
    'ssl',
    'two-factor',
    'users',
    'ssh-port',
    'schedule',
    'git',
    'panel',
    'runtimes',
    'webserver',
    'notes',
  ];

  test('debian 12 supports everything listed', () => {
    expect(Object.values(on(DEBIAN, F)).every(Boolean)).toBe(true);
  });

  test('alpine: all but two-factor (apk is not apt/dnf/yum)', () => {
    expect(on(ALPINE, F)).toEqual({
      ...Object.fromEntries(F.map((f) => [f, true])),
      'two-factor': false,
    });
  });

  test('freebsd', () => {
    expect(on(FREEBSD, F)).toEqual({
      docker: false,
      firewall: false,
      services: true,
      updates: true,
      ssl: false,
      'two-factor': false,
      users: true,
      'ssh-port': true,
      schedule: true,
      git: true,
      panel: false,
      runtimes: false,
      webserver: true,
      notes: true,
    });
  });

  test('windows', () => {
    expect(on(WINDOWS, F)).toEqual({
      docker: true,
      firewall: false,
      services: true,
      updates: true,
      ssl: false,
      'two-factor': false,
      users: false,
      'ssh-port': false,
      schedule: false,
      git: false,
      panel: false,
      runtimes: false,
      webserver: false,
      notes: true,
    });
  });

  test('linux without a known package manager or init', () => {
    expect(supports(VOID, 'updates')).toBe(false);
    expect(supports(VOID, 'ssl')).toBe(false);
    expect(supports(VOID, 'services')).toBe(false);
    expect(supports(VOID, 'docker')).toBe(true);
    expect(supports(VOID, 'panel')).toBe(true);
  });

  test('unknown platform counts as Linux: everything allowed', () => {
    expect(supports(undefined, 'firewall')).toBe(true);
    expect(supports(undefined, 'two-factor')).toBe(true);
  });
});

describe('unsupportedText', () => {
  test('names the system', () => {
    expect(unsupportedText(WINDOWS)).toMatch(/Windows Server 2022 Datacenter/);
    expect(unsupportedText(undefined)).toMatch(/этой системе|this system/);
  });
});
