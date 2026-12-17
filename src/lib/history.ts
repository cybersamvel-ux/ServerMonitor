/**
 * Long metrics history kept by the agent (0.3.1+): charts, the period
 * report (peaks, downtime, traffic, events) and availability.
 */
import type { AlertEvent } from './alerts';
import { plural } from './format';
import { formatBytes } from './metrics';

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
  { key: '24', label: 'Сутки', hours: 24 },
  { key: '168', label: 'Неделя', hours: 168 },
  { key: '720', label: 'Месяц', hours: 720 },
] as const;

export function when(ts: number) {
  return new Date(ts * 1000).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function duration(sec: number) {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} ч${m % 60 ? ` ${m % 60} мин` : ''}`;
  return `${Math.round(h / 24)} дн.`;
}

/** How much of the requested period the agent has data for (new agents start empty). */
export function coverage(s: HistSummary, now: number, hours: number) {
  if (!s.from) return 0;
  return Math.min(1, (now - s.from) / (hours * 3600));
}

export function uptimeColor(pct: number) {
  return pct >= 99.9 ? '#34C759' : pct >= 99 ? '#FF9500' : '#FF3B30';
}

/** Alert events of the period grouped by rule, most frequent first. */
export function eventCounts(events: AlertEvent[], fromMs: number) {
  const m = new Map<string, number>();
  for (const e of events)
    if (e.ts >= fromMs && e.state !== 'resolved') m.set(e.ruleName, (m.get(e.ruleName) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/** Plain-text report to share (messenger, e-mail). */
export function reportText(
  name: string,
  periodLabel: string,
  s: HistSummary,
  events: [string, number][],
) {
  const lines = [`${name} — отчёт за ${periodLabel.toLowerCase()}`, ''];
  lines.push(`Доступность: ${s.uptimePct.toFixed(2).replace('.', ',')}%`);
  if (s.downtimes.length)
    lines.push(
      `Простои: ${s.downtimes
        .map((d) => `${when(d.from)} — ${duration(d.to - d.from)}`)
        .join('; ')}`,
    );
  lines.push(
    `CPU: в среднем ${s.cpuAvg}%, пик ${s.cpuPeak.v}% (${when(s.cpuPeak.ts)})`,
    `Память: в среднем ${s.memAvg}%, пик ${s.memPeak.v}%`,
    `Нагрузка: пик ${s.loadPeak.v} (${when(s.loadPeak.ts)})`,
    `Диск /: ${s.diskFrom}% → ${s.diskTo}%`,
    `Трафик: ↓ ${formatBytes(s.rxBytes)}, ↑ ${formatBytes(s.txBytes)}`,
  );
  const total = events.reduce((a, [, n]) => a + n, 0);
  lines.push(
    total
      ? `Алерты: ${total} ${plural(total, 'раз', 'раза', 'раз')} — ${events
          .map(([r, n]) => `${r} ×${n}`)
          .join(', ')}`
      : 'Алертов не было',
  );
  return lines.join('\n');
}
