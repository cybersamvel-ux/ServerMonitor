/**
 * This phone's own SSH key (Ed25519), made on the device. The private half
 * never leaves the secure store; servers get the public line in
 * ~/.ssh/authorized_keys, and a login with the key is checked before the
 * app ever switches a server to it.
 */
import * as SecureStore from 'expo-secure-store';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

import { runShell } from './agent';
import { appendKeyCommand, blobOf, revokeKeyCommand } from './authorized-keys';
import { updateServer, type Server } from './servers';
import { loadSecret, saveSecret } from './secrets';
import { connectTo } from './ssh/connection-manager';
import { logged } from './action-log';

export type DeviceKey = {
  privateKey: string;
  /** One authorized_keys line: "ssh-ed25519 AAAA… comment". */
  publicKey: string;
  fingerprint: string;
  createdAt: number;
};

const STORE_KEY = 'device_ssh_key';

let cached: DeviceKey | null | undefined;
const listeners = new Set<() => void>();

export async function loadDeviceKey(): Promise<DeviceKey | null> {
  if (cached !== undefined) return cached;
  const raw = await SecureStore.getItemAsync(STORE_KEY);
  cached = raw ? (JSON.parse(raw) as DeviceKey) : null;
  return cached;
}

async function storeDeviceKey(key: DeviceKey | null) {
  if (key) await SecureStore.setItemAsync(STORE_KEY, JSON.stringify(key));
  else await SecureStore.deleteItemAsync(STORE_KEY);
  cached = key;
  listeners.forEach((fn) => fn());
}

async function generateKey(): Promise<DeviceKey> {
  if (Platform.OS === 'web') throw new Error('Ключ можно создать только в мобильном приложении');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ssh = require('@osuki-dev/react-native-ssh') as {
    generateKeyPair(o: { type?: 'ed25519'; comment?: string }): Promise<{
      privateKey: string;
      publicKey: string;
      fingerprint: string;
    }>;
  };
  const day = new Date().toISOString().slice(0, 10);
  const pair = await ssh.generateKeyPair({ type: 'ed25519', comment: `servermonitor-${day}` });
  return { ...pair, publicKey: pair.publicKey.trim(), createdAt: Date.now() };
}

/** Creates the key once; later calls return the existing one. */
export async function createDeviceKey(): Promise<DeviceKey> {
  const existing = await loadDeviceKey();
  if (existing) return existing;
  const key = await generateKey();
  await storeDeviceKey(key);
  return key;
}

