import type { AlertEvent } from '@/lib/alerts';
import { byDay, incidentsOf, incidentTexts, incidentTime } from '@/lib/incidents';

const NOW = new Date(2026, 11, 19, 12, 0).getTime();
const MIN = 60_000;
let n = 0;
const ev = (ruleId: string, state: AlertEvent['state'], ago: number, o: Partial<AlertEvent> = {}) =>
  ({
    id: `e${n++}`,
    ruleId,
    ruleName: ruleId,
    state,
    value: 1,
    ts: NOW - ago * MIN,
    message: `${ruleId} ${state}`,
    ...o,
  }) as AlertEvent;

test('a problem and its end are one entry', () => {
  const list = incidentsOf([ev('cpu', 'resolved', 14), ev('cpu', 'firing', 15)], null);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ kind: 'over', start: NOW - 15 * MIN, end: NOW - 14 * MIN });
  expect(incidentTime(list[0], NOW)).toMatch(/1 (мин|min)/);
});

test('each container is a problem of its own', () => {
  const list = incidentsOf(
    [
      ev('down', 'firing', 9, { subject: 'a' }),
      ev('down', 'firing', 8, { subject: 'b' }),
      ev('down', 'resolved', 7, { subject: 'a' }),
    ],
    null,
  );
  expect(list.map((x) => [x.event.subject, x.kind])).toEqual([
    ['b', 'active'],
    ['a', 'over'],
  ]);
});

test('a problem reported again keeps its start, a turned off rule is not active', () => {
  const twice = [ev('disk', 'firing', 50), ev('disk', 'firing', 10, { message: 'newer' })];
  const [one, ...rest] = incidentsOf(twice, new Set(['disk']));
  expect(rest).toHaveLength(0);
  expect(one).toMatchObject({ kind: 'active', start: NOW - 50 * MIN });
  expect(incidentTexts(one).title).toBe('newer');
  expect(incidentsOf(twice, new Set())[0].kind).toBe('off');
});

test('an end whose beginning is gone and one-off events stand alone', () => {
  const list = incidentsOf([ev('ram', 'resolved', 5), ev('login', 'info', 3)], null);
  expect(list.map((x) => x.kind)).toEqual(['info', 'over']);
  expect(list[1].start).toBeUndefined();
});

test('clearing keeps what is still going on', () => {
  const events = [
    ev('disk', 'firing', 60),
    ev('cpu', 'firing', 50),
    ev('cpu', 'resolved', 40),
    ev('login', 'info', 30),
  ];
  expect(incidentsOf(events, null, NOW - 20 * MIN).map((x) => x.event.ruleId)).toEqual(['disk']);
});

test('days are split and the end on another day gets its date', () => {
  const list = incidentsOf(
    [
      ev('a', 'firing', 5),
      ev('b', 'firing', 26 * 60),
      ev('b', 'resolved', 60),
      ev('c', 'info', 10 * 24 * 60),
    ],
    null,
  );
  const days = byDay(list, NOW);
  expect(days.map((d) => d.items.length)).toEqual([1, 1, 1]);
  expect(incidentTime(days[1].items[0], NOW)).toMatch(/19/);
});
