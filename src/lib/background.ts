import * as BackgroundTask from 'expo-background-task';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';

import { flushWidget, noteAlert, setWidgetHealth } from './widget-data';
import { AgentError, runAgent } from './agent';
import { alertAbout, alertCategory, alertHeadline } from './alert-links';
import { eventMessage, type AlertEvent } from './alerts';
import { showLocalNotification } from './notifications';
import { tellServerName } from './notify-extras';
import { allServers, isMuted, serversReady, type Server } from './servers';
import { phoneOnline } from './network-watch';
import { closeAll } from './ssh/connection-manager';
import { AppState } from 'react-native';
import { SshClientError } from './ssh/types';
import { loadItem, saveItem } from './storage';
import { tr } from './i18n';

export const ALERTS_TASK = 'server-alerts-check';
const LAST_SEEN_KEY = 'alerts.lastSeen.v1';
const SETTINGS_KEY = 'alerts.settings.v1';
const DOWN_KEY = 'alerts.unreachable.v1';
/** Failed background checks in a row before «недоступен» (one may be the phone's network). */
const DOWN_AFTER = 2;

/** Connection-level failures, not agent errors: the server itself didn't answer. */
const isUnreachable = (e: unknown) =>
  e instanceof SshClientError && (e.code === 'TIMEOUT' || e.code === 'UNKNOWN');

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

const PER_SERVER_MS = 20_000;

async function presentedPushes() {
  try {
    const list = await Notifications.getPresentedNotificationsAsync();
    return list.flatMap((n) => {
      const d = n.request.content.data as
        | { serverHostname?: string; serverId?: string; ruleId?: string; ts?: number | string }
        | undefined;
      return d?.serverHostname && d.ruleId
        ? [
            {
              host: d.serverHostname,
              server: d.serverId,
              rule: d.ruleId,
              at: n.date,
              ts: Number(d.ts) || 0,
            },
          ]
        : [];
    });
  } catch {
    return [];
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new SshClientError('TIMEOUT', tr('Нет ответа', 'No response'))),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export function checkAlertsNow(): Promise<number> {
  // The background task and the on-open catch-up may overlap: never notify twice.
  inFlight ??= doCheck().finally(() => (inFlight = null));
  return inFlight;
}

async function doCheck(): Promise<number> {
  await serversReady;
  const lastSeen: Record<string, number> = JSON.parse((await loadItem(LAST_SEEN_KEY)) ?? '{}');
  // Server id → failed checks in a row; a negative number = «недоступен» already shown.
  const down: Record<string, number> = JSON.parse((await loadItem(DOWN_KEY)) ?? '{}');
  let shown = 0;
  // Agent pushes already in Notification Centre: the same event isn't shown twice.
  const pushed = await presentedPushes();
  const unreachable: { server: Server; error: unknown }[] = [];
  let checked = 0;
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
          checked++;
          try {
            // iOS gives the whole task about 30 s: a slow server mustn't eat all of it.
            const events = await withTimeout(
              runAgent<AlertEvent[]>(server, ['alerts', 'events', '--since', String(since)]),
              PER_SERVER_MS,
            );
            const fresh = events.filter((e) => e.ts > since);
            const last = fresh.filter((e) => e.state !== 'info').at(-1);
            if (last)
              setWidgetHealth(
                server.id,
                last.state === 'firing' ? 'critical' : 'ok',
                last.state === 'firing' ? eventMessage(last) : '',
              );
            else if ((down[server.id] ?? 0) < 0) setWidgetHealth(server.id, 'ok', '');
            for (const ev of fresh) {
              if (ev.state !== 'resolved') noteAlert(server.id, eventMessage(ev));
              // A push names a container's alert "rule|container".
              const rule = ev.subject ? `${ev.ruleId}|${ev.subject}` : ev.ruleId;
              if (
                pushed.some(
                  (p) =>
                    (p.server
                      ? p.server === server.id
                      : !!server.agentHostname && p.host === server.agentHostname) &&
                    p.rule === rule &&
                    (p.ts ? p.ts === ev.ts : Math.abs(p.at - ev.ts) < 10 * 60_000),
                )
              )
                continue;
              const about = alertAbout(ev);
              await showLocalNotification(
                alertHeadline(server, ev),
                eventMessage(ev),
                { serverId: server.id, ...about },
                alertCategory(about),
              );
              shown++;
            }
            lastSeen[server.id] = Math.max(since, ...events.map((e) => e.ts));
            if ((down[server.id] ?? 0) < 0) {
              await showLocalNotification(
                tr(`✅ ${server.name}: снова на связи`, `✅ ${server.name}: back online`),
                tr(
                  'Телефон снова подключается к серверу',
                  'The phone can connect to the server again',
                ),
                { serverId: server.id, ruleId: 'unreachable', state: 'resolved' },
              );
              shown++;
            }
            delete down[server.id];
            // Awaited: the background task closes the connections when it's done.
            await withTimeout(tellServerName(server), 5000).catch(() => {});
          } catch (e) {
            if (isUnreachable(e) && !server.poweredOffAt) {
              unreachable.push({ server, error: e });
              return;
            }
            if (!(e instanceof AgentError && e.code === 'NOT_INSTALLED')) {
              console.warn(`alerts check failed for ${server.name}`, e);
            }
          }
        }),
    );
    // Every server silent at once, or no network: it's the phone, not the servers.
    const phoneProblem =
      (unreachable.length > 1 && unreachable.length === checked) || !(await phoneOnline());
    if (!phoneProblem) {
      for (const { server, error } of unreachable) {
        const n = down[server.id] ?? 0;
        if (n < 0) continue;
        if (n + 1 < DOWN_AFTER) {
          down[server.id] = n + 1;
          continue;
        }
        await showLocalNotification(
          tr(`🔴 ${server.name}: Сервер недоступен`, `🔴 ${server.name}: Server unreachable`),
          tr(
            `Телефон не может подключиться: ${error instanceof Error ? error.message : 'нет ответа'}`,
            `The phone can't connect: ${error instanceof Error ? error.message : 'no response'}`,
          ),
          { serverId: server.id, ruleId: 'unreachable', state: 'firing' },
          'alert',
        );
        down[server.id] = -1;
        setWidgetHealth(server.id, 'offline', tr('нет связи', 'offline'));
        shown++;
      }
    }
  } finally {
    await flushWidget().catch(() => {});
    await saveItem(LAST_SEEN_KEY, JSON.stringify(lastSeen));
    await saveItem(DOWN_KEY, JSON.stringify(down));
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
    // Android runs this while the app is open too: keep the screens' connections.
    if (AppState.currentState !== 'active') closeAll();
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
