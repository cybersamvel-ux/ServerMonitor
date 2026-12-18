import { useEffect, useState } from 'react';

import { runAgent } from '@/lib/agent';
import { firingNow, type AlertEvent, type AlertRule } from '@/lib/alerts';
import { forEachServer } from '@/lib/fleet-ops';
import type { Server } from '@/lib/servers';

export type FleetAlerts = { rules: AlertRule[]; firing: AlertEvent[] };

async function load(s: Server): Promise<FleetAlerts> {
  const { rules } = await runAgent<{ rules: AlertRule[] }>(s, ['alerts', 'get'], { root: true });
  const events = await runAgent<AlertEvent[] | null>(s, ['alerts', 'events']);
  const on = new Set(rules.filter((r) => r.enabled).map((r) => r.id));
  return { rules, firing: firingNow(events ?? [], on, s.eventsClearedAt) };
}

/** Rules and current problems of every given server, filled in as they answer. */
export function useFleetAlerts(servers: Server[]) {
  const [rows, setRows] = useState<Record<string, { data?: FleetAlerts; error?: string }>>({});
  // The round of questions that has been answered by everyone.
  const [done, setDone] = useState('');
  const [nonce, setNonce] = useState(0);
  const round = `${nonce}/${servers.map((s) => s.id).join(',')}`;

  useEffect(() => {
    let alive = true;
    forEachServer(servers, load, (r) => {
      if (alive) setRows((x) => ({ ...x, [r.server.id]: { data: r.data, error: r.error } }));
    }).then(() => alive && setDone(round));
    return () => {
      alive = false;
    };
    // The list changes identity on every store update; its ids (in round) are what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round]);

  return { rows, loading: done !== round, refresh: () => setNonce((n) => n + 1) };
}
