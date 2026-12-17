import { useSyncExternalStore } from 'react';

import { loadItem, saveItem } from './storage';

export type AuthType = 'password' | 'key';

/** Non-secret server settings. Passwords/keys live in SecureStore (see secrets.ts). */
export type Server = {
  id: string;
  name: string;
  /** Hostname or IP. The special value `demo` simulates a Linux server. */
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  /** SHA256 host key fingerprint, remembered on first connect (trust on first use). */
  hostKeyFingerprint?: string;
  /** Key type of the trusted host key (ssh-ed25519, …). */
  hostKeyAlgorithm?: string;
  /** The server offered a different host key: the app refuses to connect until the user decides. */
  /** Powered off from the app (ms; in the future = scheduled). Cleared when it answers again. */
  poweredOffAt?: number;
  hostKeyMismatch?: { fingerprint: string; algorithm: string; seenAt: number };
  /** `hostname` reported by the server; maps agent push notifications back to this server. */
  agentHostname?: string;
  /** Alerts from this server don't notify the phone (no push, no background alerts). */
  alertsMuted?: boolean;
  /** Maintenance: alerts are silent until this time (ms); the agent keeps it too. */
  mutedUntil?: number;
  /** When this phone's SSH key was added to the server and a login with it checked. */
  deviceKeyInstalled?: number;
  /** History before this moment is hidden (for agents that can't clear it). */
  eventsClearedAt?: number;
  createdAt: number;
};

/** Alerts from this server are silenced right now (forever or until a time). */
export function isMuted(s: Server, now = Date.now()) {
  return !!s.alertsMuted || (s.mutedUntil ?? 0) > now;
}

export type NewServer = Omit<Server, 'id' | 'createdAt'>;

const STORAGE_KEY = 'servers.v2';

let servers: Server[] = [];
let loaded = false;
const listeners = new Set<() => void>();
const changeHandlers = new Set<(id: string, kind: 'updated' | 'removed') => void>();

function emit() {
  listeners.forEach((l) => l());
}

function persist() {
  saveItem(STORAGE_KEY, JSON.stringify(servers)).catch((e) =>
    console.warn('Failed to save servers', e),
  );
}

let resolveReady: () => void = () => {};
/** Resolves once the saved server list has been read (needed in background tasks). */
export const serversReady = new Promise<void>((r) => (resolveReady = r));

(async () => {
  try {
    const raw = await loadItem(STORAGE_KEY);
    if (raw) servers = JSON.parse(raw) as Server[];
  } catch (e) {
    console.warn('Failed to load servers', e);
  }
  loaded = true;
  emit();
  resolveReady();
})();

export function allServers() {
  return servers;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useServers() {
  const list = useSyncExternalStore(
    subscribe,
    () => servers,
    () => servers,
  );
  const isLoaded = useSyncExternalStore(
    subscribe,
    () => loaded,
    () => loaded,
  );
  return { servers: list, loaded: isLoaded };
}

export function useServer(id: string | undefined) {
  const { servers: list } = useServers();
  return list.find((s) => s.id === id);
}

export function getServer(id: string) {
  return servers.find((s) => s.id === id);
}

/** Lets the SSH layer drop pooled connections when a server is edited or removed. */
export function onServerChange(handler: (id: string, kind: 'updated' | 'removed') => void) {
  changeHandlers.add(handler);
  return () => changeHandlers.delete(handler);
}

export function newServerId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function addServer(input: NewServer, id = newServerId()): Server {
  const server: Server = { ...input, id, createdAt: Date.now() };
  servers = [...servers, server];
  emit();
  persist();
  return server;
}

export function updateServer(id: string, patch: Partial<NewServer>) {
  servers = servers.map((s) => (s.id === id ? { ...s, ...patch } : s));
  emit();
  persist();
  changeHandlers.forEach((h) => h(id, 'updated'));
}

export function removeServer(id: string) {
  servers = servers.filter((s) => s.id !== id);
  emit();
  persist();
  changeHandlers.forEach((h) => h(id, 'removed'));
}

export function serverAddress(s: Pick<Server, 'host' | 'port' | 'username'>) {
  if (s.host === 'demo') return 'demo';
  return `${s.username}@${s.host}${s.port === 22 ? '' : `:${s.port}`}`;
}

/** Settings that require a fresh SSH connection when changed. */
export function connectionKey(s: Pick<Server, 'host' | 'port' | 'username' | 'authType'>) {
  return `${s.host}|${s.port}|${s.username}|${s.authType}`;
}
