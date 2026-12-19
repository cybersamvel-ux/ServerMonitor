/**
 * Sync between the user's devices through iCloud (key-value store), end-to-end
 * encrypted: the servers, their passwords and keys, notes, groups and commands
 * are sealed with a sync password before they leave the phone; Apple only
 * stores ciphertext. The password never leaves the device (keychain, this
 * device only) and must be entered once on each device.
 *
 * Merge: per server, the newer `updatedAt` wins; deletions travel as
 * tombstones; commands are united. Local state (host key warnings, power-off
 * marks, maintenance) stays on each device.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import * as SecureStore from 'expo-secure-store';
import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { ICloudKv } from '../../modules/icloud-kv';
import { adoptDeviceKey, loadDeviceKey, type DeviceKey } from './device-key';
import {
  applySyncedGroups,
  getGroupsState,
  groupsReady,
  subscribeGroups,
  type HomeView,
} from './groups';
import {
  adoptGlobalChannels,
  exportGlobalChannels,
  mergeChannels,
  onGlobalChannelsChange,
  type SharedChannels,
} from './global-channels';
import { tr } from './i18n';
import {
  getSettings,
  settingsReady,
  subscribeSettings,
  SYNCED_SETTINGS,
  updateSettings,
  type AppSettings,
} from './settings';
import { randomBytes } from './random';
import { deleteSecret, loadSecret, saveSecret, type SshSecret } from './secrets';
import {
  allServers,
  onServerChange,
  removeServer,
  replaceServer,
  serversReady,
  type Server,
} from './servers';
import { allSnippets, mergeSnippets, type Snippet } from './snippets';
import { loadItem, saveItem } from './storage';

const KV_KEY = 'servermonitor.sync.v1';
const PW_KEY = 'sync_password';
const ENABLED_KEY = 'sync.enabled.v1';
const DELETED_KEY = 'sync.deleted.v1';
const ITER = 150_000;
const pwOpts: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

type Entry = { server: Server; secret: SshSecret | null };
type Doc = {
  v: 1;
  updatedAt: number;
  servers: Record<string, Entry>;
  deleted: Record<string, number>;
  snippets: Snippet[];
  deviceKey?: DeviceKey;
  /** Preferences and group folders: the newer `at` wins as a whole. */
  prefs?: Prefs;
  /** Bots and channels shared by many servers, with their tokens. */
  channels?: SharedChannels;
};
type Prefs = {
  at: number;
  settings: Partial<AppSettings>;
  groups: { order: string[]; colors: Record<string, string>; view: HomeView };
};
type Envelope = { v: 1; salt: string; iv: string; data: string };

export type SyncStatus = {
  enabled: boolean;
  busy: boolean;
  lastSync: number | null;
  error: string | null;
};

let status: SyncStatus = { enabled: false, busy: false, lastSync: null, error: null };
const listeners = new Set<() => void>();
function setStatus(patch: Partial<SyncStatus>) {
  status = { ...status, ...patch };
  listeners.forEach((l) => l());
}
export function useSyncStatus() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => status,
  );
}

/** iCloud is there (iPhone signed in to iCloud, build with the module). */
export function syncAvailable() {
  try {
    return !!ICloudKv?.isAvailable();
  } catch {
    return false;
  }
}

