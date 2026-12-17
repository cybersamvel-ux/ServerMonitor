/**
 * Long metrics history kept by the agent (0.3.1+): charts, the period
 * report (peaks, downtime, traffic, events) and availability.
 */
import type { AlertEvent } from './alerts';
import { formatBytes } from './metrics';
import { isEn, locale, pl, tr } from './i18n';

export const HISTORY_MIN_AGENT = '0.3.1';

/** [ts sec, cpu %, cpu max %, mem %, disk %, load max, rx B/s, tx B/s] */
export type HistPoint = [number, number, number, number, number, number, number, number];

export type Peak = { v: number; ts: number };

export type HistSummary = {
  from: number;
  to: number;
  covered: number;
  uptimePct: number;
  downtimes: { from: number; to: number }[];
  cpuAvg: number;
  cpuPeak: Peak;
  memAvg: number;
  memPeak: Peak;
  loadPeak: Peak;
  diskFrom: number;
  diskTo: number;
  rxBytes: number;
  txBytes: number;
  boots?: number[];
};

export type History = { now: number; step: number; summary: HistSummary; points?: HistPoint[] };

export const PERIODS = [
  { key: '24', label: tr('Сутки', 'Day'), hours: 24 },
  { key: '168', label: tr('Неделя', 'Week'), hours: 168 },
  { key: '720', label: tr('Месяц', 'Month'), hours: 720 },
] as const;

export function when(ts: number) {
  return new Date(ts * 1000).toLocaleString(locale, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function duration(sec: number) {
  const m = Math.round(sec / 60);
  if (m < 60) return tr(`${m} мин`, `${m} min`);
  const h = Math.floor(m / 60);
  if (h < 48)
    return tr(`${h} ч${m % 60 ? ` ${m % 60} мин` : ''}`, `${h} h${m % 60 ? ` ${m % 60} min` : ''}`);
  return tr(`${Math.round(h / 24)} дн.`, `${Math.round(h / 24)} d`);
}

/** How much of the requested period the agent has data for (new agents start empty). */
export function coverage(s: HistSummary, now: number, hours: number) {
  if (!s.from) return 0;
  return Math.min(1, (now - s.from) / (hours * 3600));
}

export function uptimeColor(pct: number) {
  return pct >= 99.9 ? '#34C759' : pct >= 99 ? '#FF9500' : '#FF3B30';
}

/** English names of the agent's default rules (their stored names are Russian). */
const DEFAULT_NAMES_EN: Record<string, string> = {
  'default-cpu': 'High CPU load',
  'default-memory': 'Memory running out',
  'default-disk': 'Disk almost full',
  'default-container-down': 'Container crashed',
  'default-traffic-quota': 'Traffic running out',
  'default-container-unhealthy': 'Container unhealthy',
  'default-ssl': 'SSL certificate expiring',
  'default-login-new': 'Login from a new address',
  'default-security-updates': 'Security updates not installed',
  'default-inodes': 'Inodes running out',
  'default-disk-days': 'Disk will fill up soon',
  'default-disk-health': 'Disk problem',
  'default-site-down': 'Site not responding',
};

function eventRuleName(e: AlertEvent) {
  return (isEn && DEFAULT_NAMES_EN[e.ruleId]) || e.ruleName;
}

/** Alert events of the period grouped by rule, most frequent first. */
export function eventCounts(events: AlertEvent[], fromMs: number) {
  const m = new Map<string, number>();
  for (const e of events)
    if (e.ts >= fromMs && e.state !== 'resolved')
      m.set(eventRuleName(e), (m.get(eventRuleName(e)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/** Plain-text report to share (messenger, e-mail). */
export function reportText(
  name: string,
  periodLabel: string,
  s: HistSummary,
  events: [string, number][],
) {
  const lines = [
    tr(
      `${name} — отчёт за ${periodLabel.toLowerCase()}`,
      `${name} — ${periodLabel.toLowerCase()} report`,
    ),
    '',
  ];
  lines.push(
    tr(
      `Доступность: ${s.uptimePct.toFixed(2).replace('.', ',')}%`,
      `Availability: ${s.uptimePct.toFixed(2)}%`,
    ),
  );
  if (s.downtimes.length)
    lines.push(
      `${tr('Простои', 'Downtime')}: ${s.downtimes
        .map((d) => `${when(d.from)} — ${duration(d.to - d.from)}`)
        .join('; ')}`,
    );
  lines.push(
    tr(
      `CPU: в среднем ${s.cpuAvg}%, пик ${s.cpuPeak.v}% (${when(s.cpuPeak.ts)})`,
      `CPU: avg ${s.cpuAvg}%, peak ${s.cpuPeak.v}% (${when(s.cpuPeak.ts)})`,
    ),
    tr(
      `Память: в среднем ${s.memAvg}%, пик ${s.memPeak.v}%`,
      `Memory: avg ${s.memAvg}%, peak ${s.memPeak.v}%`,
    ),
    tr(
      `Нагрузка: пик ${s.loadPeak.v} (${when(s.loadPeak.ts)})`,
      `Load: peak ${s.loadPeak.v} (${when(s.loadPeak.ts)})`,
    ),
    `${tr('Диск', 'Disk')} /: ${s.diskFrom}% → ${s.diskTo}%`,
    `${tr('Трафик', 'Traffic')}: ↓ ${formatBytes(s.rxBytes)}, ↑ ${formatBytes(s.txBytes)}`,
  );
  const total = events.reduce((a, [, n]) => a + n, 0);
  lines.push(
    total
      ? `${tr('Алерты', 'Alerts')}: ${total} ${pl(total, 'раз', 'раза', 'раз', 'time', 'times')} — ${events
          .map(([r, n]) => `${r} ×${n}`)
          .join(', ')}`
      : tr('Алертов не было', 'No alerts'),
  );
  return lines.join('\n');
}
