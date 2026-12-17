import * as SecureStore from 'expo-secure-store';

export type SshSecret = {
  password?: string;
  privateKey?: string;
  passphrase?: string;
  /** Log in with this phone's own key (lib/device-key) instead of `privateKey`. */
  deviceKey?: boolean;
};

const keyFor = (serverId: string) => `ssh_secret_${serverId}`;

export async function loadSecret(serverId: string): Promise<SshSecret | null> {
  const raw = await SecureStore.getItemAsync(keyFor(serverId));
  return raw ? (JSON.parse(raw) as SshSecret) : null;
}

export async function saveSecret(serverId: string, secret: SshSecret): Promise<void> {
  await SecureStore.setItemAsync(keyFor(serverId), JSON.stringify(secret));
}

export async function deleteSecret(serverId: string): Promise<void> {
  await SecureStore.deleteItemAsync(keyFor(serverId));
}
