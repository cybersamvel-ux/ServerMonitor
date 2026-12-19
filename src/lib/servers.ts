import { useSyncExternalStore } from 'react';

import { loadItem, saveItem } from './storage';
import type { ServerPlatform } from './platform';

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
  /** The firewall was turned on from this phone and the server hasn't been rebooted since. */
  rebootAdvised?: boolean;
  hostKeyMismatch?: { fingerprint: string; algorithm: string; seenAt: number };
  /** `hostname` reported by the server; maps agent push notifications back to this server. */
  agentHostname?: string;
  /** Alerts from this server don't notify the phone (no push, no background alerts). */
  alertsMuted?: boolean;
  /** Maintenance: alerts are silent until this time (ms); the agent keeps it too. */
  mutedUntil?: number;
  /** When this phone's SSH key was added to the server and a login with it checked. */
  deviceKeyInstalled?: number;
  /** Finished alerts up to this moment (the server's clock) are cleared: hidden in the app. */
  eventsClearedAt?: number;
  /** Tags (labels, several per server): «прод», «тест», «клиент X». */
  tags?: string[];
  /** Group folder on the home screen (one per server; see groups.ts). */
  group?: string;
  /** Shown first on the home screen. */
  pinned?: boolean;
  /** Connect through this server (jump host / bastion). */
  jumpId?: string;
  notes?: ServerNotes;
  createdAt: number;
  /** Last edit of shared fields (ms): sync between devices keeps the newer copy. */
  updatedAt?: number;
  /** Detected OS, distribution, service and package manager (see platform.ts). */
  platform?: ServerPlatform;
  /**
   * The login user may run only smagent as root (a sudoers rule the app
   * added), not everything: agent commands use `sudo -n smagent …` directly.
   */
  agentSudo?: boolean;
};

export type ServerNotes = {
  provider?: string;
  plan?: string;
  price?: string;
  /** Day of the month the bill is due (1–31). */
  payDay?: number;
  /** A local notification the day before payDay. */
  payReminder?: boolean;
  owner?: string;
  text?: string;
};

/** Alerts from this server are silenced right now (forever or until a time). */
export function isMuted(s: Server, now = Date.now()) {
  return !!s.alertsMuted || (s.mutedUntil ?? 0) > now;
}

export type NewServer = Omit<Server, 'id' | 'createdAt' | 'updatedAt'>;

/** Fields that only describe this device's view of a server; editing them isn't an edit to sync. */
const LOCAL_FIELDS = new Set([
  'poweredOffAt',
  'hostKeyMismatch',
  'mutedUntil',
  'platform',
  'rebootAdvised',
]);

const STORAGE_KEY = 'servers.v2';

let servers: Server[] = [];
let loaded = false;
const listeners = new Set<() => void>();
const changeHandlers = new Set<(id: string, kind: 'updated' | 'removed') => void>();

function emit() {
  listeners.forEach((l) => l());
}

/** The saved list could not be read: writing now would replace it with an empty one. */
let unread = false;

function persist() {
  if (unread) return;
  saveItem(STORAGE_KEY, JSON.stringify(servers)).catch((e) =>
    console.warn('Failed to save servers', e),
  );
}

/** Keeps trying to read the saved list, then puts back together what was added meanwhile. */
async function readLater() {
  while (unread) {
    await new Promise((res) => setTimeout(res, 3000));
    try {
      const raw = await loadItem(STORAGE_KEY);
      const saved = raw ? (JSON.parse(raw) as Server[]) : [];
      const known = new Set(saved.map((s) => s.id));
      const added = servers.filter((s) => !known.has(s.id));
      servers = [...saved, ...added];
      unread = false;
      if (added.length) persist();
      emit();
    } catch (e) {
      if (e instanceof SyntaxError) return;
    }
  }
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
    unread = true;
    void readLater();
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

/** Any change of the list, a new server included. */
export const subscribeServers = subscribe;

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
  const now = Date.now();
  const server: Server = { ...input, id, createdAt: now, updatedAt: now };
  servers = [...servers, server];
  emit();
  persist();
  return server;
}

export function updateServer(id: string, patch: Partial<NewServer>) {
  const shared = Object.keys(patch).some((k) => !LOCAL_FIELDS.has(k));
  const stamp = shared ? { updatedAt: Date.now() } : {};
  servers = servers.map((s) => (s.id === id ? { ...s, ...patch, ...stamp } : s));
  emit();
  persist();
  changeHandlers.forEach((h) => h(id, 'updated'));
}

/** Sync: puts another device's copy of a server in place (or adds it), as is. */
export function replaceServer(server: Server) {
  const exists = servers.some((s) => s.id === server.id);
  servers = exists ? servers.map((s) => (s.id === server.id ? server : s)) : [...servers, server];
  emit();
  persist();
  changeHandlers.forEach((h) => h(server.id, 'updated'));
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
export function connectionKey(
  s: Pick<Server, 'host' | 'port' | 'username' | 'authType'> & { jumpId?: string },
) {
  return `${s.host}|${s.port}|${s.username}|${s.authType}|${s.jumpId ?? ''}`;
}

// ---------- order, pins, groups ----------

/** Pinned first; otherwise the stored order (which the user can change). */
export function ordered(list: Server[]) {
  return [...list.filter((s) => s.pinned), ...list.filter((s) => !s.pinned)];
}

/** New order of all servers by id (from the reorder screen). */
export function setServerOrder(ids: string[]) {
  const byId = new Map(servers.map((s) => [s.id, s]));
  const next = ids.map((id) => byId.get(id)).filter((s): s is Server => !!s);
  // Anything not in the list (added meanwhile) keeps its place at the end.
  for (const s of servers) if (!ids.includes(s.id)) next.push(s);
  servers = next;
  emit();
  persist();
}

export function allTags(list = servers) {
  const set = new Set<string>();
  for (const s of list) for (const t of s.tags ?? []) set.add(t);
  return [...set].sort((a, b) => a.localeCompare(b, 'ru'));
}

/** Servers that may serve as a jump host for `id`: not itself, not chained. */
export function jumpCandidates(id: string | undefined) {
  return servers.filter((s) => s.id !== id && !s.jumpId && s.host !== 'demo');
}
