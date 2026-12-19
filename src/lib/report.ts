/**
 * The report of a server for a day, week or month: one model behind the screen,
 * the text and the picture, so that all three say the same.
 */
import type { AlertEvent } from './alerts';
import {
  duration,
  eventCounts,
  eventsTruncated,
  uptimeColor,
  when,
  type HistPoint,
  type HistSummary,
  type History,
} from './history';
import { isEn, locale, pl, tr } from './i18n';
import { formatBytes } from './metrics';

const num = (v: number) => String(v).replace('.', isEn ? '.' : ',');

export const times = (n: number) => `${n} ${pl(n, 'раз', 'раза', 'раз', 'time', 'times')}`;
const outagesWord = (n: number) =>
  `${n} ${pl(n, 'простой', 'простоя', 'простоев', 'outage', 'outages')}`;
const more = (n: number) => tr(`и ещё ${n}`, `and ${n} more`);

/** Never «100%» when there was downtime. */
export function uptimeText(s: HistSummary) {
  const pct = s.downtimes.length ? Math.min(s.uptimePct, 99.99) : s.uptimePct;
  return `${num(+pct.toFixed(2))}%`;
}

export type Outage = { from: number; to?: number; boot: boolean; ongoing: boolean };

/** Downtime and reboots in one list, newest first; a reboot inside a downtime is one entry. */
export function outagesOf(s: HistSummary, now: number): Outage[] {
  const boots = [...(s.boots ?? [])];
  const list: Outage[] = s.downtimes.map((d) => {
    // The first point after a start comes within about five minutes.
    const i = boots.findIndex((b) => b >= d.from - 60 && b <= d.to + 600);
    if (i >= 0) boots.splice(i, 1);
    return { from: d.from, to: d.to, boot: i >= 0, ongoing: d.to >= now };
  });
  for (const b of boots) list.push({ from: b, boot: true, ongoing: false });
  return list.sort((a, b) => b.from - a.from);
}

export function outageText(o: Outage) {
  if (!o.to) return tr('Перезагрузка', 'Reboot');
  const t = duration(o.to - o.from);
  if (o.ongoing) return tr(`Нет данных уже ${t}`, `No data for ${t} so far`);
  return o.boot
    ? tr(`Перезагрузка, не работал ${t}`, `Reboot, down for ${t}`)
    : tr(`Не было данных ${t}`, `No data for ${t}`);
}

export type Report = {
  name: string;
  /** «за неделю». */
  title: string;
  /** Data starts here: the period's start or when the agent began to collect. */
  from: number;
  now: number;
  /** The agent has less than the whole period. */
  partial: boolean;
  summary: HistSummary;
  points: HistPoint[];
  outages: Outage[];
  alerts: {
    /** Null: the server didn't give the list. */
    counts: [string, number][] | null;
    total: number;
    /** Why the numbers may be a minimum. */
    note?: string;
  };
};

export function buildReport(o: {
  name: string;
  hours: number;
  title: string;
  history: History;
  events: AlertEvent[] | null;
  /** The alert history was cleared then (ms). */
  clearedAt?: number;
}): Report {
  const { history: h, hours } = o;
  const s = h.summary;
  const start = h.now - hours * 3600;
  const cleared = o.clearedAt ?? 0;
  const kept = o.events?.filter((e) => e.ts > cleared);
  const counts = kept ? eventCounts(kept, start * 1000) : null;
  let note: string | undefined;
  if (cleared > start * 1000)
    note = tr(
      `Историю алертов очистили ${when(cleared / 1000)}, более ранних в отчёте нет.`,
      `The alert history was cleared on ${when(cleared / 1000)}, earlier ones are not in the report.`,
    );
  else if (o.events && eventsTruncated(o.events, start * 1000))
    note = tr(
      'Агент хранит последние 200 событий, за этот период их было больше.',
      'The agent keeps the last 200 events, there were more in this period.',
    );
  return {
    name: o.name,
    title: o.title,
    from: Math.max(start, s.from),
    now: h.now,
    partial: (h.now - s.from) / (hours * 3600) < 0.95,
    summary: s,
    points: h.points ?? [],
    outages: outagesOf(s, h.now),
    alerts: { counts, total: (counts ?? []).reduce((a, [, n]) => a + n, 0), note },
  };
}

// ---------- charts ----------

