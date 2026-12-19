/**
 * Moving to another phone: every server with its password or key, notes,
 * snippets (and optionally this phone's SSH key) in one file encrypted with
 * a password of the user's choice.
 */
import { adoptGlobalChannels, exportGlobalChannels, type SharedChannels } from './global-channels';
import { tr } from '@/lib/i18n';
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import { adoptDeviceKey, loadDeviceKey, type DeviceKey } from './device-key';
import { syncPayReminder } from './pay-reminder';
import { randomBytes } from './random';
import { loadSecret, saveSecret, type SshSecret } from './secrets';
import {
  addServer,
  allServers,
  connectionKey,
  newServerId,
  serversReady,
  type Server,
} from './servers';
import { allSnippets, mergeSnippets, type Snippet } from './snippets';
import { open, seal, type Sealed } from './transfer-crypto';

type Payload = {
  app: 'ServerMonitor';
  createdAt: number;
  servers: { server: Server; secret: SshSecret | null }[];
  snippets: Snippet[];
  deviceKey?: DeviceKey;
  channels?: SharedChannels['items'];
};

function random(n: number) {
  const b = randomBytes(n);
  if (!b)
    throw new Error(
      tr(
        'Экспорт заработает после обновления приложения (нужна новая сборка).',
        'Export will work after an app update (a new build is needed).',
      ),
    );
  return b;
}

/** Fields that belong to this phone's state, not to the server. */
function portable(s: Server): Server {
  const { hostKeyMismatch: _m, poweredOffAt: _p, mutedUntil: _u, rebootAdvised: _r, ...rest } = s;
  return rest;
}

export async function exportServers(password: string, withDeviceKey: boolean) {
  if (password.length < 8)
    throw new Error(tr('Пароль — не короче 8 символов', 'Password must be at least 8 characters'));
  await serversReady;
  const list = allServers().filter((s) => s.host !== 'demo');
  const payload: Payload = {
    app: 'ServerMonitor',
    createdAt: Date.now(),
    servers: await Promise.all(
      list.map(async (s) => ({ server: portable(s), secret: await loadSecret(s.id) })),
    ),
    snippets: await allSnippets(),
    channels: (await exportGlobalChannels()).items,
  };
  if (withDeviceKey) payload.deviceKey = (await loadDeviceKey()) ?? undefined;
  const sealed = await seal(JSON.stringify(payload), password, random);
  const day = new Date().toISOString().slice(0, 10);
  const file = new File(Paths.cache, `servermonitor-${day}.smbackup`);
  if (file.exists) file.delete();
  file.create();
  file.write(JSON.stringify(sealed));
  await Sharing.shareAsync(file.uri, {
    mimeType: 'application/octet-stream',
    dialogTitle: tr('Файл с серверами', 'Servers file'),
  });
  return list.length;
}

/** Picks a file; null when the user cancelled. */
export async function pickExportFile(): Promise<Sealed | null> {
  const res = await DocumentPicker.getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (res.canceled || !res.assets?.[0]) return null;
  const text = await new File(res.assets[0].uri).text();
  try {
    return JSON.parse(text) as Sealed;
  } catch {
    throw new Error(
      tr('Это не файл экспорта ServerMonitor', 'This is not a ServerMonitor export file'),
    );
  }
}

export type ImportResult = { added: number; skipped: number; snippets: number; deviceKey: boolean };

/**
 * Adds servers that aren't here yet (same address, port, user, way of login
 * = already here). Jump hosts are re-linked to the new ids.
 */
export async function importServers(file: Sealed, password: string): Promise<ImportResult> {
  const data = JSON.parse(await open(file, password)) as Payload;
  if (data?.app !== 'ServerMonitor' || !Array.isArray(data.servers))
    throw new Error(tr('Файл повреждён', 'The file is damaged'));
  await serversReady;
  // Old id → id here: a duplicate maps to the server we already have.
  const idMap = new Map<string, string>();
  const fresh: Payload['servers'] = [];
  for (const item of data.servers) {
    const dup = allServers().find((x) => connectionKey(x) === connectionKey(item.server));
    if (dup) idMap.set(item.server.id, dup.id);
    else {
      const taken = allServers().some((x) => x.id === item.server.id);
      idMap.set(item.server.id, taken ? newServerId() : item.server.id);
      fresh.push(item);
    }
  }
  for (const { server, secret } of fresh) {
    const id = idMap.get(server.id) ?? newServerId();
    const { id: _id, createdAt: _c, ...rest } = server;
    const added = addServer(
      { ...rest, jumpId: server.jumpId ? idMap.get(server.jumpId) : undefined },
      id,
    );
    if (secret) await saveSecret(id, secret);
    syncPayReminder(added).catch(() => {});
  }
  if (data.channels) {
    // The servers may have other ids here.
    const to = (id: string) => idMap.get(id) ?? id;
    const items = Object.fromEntries(
      Object.entries(data.channels).map(([id, x]) => [
        id,
        {
          ...x,
          channel: {
            ...x.channel,
            servers: x.channel.servers?.map(to) ?? null,
            overrides: Object.fromEntries(
              Object.entries(x.channel.overrides).map(([s, o]) => [to(s), o]),
            ),
            form: {
              ...x.channel.form,
              members: x.channel.form.members.map((m) =>
                m.servers ? { ...m, servers: m.servers.map(to) } : m,
              ),
            },
          },
        },
      ]),
    );
    await adoptGlobalChannels({ items, deleted: {} });
  }
  const snippets = Array.isArray(data.snippets) ? await mergeSnippets(data.snippets) : 0;
  const deviceKey = data.deviceKey ? await adoptDeviceKey(data.deviceKey) : false;
  return { added: fresh.length, skipped: data.servers.length - fresh.length, snippets, deviceKey };
}
