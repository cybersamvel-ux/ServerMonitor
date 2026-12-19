import { kvGet, kvSet } from './kv';

/** SQLite «busy» and «locked»: another connection holds the file for a moment. */
const isLocked = (e: unknown) => /database (table )?is locked|error code [56]\b/i.test(String(e));

const PAUSES_MS = [50, 150, 400, 1000, 2000, 3000];

async function patiently<T>(op: () => T): Promise<T> {
  for (const pause of PAUSES_MS) {
    try {
      return op();
    } catch (e) {
      if (!isLocked(e)) throw e;
    }
    await new Promise((r) => setTimeout(r, pause));
  }
  return op();
}

// One after another: a write that had to wait must not land over a later one.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(op: () => T): Promise<T> {
  const run = queue.then(() => patiently(op));
  queue = run.catch(() => {});
  return run;
}

export function loadItem(key: string): Promise<string | null> {
  return inTurn(() => kvGet(key));
}

export function saveItem(key: string, value: string): Promise<void> {
  return inTurn(() => kvSet(key, value));
}
