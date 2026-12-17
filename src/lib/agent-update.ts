/**
 * Updating smagent on many servers at once, and the optional automatic update.
 * The newest version comes from the GitHub release; servers already on it are skipped.
 */
import { tr } from '@/lib/i18n';
import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { AGENT_REPO, agentAtLeast, agentStatus, installAgent, runAgent } from './agent';
import { refreshServer } from './monitor';
import { getPushToken } from './notifications';
import { allServers, updateServer, type Server } from './servers';
import { getSettings } from './settings';
import { loadItem, saveItem } from './storage';

// GitHub allows 60 anonymous requests an hour per IP; answers "not changed"
// (304 to If-None-Match) don't count, so checking often is cheap.
const CACHE_MS = 2 * 60 * 1000;
/** Coming back to the app rechecks when the last check is older than this. */
const RESUME_MS = 30 * 1000;
const AUTO_EVERY_MS = 6 * 60 * 60 * 1000;
const AUTO_KEY = 'agent.autoUpdate.lastRun';
const PARALLEL = 3;

let cached: { version: string; at: number } | null = null;
let inflight: Promise<string | null> | null = null;
let etag: string | null = null;
const latestListeners = new Set<() => void>();

/** Newest released agent version ("0.2.1"), or null if GitHub can't be reached. */
export function latestAgentVersion(force = false): Promise<string | null> {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return Promise.resolve(cached.version);
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      // The query string keeps iOS from answering from its own HTTP cache.
      const res = await fetch(
        `https://api.github.com/repos/${AGENT_REPO}/releases/latest?t=${Date.now()}`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            'Cache-Control': 'no-cache',
            ...(etag && cached ? { 'If-None-Match': etag } : {}),
          },
          cache: 'no-store',
        },
      );
      if (res.status === 304 && cached) {
        cached = { ...cached, at: Date.now() };
        return cached.version;
      }
      if (!res.ok) return cached?.version ?? null;
      etag = res.headers.get('etag');
      const body = (await res.json()) as { tag_name?: string };
      const m = body.tag_name?.match(/(\d+\.\d+\.\d+)/);
      if (!m) return cached?.version ?? null;
      const changed = cached?.version !== m[1];
      cached = { version: m[1], at: Date.now() };
      if (changed) latestListeners.forEach((fn) => fn());
      return m[1];
    } catch {
      return cached?.version ?? null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Latest agent version for UI; rechecks when the app comes back to the front. */
export function useLatestAgentVersion() {
  const [version, setVersion] = useState(cached?.version ?? null);
  useEffect(() => {
    const sync = () => setVersion(cached?.version ?? null);
    latestListeners.add(sync);
    latestAgentVersion().then(sync);
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') return;
      const stale = !cached || Date.now() - cached.at > RESUME_MS;
      latestAgentVersion(stale).then(sync);
    });
    return () => {
      latestListeners.delete(sync);
      sub.remove();
    };
  }, []);
  return version;
}

/** True when `installed` is a real version older than `latest`. */
export function agentOutdated(installed: string | undefined, latest: string | null) {
  if (!installed || !latest || installed === 'dev' || installed === 'demo') return false;
  return !agentAtLeast(installed, latest);
}

export type UpdateOutcome =
  | { kind: 'updated'; from: string; to: string }
  | { kind: 'current'; version: string }
  | { kind: 'installed'; to: string }
  | { kind: 'no-agent' }
  | { kind: 'skipped'; reason: string }
  | { kind: 'error'; message: string };

export type UpdateResult = { server: Server; outcome: UpdateOutcome };

/**
 * Updates the agent where it's older than the latest release.
 * `install` also puts it on servers that don't have it yet.
 */
