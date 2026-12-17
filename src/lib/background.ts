import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';

import { AgentError, runAgent } from './agent';
import type { AlertEvent } from './alerts';
import { showLocalNotification } from './notifications';
import { allServers, isMuted, serversReady } from './servers';
import { closeAll } from './ssh/connection-manager';
import { loadItem, saveItem } from './storage';

export const ALERTS_TASK = 'server-alerts-check';
const LAST_SEEN_KEY = 'alerts.lastSeen.v1';
const SETTINGS_KEY = 'alerts.settings.v1';

export type AlertSettings = { background: boolean };

export async function loadAlertSettings(): Promise<AlertSettings> {
  const raw = await loadItem(SETTINGS_KEY);
  return raw ? (JSON.parse(raw) as AlertSettings) : { background: false };
}

/**
 * Pulls new alert events from every server's agent and shows them as local
 * notifications. Uses the pooled connection (one per server) and closes
 * everything afterwards, since the OS gives background tasks only ~30 s.
 */
let inFlight: Promise<number> | null = null;

export function checkAlertsNow(): Promise<number> {
  // The background task and the on-open catch-up may overlap: never notify twice.
  inFlight ??= doCheck().finally(() => (inFlight = null));
  return inFlight;
}

async function doCheck(): Promise<number> {
  await serversReady;
  const lastSeen: Record<string, number> = JSON.parse((await loadItem(LAST_SEEN_KEY)) ?? '{}');
  let shown = 0;
  try {
    await Promise.all(
      allServers()
        .filter((s) => s.host !== 'demo')
        .map(async (server) => {
          if (isMuted(server)) {
            // Muted: skip, and don't replay what happened while muted after unmuting.
            lastSeen[server.id] = Date.now();
            return;
          }
          const since = lastSeen[server.id] ?? Date.now() - 60 * 60 * 1000;
          try {
            const events = await runAgent<AlertEvent[]>(server, [
              'alerts',
              'events',
              '--since',
              String(since),
            ]);
            for (const ev of events.filter((e) => e.ts > since)) {
              const prefix = ev.state === 'firing' ? '🔴' : ev.state === 'info' ? '🔑' : '✅';
              await showLocalNotification(`${prefix} ${server.name}`, ev.message, {
                serverId: server.id,
              });
              shown++;
            }
            lastSeen[server.id] = Math.max(since, ...events.map((e) => e.ts));
          } catch (e) {
            if (!(e instanceof AgentError && e.code === 'NOT_INSTALLED')) {
              console.warn(`alerts check failed for ${server.name}`, e);
            }
          }
        }),
    );
  } finally {
    await saveItem(LAST_SEEN_KEY, JSON.stringify(lastSeen));
  }
  return shown;
}

// Must be defined at module scope so the OS can wake the JS runtime into it.
TaskManager.defineTask(ALERTS_TASK, async () => {
  try {
    await checkAlertsNow();
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch {
    return BackgroundTask.BackgroundTaskResult.Failed;
  } finally {
    closeAll();
  }
});

export async function setBackgroundChecks(enabled: boolean) {
  await saveItem(SETTINGS_KEY, JSON.stringify({ background: enabled } satisfies AlertSettings));
  const registered = await TaskManager.isTaskRegisteredAsync(ALERTS_TASK);
  if (enabled && !registered) {
    await BackgroundTask.registerTaskAsync(ALERTS_TASK, { minimumInterval: 15 });
  } else if (!enabled && registered) {
    await BackgroundTask.unregisterTaskAsync(ALERTS_TASK);
  }
}

export async function backgroundAvailable() {
  const status = await BackgroundTask.getStatusAsync();
  return status === BackgroundTask.BackgroundTaskStatus.Available;
}

/** Debug builds only: runs the background worker right now. */
export async function triggerBackgroundForTesting() {
  return BackgroundTask.triggerTaskWorkerForTestingAsync();
}
