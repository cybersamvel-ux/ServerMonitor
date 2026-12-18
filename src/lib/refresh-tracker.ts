import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

/**
 * Keeps an action's busy state on until the screen shows its result.
 *
 * An action usually ends with `q.refresh()` and then clears its busy flag. The reload
 * takes a moment over SSH, so for that moment the screen showed the old state with the
 * button idle again, and then everything jumped to the new one. Queries register each
 * refresh here; a busy flag set with useBusyState waits for those reloads before it
 * turns off.
 */

let pending = 0;
let waiters: (() => void)[] = [];

function release() {
  pending = Math.max(0, pending - 1);
  if (pending === 0) {
    const w = waiters;
    waiters = [];
    w.forEach((f) => f());
  }
}

/** Marks a reload as started; call the returned function once when it has finished. */
export function trackRefresh(): () => void {
  pending++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release();
  };
}

/** Resolves when every tracked reload has finished (or after `timeoutMs`). */
export function waitForRefreshes(timeoutMs = 20_000): Promise<void> {
  if (pending === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    waiters.push(() => {
      clearTimeout(t);
      resolve();
    });
  });
}

/**
 * Reload tracking for a query hook: `start()` on refresh(), `finish()` when a load lands.
 * Unmounting finishes whatever is still open.
 */
export function useRefreshTracking() {
  const open = useRef<(() => void)[]>([]);
  const finish = useCallback(() => {
    const o = open.current;
    open.current = [];
    o.forEach((f) => f());
  }, []);
  const start = useCallback(() => {
    open.current.push(trackRefresh());
  }, []);
  useEffect(() => finish, [finish]);
  return useMemo(() => ({ start, finish }), [start, finish]);
}

/**
 * useState for an action's busy flag: turning it off (null/false/'') waits until the
 * reloads the action started have finished, so the button spins until the screen
 * already shows the result.
 */
export function useBusyState<T>(initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState(initial);
  const gen = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const set = useCallback<Dispatch<SetStateAction<T>>>((next) => {
    const g = ++gen.current;
    if (typeof next !== 'function' && !next) {
      // A tick later: reloads started right after this call (in the same finally block)
      // count too.
      setTimeout(() => {
        void waitForRefreshes().then(() => {
          if (alive.current && g === gen.current) setValue(next);
        });
      }, 0);
      return;
    }
    setValue(next);
  }, []);
  return [value, set];
}
