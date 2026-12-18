import { supportedText, supportsInstall } from '@/lib/panel-install';
import type { ServerPlatform } from '@/lib/platform';

// VERSION_ID values as /etc/os-release has them on real systems.
const linux = (
  distro: string,
  version: string,
  extra: Partial<ServerPlatform> = {},
): ServerPlatform => ({
  family: 'linux',
  distro,
  version,
  pretty: `${distro} ${version}`,
  init: 'systemd',
  pm: 'apt',
  arch: 'amd64',
  shell: 'sh',
  detectedAt: 0,
  ...extra,
});

describe('supportsInstall', () => {
  test('ubuntu matches the exact VERSION_ID, LTS only', () => {
    expect(supportsInstall('hestia', linux('ubuntu', '22.04'))).toBe(true);
    expect(supportsInstall('hestia', linux('ubuntu', '24.04'))).toBe(true);
    expect(supportsInstall('hestia', linux('ubuntu', '20.04'))).toBe(false);
    // Interim release with the same major as an LTS.
    expect(supportsInstall('hestia', linux('ubuntu', '24.10'))).toBe(false);
    expect(supportsInstall('cpanel', linux('ubuntu', '22.04'))).toBe(true);
    expect(supportsInstall('cpanel', linux('ubuntu', '24.04'))).toBe(false);
    // Bare major is not an ubuntu VERSION_ID.
    expect(supportsInstall('hestia', linux('ubuntu', '22'))).toBe(false);
  });

  test('other distros match the major version', () => {
    expect(supportsInstall('hestia', linux('debian', '12'))).toBe(true);
    expect(supportsInstall('hestia', linux('debian', '11'))).toBe(false);
    expect(supportsInstall('aapanel', linux('rocky', '9.4', { pm: 'dnf' }))).toBe(true);
    expect(supportsInstall('ispmanager', linux('rocky', '9.4', { pm: 'dnf' }))).toBe(false);
    expect(supportsInstall('ispmanager', linux('almalinux', '10.0', { pm: 'dnf' }))).toBe(true);
    expect(supportsInstall('fastpanel', linux('centos', '7', { pm: 'yum' }))).toBe(true);
    expect(supportsInstall('webmin', linux('opensuse-leap', '15.6', { pm: 'zypper' }))).toBe(true);
    expect(supportsInstall('webmin', linux('fedora', '41', { pm: 'dnf' }))).toBe(true);
    expect(supportsInstall('virtualmin', linux('rhel', '9.5', { pm: 'dnf' }))).toBe(true);
  });

  test('unknown distro, missing VERSION_ID, non-Linux, no platform', () => {
    // Debian testing/sid has no VERSION_ID.
    expect(supportsInstall('webmin', linux('debian', ''))).toBe(false);
    // Distros only matching by ID_LIKE are not accepted.
    expect(supportsInstall('webmin', linux('raspbian', '12', { like: ['debian'] }))).toBe(false);
    expect(supportsInstall('webmin', linux('ol', '9.4', { like: ['fedora'], pm: 'dnf' }))).toBe(
      false,
    );
    expect(supportsInstall('webmin', linux('alpine', '3.20.3', { pm: 'apk' }))).toBe(false);
    expect(
      supportsInstall('webmin', {
        ...linux('freebsd', '14.1-RELEASE'),
        family: 'freebsd',
        pm: 'pkg',
      }),
    ).toBe(false);
    expect(supportsInstall('webmin', undefined)).toBe(false);
  });
});

describe('supportedText', () => {
  test('lists distros and versions in order', () => {
    expect(supportedText('hestia')).toBe('debian 12, 13; ubuntu 22.04, 24.04, 26.04');
    expect(supportedText('cpanel')).toBe('almalinux 8, 9; rocky 8, 9; ubuntu 22.04');
  });

  test('every panel has a non-empty list', () => {
    for (const p of [
      'hestia',
      'fastpanel',
      'aapanel',
      'cyberpanel',
      'virtualmin',
      'webmin',
      'ispmanager',
      'plesk',
      'cpanel',
    ] as const)
      expect(supportedText(p)).toMatch(/^[a-z-]+ \d/);
  });
});
