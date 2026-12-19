// The app keeps its data in SQLite through src/lib/kv.ts; tests get an in-memory one.
jest.mock('@/lib/kv', () => {
  const data = new Map<string, string>();
  return {
    kvGet: jest.fn((k: string) => data.get(k) ?? null),
    kvSet: jest.fn((k: string, v: string) => void data.set(k, v)),
  };
});
