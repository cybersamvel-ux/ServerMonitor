/**
 * End of support for common server distributions: after this date the
 * vendor no longer ships security updates for the release (free support;
 * paid extensions like Ubuntu Pro ESM are noted separately).
 * Dates are the vendors' published ones; update the table with new releases.
 */

import { isEn, tr } from './i18n';
import type { ServerPlatform } from './platform';

type Eol = { until: string; note?: string; next?: string };

const UBUNTU: Record<string, Eol> = {
  '16.04': {
    until: '2021-04-30',
    note: tr('с Ubuntu Pro — до 2026 г.', 'with Ubuntu Pro — until 2026'),
    next: '24.04',
  },
  '18.04': {
    until: '2023-05-31',
    note: tr('с Ubuntu Pro — до 2028 г.', 'with Ubuntu Pro — until 2028'),
    next: '24.04',
  },
  '20.04': {
    until: '2025-05-31',
    note: tr('с Ubuntu Pro — до 2030 г.', 'with Ubuntu Pro — until 2030'),
    next: '24.04',
  },
  '22.04': {
    until: '2027-06-01',
    note: tr('с Ubuntu Pro — до 2032 г.', 'with Ubuntu Pro — until 2032'),
    next: '24.04',
  },
  '24.04': {
    until: '2029-05-31',
    note: tr('с Ubuntu Pro — до 2034 г.', 'with Ubuntu Pro — until 2034'),
  },
  '23.10': { until: '2024-07-11', next: '24.04' },
  '24.10': { until: '2025-07-10', next: '24.04' },
  '25.04': { until: '2026-01-15', next: '26.04' },
  '25.10': { until: '2026-07-09', next: '26.04' },
  '26.04': {
    until: '2031-05-31',
    note: tr('с Ubuntu Pro — до 2036 г.', 'with Ubuntu Pro — until 2036'),
  },
};

const DEBIAN: Record<string, Eol> = {
  '9': { until: '2022-06-30', next: '12' },
  '10': { until: '2024-06-30', next: '12' },
  '11': {
    until: '2026-08-31',
    note: tr('последние 2 года — Debian LTS', 'last 2 years via Debian LTS'),
    next: '12',
  },
  '12': {
    until: '2028-06-30',
    note: tr('последние 2 года — Debian LTS', 'last 2 years via Debian LTS'),
  },
  '13': {
    until: '2030-06-30',
    note: tr('последние 2 года — Debian LTS', 'last 2 years via Debian LTS'),
  },
};

// RHEL and rebuilds share the lifecycle.
const EL: Record<string, Eol> = {
  '7': { until: '2024-06-30', next: '9' },
  '8': { until: '2029-05-31' },
  '9': { until: '2032-05-31' },
  '10': { until: '2035-05-31' },
};

const CENTOS: Record<string, Eol> = {
  '7': {
    until: '2024-06-30',
    next: tr('AlmaLinux или Rocky Linux 9', 'AlmaLinux or Rocky Linux 9'),
  },
  '8': {
    until: '2021-12-31',
    next: tr('AlmaLinux или Rocky Linux 9', 'AlmaLinux or Rocky Linux 9'),
  },
};
const CENTOS_STREAM: Record<string, Eol> = {
  '8': { until: '2024-05-31', next: 'CentOS Stream 9' },
  '9': { until: '2027-05-31' },
  '10': { until: '2030-01-01' },
};

const FEDORA: Record<string, Eol> = {
  '38': { until: '2024-05-21' },
  '39': { until: '2024-11-26' },
  '40': { until: '2025-05-13' },
  '41': { until: '2025-12-15' },
  '42': { until: '2026-05-13' },
  '43': { until: '2026-12-09' },
  '44': { until: '2027-05-19' },
};

const AMAZON: Record<string, Eol> = {
  '2': { until: '2026-06-30', next: 'Amazon Linux 2023' },
  '2023': { until: '2029-06-30' },
};

const ALPINE: Record<string, Eol> = {
  '3.14': { until: '2023-05-01', next: '3.22' },
  '3.15': { until: '2023-11-01', next: '3.22' },
  '3.16': { until: '2024-05-23', next: '3.22' },
  '3.17': { until: '2024-11-22', next: '3.22' },
  '3.18': { until: '2025-05-09', next: '3.22' },
  '3.19': { until: '2025-11-01' },
  '3.20': { until: '2026-04-01' },
  '3.21': { until: '2026-11-01' },
  '3.22': { until: '2027-05-01' },
  '3.23': { until: '2027-11-01' },
  // Two years after the May 2026 release; exact day not published yet.
  '3.24': { until: '2028-04-30' },
};

