import { useCallback, useEffect, useState } from 'react';

import { runAgent } from '@/lib/agent';
import { firingNow, type AlertEvent, type AlertRule } from '@/lib/alerts';
import { forEachServer } from '@/lib/fleet-ops';
import { tr } from '@/lib/i18n';
import type { Server } from '@/lib/servers';

export type FleetAlerts = { rules: AlertRule[]; firing: AlertEvent[] };

/** A server that is down must not keep the whole screen waiting. */
const ANSWER_MS = 15_000;
const AT_ONCE = 8;

function withLimit<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(tr('нет ответа', 'no response'))), ANSWER_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function ask(s: Server): Promise<FleetAlerts> {
  const { rules } = await runAgent<{ rules: AlertRule[] }>(s, ['alerts', 'get'], { root: true });
  const events = await runAgent<AlertEvent[] | null>(s, ['alerts', 'events']);
  const on = new Set(rules.filter((r) => r.enabled).map((r) => r.id));
  return { rules, firing: firingNow(events ?? [], on, s.eventsClearedAt) };
}

/** Asks again when the app itself closed the connection (background, network change). */
async function askAgain(s: Server) {
  try {
    return await ask(s);
  } catch (e) {
    if ((e as { code?: string }).code !== 'CANCELLED') throw e;
    await new Promise((r) => setTimeout(r, 1000));
    return ask(s);
  }
}

/** Rules and current problems of every given server, filled in as they answer. */
export function useFleetAlerts(servers: Server[]) {
  // What a server said last stays while it is asked again; `error`: the last time it didn't answer.
  const [rows, setRows] = useState<Record<string, { data?: FleetAlerts; error?: string }>>({});
  // The round of questions that has been answered by everyone.
  const [done, setDone] = useState('');
  const [nonce, setNonce] = useState(0);
  const round = `${nonce}/${servers.map((s) => s.id).join(',')}`;

  useEffect(() => {
    let alive = true;
    forEachServer(
      servers,
      (s) => withLimit(askAgain(s)),
      (r) => {
        if (!alive) return;
        setRows((x) => ({
          ...x,
          [r.server.id]: { data: r.data ?? x[r.server.id]?.data, error: r.error },
        }));
      },
      AT_ONCE,
    ).then(() => alive && setDone(round));
    return () => {
      alive = false;
    };
    // The list changes identity on every store update; its ids (in round) are what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return {
    rows,
    /** A round is on its way (also a silent one, with the last answers on screen). */
    loading: done !== round,
    /** Some servers have never answered yet: nothing to show for them. */
    waiting: done !== round && servers.some((s) => !rows[s.id]),
    refresh,
  };
}
