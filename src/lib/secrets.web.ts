// SSH is native-only, so the web build never needs real credentials.
// Keep them in memory just so the forms behave the same way.
export type SshSecret = {
  password?: string;
  privateKey?: string;
  passphrase?: string;
};

const memory = new Map<string, SshSecret>();

export async function loadSecret(serverId: string): Promise<SshSecret | null> {
  return memory.get(serverId) ?? null;
}

export async function saveSecret(serverId: string, secret: SshSecret): Promise<void> {
  memory.set(serverId, secret);
}

export async function deleteSecret(serverId: string): Promise<void> {
  memory.delete(serverId);
}
