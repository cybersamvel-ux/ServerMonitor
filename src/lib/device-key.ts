/**
 * This phone's own SSH key (Ed25519), made on the device. The private half
 * never leaves the secure store; servers get the public line in
 * ~/.ssh/authorized_keys, and a login with the key is checked before the
 * app ever switches a server to it.
 */
import * as SecureStore from 'expo-secure-store';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

import { runShell, shq } from './agent';
import { updateServer, type Server } from './servers';
import { loadSecret, saveSecret } from './secrets';
import { connectTo } from './ssh/connection-manager';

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

/** Creates the key once; later calls return the existing one. */
export async function createDeviceKey(): Promise<DeviceKey> {
  const existing = await loadDeviceKey();
  if (existing) return existing;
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
  const key: DeviceKey = { ...pair, publicKey: pair.publicKey.trim(), createdAt: Date.now() };
  await SecureStore.setItemAsync(STORE_KEY, JSON.stringify(key));
  cached = key;
  listeners.forEach((fn) => fn());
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

/** Appends the line to ~/.ssh/authorized_keys of the login user, once. */
function installCommand(publicKey: string) {
  const line = shq(publicKey);
  return [
    'set -e',
    'umask 077',
    'mkdir -p "$HOME/.ssh"',
    'chmod 700 "$HOME/.ssh"',
    'f="$HOME/.ssh/authorized_keys"',
    'touch "$f"',
    'chmod 600 "$f"',
    // A last line without a newline would glue the key onto it.
    'if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi',
    `grep -qxF ${line} "$f" || printf '%s\\n' ${line} >> "$f"`,
    // SELinux (RHEL, Fedora) refuses keys with a wrong file label.
    'if command -v restorecon >/dev/null 2>&1; then restorecon -R "$HOME/.ssh" >/dev/null 2>&1 || true; fi',
    'echo __KEY_OK__',
  ].join('\n');
}

/** Opens a separate connection with the phone key: proves the login works. */
export async function verifyDeviceKeyLogin(server: Server) {
  const conn = await connectTo({ ...server, authType: 'key' }, { deviceKey: true });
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
export async function installDeviceKey(server: Server) {
  const key = await createDeviceKey();
  const r = await runShell(server, installCommand(key.publicKey));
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
export async function switchToDeviceKey(server: Server) {
  await verifyDeviceKeyLogin(server);
  const secret = await loadSecret(server.id);
  await saveSecret(server.id, { deviceKey: true, password: secret?.password });
  updateServer(server.id, { authType: 'key' });
}
