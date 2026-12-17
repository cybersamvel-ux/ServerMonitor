/**
 * Section 8: buttons on alert pushes, reminders while a problem lasts, the
 * digest, and one server watching another from outside (agent 0.3.0+).
 */
import * as Notifications from 'expo-notifications';
import { router, type Href } from 'expo-router';
import { Alert } from 'react-native';

import { logAction } from './action-log';
import { AgentError, agentAtLeast, base64Encode, runAgent } from './agent';
import type { AlertRule } from './alerts';
import { setMaintenance, syncQuietHours, untilText } from './maintenance';
import { getPushToken, previousPushTokens } from './notifications';
import { allServers, serversReady, type Server } from './servers';
import { getSettings, type DigestSettings } from './settings';
import { isEn, tr } from './i18n';

export const NOTIFY_MIN_AGENT = '0.3.0';

const MUTE = 'mute-1h';
const RESTART = 'restart';

/** Registers the action buttons the agent's pushes refer to by categoryId. */
export async function registerNotificationActions() {
  const mute = {
    identifier: MUTE,
    buttonTitle: tr('Заглушить на час', 'Mute for 1 hour'),
    options: { opensAppToForeground: true },
  };
  await Promise.all([
    Notifications.setNotificationCategoryAsync('alert', [mute]),
    Notifications.setNotificationCategoryAsync('container', [
      {
        identifier: RESTART,
        buttonTitle: tr('Перезапустить контейнер', 'Restart container'),
        options: { opensAppToForeground: true },
      },
      mute,
    ]),
    Notifications.setNotificationCategoryAsync('service', [
      {
        identifier: RESTART,
        buttonTitle: tr('Перезапустить сервис', 'Restart service'),
        options: { opensAppToForeground: true },
      },
      mute,
    ]),
  ]).catch((e) => console.warn('notification categories', e));
}

type PushData = {
  serverId?: string;
  serverHostname?: string;
  metric?: string;
  target?: string;
};

async function agentVersion(server: Server) {
  const v = await runAgent<{ version: string }>(server, ['version']).catch(() => null);
  return v?.version;
}

const isOld = (e: unknown) => e instanceof AgentError && e.code === 'BAD_ARGS';

async function serverOf(data: PushData | undefined) {
  await serversReady;
  return (
    allServers().find((s) => s.id === data?.serverId) ??
    allServers().find((s) => s.agentHostname && s.agentHostname === data?.serverHostname)
  );
}

/** A tap or a button on an alert notification. */
export async function handleNotificationResponse(response: Notifications.NotificationResponse) {
  const data = response.notification.request.content.data as PushData | undefined;
  const server = await serverOf(data);
  if (!server) return;
  const action = response.actionIdentifier;
  if (action === MUTE) {
    const until = Date.now() + 60 * 60_000;
    try {
      await setMaintenance(server, until);
      logAction(
        server,
        tr(
          'Алерты заглушены на час (из уведомления)',
          'Alerts muted for 1 hour (from notification)',
        ),
      );
      Alert.alert(
        tr('Алерты заглушены', 'Alerts muted'),
        tr(
          `${server.name}: тишина ${untilText(until)}.`,
          `${server.name}: muted ${untilText(until)}.`,
        ),
      );
    } catch (e) {
      Alert.alert(
        tr('Не получилось заглушить', "Couldn't mute"),
        e instanceof Error ? e.message : String(e),
      );
    }
    return;
  }
  if (action === RESTART && data?.target) {
    const isService = data.metric === 'service_down';
    const what = isService
      ? tr(`Сервис ${data.target}`, `Service ${data.target}`)
      : tr(`Контейнер ${data.target}`, `Container ${data.target}`);
    const args = isService
      ? ['service', 'action', 'restart', data.target]
      : ['docker', 'action', 'restart', data.target];
    try {
      await runAgent(server, args, { root: true });
      logAction(
        server,
        tr(`${what} перезапущен (из уведомления)`, `${what} restarted (from notification)`),
      );
      Alert.alert(
        tr('Перезапущен', 'Restarted'),
        tr(
          `${server.name}: ${what.toLowerCase()} перезапущен.`,
          `${server.name}: ${what.toLowerCase()} restarted.`,
        ),
      );
    } catch (e) {
      logAction(
        server,
        tr(`${what}: перезапуск из уведомления`, `${what}: restart from notification`),
        { ok: false, error: e },
      );
      Alert.alert(
        tr('Не перезапустился', "Couldn't restart"),
        e instanceof Error ? e.message : String(e),
      );
    }
    router.push(`/server/${server.id}/${isService ? 'services' : 'docker'}` as Href);
    return;
  }
  router.push(`/server/${server.id}/alerts` as Href);
}

// ---------- reminders and digest: kept by the agent ----------

export type PushStatus = {
  muteUntil: number;
  repeatMin?: number;
  digest?: { every: 'day' | 'week'; at: number; weekday?: number; tz?: string };
};

function timeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return tz;
  } catch {}
  return String(-new Date().getTimezoneOffset());
}

function digestArgs(token: string, d: DigestSettings) {
  if (d.every === 'off') return ['push', 'digest', token, 'off'];
  return d.every === 'day'
    ? ['push', 'digest', token, 'day', d.at, timeZone()]
    : ['push', 'digest', token, 'week', d.at, d.weekday, timeZone()];
}

/**
 * Sends this phone's notification preferences to one server: quiet hours,
 * reminders and digest. Old agents get only what they understand.
 */
export async function syncNotifyPrefs(server: Server) {
  if (server.host === 'demo' || server.alertsMuted) return false;
  await syncQuietHours(server);
  const token = await getPushToken().catch(() => null);
  if (!token) return false;
  const s = getSettings();
  try {
    // Provider switch (Expo → Firebase) or reinstall: move the server to the new token.
    const old = await previousPushTokens(token);
    if (old.length) {
      for (const t of old)
        await runAgent(server, ['push', 'remove', t], { root: true }).catch(() => {});
      await runAgent(server, ['push', 'add', token], { root: true });
    }
    await runAgent(server, ['push', 'repeat', String(s.repeatMin)], { root: true });
    // Language of the pushes; older agents don't know the command.
    await runAgent(server, ['push', 'lang', token, isEn ? 'en' : 'ru'], { root: true }).catch(
      () => {},
    );
    await runAgent(server, digestArgs(token, s.digest), { root: true });
    return true;
  } catch (e) {
    return isOld(e) ? 'old' : false;
  }
}

export async function syncNotifyPrefsAll() {
  await serversReady;
  const list = allServers().filter((s) => s.host !== 'demo' && !s.alertsMuted);
  const res = await Promise.all(list.map((s) => syncNotifyPrefs(s)));
  return {
    ok: res.filter((r) => r === true).length,
    total: list.length,
    old: res.filter((r) => r === 'old').length,
  };
}

/** Asks every server to send its digest right now (to check how it looks). */
export async function sendDigestNow() {
  const token = await getPushToken().catch(() => null);
  if (!token)
    throw new Error(
      tr(
        'Push-уведомления недоступны в этой сборке приложения',
        'Push notifications are not available in this build of the app',
      ),
    );
  const list = allServers().filter((s) => s.host !== 'demo' && !s.alertsMuted);
  const res = await Promise.allSettled(
    list.map((s) => runAgent(s, ['push', 'digest', token, 'now'], { root: true })),
  );
  const ok = res.filter((r) => r.status === 'fulfilled').length;
  if (!ok && res.some((r) => r.status === 'rejected' && isOld(r.reason)))
    throw new Error(
      tr(
        `Нужен агент ${NOTIFY_MIN_AGENT} или новее`,
        `Requires agent ${NOTIFY_MIN_AGENT} or later`,
      ),
    );
  return { ok, total: list.length };
}

// ---------- one server watches another ----------

export const hostTarget = (s: Server) =>
  `${s.host.includes(':') ? `[${s.host}]` : s.host}:${s.port || 22}`;

async function getRules(server: Server) {
  return (await runAgent<{ rules: AlertRule[] }>(server, ['alerts', 'get'], { root: true })).rules;
}

async function setRules(server: Server, rules: AlertRule[]) {
  await runAgent(server, ['alerts', 'set', base64Encode(JSON.stringify({ rules }))], {
    root: true,
  });
}

/** Which other servers watch `target` (by their host_down rules). */
export async function watchersOf(target: Server, candidates: Server[]) {
  const t = hostTarget(target);
  const res = await Promise.all(
    candidates.map(async (w) => {
      try {
        if (!agentAtLeast(await agentVersion(w), NOTIFY_MIN_AGENT))
          return { server: w, state: 'old' as const };
        const rules = await getRules(w);
        const on = rules.some((r) => r.metric === 'host_down' && r.target === t && r.enabled);
        return { server: w, state: on ? ('on' as const) : ('off' as const) };
      } catch {
        return { server: w, state: 'error' as const };
      }
    }),
  );
  return res;
}

export async function setWatch(watcher: Server, target: Server, on: boolean) {
  const t = hostTarget(target);
  const rules = (await getRules(watcher)).filter(
    (r) => !(r.metric === 'host_down' && r.target === t),
  );
  if (on)
    rules.push({
      id: `h${Date.now().toString(36)}`,
      name: target.name.slice(0, 100) || t,
      enabled: true,
      metric: 'host_down',
      op: '>',
      threshold: 0,
      forSeconds: 60,
      target: t,
    });
  await setRules(watcher, rules);
  logAction(
    watcher,
    on
      ? tr(`Слежу за ${target.name} снаружи`, `Watching ${target.name} from outside`)
      : tr(`Не слежу за ${target.name}`, `Stopped watching ${target.name}`),
  );
}