/** The phone key for UI; null while there is none. */
export function useDeviceKey() {
  const [key, setKey] = useState<DeviceKey | null>(cached ?? null);
  const [ready, setReady] = useState(cached !== undefined);
  useEffect(() => {
    const sync = () => {
      setKey(cached ?? null);
      setReady(true);
    };
    listeners.add(sync);
    loadDeviceKey().then(sync, sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);
  return { key, ready };
}

/** Opens a separate connection with the phone key: proves the login works. */
export async function verifyDeviceKeyLogin(server: Server, privateKey?: string) {
  const conn = await connectTo(
    { ...server, authType: 'key' },
    privateKey ? { privateKey } : { deviceKey: true },
  );
  try {
    const r = await conn.exec('echo __LOGIN_OK__');
    if (!r.stdout.includes('__LOGIN_OK__'))
      throw new Error('Сервер не ответил после входа по ключу');
  } finally {
    await conn.disconnect().catch(() => {});
  }
}

/**
 * Puts the phone key on the server over the current connection and checks a
 * login with it. Nothing about how the app logs in changes here.
 */
async function installDeviceKeyRaw(server: Server) {
  const key = await createDeviceKey();
  const r = await runShell(server, appendKeyCommand(key.publicKey));
  if (!r.stdout.includes('__KEY_OK__')) {
    const msg = (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n');
    throw new Error(msg || 'Не удалось записать ключ в ~/.ssh/authorized_keys');
  }
  try {
    await verifyDeviceKeyLogin(server);
  } catch (e) {
    throw new Error(
      `Ключ записан, но войти с ним не получилось: ${e instanceof Error ? e.message : String(e)}. Возможно, на сервере выключен вход по ключам (PubkeyAuthentication). Вход по паролю продолжает работать.`,
    );
  }
  updateServer(server.id, { deviceKeyInstalled: Date.now() });
}

/**
 * Switches the server to the phone key after one more login check. The
 * password stays saved: sudo still needs it for a non-root user.
 */
async function switchToDeviceKeyRaw(server: Server) {
  await verifyDeviceKeyLogin(server);
  const secret = await loadSecret(server.id);
  await saveSecret(server.id, { deviceKey: true, password: secret?.password });
  updateServer(server.id, { authType: 'key' });
}

// ---------- several servers at once ----------

export type KeyResult = { server: Server; ok: boolean; message?: string };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function eachLimited<T>(items: T[], fn: (item: T) => Promise<void>, limit = 3) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

/** Which servers log in with the phone key, and which have it added. */
export async function phoneKeyUsage(servers: Server[]) {
  const login: Server[] = [];
  const installed: Server[] = [];
  for (const s of servers) {
    if (s.host === 'demo') continue;
    const secret = s.authType === 'key' ? await loadSecret(s.id) : null;
    const usesIt = !!secret?.deviceKey;
    if (usesIt) login.push(s);
    if (usesIt || s.deviceKeyInstalled) installed.push(s);
  }
  return { login, installed };
}

/** Adds the phone key to each server (and checks the login); login method stays. */
export async function installDeviceKeyMany(
  servers: Server[],
  onProgress?: (done: number, total: number) => void,
): Promise<KeyResult[]> {
  await createDeviceKey();
  const list = servers.filter((s) => s.host !== 'demo');
  const results: KeyResult[] = [];
  await eachLimited(list, async (server) => {
    try {
      await installDeviceKey(server);
      results.push({ server, ok: true });
    } catch (e) {
      results.push({ server, ok: false, message: errText(e) });
    }
    onProgress?.(results.length, list.length);
  });
  return results;
}

export async function switchManyToDeviceKey(servers: Server[]): Promise<KeyResult[]> {
  const results: KeyResult[] = [];
  await eachLimited(servers, async (server) => {
    try {
      await switchToDeviceKey(server);
      results.push({ server, ok: true });
    } catch (e) {
      results.push({ server, ok: false, message: errText(e) });
    }
  });
  return results;
}

/**
 * Replaces the phone key without losing access anywhere:
 * 1. the new key is added to every server that has the old one, and a login
 *    with it is checked;
 * 2. a server that logs in with the old key but couldn't take the new one
 *    keeps the old key as its own (so it still connects);
 * 3. the new key becomes the phone key;
 * 4. optionally the old key is revoked where the new one works.
 */
export async function rotateDeviceKey(
  servers: Server[],
  opts: { revokeOld: boolean; onProgress?: (text: string) => void },
): Promise<KeyResult[]> {
  const old = await loadDeviceKey();
  if (!old) throw new Error('Ключа ещё нет');
  const fresh = await generateKey();
  const { login, installed } = await phoneKeyUsage(servers);
  const loginIds = new Set(login.map((s) => s.id));
  const results: KeyResult[] = [];

  opts.onProgress?.(`Добавляю новый ключ: 0 из ${installed.length}`);
  await eachLimited(installed, async (server) => {
    try {
      const r = await runShell(server, appendKeyCommand(fresh.publicKey));
      if (!r.stdout.includes('__KEY_OK__')) {
        throw new Error((r.stderr || r.stdout).trim().split('\n').pop() || 'ключ не записан');
      }
      await verifyDeviceKeyLogin(server, fresh.privateKey);
      results.push({ server, ok: true });
    } catch (e) {
      if (loginIds.has(server.id)) {
        // Keep this server working with the old key, as its own key.
        const secret = await loadSecret(server.id);
        await saveSecret(server.id, {
          password: secret?.password,
          privateKey: old.privateKey,
        });
      }
      results.push({ server, ok: false, message: errText(e) });
    }
    opts.onProgress?.(`Добавляю новый ключ: ${results.length} из ${installed.length}`);
  });

  await storeDeviceKey(fresh);
  for (const r of results) {
    updateServer(r.server.id, { deviceKeyInstalled: r.ok ? Date.now() : undefined });
  }

  if (opts.revokeOld) {
    const oldBlob = blobOf(old.publicKey);
    const ok = results.filter((r) => r.ok);
    let n = 0;
    opts.onProgress?.(`Отзываю старый ключ: 0 из ${ok.length}`);
    await eachLimited(ok, async (r) => {
      try {
        if (oldBlob) await runShell(r.server, revokeKeyCommand(oldBlob));
      } catch (e) {
        r.message = `старый ключ не отозван: ${errText(e)}`;
      }
      opts.onProgress?.(`Отзываю старый ключ: ${++n} из ${ok.length}`);
    });
  }
  return results;
}

/**
 * Deletes the phone key. Refused while a server logs in with it; with
 * `revoke` it is first removed from the servers it was added to.
 */
export async function deleteDeviceKey(
  servers: Server[],
  opts: { revoke: boolean },
): Promise<KeyResult[]> {
  const key = await loadDeviceKey();
  if (!key) return [];
  const { login, installed } = await phoneKeyUsage(servers);
  if (login.length) {
    throw new Error(
      `Этим ключом приложение входит на ${login.map((s) => s.name).join(', ')}. Сначала переключите вход или замените ключ.`,
    );
  }
  const results: KeyResult[] = [];
  const blob = blobOf(key.publicKey);
  if (opts.revoke && blob) {
    await eachLimited(installed, async (server) => {
      try {
        const r = await runShell(server, revokeKeyCommand(blob));
        if (!r.stdout.includes('__KEY_OK__')) throw new Error(r.stderr.trim() || 'не отозван');
        results.push({ server, ok: true });
      } catch (e) {
        results.push({ server, ok: false, message: errText(e) });
      }
    });
  }
  for (const s of installed) updateServer(s.id, { deviceKeyInstalled: undefined });
  await storeDeviceKey(null);
  return results;
}

/** "Готово на 3 из 4. Не получилось: web — таймаут." */
export function describeKeyResults(results: KeyResult[]) {
  const ok = results.filter((r) => r.ok).length;
  const bad = results.filter((r) => !r.ok);
  const lines = [`Готово на ${ok} из ${results.length}.`];
  for (const r of bad.slice(0, 5)) lines.push(`${r.server.name}: ${r.message ?? 'ошибка'}`);
  for (const r of results.filter((x) => x.ok && x.message).slice(0, 3))
    lines.push(`${r.server.name}: ${r.message}`);
  return lines.join('\n');
}

// ---------- journalled entry points ----------

export function installDeviceKey(server: Server) {
  return logged(server, 'Ключ телефона добавлен на сервер', () => installDeviceKeyRaw(server));
}

export function switchToDeviceKey(server: Server) {
  return logged(server, 'Вход по ключу телефона', () => switchToDeviceKeyRaw(server));
}

/** Import from another phone: only when this phone has no key of its own yet. */
export async function adoptDeviceKey(key: DeviceKey) {
  if (await loadDeviceKey()) return false;
  if (!key?.privateKey || !key.publicKey) return false;
  await storeDeviceKey(key);
  return true;
}
