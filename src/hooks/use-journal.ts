import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { runShell } from '@/lib/agent';
import {
  journalCommand,
  mergeEntries,
  parsePage,
  type JournalEntry,
  type JournalOpts,
} from '@/lib/journal';
import type { ServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

/** The first page is small, so the newest lines are there at once. */
const FIRST = 200;
const OLDER = 500;
const NEWER = 1000;
const LIVE_MS = 4000;
/** Kept in memory while Live runs for hours. */
const MAX_KEPT = 10_000;

/** The same array every time, so nothing is recounted for it. */
const EMPTY: JournalEntry[] = [];

type Extra = {
  /** The load these belong to. */
  base: string;
  older: JournalEntry[];
  newer: JournalEntry[];
  end: boolean;
  /** A search that ran out of time. */
  cut: boolean;
  /** Plain files: how long a tail was asked for, and what came. */
  tail: JournalEntry[] | null;
  lines: number;
  checkedAt: number | null;
};

/**
 * The system log page by page: the newest entries first, older ones as the user scrolls up,
 * and with Live only what has been written since.
 */
export function useJournal(
  id: string,
  platform: ServerPlatform | undefined,
  what: Omit<JournalOpts, 'lines' | 'until' | 'after'>,
  live: boolean,
) {
  const command = journalCommand({ ...what, lines: FIRST }, platform);
  const q = useShellQuery(id, command, (r) => ({ command, ...parsePage(r.stdout, FIRST) }), {
    root: true,
  });
  const refresh = q.refresh;
  // What was loaded for the previous choice isn't an answer to this one.
  const page = q.data?.command === command ? q.data : null;
  const base = page ? `${command}|${q.updatedAt}` : '';
  const none: Extra = {
    base,
    older: EMPTY,
    newer: EMPTY,
    end: page?.end ?? false,
    cut: page?.cut ?? false,
    tail: null,
    lines: FIRST,
    checkedAt: null,
  };
  const [kept, setKept] = useState<Extra>(none);
  const extra = kept.base === base ? kept : none;
  const [loadingOlder, setLoadingOlder] = useState('');

  const entries = useMemo(() => {
    if (!page) return [];
    if (extra.tail) return extra.tail;
    const all = mergeEntries(extra.older, page.entries, extra.newer);
    return all.length > MAX_KEPT ? all.slice(-MAX_KEPT) : all;
  }, [page, extra.tail, extra.older, extra.newer]);

  const latest = useRef({ base, extra, entries, page, what, platform });
  useEffect(() => {
    latest.current = { base, extra, entries, page, what, platform };
  });

  const fetchPage = useCallback(
    async (lines: number, cut: Pick<JournalOpts, 'until' | 'after'>) => {
      const s = getServer(id);
      if (!s) return null;
      const now = latest.current;
      const r = await runShell(s, journalCommand({ ...now.what, ...cut, lines }, now.platform), {
        root: true,
      });
      return parsePage(r.stdout, lines);
    },
    [id],
  );

  const patch = useCallback((at: Extra, change: (x: Extra) => Partial<Extra>) => {
    // The choice changed while the page was on its way: it belongs to nobody.
    if (latest.current.base !== at.base) return;
    setKept((k) => {
      const x = k.base === at.base ? k : at;
      return { ...x, ...change(x) };
    });
  }, []);

  /** The load an older page is on its way for. */
  const older = useRef('');
  const loadOlder = useCallback(async () => {
    const { page: p, extra: x, entries: list } = latest.current;
    if (!p || x.end || older.current === x.base || list.length >= MAX_KEPT) return;
    older.current = x.base;
    setLoadingOlder(x.base);
    try {
      if (p.plain) {
        const lines = x.lines * 4;
        const r = await fetchPage(lines, {});
        if (r)
          patch(x, () => ({
            tail: r.entries,
            lines,
            end: r.entries.length <= list.length || lines >= MAX_KEPT,
          }));
      } else {
        const first = list.find((e) => e.us)?.us;
        const r = first ? await fetchPage(OLDER, { until: first }) : null;
        if (r)
          patch(x, (k) => {
            const merged = mergeEntries(r.entries, k.older);
            return {
              older: merged,
              end: r.end || merged.length === k.older.length,
              cut: !!r.cut,
            };
          });
        else patch(x, () => ({ end: true }));
      }
    } catch {
      // the connection dropped: scrolling on asks again
    } finally {
      if (older.current === x.base) {
        older.current = '';
        setLoadingOlder('');
      }
    }
  }, [fetchPage, patch]);

  useEffect(() => {
    if (!live || !base) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (AppState.currentState === 'active') {
        const { page: p, extra: x, entries: list } = latest.current;
        try {
          if (p?.plain) {
            const r = await fetchPage(x.lines, {});
            if (r && !stop) patch(x, () => ({ tail: r.entries, checkedAt: Date.now() }));
          } else {
            const last = list[list.length - 1]?.us;
            const r = await fetchPage(NEWER, last ? { after: last } : {});
            // More than a page since the last look: start over at the newest lines,
            // rather than leave a hole in the middle.
            if (r && !stop && !r.end && last) return refresh();
            if (r && !stop)
              patch(x, (k) => ({
                newer: mergeEntries(k.newer, r.entries).slice(-MAX_KEPT),
                checkedAt: Date.now(),
              }));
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
  }, [live, base, fetchPage, patch, refresh]);

  return {
    entries,
    /** The first page of this choice is here. */
    ready: !!page,
    error: q.error,
    loading: q.loading || !page,
    loadingOlder: !!base && loadingOlder === base,
    end: extra.end,
    cut: extra.cut,
    updatedAt: extra.checkedAt ?? q.updatedAt,
    refresh,
    loadOlder,
  };
}