// ---------- crypto (key cached per salt: PBKDF2 is slow on the phone) ----------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function toB64(b: Uint8Array) {
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    out +=
      B64[(n >> 18) & 63] +
      B64[(n >> 12) & 63] +
      (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') +
      (i + 2 < b.length ? B64[n & 63] : '=');
  }
  return out;
}
function fromB64(s: string) {
  const c = s.replace(/[^A-Za-z0-9+/]/g, '');
  const out = new Uint8Array(Math.floor((c.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < c.length; i += 4) {
    const n =
      (B64.indexOf(c[i]) << 18) |
      (B64.indexOf(c[i + 1]) << 12) |
      ((B64.indexOf(c[i + 2] ?? 'A') & 63) << 6) |
      (B64.indexOf(c[i + 3] ?? 'A') & 63);
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}
function random(n: number) {
  const b = randomBytes(n);
  if (!b)
    throw new Error(
      tr(
        'Синхронизация заработает после обновления приложения (нужна новая сборка).',
        'Sync will work after an app update (a new build is needed).',
      ),
    );
  return b;
}

let keyCache: { pw: string; salt: string; key: Uint8Array } | null = null;
async function keyFor(pw: string, salt: string) {
  if (keyCache?.pw === pw && keyCache.salt === salt) return keyCache.key;
  const key = await pbkdf2Async(sha256, new TextEncoder().encode(pw), fromB64(salt), {
    c: ITER,
    dkLen: 32,
  });
  keyCache = { pw, salt, key };
  return key;
}

async function sealDoc(doc: Doc, pw: string, salt: string): Promise<Envelope> {
  const iv = random(12);
  const data = gcm(await keyFor(pw, salt), iv).encrypt(
    new TextEncoder().encode(JSON.stringify(doc)),
  );
  return { v: 1, salt, iv: toB64(iv), data: toB64(data) };
}

async function openDoc(env: Envelope, pw: string): Promise<Doc> {
  const key = await keyFor(pw, env.salt);
  let plain: Uint8Array;
  try {
    plain = gcm(key, fromB64(env.iv)).decrypt(fromB64(env.data));
  } catch {
    throw new Error(
      tr(
        'Пароль синхронизации не подходит к данным в iCloud',
        'The sync password does not match the data in iCloud',
      ),
    );
  }
  return JSON.parse(new TextDecoder().decode(plain)) as Doc;
}

function readRemote(): Envelope | null {
  const raw = ICloudKv?.get(KV_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Envelope;
  } catch {
    return null;
  }
}

// ---------- local state ----------

/** Device-local fields: never sent, never overwritten by another device. */
function shareable(s: Server): Server {
  const { hostKeyMismatch: _m, poweredOffAt: _p, mutedUntil: _u, rebootAdvised: _r, ...rest } = s;
  return rest;
}

async function loadDeleted(): Promise<Record<string, number>> {
  try {
    return JSON.parse((await loadItem(DELETED_KEY)) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

let applying = false;

// A server removed here becomes a tombstone the other devices apply.
onServerChange((id, kind) => {
  if (kind !== 'removed' || applying) return;
  loadDeleted().then((d) => saveItem(DELETED_KEY, JSON.stringify({ ...d, [id]: Date.now() })));
  schedule();
});

// ---------- preferences ----------

const PREFS_AT_KEY = 'sync.prefsAt.v1';
let prefsAt = 0;
let prefsJson: string | null = null;

function currentPrefs(): Omit<Prefs, 'at'> {
  const s = getSettings();
  const g = getGroupsState();
  return {
    settings: Object.fromEntries(SYNCED_SETTINGS.map((k) => [k, s[k]])) as Partial<AppSettings>,
    groups: { order: g.order, colors: g.colors, view: g.view },
  };
}

/** A real change of shared preferences on this device (not a load or an incoming sync). */
function notePrefsChange() {
  if (applying) return;
  const json = JSON.stringify(currentPrefs());
  if (prefsJson === null) {
    prefsJson = json;
    return;
  }
  if (json === prefsJson) return;
  prefsJson = json;
  prefsAt = Date.now();
  saveItem(PREFS_AT_KEY, String(prefsAt)).catch(() => {});
  schedule();
}

async function localDoc(): Promise<Doc> {
  await serversReady;
  const servers: Record<string, Entry> = {};
  for (const s of allServers()) {
    if (s.host === 'demo') continue;
    servers[s.id] = { server: shareable(s), secret: await loadSecret(s.id) };
  }
  return {
    v: 1,
    updatedAt: Date.now(),
    servers,
    deleted: await loadDeleted(),
    snippets: await allSnippets(),
    deviceKey: (await loadDeviceKey()) ?? undefined,
    prefs: { at: prefsAt, ...currentPrefs() },
    channels: await exportGlobalChannels(),
  };
}

const stamp = (e: Entry | undefined) => e?.server.updatedAt ?? e?.server.createdAt ?? 0;

/** Pure merge of two documents (exported for tests). */
export function mergeDocs(a: Doc, b: Doc | null): Doc {
  if (!b) return a;
  const deleted: Record<string, number> = { ...b.deleted };
  for (const [id, ts] of Object.entries(a.deleted)) deleted[id] = Math.max(ts, deleted[id] ?? 0);
  const servers: Record<string, Entry> = {};
  for (const id of new Set([...Object.keys(a.servers), ...Object.keys(b.servers)])) {
    const x = a.servers[id];
    const y = b.servers[id];
    const win = stamp(x) >= stamp(y) ? (x ?? y) : y;
    if (win && (deleted[id] ?? 0) < stamp(win)) servers[id] = win;
  }
  const snippets = [...a.snippets];
  const have = new Set(snippets.map((s) => s.id));
  for (const s of b.snippets ?? []) if (!have.has(s.id)) snippets.push(s);
  return {
    v: 1,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
    servers,
    deleted,
    snippets,
    deviceKey: a.deviceKey ?? b.deviceKey,
    prefs: (a.prefs?.at ?? 0) >= (b.prefs?.at ?? 0) ? (a.prefs ?? b.prefs) : b.prefs,
    channels: mergeChannels(a.channels, b.channels),
  };
}

/** Same content, ignoring the document timestamp (so unchanged data isn't rewritten). */
function same(a: Doc, b: Doc | null) {
  if (!b) return false;
  return JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 });
}

async function applyLocal(doc: Doc) {
  applying = true;
  try {
    const local = new Map(allServers().map((s) => [s.id, s]));
    for (const [id, e] of Object.entries(doc.servers)) {
      const mine = local.get(id);
      if (mine && stamp({ server: mine, secret: null }) >= stamp(e)) continue;
      // Keep this device's own state on top of the incoming server.
      replaceServer({
        ...e.server,
        hostKeyMismatch: mine?.hostKeyMismatch,
        poweredOffAt: mine?.poweredOffAt,
        mutedUntil: mine?.mutedUntil,
        rebootAdvised: mine?.rebootAdvised,
      });
      if (e.secret) await saveSecret(id, e.secret);
    }
    for (const [id, ts] of Object.entries(doc.deleted)) {
      const mine = local.get(id);
      if (mine && (mine.updatedAt ?? mine.createdAt) < ts) {
        removeServer(id);
        await deleteSecret(id).catch(() => {});
      }
    }
    await saveItem(DELETED_KEY, JSON.stringify(doc.deleted));
    await mergeSnippets(doc.snippets);
    if (doc.deviceKey) await adoptDeviceKey(doc.deviceKey);
    await adoptGlobalChannels(doc.channels);
    if (doc.prefs && doc.prefs.at > prefsAt) {
      updateSettings(doc.prefs.settings);
      applySyncedGroups(doc.prefs.groups);
      prefsAt = doc.prefs.at;
      prefsJson = JSON.stringify(currentPrefs());
      await saveItem(PREFS_AT_KEY, String(prefsAt));
    }
  } finally {
    applying = false;
  }
}

// ---------- running ----------

let running: Promise<void> | null = null;

/** One round: read iCloud, merge with this device, write back what changed. */
export function syncNow(): Promise<void> {
  running ??= (async () => {
    const pw = await SecureStore.getItemAsync(PW_KEY, pwOpts);
    if (!pw || !ICloudKv) return;
    setStatus({ busy: true });
    try {
      ICloudKv.synchronize();
      const env = readRemote();
      const remote = env ? await openDoc(env, pw) : null;
      const merged = mergeDocs(await localDoc(), remote);
      await applyLocal(merged);
      if (!same(merged, remote)) {
        const salt = env?.salt ?? toB64(random(16));
        ICloudKv.set(KV_KEY, JSON.stringify(await sealDoc(merged, pw, salt)));
      }
      setStatus({ busy: false, lastSync: Date.now(), error: null });
    } catch (e) {
      setStatus({ busy: false, error: e instanceof Error ? e.message : String(e) });
    }
  })().finally(() => (running = null));
  return running;
}

let timer: ReturnType<typeof setTimeout> | null = null;
function schedule() {
  if (!status.enabled || applying) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    syncNow();
  }, 3000);
}

let started = false;
/** Call once at app start: syncs on launch, on return, on edits and on iCloud changes. */
export async function initSync() {
  if (started) return;
  started = true;
  const on = (await loadItem(ENABLED_KEY)) === '1';
  setStatus({ enabled: on });
  if (!ICloudKv) return;
  ICloudKv.addListener('onChange', () => status.enabled && syncNow());
  onServerChange(() => schedule());
  onGlobalChannelsChange(() => schedule());
  prefsAt = Number((await loadItem(PREFS_AT_KEY)) ?? 0) || 0;
  await Promise.all([settingsReady, groupsReady]);
  prefsJson = JSON.stringify(currentPrefs());
  subscribeSettings(notePrefsChange);
  subscribeGroups(notePrefsChange);
  AppState.addEventListener('change', (s) => s === 'active' && status.enabled && syncNow());
  if (on) syncNow();
}

/**
 * Turns sync on with a password. If iCloud already holds data from another
 * device, the password must open it.
 */
export async function enableSync(password: string) {
  if (!ICloudKv) throw new Error(tr('Нужна новая сборка приложения', 'Needs a new app build'));
  if (!syncAvailable())
    throw new Error(
      tr('Войдите в iCloud в настройках iPhone', 'Sign in to iCloud in the iPhone settings'),
    );
  if (password.length < 8)
    throw new Error(tr('Пароль — не короче 8 символов', 'Use at least 8 characters'));
  ICloudKv.synchronize();
  const env = readRemote();
  if (env) await openDoc(env, password);
  await SecureStore.setItemAsync(PW_KEY, password, pwOpts);
  await saveItem(ENABLED_KEY, '1');
  setStatus({ enabled: true, error: null });
  await syncNow();
  return { existing: !!env };
}

/** Turns sync off on this device; with `wipe` also deletes the copy in iCloud. */
export async function disableSync(wipe: boolean) {
  await saveItem(ENABLED_KEY, '0');
  await SecureStore.deleteItemAsync(PW_KEY, pwOpts).catch(() => {});
  keyCache = null;
  if (wipe) ICloudKv?.remove(KV_KEY);
  setStatus({ enabled: false, error: null, lastSync: null });
}