export async function updateAgents(
  servers: Server[],
  opts: {
    install?: boolean;
    onProgress?: (done: number, total: number, current?: Server) => void;
  } = {},
): Promise<UpdateResult[]> {
  const latest = await latestAgentVersion(true);
  const results: UpdateResult[] = [];
  let done = 0;
  const queue = [...servers];

  const one = async (server: Server): Promise<UpdateOutcome> => {
    if (server.host === 'demo')
      return { kind: 'skipped', reason: tr('демо-сервер', 'demo server') };
    try {
      const st = await agentStatus(server);
      if (!st.installed) {
        if (!opts.install) return { kind: 'no-agent' };
        await installAgent(server);
        const after = await agentStatus(server).catch(() => null);
        return { kind: 'installed', to: after?.installed ? after.version : (latest ?? '?') };
      }
      // "dev" builds are never replaced automatically.
      if (st.version === 'dev') return { kind: 'current', version: 'dev' };
      if (latest && agentAtLeast(st.version, latest)) {
        return { kind: 'current', version: st.version };
      }
      await installAgent(server);
      const after = await agentStatus(server).catch(() => null);
      // New agent features (reminders, digest) take this phone's settings now.
      // Lazy: notify-extras imports this module through maintenance.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('./notify-extras') as typeof import('./notify-extras'))
        .syncNotifyPrefs(server)
        .catch(() => {});
      return {
        kind: 'updated',
        from: st.version,
        to: after?.installed ? after.version : (latest ?? '?'),
      };
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? e.message : String(e) };
    }
  };

  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      opts.onProgress?.(done, servers.length, s);
      const outcome = await one(s);
      if (outcome.kind === 'updated' || outcome.kind === 'installed') refreshServer(s.id);
      results.push({ server: s, outcome });
      done++;
      opts.onProgress?.(done, servers.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, servers.length) }, worker));
  // Keep the order the user sees.
  return servers.map((s) => results.find((r) => r.server.id === s.id)!);
}

/** Russian summary of a bulk update for an alert. */
export function describeResults(results: UpdateResult[]) {
  const count = (k: UpdateOutcome['kind']) => results.filter((r) => r.outcome.kind === k).length;
  const lines: string[] = [];
  const updated = count('updated') + count('installed');
  if (updated) lines.push(tr(`Обновлено: ${updated}`, `Updated: ${updated}`));
  if (count('current'))
    lines.push(
      tr(`Уже последняя версия: ${count('current')}`, `Already up to date: ${count('current')}`),
    );
  if (count('no-agent'))
    lines.push(
      tr(`Агент не установлен: ${count('no-agent')}`, `Agent not installed: ${count('no-agent')}`),
    );
  if (count('skipped'))
    lines.push(tr(`Пропущено: ${count('skipped')}`, `Skipped: ${count('skipped')}`));
  for (const r of results) {
    if (r.outcome.kind === 'error') {
      lines.push(`${r.server.name}: ${r.outcome.message.split('\n')[0].slice(0, 120)}`);
    }
  }
  return lines.join('\n');
}

let autoRunning = false;

/**
 * Automatic update (if turned on in settings): at most every 6 hours, only
 * servers that already have the agent.
 */
export async function maybeAutoUpdateAgents() {
  if (!getSettings().autoUpdateAgent || autoRunning) return;
  const last = Number((await loadItem(AUTO_KEY).catch(() => null)) ?? 0);
  if (Date.now() - last < AUTO_EVERY_MS) return;
  autoRunning = true;
  try {
    await saveItem(AUTO_KEY, String(Date.now()));
    const servers = allServers().filter((s) => s.host !== 'demo');
    if (servers.length) await updateAgents(servers);
  } finally {
    autoRunning = false;
  }
}

/** Mutes or unmutes a server's notifications, also on the agent's push list. */
export async function setServerMuted(server: Server, muted: boolean) {
  updateServer(server.id, { alertsMuted: muted });
  const token = await getPushToken().catch(() => null);
  if (token) {
    await runAgent(server, ['push', muted ? 'remove' : 'add', token], { root: true }).catch(
      () => {},
    );
  }
}
