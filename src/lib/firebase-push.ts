/**
 * Firebase delivery on the servers (agent 0.3.2+): either the user's own
 * relay backend, or a Firebase service-account key on each server.
 */
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';

import { AgentError, base64Encode, runAgent } from './agent';
import { tr } from './i18n';
import { allServers, serversReady, type Server } from './servers';

export type FirebaseResult = { ok: number; total: number; old: number; failed: string[] };

/** Picks the service-account JSON and checks it looks like one (the agent checks it fully). */
export async function pickServiceAccount(): Promise<{ json: string; project: string } | null> {
  const res = await DocumentPicker.getDocumentAsync({
    type: ['application/json', 'public.json', '*/*'],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (res.canceled || !res.assets?.[0]) return null;
  const json = await new File(res.assets[0].uri).text();
  let parsed: { type?: string; project_id?: string; private_key?: string };
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error(tr('Это не JSON-файл', 'This is not a JSON file'));
  }
  if (parsed.type !== 'service_account' || !parsed.project_id || !parsed.private_key)
    throw new Error(
      tr(
        'Нужен ключ сервисного аккаунта: Firebase → Настройки проекта → Сервисные аккаунты → Создать ключ',
        'A service-account key is needed: Firebase → Project settings → Service accounts → Generate key',
      ),
    );
  return { json, project: parsed.project_id };
}

async function applyAll(args: (s: Server) => string[]): Promise<FirebaseResult> {
  await serversReady;
  const list = allServers().filter((s) => s.host !== 'demo');
  const r: FirebaseResult = { ok: 0, total: list.length, old: 0, failed: [] };
  await Promise.all(
    list.map(async (s) => {
      try {
        await runAgent(s, args(s), { root: true });
        r.ok++;
      } catch (e) {
        if (e instanceof AgentError && (e.code === 'BAD_ARGS' || e.code === 'NOT_INSTALLED')) {
          // Agents before 0.3.2 don't know the command.
          if (
            /Неизвестная команда|Unknown push command/.test(e.message) ||
            e.code === 'NOT_INSTALLED'
          )
            r.old++;
          else r.failed.push(`${s.name}: ${e.message}`);
        } else r.failed.push(`${s.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
  return r;
}

/** Installs the service-account key on every server (direct FCM). */
export function setFirebaseKey(json: string | null) {
  return applyAll(() => ['push', 'fcm', json ? base64Encode(json) : 'off']);
}

/** Points every server at the user's relay backend. */
export function setPushRelay(url: string | null, secret = '') {
  return applyAll(() => (url ? ['push', 'relay', url, secret] : ['push', 'relay', 'off']));
}

export function describeFirebaseResult(r: FirebaseResult) {
  return [
    tr(`Готово: ${r.ok} из ${r.total}.`, `Done: ${r.ok} of ${r.total}.`),
    r.old
      ? tr(
          `Агент старше 0.3.2 или не установлен: ${r.old} — обновите агент.`,
          `Agent older than 0.3.2 or missing: ${r.old}. Update the agent.`,
        )
      : '',
    ...r.failed,
  ]
    .filter(Boolean)
    .join('\n');
}
