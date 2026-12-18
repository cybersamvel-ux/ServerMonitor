import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { NavigationRouteContext } from 'expo-router/react-navigation';

import { noteBusy, noteJobLog } from './running-jobs';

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

// ---------- action state that outlives the screen ----------

/*
 * An install or update runs on (the app keeps polling the server job) when the user
 * leaves the screen. Busy flags and job progress given a label live here, keyed by the
 * screen (route name + its params) and the label, so the screen opened again shows the
 * action still running instead of an idle «Install» button.
 */
const stored = new Map<string, unknown>();
const gens = new Map<string, number>();
const subs = new Map<string, Set<() => void>>();

function emit(key: string) {
  subs.get(key)?.forEach((f) => f());
}

function subscribe(key: string, f: () => void) {
  let set = subs.get(key);
  if (!set) subs.set(key, (set = new Set()));
  set.add(f);
  return () => {
    set.delete(f);
    if (!set.size) subs.delete(key);
  };
}

/** Sets a kept value from outside a screen (jobs resumed after a restart). */
export function writeStored(key: string, value: unknown) {
  write(key, value);
}

function write(key: string, value: unknown) {
  if (value === null || value === undefined || value === false || value === '') stored.delete(key);
  else stored.set(key, value);
  emit(key);
}

/** Called when an action finishes after its screen was closed: open screens reload. */
let orphanDone: (serverId: string) => void = () => {};
export function setOrphanDoneHandler(fn: (serverId: string) => void) {
  orphanDone = fn;
}

/** "route?params" of the screen this hook runs in; null outside a navigator. */
function useScreenScope(): { scope: string; serverId?: string } | null {
  // The context, not useRoute(): that one throws outside a screen.
  const route = useContext(NavigationRouteContext) as { name: string; params?: object } | undefined;
  if (!route) return null;
  const params = (route.params ?? {}) as Record<string, unknown>;
  const keys = Object.keys(params)
    .filter((k) => typeof params[k] === 'string' || typeof params[k] === 'number')
    .sort();
  return {
    scope: `${route.name}?${keys.map((k) => `${k}=${String(params[k])}`).join('&')}`,
    serverId: typeof params.id === 'string' ? params.id : undefined,
  };
}

const NONE = Symbol('none');
const noop = () => () => {};

/** The stored value for `key` (re-renders on change); `initial` when none or no key. */
function useStored<T>(key: string | null, initial: T): T {
  const sub = useCallback((cb: () => void) => (key ? subscribe(key, cb) : noop()), [key]);
  const snap = useSyncExternalStore(sub, () => (key && stored.has(key) ? stored.get(key) : NONE));
  return snap === NONE ? initial : (snap as T);
}

/** useState kept per screen + label across leaving and reopening the screen. */
export function useTaskState<T>(label: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const where = useScreenScope();
  const key = where ? `${where.scope}#${label}` : null;
  const serverId = where?.serverId;
  const [local, setLocal] = useState(initial);
  const [init] = useState(initial);
  const kept = useStored(key, init);
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      if (!key) return setLocal(next);
      const cur = (stored.has(key) ? stored.get(key) : init) as T;
      const value = typeof next === 'function' ? (next as (v: T) => T)(cur) : next;
      write(key, value);
      const log = value as { lines?: unknown } | null;
      if (serverId && log && typeof log === 'object' && Array.isArray(log.lines))
        noteJobLog(serverId, key);
    },
    [key, init, serverId],
  );
  return [key ? kept : local, set];
}

/**
 * useState for an action's busy flag: turning it off (null/false/'') waits until the
 * reloads the action started have finished, so the button spins until the screen
 * already shows the result. With a `label` the flag outlives the screen (see above).
 */
export function useBusyState<T>(initial: T, label?: string): [T, Dispatch<SetStateAction<T>>] {
  const where = useScreenScope();
  const key = label && where ? `${where.scope}#${label}` : null;
  const serverId = where?.serverId;
  const [local, setLocal] = useState(initial);
  const [init] = useState(initial);
  const kept = useStored(key, init);
  const gen = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      const g = key ? (gens.get(key) ?? 0) + 1 : ++gen.current;
      if (key) gens.set(key, g);
      const latest = () => (key ? (gens.get(key) ?? 0) : gen.current);
      if (typeof next !== 'function' && !next) {
        // A tick later: reloads started right after this call (in the same finally block)
        // count too.
        setTimeout(() => {
          void waitForRefreshes().then(() => {
            if (g !== latest()) return;
            if (key) {
              write(key, next);
              if (serverId) noteBusy(serverId, key, null);
              // The screen that started it is gone: the one open now has stale data.
              if (!alive.current && serverId) orphanDone(serverId);
            } else if (alive.current) setLocal(next);
          });
        }, 0);
        return;
      }
      if (key) {
        const cur = (stored.has(key) ? stored.get(key) : init) as T;
        const value = typeof next === 'function' ? (next as (v: T) => T)(cur) : next;
        write(key, value);
        if (serverId) noteBusy(serverId, key, value);
      } else setLocal(next);
    },
    [key, serverId, init],
  );
  return [key ? kept : local, set];
}