const LEAP: Record<string, Eol> = {
  '15.3': { until: '2022-12-31', next: 'Leap 15.6' },
  '15.4': { until: '2023-12-07', next: 'Leap 15.6' },
  '15.5': { until: '2024-12-31', next: 'Leap 15.6' },
  // Extended from the end of 2025.
  '15.6': { until: '2026-04-30', next: 'Leap 16.0' },
  // About two years after the October 2025 release.
  '16.0': { until: '2027-10-31' },
};

// SLES: general support of the major version (the latest service pack).
const SLES: Record<string, Eol> = {
  '12': {
    until: '2024-10-31',
    note: tr('с LTSS — до 2027 г.', 'with LTSS — until 2027'),
    next: 'SLES 15',
  },
  '15': {
    until: '2031-07-31',
    note: tr('для последнего сервис-пака', 'for the latest service pack'),
  },
};

// FreeBSD: each minor release, and the branch as a fallback.
const FREEBSD: Record<string, Eol> = {
  '12.4': { until: '2023-12-31', next: '14.3' },
  '13.2': { until: '2024-06-30', next: '14.3' },
  '13.3': { until: '2024-12-31', next: '14.3' },
  '13.4': { until: '2025-06-30', next: '13.5' },
  '13.5': { until: '2026-04-30', next: '14.3' },
  '14.0': { until: '2024-09-30', next: '14.3' },
  '14.1': { until: '2025-03-31', next: '14.3' },
  '14.2': { until: '2025-09-30', next: '14.3' },
  '14.3': { until: '2026-06-30' },
  '12': { until: '2023-12-31', next: '14' },
  '13': { until: '2026-04-30', next: '14' },
  '14': { until: '2028-11-30' },
  // Approximate: the 15 branch is expected to last about four years.
  '15': { until: '2029-12-31' },
};

// Windows Server: extended support end; mainstream end in the note.
const WINDOWS_SERVER: Record<string, Eol & { name: string }> = {
  '9200': {
    name: 'Windows Server 2012',
    until: '2023-10-10',
    note: tr('платные ESU — до октября 2026 г.', 'paid ESU — until October 2026'),
    next: 'Windows Server 2025',
  },
  '9600': {
    name: 'Windows Server 2012 R2',
    until: '2023-10-10',
    note: tr('платные ESU — до октября 2026 г.', 'paid ESU — until October 2026'),
    next: 'Windows Server 2025',
  },
  '14393': {
    name: 'Windows Server 2016',
    until: '2027-01-12',
    note: tr('основная поддержка закончилась в 2022 г.', 'mainstream support ended in 2022'),
    next: 'Windows Server 2025',
  },
  '17763': {
    name: 'Windows Server 2019',
    until: '2029-01-09',
    note: tr('основная поддержка закончилась в 2024 г.', 'mainstream support ended in 2024'),
  },
  '20348': {
    name: 'Windows Server 2022',
    until: '2031-10-14',
    note: tr('основная поддержка — до 13.10.2026', 'mainstream support until 2026-10-13'),
  },
  '26100': {
    name: 'Windows Server 2025',
    until: '2034-11-14',
    note: tr('основная поддержка — до 13.11.2029', 'mainstream support until 2029-11-13'),
  },
};

// Windows client (Home/Pro servicing; Enterprise lasts longer).
const WINDOWS_CLIENT: Record<string, Eol & { name: string }> = {
  '19044': { name: 'Windows 10 21H2', until: '2023-06-13', next: 'Windows 11' },
  '19045': {
    name: 'Windows 10 22H2',
    until: '2025-10-14',
    note: tr('платные ESU — до октября 2026 г.', 'paid ESU — until October 2026'),
    next: 'Windows 11',
  },
  '22621': { name: 'Windows 11 22H2', until: '2024-10-08', next: 'Windows 11 24H2' },
  '22631': { name: 'Windows 11 23H2', until: '2025-11-11', next: 'Windows 11 25H2' },
  '26100': { name: 'Windows 11 24H2', until: '2026-10-13', next: 'Windows 11 25H2' },
  '26200': { name: 'Windows 11 25H2', until: '2027-10-12' },
};

/** Rolling releases: no end of life as long as the system keeps updating. */
const ROLLING: Record<string, string> = {
  arch: 'Arch Linux',
  archarm: 'Arch Linux ARM',
  manjaro: 'Manjaro',
  'manjaro-arm': 'Manjaro ARM',
  endeavouros: 'EndeavourOS',
  'opensuse-tumbleweed': 'openSUSE Tumbleweed',
  'opensuse-slowroll': 'openSUSE Slowroll',
  gentoo: 'Gentoo',
  void: 'Void Linux',
};

export type OsSupport = {
  /** "Ubuntu 22.04". */
  name: string;
  /** End of free security support (ms); Infinity for rolling releases. */
  until: number;
  note?: string;
  next?: string;
  state: 'ok' | 'soon' | 'ended';
  daysLeft: number;
  /** Rolling release: no end date. */
  rolling?: boolean;
};

