import { addNewLines, lastSecond } from '@/lib/container-logs';

const l = (s: number, t: string) =>
  `2026-12-19T10:00:${String(s).padStart(2, '0')}.123456789Z ${t}`;

describe('container logs in pieces', () => {
  test('asks from the second of the newest line', () => {
    expect(lastSecond([l(1, 'a'), l(7, 'b'), ''].join('\n'))).toBe(
      Date.parse('2026-12-19T10:00:07Z') / 1000,
    );
    expect(lastSecond('no time here')).toBeNull();
  });
  test('adds only what is new', () => {
    const r = addNewLines(
      [l(1, 'a'), l(2, 'b')].join('\n'),
      [l(2, 'b'), l(2, 'c'), l(3, 'd')].join('\n'),
      100,
    );
    expect(r).toEqual({ text: [l(1, 'a'), l(2, 'b'), l(2, 'c'), l(3, 'd')].join('\n'), fresh: 2 });
    expect(addNewLines(l(1, 'a'), l(1, 'a'), 100)).toEqual({ text: l(1, 'a'), fresh: 0 });
    expect(addNewLines('', l(1, 'a'), 100)).toEqual({ text: l(1, 'a'), fresh: 1 });
  });
  test('a piece cut before reaching the known lines is a hole', () => {
    expect(addNewLines(l(1, 'a'), [l(5, 'x'), l(6, 'y')].join('\n'), 2)).toBeNull();
  });
});