export type Chart = {
  key: 'cpu' | 'mem' | 'load' | 'disk' | 'net';
  title: string;
  /** Average, peak with its time. */
  note: string;
  color: string;
  value: (p: HistPoint) => number;
  /** Short spikes the averages hide: a paler line. */
  spikes?: (p: HistPoint) => number;
  /** Top of the scale. */
  top: number;
};

export function reportCharts(r: Report): Chart[] {
  const s = r.summary;
  const most = (f: (p: HistPoint) => number) => Math.max(1, ...r.points.map(f)) * 1.15;
  const traffic = (p: HistPoint) => p[6] + p[7];
  const avgPeak = (avg: number, peak: { v: number; ts: number }) =>
    tr(
      `в среднем ${num(avg)}%, пик ${num(peak.v)}% (${when(peak.ts)})`,
      `average ${num(avg)}%, peak ${num(peak.v)}% (${when(peak.ts)})`,
    );
  return [
    {
      key: 'cpu',
      title: 'CPU',
      note: avgPeak(s.cpuAvg, s.cpuPeak),
      color: '#0A84FF',
      value: (p) => p[1],
      spikes: (p) => p[2],
      top: 100,
    },
    {
      key: 'mem',
      title: tr('Память', 'Memory'),
      note: avgPeak(s.memAvg, s.memPeak),
      color: '#AF52DE',
      value: (p) => p[3],
      top: 100,
    },
    {
      key: 'disk',
      title: tr('Диск /', 'Disk /'),
      note:
        s.diskFrom === s.diskTo
          ? tr(`занято ${num(s.diskTo)}%`, `${num(s.diskTo)}% used`)
          : tr(
              `было ${num(s.diskFrom)}%, стало ${num(s.diskTo)}%`,
              `was ${num(s.diskFrom)}%, now ${num(s.diskTo)}%`,
            ),
      color: '#34C759',
      value: (p) => p[4],
      top: 100,
    },
    {
      key: 'load',
      title: tr('Нагрузка', 'Load'),
      note: tr(
        `пик ${num(s.loadPeak.v)} (${when(s.loadPeak.ts)})`,
        `peak ${num(s.loadPeak.v)} (${when(s.loadPeak.ts)})`,
      ),
      color: '#FF9500',
      value: (p) => p[5],
      top: most((p) => p[5]),
    },
    {
      key: 'net',
      title: tr('Трафик', 'Traffic'),
      note: `↓ ${formatBytes(s.rxBytes)}, ↑ ${formatBytes(s.txBytes)}`,
      color: '#30B0C7',
      value: traffic,
      top: most(traffic),
    },
  ];
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const clamp = (v: number) => Math.min(1, Math.max(0, v));

/** Lines of a chart placed by time: where there was no data the line breaks. */
export function chartPaths(
  r: Pick<Report, 'points' | 'from' | 'now'>,
  value: (p: HistPoint) => number,
  top: number,
  w: number,
  h: number,
) {
  const span = Math.max(1, r.now - r.from);
  const pts = r.points;
  const steps = pts
    .slice(1)
    .map((p, i) => p[0] - pts[i][0])
    .sort((a, b) => a - b);
  // Points of a long period are averages of several: their usual distance is the measure.
  const gap = Math.max(12 * 60, (steps[steps.length >> 1] ?? 0) * 2.5);
  let line = '';
  let area = '';
  let begin = 0;
  let px = 0;
  let py = 0;
  pts.forEach((p, i) => {
    const x = r1(clamp((p[0] - r.from) / span) * w);
    const y = r1(h - 1 - clamp(value(p) / top) * (h - 2));
    if (i === 0 || p[0] - pts[i - 1][0] > gap) {
      if (i > 0) area += ` L${px},${h} L${begin},${h} Z `;
      line += `${i ? ' ' : ''}M${x},${y}`;
      area += `M${x},${y}`;
      begin = x;
    } else {
      const cx = r1((px + x) / 2);
      const seg = ` C${cx},${py} ${cx},${y} ${x},${y}`;
      line += seg;
      area += seg;
    }
    px = x;
    py = y;
  });
  if (pts.length) area += ` L${px},${h} L${begin},${h} Z`;
  return { line, area };
}

/** Downtime as strips of the same time axis: [x, width], at least `min` wide. */
export function downtimeStrips(r: Report, w: number, min = 2): [number, number][] {
  const span = Math.max(1, r.now - r.from);
  return r.summary.downtimes.map((d) => {
    const x = Math.min(w - min, clamp((d.from - r.from) / span) * w);
    return [r1(x), r1(Math.max(min, Math.min(w - x, ((d.to - d.from) / span) * w)))];
  });
}

/** Start, middle and end of the time axis. */
export function axisLabels(r: Pick<Report, 'from' | 'now'>): [string, string, string] {
  const span = r.now - r.from;
  const label = (ts: number) => {
    const d = new Date(ts * 1000);
    if (span <= 25 * 3600)
      return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
    return span < 4 * 86_400
      ? when(ts)
      : d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  };
  return [label(r.from), label(r.from + span / 2), tr('сейчас', 'now')];
}

// ---------- words ----------

export const reportHeading = (r: Report) =>
  isEn ? `${r.title[0].toUpperCase()}${r.title.slice(1)} report` : `Отчёт ${r.title}`;

export const reportRange = (r: Report) => `${when(r.from)} – ${when(r.now)}`;

/** «2 простоя, всего 14 мин» / «без простоев». */
export function downtimeText(s: HistSummary) {
  const n = s.downtimes.length;
  if (!n) return tr('без простоев', 'no downtime');
  const t = duration(s.downtimes.reduce((a, d) => a + d.to - d.from, 0));
  return tr(`${outagesWord(n)}, всего ${t}`, `${outagesWord(n)}, ${t} in total`);
}

const alertsTitle = (total: number) =>
  total ? `${tr('Алерты', 'Alerts')}: ${total}` : tr('Алертов не было', 'No alerts');

/** Plain text for a messenger or an e-mail. */
export function reportText(r: Report) {
  const s = r.summary;
  const lines = [
    `${r.name}: ${reportHeading(r).toLowerCase()}`,
    reportRange(r),
    '',
    `${tr('Доступность', 'Availability')}: ${uptimeText(s)}, ${downtimeText(s)}`,
    ...reportCharts(r).map((c) => `${c.title}: ${c.note}`),
  ];
  if (r.outages.length) {
    lines.push('', tr('Простои и перезагрузки', 'Downtime and reboots'));
    for (const o of r.outages.slice(0, 10)) lines.push(`• ${when(o.from)}: ${outageText(o)}`);
    if (r.outages.length > 10) lines.push(`• ${more(r.outages.length - 10)}`);
  }
  const { counts, total, note } = r.alerts;
  if (counts) {
    lines.push('', alertsTitle(total));
    for (const [name, n] of counts.slice(0, 10)) lines.push(`• ${name}: ${times(n)}`);
    if (counts.length > 10) lines.push(`• ${more(counts.length - 10)}`);
    if (note) lines.push(note);
  }
  return lines.join('\n');
}

// ---------- picture ----------

export type Shape =
  | { t: 'rect'; x: number; y: number; w: number; h: number; r?: number; fill: string; o?: number }
  | { t: 'path'; x: number; y: number; d: string; fill?: string; stroke?: string; o?: number }
  | {
      t: 'text';
      x: number;
      y: number;
      s: string;
      size: number;
      fill: string;
      bold?: boolean;
      anchor?: 'middle' | 'end';
    };

/** SVG text doesn't wrap or cut itself: it is split by the usual width of its letters. */
const room = (size: number, width: number) => Math.floor(width / (size * 0.56));
function fit(s: string, size: number, width: number) {
  const max = room(size, width);
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…` : s;
}
function wrap(s: string, size: number, width: number) {
  const max = room(size, width);
  const lines: string[] = [];
  for (const word of s.split(' ')) {
    const last = lines[lines.length - 1];
    if (last != null && last.length + 1 + word.length <= max)
      lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

const INK = '#1C1C1E';
const GREY = '#6C6C70';
const WIDTH = 400;
const PAD = 16;

/** The report drawn as a tall light picture, in units of a 400-wide sheet. */
export function reportPicture(r: Report): { width: number; height: number; shapes: Shape[] } {
  const s = r.summary;
  const out: Shape[] = [];
  const inner = WIDTH - PAD * 2;
  const textW = inner - 28;
  const left = PAD + 14;
  const right = WIDTH - left;
  let y = 0;
  const text = (
    str: string,
    x: number,
    at: number,
    size: number,
    fill: string,
    o: { bold?: boolean; anchor?: 'middle' | 'end'; width?: number } = {},
  ) =>
    out.push({
      t: 'text',
      x,
      y: at,
      s: fit(str, size, o.width ?? textW),
      size,
      fill,
      bold: o.bold,
      anchor: o.anchor,
    });
  /** A white card around what `draw` puts in it. */
  const card = (draw: () => void) => {
    const top = y;
    const at = out.length;
    draw();
    const h = y - top;
    out.splice(at, 0, { t: 'rect', x: PAD, y: top, w: inner, h, r: 14, fill: '#FFFFFF' });
    y += 12;
  };

  text(r.name, PAD, 40, 24, INK, { bold: true, width: inner });
  text(reportHeading(r), PAD, 62, 15, GREY, { width: inner });
  text(reportRange(r), PAD, 81, 13, GREY, { width: inner });
  y = 98;

  card(() => {
    text(uptimeText(s), left, y + 42, 32, uptimeColor(s.uptimePct), { bold: true, width: 160 });
    text(tr('Доступность', 'Availability'), right, y + 27, 14, INK, { bold: true, anchor: 'end' });
    text(downtimeText(s), right, y + 46, 12, GREY, { anchor: 'end', width: 215 });
    y += 62;
  });

  const chartH = 54;
  const strips = downtimeStrips(r, textW);
  const axis = axisLabels(r);
  for (const c of reportCharts(r))
    card(() => {
      text(c.title, left, y + 24, 15, INK, { bold: true });
      text(c.note, left, y + 42, 12, GREY);
      const top = y + 52;
      const at = { x: left, y: top };
      const main = chartPaths(r, c.value, c.top, textW, chartH);
      for (const [x, w] of strips)
        out.push({ t: 'rect', x: left + x, y: top, w, h: chartH, fill: '#FF3B30', o: 0.25 });
      if (c.spikes) {
        const { line } = chartPaths(r, c.spikes, c.top, textW, chartH);
        out.push({ t: 'path', ...at, d: line, stroke: c.color, o: 0.3 });
      }
      out.push({ t: 'path', ...at, d: main.area, fill: c.color, o: 0.15 });
      out.push({ t: 'path', ...at, d: main.line, stroke: c.color });
      out.push({ t: 'rect', x: left, y: top + chartH, w: textW, h: 1, fill: '#D1D1D6' });
      const base = top + chartH + 15;
      text(axis[0], left, base, 10, GREY);
      text(axis[1], WIDTH / 2, base, 10, GREY, { anchor: 'middle' });
      text(axis[2], right, base, 10, GREY, { anchor: 'end' });
      y = base + 10;
    });

  const list = (title: string, rows: [string, string][], hidden: number) =>
    card(() => {
      text(title, left, y + 25, 15, INK, { bold: true });
      y += 34;
      for (const [a, b] of rows) {
        text(b, right, y + 14, 12, GREY, { anchor: 'end', width: 130 });
        text(a, left, y + 14, 13, INK, { width: textW - 105 });
        y += 22;
      }
      if (hidden > 0) {
        text(more(hidden), left, y + 14, 12, GREY);
        y += 22;
      }
      y += rows.length ? 8 : 4;
    });
  if (r.outages.length)
    list(
      tr('Простои и перезагрузки', 'Downtime and reboots'),
      r.outages.slice(0, 6).map((o) => [outageText(o), when(o.from)]),
      r.outages.length - 6,
    );
  const { counts, total, note } = r.alerts;
  if (counts)
    list(
      alertsTitle(total),
      counts.slice(0, 8).map(([name, n]) => [name, times(n)]),
      counts.length - 8,
    );

  const notes = [
    strips.length
      ? tr('Красным отмечено время без данных.', 'Red marks the time without data.')
      : '',
    tr('Бледная линия у CPU показывает короткие пики.', 'The pale CPU line shows short spikes.'),
    (counts && note) || '',
  ].filter(Boolean);
  for (const line of notes.flatMap((x) => wrap(x, 11, inner))) {
    text(line, PAD, y + 11, 11, GREY, { width: inner + 20 });
    y += 16;
  }
  text('ServerMonitor', WIDTH / 2, y + 20, 11, GREY, { anchor: 'middle', bold: true });
  const height = Math.ceil(y + 34);
  out.unshift({ t: 'rect', x: 0, y: 0, w: WIDTH, h: height, fill: '#F2F2F7' });
  return { width: WIDTH, height, shapes: out };
}

/** Name of the file people see when it arrives. */
export function reportFileName(name: string, now: number) {
  const safe = name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '');
  return `report_${safe || 'server'}_${new Date(now * 1000).toISOString().slice(0, 10)}.png`;
}