/**
 * id/version from /etc/os-release (or the detected platform) → support info,
 * or null for unknown releases. `pretty` tells Windows Server from client
 * builds that share a build number.
 */
export function osSupport(
  id: string,
  version: string,
  now = Date.now(),
  pretty = '',
): OsSupport | null {
  id = id.toLowerCase().replace(/"/g, '');
  version = version.replace(/"/g, '');
  const major = version.split('.')[0];
  const minor = version.split('.').slice(0, 2).join('.');
  if (ROLLING[id])
    return {
      name: ROLLING[id],
      until: Number.POSITIVE_INFINITY,
      daysLeft: Number.POSITIVE_INFINITY,
      state: 'ok',
      rolling: true,
    };
  let table: Record<string, Eol> | null = null;
  let key = version;
  let name = '';
  switch (id) {
    case 'ubuntu':
      table = UBUNTU;
      key = minor;
      name = `Ubuntu ${key}`;
      break;
    case 'debian':
    case 'raspbian':
      table = DEBIAN;
      key = major;
      name = `${id === 'raspbian' ? 'Raspberry Pi OS' : 'Debian'} ${major}`;
      break;
    case 'rhel':
    case 'almalinux':
    case 'rocky':
    case 'ol':
      table = id === 'ol' && major === '7' ? { '7': { until: '2024-12-31', next: '9' } } : EL;
      key = major;
      name = `${{ rhel: 'RHEL', almalinux: 'AlmaLinux', rocky: 'Rocky Linux', ol: 'Oracle Linux' }[id]} ${major}`;
      break;
    case 'centos':
      // CentOS Stream reports ID=centos with VERSION_ID=9 and NAME "CentOS Stream".
      table = major === '7' || (major === '8' && !/stream/i.test(pretty)) ? CENTOS : CENTOS_STREAM;
      key = major;
      name = `CentOS ${table === CENTOS_STREAM ? 'Stream ' : ''}${major}`;
      break;
    case 'fedora':
      table = FEDORA;
      key = major;
      name = `Fedora ${major}`;
      break;
    case 'amzn':
      table = AMAZON;
      key = major;
      name = `Amazon Linux ${major}`;
      break;
    case 'alpine':
      table = ALPINE;
      key = minor;
      name = `Alpine ${key}`;
      break;
    case 'opensuse-leap':
      table = LEAP;
      key = minor;
      name = `openSUSE Leap ${key}`;
      break;
    case 'sles':
    case 'sled':
      table = SLES;
      key = major;
      name = `SLES ${major}`;
      break;
    case 'freebsd': {
      // "14.1-RELEASE-p6" or "14.1".
      const rel = version.match(/^(\d+)\.(\d+)/);
      if (!rel) return null;
      table = FREEBSD;
      key = FREEBSD[`${rel[1]}.${rel[2]}`] ? `${rel[1]}.${rel[2]}` : rel[1];
      name = `FreeBSD ${key}`;
      break;
    }
    case 'windows': {
      // Version "10.0.20348": the build tells the release.
      const build = version.split('.')[2] ?? '';
      const w = (/server/i.test(pretty) ? WINDOWS_SERVER : WINDOWS_CLIENT)[build];
      if (!w) return null;
      table = { [build]: w };
      key = build;
      name = w.name;
      break;
    }
  }
  const e = table?.[key];
  if (!e) return null;
  const until = Date.parse(`${e.until}T23:59:59Z`);
  const daysLeft = Math.floor((until - now) / 86_400_000);
  return {
    name,
    until,
    note: e.note,
    next: e.next,
    daysLeft,
    state: daysLeft < 0 ? 'ended' : daysLeft < 180 ? 'soon' : 'ok',
  };
}

/** Support info from the detected platform (distro + version, Windows build). */
export function osSupportFor(
  p: Pick<ServerPlatform, 'distro' | 'version' | 'pretty'> | undefined,
  now = Date.now(),
): OsSupport | null {
  if (!p) return null;
  return osSupport(p.distro, p.version, now, p.pretty);
}

const MONTHS = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];

export function supportDate(s: OsSupport) {
  const d = new Date(s.until);
  if (isEn)
    return d.toLocaleDateString('en-US', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function supportText(s: OsSupport) {
  if (s.rolling)
    return tr(
      'Плавающий выпуск: срока поддержки нет, пока система обновляется',
      'Rolling release: no end of support as long as the system keeps updating',
    );
  return s.state === 'ended'
    ? tr(`Поддержка закончилась ${supportDate(s)}`, `Support ended on ${supportDate(s)}`)
    : tr(
        `Обновления безопасности до ${supportDate(s)}`,
        `Security updates until ${supportDate(s)}`,
      );
}
