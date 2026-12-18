import { trackRefresh, waitForRefreshes } from '@/lib/refresh-tracker';

describe('refresh tracker', () => {
  test('nothing pending: resolves at once', async () => {
    await expect(waitForRefreshes(50)).resolves.toBeUndefined();
  });

  test('waits until every tracked reload has finished', async () => {
    const a = trackRefresh();
    const b = trackRefresh();
    let done = false;
    const w = waitForRefreshes(5_000).then(() => (done = true));
    a();
    await Promise.resolve();
    expect(done).toBe(false);
    b();
    await w;
    expect(done).toBe(true);
  });

  test('finishing twice counts once', async () => {
    const a = trackRefresh();
    const b = trackRefresh();
    a();
    a();
    let done = false;
    const w = waitForRefreshes(5_000).then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    b();
    await w;
  });

  test('gives up after the timeout', async () => {
    const a = trackRefresh();
    const t = Date.now();
    await waitForRefreshes(30);
    expect(Date.now() - t).toBeGreaterThanOrEqual(25);
    a();
  });
});
