import { runAgent } from '@/lib/agent';
import { parseFoundSites } from '@/lib/site-discovery';
import {
  changeSites,
  failedShare,
  isStale,
  latestResult,
  responseLine,
  uptimeText,
  type SiteResult,
} from '@/lib/sites';

jest.mock('@/lib/agent', () => ({
  ...jest.requireActual('@/lib/agent'),
  runAgent: jest.fn(),
}));

const result = (o: Partial<SiteResult> = {}): SiteResult => ({
  ok: true,
  ms: 100,
  checkedAt: 1000,
  since: 0,
  ...o,
});

test('uptime is 100% only without a single failure', () => {
  expect(uptimeText(100)).toBe('100%');
  expect(uptimeText((1439 / 1440) * 100)).toMatch(/^99[.,]93%$/);
  expect(uptimeText(99.999)).toMatch(/^99[.,]99%$/);
  expect(uptimeText(42.19)).toMatch(/^42[.,]1%$/);
});

test('the last hour is the last bar, hours without checks are empty', () => {
  const bars = failedShare(result({ history: [...Array(60).fill(90), ...Array(60).fill(-1)] }));
  expect(bars).toHaveLength(24);
  expect(bars.slice(-3)).toEqual([null, 0, 1]);
});

test('response chart skips failures and keeps its size', () => {
  const line = responseLine(result({ history: [-1, ...Array(1439).fill(50)] }), 96);
  expect(line.length).toBeLessThanOrEqual(96);
  expect(new Set(line)).toEqual(new Set([50]));
  expect(responseLine(undefined, 96)).toEqual([]);
});

test('the newer check wins, old ones are stale', () => {
  const site = { id: 's', url: 'https://a.b', name: 'a.b', result: result() };
  expect(latestResult(site, result({ ok: false, checkedAt: 2000 }))?.ok).toBe(false);
  expect(latestResult(site, result({ ok: false, checkedAt: 500 }))?.ok).toBe(true);
  expect(isStale(result(), 1000 + 6 * 60_000)).toBe(true);
  expect(isStale(undefined, 1e12)).toBe(false);
});

test('a change is made to the list the server has now', async () => {
  const run = runAgent as jest.Mock;
  run.mockImplementation(async (_s: unknown, args: string[]) =>
    args[1] === 'list'
      ? { sites: [{ id: 'other', url: 'https://x.y', name: 'x.y', result: result() }] }
      : {},
  );
  await changeSites({} as never, (old) => [...old, { id: 'new', url: 'https://z.y' }]);
  const sent = JSON.parse(Buffer.from(run.mock.calls[1][1][2], 'base64').toString());
  expect(sent).toEqual({
    sites: [
      { id: 'other', url: 'https://x.y' },
      { id: 'new', url: 'https://z.y' },
    ],
  });
});

test('hosts from the Caddy API add to the Caddyfile and do not override it', () => {
  const out = [
    'http://plain.example.com\t2',
    'plain.example.com\t3',
    'api.example.com\t3',
    '1.2.3.4\t3',
  ];
  expect(
    parseFoundSites(out.map((l) => `caddy\t${l}`).join('\n') + '\n__FOUND_OK__').map((s) => s.url),
  ).toEqual(['https://api.example.com', 'http://plain.example.com']);
});
