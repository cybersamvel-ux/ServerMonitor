import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { runAgent, useAgentQuery } from '@/lib/agent';
import { addNewLines, lastSecond } from '@/lib/container-logs';
import { getServer } from '@/lib/servers';

/** The first page is small, so the newest lines are there at once. */
const FIRST = 300;
/** The agent gives no more at a time. */
const MOST = 10_000;
const NEWER = 2000;
const LIVE_MS = 3000;

type Extra = {
  /** The load this continues. */
  base: string;
  text: string;
  /** How long a tail has been asked for. */
  tail: number;
  fresh: number;
  checkedAt: number | null;
};

/**
 * A container's log: the newest lines first, a longer tail as the user scrolls up, and with
 * Live only what has been written since.
 */
export function useContainerLogs(
  id: string,
  container: string,
  /** Agent 0.2.2+: times in the lines and `--since`. */
  modern: boolean,
  since: string | undefined,
  live: boolean,
) {
  const args = (tail: number, from = since) => [
    'docker',
    'logs',
    container,
    '--tail',
    String(tail),
    ...(modern ? ['--timestamps'] : []),
    ...(modern && from ? ['--since', from] : []),
  ];
  const q = useAgentQuery<{ logs: string }>(id, args(FIRST), {
    root: true,
    pollMs: live && !modern ? LIVE_MS : 0,
  });
  const page = q.data && !q.stale ? q.data : null;
  const base = page ? `${args(FIRST).join(' ')}|${q.updatedAt}` : '';
  const none: Extra = { base, text: page?.logs ?? '', tail: FIRST, fresh: 0, checkedAt: null };
  const [kept, setKept] = useState<Extra>(none);
  const extra = kept.base === base ? kept : none;
  const [loadingOlder, setLoadingOlder] = useState('');
  const count = extra.text ? extra.text.split('\n').length : 0;
  const end = !!page && (extra.tail >= MOST || count < extra.tail);

  const latest = useRef({ extra, end, args });
  useEffect(() => {
    latest.current = { extra, end, args };
  });

  const ask = useCallback(
    async (list: string[]) => {
      const s = getServer(id);
      return s ? (await runAgent<{ logs: string }>(s, list, { root: true })).logs : null;
    },
    [id],
  );
  const patch = useCallback((at: Extra, change: (x: Extra) => Partial<Extra> | null) => {
    // The choice changed meanwhile: the answer belongs to nobody.
    if (latest.current.extra.base !== at.base) return;
    setKept((k) => {
      const x = k.base === at.base ? k : at;
      const c = change(x);
      return c ? { ...x, ...c } : x;
    });
  }, []);

  const older = useRef('');
  const loadOlder = useCallback(async () => {
    const { extra: x, end: done, args: make } = latest.current;
    if (!x.base || done || older.current === x.base) return;
    older.current = x.base;
    setLoadingOlder(x.base);
    try {
      const tail = Math.min(MOST, x.tail * 4);
      const text = await ask(make(tail));
      if (text != null) patch(x, () => ({ text, tail }));
    } catch {
      // the connection dropped: scrolling on asks again
    } finally {
      if (older.current === x.base) {
        older.current = '';
        setLoadingOlder('');
      }
    }
  }, [ask, patch]);

  const refresh = q.refresh;
  useEffect(() => {
    if (!live || !modern || !base) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (AppState.currentState === 'active') {
        const { extra: x, args: make } = latest.current;
        const from = lastSecond(x.text);
        try {
          const piece = await ask(make(NEWER, from == null ? since : String(from)));
          if (stop) return;
          if (piece != null) {
            // Too much was written since the last look: start over rather than leave a hole.
            if (!addNewLines(x.text, piece, NEWER)) return refresh();
            patch(x, (k) => ({ ...addNewLines(k.text, piece, NEWER), checkedAt: Date.now() }));
          }
        } catch {
          // tried again in a moment
        }
      }
      if (!stop) timer = setTimeout(tick, LIVE_MS);
    };
    timer = setTimeout(tick, 500);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [live, modern, base, since, ask, patch, refresh]);

  return {
    text: extra.text,
    ready: !!page,
    error: q.error,
    loading: q.loading || !page,
    loadingOlder: !!base && loadingOlder === base,
    end,
    fresh: extra.fresh,
    updatedAt: extra.checkedAt ?? q.updatedAt,
    refresh,
    loadOlder,
  };
}
