/**
 * End of support for common server distributions: after this date the
 * vendor no longer ships security updates for the release (free support;
 * paid extensions like Ubuntu Pro ESM are noted separately).
 * Dates are the vendors' published ones; update the table with new releases.
 */

import { isEn, tr } from './i18n';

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
  '3.17': { until: '2024-11-22' },
  '3.18': { until: '2025-05-09' },
  '3.19': { until: '2025-11-01' },
  '3.20': { until: '2026-04-01' },
  '3.21': { until: '2026-11-01' },
  '3.22': { until: '2027-05-01' },
  '3.23': { until: '2027-11-01' },
};

export type OsSupport = {
  /** "Ubuntu 22.04". */
  name: string;
  until: number;
  note?: string;
  next?: string;
  state: 'ok' | 'soon' | 'ended';
  daysLeft: number;
};

/** id/version from /etc/os-release → support info, or null for unknown releases. */
export function osSupport(id: string, version: string, now = Date.now()): OsSupport | null {
  id = id.toLowerCase().replace(/"/g, '');
  version = version.replace(/"/g, '');
  const major = version.split('.')[0];
  let table: Record<string, Eol> | null = null;
  let key = version;
  let name = '';
  switch (id) {
    case 'ubuntu':
      table = UBUNTU;
      key = version.split('.').slice(0, 2).join('.');
      name = `Ubuntu ${key}`;
      break;
    case 'debian':
      table = DEBIAN;
      key = major;
      name = `Debian ${major}`;
      break;
    case 'rhel':
    case 'almalinux':
    case 'rocky':
    case 'ol':
      table = EL;
      key = major;
      name = `${{ rhel: 'RHEL', almalinux: 'AlmaLinux', rocky: 'Rocky Linux', ol: 'Oracle Linux' }[id]} ${major}`;
      break;
    case 'centos':
      // CentOS Stream reports ID=centos with VERSION_ID=9 and NAME "CentOS Stream".
      table = major === '8' || major === '7' ? CENTOS : CENTOS_STREAM;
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
      key = version.split('.').slice(0, 2).join('.');
      name = `Alpine ${key}`;
      break;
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
  return s.state === 'ended'
    ? tr(`Поддержка закончилась ${supportDate(s)}`, `Support ended on ${supportDate(s)}`)
    : tr(
        `Обновления безопасности до ${supportDate(s)}`,
        `Security updates until ${supportDate(s)}`,
      );
}
