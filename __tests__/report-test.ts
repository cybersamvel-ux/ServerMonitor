import type { AlertEvent } from '@/lib/alerts';
import type { HistPoint, History, HistSummary } from '@/lib/history';
import {
  buildReport,
  chartPaths,
  outagesOf,
  outageText,
  reportFileName,
  reportPicture,
  reportText,
  uptimeText,
} from '@/lib/report';

const NOW = 1_797_665_864;
const DAY = 86_400;
const point = (ts: number, v = 10): HistPoint => [ts, v, v, v, v, 1, 100, 50];

const summary = (o: Partial<HistSummary> = {}): HistSummary => ({
  from: NOW - 7 * DAY,
  to: NOW - 60,
  covered: 7 * DAY,
  uptimePct: 100,
  downtimes: [],
  cpuAvg: 1.7,
  cpuPeak: { v: 100, ts: NOW - DAY },
  memAvg: 16.8,
  memPeak: { v: 22.4, ts: NOW - DAY },
  loadPeak: { v: 6.2, ts: NOW - DAY },
  diskFrom: 50.7,
  diskTo: 67.3,
  rxBytes: 2_267_091_600,
  txBytes: 1_407_287_700,
  ...o,
});
const event = (ago: number, name = 'CPU') =>
  ({
    id: `${ago}`,
    ruleId: 'r',
    ruleName: name,
    state: 'firing',
    value: 1,
    ts: (NOW - ago) * 1000,
    message: '',
  }) as AlertEvent;
const report = (s: HistSummary, events: AlertEvent[] | null = [], clearedAt?: number) =>
  buildReport({
    name: 'web',
    hours: 168,
    title: 'за неделю',
    history: {
      now: NOW,
      step: 300,
      summary: s,
      points: Array.from({ length: 100 }, (_, i) => point(s.from + i * 600)),
    } as History,
    events,
    clearedAt,
  });

test('downtime never reads as 100%', () => {
  const d = [{ from: NOW - 900, to: NOW - 60 }];
  expect(uptimeText(summary())).toBe('100%');
  expect(uptimeText(summary({ downtimes: d }))).toMatch(/^99[.,]99%$/);
});

test('a reboot inside a downtime is one entry, others stand alone, newest first', () => {
  const s = summary({
    downtimes: [
      { from: NOW - 5000, to: NOW - 4000 },
      { from: NOW - 1000, to: NOW },
    ],
    boots: [NOW - 4200],
  });
  const list = outagesOf(s, NOW);
  expect(list.map((o) => [o.from, o.boot, o.ongoing])).toEqual([
    [NOW - 1000, false, true],
    [NOW - 5000, true, false],
  ]);
  expect(outagesOf(summary({ boots: [NOW - 99] }), NOW)).toHaveLength(1);
  expect(new Set(list.map(outageText)).size).toBe(2);
});

test('alerts: unknown is not «none», cleared ones are left out and said so', () => {
  expect(report(summary(), null).alerts.counts).toBeNull();
  expect(reportText(report(summary(), null))).not.toMatch(/алерт|alert/i);
  const r = report(summary(), [event(5000), event(100)], (NOW - 1000) * 1000);
  expect(r.alerts.total).toBe(1);
  expect(r.alerts.note).toBeTruthy();
  expect(report(summary(), [event(8 * DAY)]).alerts).toEqual({ counts: [], total: 0 });
});

test('the line breaks where there was no data', () => {
  const pts = [0, 300, 600, 9000, 9300].map((t) => point(NOW - 10_000 + t));
  const { line, area } = chartPaths(
    { points: pts, from: NOW - 10_000, now: NOW },
    (p) => p[1],
    100,
    300,
    60,
  );
  expect(line.match(/M/g)).toHaveLength(2);
  expect(area.match(/Z/g)).toHaveLength(2);
  expect(chartPaths({ points: [], from: 0, now: 1 }, (p) => p[1], 1, 9, 9).line).toBe('');
});

test('everything in the picture stays inside the sheet', () => {
  const many = Array.from({ length: 12 }, (_, i) =>
    event(i + 1, `Очень длинное правило ${i} `.repeat(4)),
  );
  const downtimes = Array.from({ length: 9 }, (_, i) => ({
    from: NOW - (i + 1) * 9000,
    to: NOW - (i + 1) * 9000 + 3000,
  }));
  const p = reportPicture(report(summary({ downtimes, uptimePct: 95.5 }), many));
  for (const s of p.shapes) {
    expect(s.y).toBeLessThanOrEqual(p.height);
    if (s.t === 'rect') {
      expect(s.x + s.w).toBeLessThanOrEqual(p.width);
      expect(s.y + s.h).toBeLessThanOrEqual(p.height);
    }
    if (s.t === 'text') expect(s.s.length * s.size * 0.56).toBeLessThanOrEqual(p.width);
  }
});

test('file name is safe for any server name', () => {
  expect(reportFileName('A chat / main', NOW)).toMatch(/^report_A_chat_main_\d{4}-\d\d-\d\d\.png$/);
  expect(reportFileName('шлюз', NOW)).toMatch(/^report_server_/);
});
