/**
 * Siri / Shortcuts (App Intents, Swift side in app-intents/). The app publishes
 * its servers with their last known health so «Статус серверов» answers without
 * opening the app; actions that change something open the app and ask first.
 */
import * as AppIntents from 'expo-app-intents';
import { router } from 'expo-router';
import { Alert, Platform } from 'react-native';

import { logAction } from './action-log';
import { runAgent } from './agent';
import { tr } from './i18n';
import { getServer, serversReady } from './servers';

export type CatalogRow = { id: string; name: string; host: string; sev: string; text: string };

let lastCatalog = '';
/** Replaces the server catalog Siri resolves names against (skipped when unchanged). */
export async function publishServerCatalog(rows: CatalogRow[]) {
  if (Platform.OS !== 'ios' || !AppIntents.isAvailable()) return;
  const records = rows.map((r) => ({
    id: r.id,
    title: r.name.trim() || r.host,
    subtitle: r.host,
    synonyms: [r.host],
    metadata: { sev: r.sev, text: r.text },
    hideInSpotlight: true,
  }));
  const key = JSON.stringify(records);
  if (key === lastCatalog) return;
  lastCatalog = key;
  try {
    await AppIntents.setEntityCatalogAsync('server', records);
  } catch (e) {
    lastCatalog = '';
    console.warn('Siri catalog update failed', e);
  }
}

/** Requests older than this are dropped instead of acted on late. */
const STALE_MS = 10 * 60_000;

function ask(title: string, message: string, confirm: string) {
  return new Promise<boolean>((resolve) =>
    Alert.alert(title, message, [
      { text: tr('Отмена', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
      { text: confirm, style: 'destructive', onPress: () => resolve(true) },
    ]),
  );
}

async function restart(serverId: string, kind: 'container' | 'service', target: string) {
  const server = getServer(serverId);
  if (!server) {
    Alert.alert(
      tr('Сервер не найден', 'Server not found'),
      tr('Его удалили из приложения.', 'It was removed from the app.'),
    );
    return;
  }
  if (!/^[\w.@:-]{1,128}$/.test(target)) {
    Alert.alert(
      tr('Не понял имя', 'Unclear name'),
      tr(
        `«${target}» — не похоже на имя ${kind === 'container' ? 'контейнера' : 'сервиса'}.`,
        `“${target}” doesn't look like a ${kind} name.`,
      ),
    );
    return;
  }
  const what =
    kind === 'service'
      ? tr(`Сервис ${target}`, `Service ${target}`)
      : tr(`Контейнер ${target}`, `Container ${target}`);
  const ok = await ask(
    tr('Перезапустить?', 'Restart?'),
    tr(
      `${what} на «${server.name}» (запрос из Siri).`,
      `${what} on “${server.name}” (requested via Siri).`,
    ),
    tr('Перезапустить', 'Restart'),
  );
  if (!ok) return;
  const args =
    kind === 'service'
      ? ['service', 'action', 'restart', target]
      : ['docker', 'action', 'restart', target];
  try {
    await runAgent(server, args, { root: true });
    logAction(server, tr(`${what} перезапущен (Siri)`, `${what} restarted (Siri)`));
    Alert.alert(tr('Перезапущен', 'Restarted'), `${server.name}: ${what}`);
  } catch (e) {
    logAction(server, tr(`${what}: перезапуск из Siri`, `${what}: restart from Siri`), {
      ok: false,
      error: e,
    });
    Alert.alert(
      tr('Не перезапустился', "Couldn't restart"),
      e instanceof Error ? e.message : String(e),
    );
  }
}

async function handle(inv: AppIntents.AppIntentInvocation) {
  const p = inv.params;
  const serverId = typeof p.serverId === 'string' ? p.serverId : '';
  if (Date.now() - inv.createdAt > STALE_MS) return;
  switch (inv.name) {
    case 'openServer':
      if (getServer(serverId)) router.push({ pathname: '/server/[id]', params: { id: serverId } });
      return;
    case 'restartContainer':
      return restart(serverId, 'container', String(p.container ?? '').trim());
    case 'restartService':
      return restart(serverId, 'service', String(p.service ?? '').trim());
  }
}

/** Mount once under the navigator: handles queued and live Siri requests. */
export function SiriIntents() {
  AppIntents.useAppIntents(async (pending) => {
    await serversReady;
    for (const inv of pending) {
      try {
        // Removed first: a restart must never repeat because the app died mid-way.
        await AppIntents.removePendingInvocationAsync(inv.id);
        await handle(inv);
      } catch (e) {
        console.warn('Siri request failed', inv.name, e);
      }
    }
  });
  return null;
}
