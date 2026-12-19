import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { runShell } from './agent';
import { tr } from './i18n';
import { getServer } from './servers';

/** Usage of one running container, as `docker stats` reports it. */
export type ContainerStats = {
  /** % of one core (docker's way: 200% = two full cores). */
  cpu: number;
  memUsed: number;
  memLimit: number;
  netRx: number;
  netTx: number;
  blockRead: number;
  blockWrite: number;
  pids: number;
  /** Recent CPU values, oldest first. */
  cpuHistory: number[];
};

const POLL_MS = 5000;
const HISTORY = 24;

const UNITS: Record<string, number> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

/** "51.2MiB", "1.1kB", "0B" → bytes. */
export function parseSize(s: string | undefined) {
  const m = s?.trim().match(/^([\d.]+)\s*([a-z]+)$/i);
  return m ? Number(m[1]) * (UNITS[m[2].toLowerCase()] ?? 1) : 0;
}

/** "a / b" → [a, b] in bytes. */
function pair(s: string | undefined): [number, number] {
  const [a, b] = (s ?? '').split('/');
  return [parseSize(a), parseSize(b)];
}

type Raw = {
  ID: string;
  Name: string;
  CPUPerc: string;
  MemUsage: string;
  NetIO: string;
  BlockIO: string;
  PIDs: string;
};

const DEMO: Record<string, [number, number, number]> = {
  web: [1.2, 48e6, 3],
  api: [6.5, 310e6, 23],
  postgres: [2.1, 190e6, 14],
};

async function fetchStats(
  serverId: string,
): Promise<Map<string, Omit<ContainerStats, 'cpuHistory'>>> {
  const server = getServer(serverId);
  const out = new Map<string, Omit<ContainerStats, 'cpuHistory'>>();
  if (!server) return out;
  if (server.host === 'demo') {
    for (const [name, [cpu, mem, pids]] of Object.entries(DEMO)) {
      out.set(name, {
        cpu: Math.max(0, cpu + (Math.random() - 0.5) * cpu),
        memUsed: mem,
        memLimit: 4e9,
        netRx: 1.2e9,
        netTx: 3.4e8,
        blockRead: 5e7,
        blockWrite: 2e8,
        pids,
      });
    }
    return out;
  }
  const res = await runShell(server, "docker stats --no-stream --no-trunc --format '{{json .}}'", {
    root: true,
  });
  if (res.exitCode !== 0)
    throw new Error(res.stderr.trim() || tr('docker stats не выполнился', 'docker stats failed'));
  for (const line of res.stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const r = JSON.parse(line) as Raw;
      const [memUsed, memLimit] = pair(r.MemUsage);
      const [netRx, netTx] = pair(r.NetIO);
      const [blockRead, blockWrite] = pair(r.BlockIO);
      const s = {
        cpu: parseFloat(r.CPUPerc) || 0,
        memUsed,
        memLimit,
        netRx,
        netTx,
        blockRead,
        blockWrite,
        pids: parseInt(r.PIDs, 10) || 0,
      };
      out.set(r.ID, s);
      out.set(r.Name, s);
    } catch {
      // skip a broken line
    }
  }
  return out;
}

/**
 * Polls `docker stats` while the screen is open. Keyed by full container id
 * and by name. One request at a time over the server's shared SSH connection.
 */
export function useDockerStats(serverId: string | undefined, enabled: boolean) {
  const [stats, setStats] = useState<Map<string, ContainerStats>>(new Map());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!serverId || !enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const fresh = await fetchStats(serverId);
        if (stopped) return;
        setStats((prev) => {
          const next = new Map<string, ContainerStats>();
          for (const [key, s] of fresh) {
            const history = [...(prev.get(key)?.cpuHistory ?? []), s.cpu].slice(-HISTORY);
            next.set(key, { ...s, cpuHistory: history });
          }
          return next;
        });
        setError(null);
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      }
      if (!stopped) timer = setTimeout(wait, POLL_MS);
    };
    const wait = () => {
      if (AppState.currentState === 'active') tick();
      else timer = setTimeout(wait, 1000);
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [serverId, enabled]);

  return { stats, error };
}
