/**
 * Bots and channels shared by many servers. They are set up once in the app and
 * kept here; every chosen server gets its own copy over SSH. A new, renamed or
 * removed server, or a change on this screen, sends out what differs.
 */
import * as SecureStore from 'expo-secure-store';
import { useSyncExternalStore } from 'react';

import { AgentError, agentAtLeast, base64Encode, runAgent, runAgentPayload } from './agent';
import type { AgentVersion } from './agent';
import {
  CHANNELS_MIN_AGENT,
  channelPayload,
  findBotChats,
  isBotKind,
  removeChannel,
  type BotChats,
  type BotMember,
  type ChannelForm,
} from './channels';
import { forEachServer, type PerServer } from './fleet-ops';
import { tr } from './i18n';
import { allServers, getServer, serversReady, subscribeServers, type Server } from './servers';
import { loadItem, saveItem } from './storage';

/** What one server does differently. */
export type Override = { enabled?: boolean; level?: 'all' | 'critical' };

type Secrets = Partial<Pick<ChannelForm, 'token' | 'pass' | 'secret' | 'url'>>;

export type GlobalChannel = {
  id: string;
  /** Without the secrets: those are in the keychain. */
  form: ChannelForm;
  /** Server ids; null = all, also the ones added later. */
  servers: string[] | null;
  overrides: Record<string, Override>;
  updatedAt: number;
};

export type Pushed = {
  hash: string;
  at: number;
  error?: string;
  /** The agent there is too old. */
  old?: boolean;
};
type PushedMap = Record<string, Pushed>;

const KEY = 'channels.global.v1';
const PUSHED_KEY = 'channels.pushed.v1';
const DELETED_KEY = 'channels.deleted.v1';
const secretKey = (id: string) => `channel_secret_${id}`;
const RETRY_MS = 10 * 60_000;

type State = { channels: GlobalChannel[]; pushed: PushedMap; loaded: boolean };
let state: State = { channels: [], pushed: {}, loaded: false };
let deleted: Record<string, number> = {};
const listeners = new Set<() => void>();
const changeListeners = new Set<() => void>();

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await loadItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export const globalChannelsReady = (async () => {
  const [channels, pushed, gone] = await Promise.all([
    readJson<GlobalChannel[]>(KEY, []),
    readJson<PushedMap>(PUSHED_KEY, {}),
    readJson<Record<string, number>>(DELETED_KEY, {}),
  ]);
  deleted = gone;
  set({ channels, pushed, loaded: true });
})();

export function useGlobalChannels() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
}

/** Called when the user changed the shared channels (for sync between devices). */
export function onGlobalChannelsChange(fn: () => void) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

const saveList = () => saveItem(KEY, JSON.stringify(state.channels)).catch(() => {});
const savePushed = () => saveItem(PUSHED_KEY, JSON.stringify(state.pushed)).catch(() => {});

// ---------- secrets ----------

function split(f: ChannelForm): { form: ChannelForm; secrets: Secrets } {
  const secrets: Secrets = { token: f.token.trim(), pass: f.pass, secret: f.secret };
  const form = { ...f, token: '', pass: '', secret: '' };
  // The address of a webhook is its password.
  if (f.kind === 'webhook') {
    secrets.url = f.url.trim();
    form.url = '';
  }
  return { form, secrets };
}

async function loadSecrets(id: string): Promise<Secrets> {
  const raw = await SecureStore.getItemAsync(secretKey(id)).catch(() => null);
  return raw ? (JSON.parse(raw) as Secrets) : {};
}

/** The whole form with its secrets, for editing. */
export async function loadGlobalForm(id: string): Promise<ChannelForm | null> {
  await globalChannelsReady;
  const c = state.channels.find((x) => x.id === id);
  return c ? { ...c.form, ...(await loadSecrets(id)) } : null;
}

// ---------- what each server gets ----------

/** A server's short name in the bot's buttons: stable, the same on every phone. */
export function peerKey(serverId: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < serverId.length; i++) {
    h ^= serverId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0');
}

const real = (list: Server[]) => list.filter((s) => s.host !== 'demo');

export function targetsOf(c: Pick<GlobalChannel, 'servers'>, servers = allServers()) {
  return real(servers).filter((s) => !c.servers || c.servers.includes(s.id));
}

/** People as the agent wants them: server ids become keys; null = sees none of them. */
function memberFor(m: BotMember, targets: Server[]): BotMember | null {
  if (!m.servers) return m;
  const seen = targets.filter((s) => m.servers!.includes(s.id));
  // An empty list means "all" to the agent, so such a person is left out.
  if (!seen.length) return null;
  if (targets.length < 2) return { ...m, servers: undefined };
  return { ...m, servers: seen.map((s) => peerKey(s.id)) };
}

/** The channel as one server stores it. */
export function payloadFor(
  c: GlobalChannel,
  secrets: Secrets,
  server: Server,
  targets: Server[],
): Record<string, unknown> {
  const o = c.overrides[server.id];
  const members = c.form.members
    .map((m) => memberFor(m, targets))
    .filter((m): m is BotMember => !!m);
  const p: Record<string, unknown> = channelPayload(
    {
      ...c.form,
      ...secrets,
      members,
      enabled: c.form.enabled && (o?.enabled ?? true),
      level: o?.level ?? c.form.level,
    },
    c.id,
  );
  if (isBotKind(c.form.kind) && c.form.bot !== 'off' && targets.length > 1) {
    p.peers = targets.slice(0, 200).map((s) => ({ k: peerKey(s.id), n: s.name }));
    p.self = peerKey(server.id);
  }
  return p;
}

const hashOf = (s: string) => `${peerKey(s)}${s.length.toString(36)}`;

// ---------- sending out ----------

const pairKey = (channel: string, server: string) => `${channel}/${server}`;

export const pushedTo = (pushed: PushedMap, channel: string, server: string) =>
  pushed[pairKey(channel, server)] as Pushed | undefined;

function note(key: string, p: Pushed | null) {
  const next = { ...state.pushed };
  if (p) next[key] = p;
  else delete next[key];
  set({ pushed: next });
}

async function pushOne(id: string, server: Server, payload: string, hash: string) {
  const key = pairKey(id, server.id);
  try {
    await runAgentPayload(server, ['push', 'channel', 'set'], base64Encode(payload));
    note(key, { hash, at: Date.now() });
  } catch (e) {
    let error = e instanceof Error ? e.message : String(e);
    let old = false;
    if (e instanceof AgentError && e.code === 'BAD_ARGS') {
      const v = await runAgent<AgentVersion>(server, ['version']).catch(() => null);
      if (v && !agentAtLeast(v.version, CHANNELS_MIN_AGENT)) {
        old = true;
        error = tr(
          `нужен агент ${CHANNELS_MIN_AGENT}, стоит ${v.version}`,
          `needs agent ${CHANNELS_MIN_AGENT}, has ${v.version}`,
        );
      }
    }
    note(key, { hash, at: Date.now(), error, old });
    throw new Error(error);
  }
}

type Options = {
  /** Only this channel. */
  channel?: string;
  /** Send even what failed a moment ago. */
  retry?: boolean;
  /** Send even what is already there. */
  force?: boolean;
  onRow?: (row: PerServer<unknown>) => void;
};

let chain: Promise<unknown> = Promise.resolve();

/** Brings the servers in line with the list. Runs one at a time. */
export function pushGlobalChannels(opts: Options = {}): Promise<void> {
  const run = chain.then(() => pushAll(opts));
  chain = run.catch(() => {});
  return run;
}

async function pushAll({ channel, retry, force, onRow = () => {} }: Options) {
  await Promise.all([globalChannelsReady, serversReady]);
  const now = Date.now();
  const fresh = (p: Pushed | undefined) => !retry && !!p?.error && now - p.at < RETRY_MS;
  for (const c of state.channels) {
    if (channel && c.id !== channel) continue;
    const targets = targetsOf(c);
    const secrets = await loadSecrets(c.id);
    const jobs = new Map<string, { payload: string; hash: string }>();
    for (const s of targets) {
      const payload = JSON.stringify(payloadFor(c, secrets, s, targets));
      const hash = hashOf(payload);
      const was = pushedTo(state.pushed, c.id, s.id);
      if (!force && was?.hash === hash && (!was.error || fresh(was))) continue;
      if (!force && fresh(was) && was?.old) continue;
      jobs.set(s.id, { payload, hash });
    }
    await forEachServer(
      targets.filter((s) => jobs.has(s.id)),
      (s) => pushOne(c.id, s, jobs.get(s.id)!.payload, jobs.get(s.id)!.hash),
      onRow,
    );
  }
  // Where a channel is no longer wanted.
  const extra = Object.keys(state.pushed).flatMap((key) => {
    const [id, serverId] = key.split('/');
    if (channel && id !== channel) return [];
    const c = state.channels.find((x) => x.id === id);
    const server = getServer(serverId);
    if (!server) {
      note(key, null);
      return [];
    }
    if (c && (!c.servers || c.servers.includes(serverId))) return [];
    const p = state.pushed[key];
    if (p.old) {
      note(key, null); // it never got there
      return [];
    }
    return fresh(p) ? [] : [{ key, id, server }];
  });
  for (const x of extra) {
    try {
      await removeChannel(x.server, x.id);
      note(x.key, null);
    } catch (e) {
      if (e instanceof AgentError && e.code === 'NOT_INSTALLED') {
        note(x.key, null); // the agent is gone, and the channel with it
        continue;
      }
      const error = e instanceof Error ? e.message : String(e);
      note(x.key, { hash: '', at: Date.now(), error });
      onRow({ server: x.server, error });
    }
  }
  await savePushed();
}

/** Chats a bot was seen in, asked from the first server that can tell. */
export async function findGlobalChats(f: ChannelForm, servers: Server[]): Promise<BotChats> {
  let last: unknown = null;
  for (const s of servers) {
    try {
      return await findBotChats(s, f);
    } catch (e) {
      last = e;
      if (!(e instanceof AgentError)) continue;
      // The bot itself refused: the other servers would say the same.
      if (e.code === 'FAILED') throw e;
      if (e.code !== 'BAD_ARGS' && e.code !== 'NOT_INSTALLED') continue;
      const v = await runAgent<AgentVersion>(s, ['version']).catch(() => null);
      if (v && agentAtLeast(v.version, CHANNELS_MIN_AGENT)) throw e;
      last = new Error(
        tr(
          `Ни на одном из выбранных серверов нет агента ${CHANNELS_MIN_AGENT}. Обновите его хотя бы на одном.`,
          `None of the chosen servers has agent ${CHANNELS_MIN_AGENT}. Update it on at least one.`,
        ),
      );
    }
  }
  throw last ?? new Error(tr('Выберите хотя бы один сервер.', 'Choose at least one server.'));
}

/** Still connected on a server though deleted or switched off for it. */
export function pendingRemovals(s: State) {
  return Object.keys(s.pushed).filter((key) => {
    const [id, serverId] = key.split('/');
    const c = s.channels.find((x) => x.id === id);
    return !c || (!!c.servers && !c.servers.includes(serverId));
  }).length;
}

// ---------- editing ----------

function changed() {
  saveList();
  changeListeners.forEach((l) => l());
}

export async function saveGlobalChannel(
  id: string,
  full: ChannelForm,
  servers: string[] | null,
): Promise<void> {
  await globalChannelsReady;
  const { form, secrets } = split(full);
  await SecureStore.setItemAsync(secretKey(id), JSON.stringify(secrets));
  const was = state.channels.find((c) => c.id === id);
  const next: GlobalChannel = {
    id,
    form,
    servers,
    overrides: was?.overrides ?? {},
    updatedAt: Date.now(),
  };
  set({
    channels: was ? state.channels.map((c) => (c.id === id ? next : c)) : [...state.channels, next],
  });
  changed();
}

function patchChannel(id: string, fn: (c: GlobalChannel) => GlobalChannel) {
  set({
    channels: state.channels.map((c) => (c.id === id ? { ...fn(c), updatedAt: Date.now() } : c)),
  });
  changed();
}

export function setGlobalEnabled(id: string, enabled: boolean) {
  patchChannel(id, (c) => ({ ...c, form: { ...c.form, enabled } }));
  return pushGlobalChannels({ channel: id, retry: true });
}

/** A new revision makes every agent start reading the bot anew. */
export function restartGlobalBot(id: string, onRow?: Options['onRow']) {
  patchChannel(id, (c) => ({ ...c, form: { ...c.form, rev: Date.now() } }));
  return pushGlobalChannels({ channel: id, retry: true, force: true, onRow });
}

export function setOverride(id: string, serverId: string, patch: Override) {
  patchChannel(id, (c) => {
    const o = { ...c.overrides[serverId], ...patch };
    return { ...c, overrides: { ...c.overrides, [serverId]: o } };
  });
  return pushGlobalChannels({ channel: id, retry: true });
}

export async function deleteGlobalChannel(id: string) {
  set({ channels: state.channels.filter((c) => c.id !== id) });
  deleted = { ...deleted, [id]: Date.now() };
  saveItem(DELETED_KEY, JSON.stringify(deleted)).catch(() => {});
  await SecureStore.deleteItemAsync(secretKey(id)).catch(() => {});
  changed();
  await pushGlobalChannels({ channel: id, retry: true });
}

// ---------- sync between devices, moving to another phone ----------

export type SharedChannels = {
  items: Record<string, { channel: GlobalChannel; secrets: Secrets }>;
  deleted: Record<string, number>;
};

export async function exportGlobalChannels(): Promise<SharedChannels> {
  await globalChannelsReady;
  const items: SharedChannels['items'] = {};
  for (const c of state.channels) items[c.id] = { channel: c, secrets: await loadSecrets(c.id) };
  return { items, deleted };
}

/** Pure: per channel the later edit wins, a later deletion beats it. */
export function mergeChannels(
  a: SharedChannels | undefined,
  b: SharedChannels | undefined,
): SharedChannels | undefined {
  if (!a || !b) return a ?? b;
  const gone: Record<string, number> = { ...b.deleted };
  for (const [id, ts] of Object.entries(a.deleted)) gone[id] = Math.max(ts, gone[id] ?? 0);
  const items: SharedChannels['items'] = {};
  for (const id of new Set([...Object.keys(a.items), ...Object.keys(b.items)])) {
    const x = a.items[id];
    const y = b.items[id];
    const win = (x?.channel.updatedAt ?? 0) >= (y?.channel.updatedAt ?? 0) ? (x ?? y) : y;
    if (win && (gone[id] ?? 0) < win.channel.updatedAt) items[id] = win;
  }
  return { items, deleted: gone };
}

/** Takes over what another device (or a backup) has newer. */
export async function adoptGlobalChannels(doc: SharedChannels | undefined) {
  if (!doc) return;
  await globalChannelsReady;
  const mine = new Map(state.channels.map((c) => [c.id, c]));
  let touched = false;
  for (const { channel, secrets } of Object.values(doc.items)) {
    const m = mine.get(channel.id);
    if (m && m.updatedAt >= channel.updatedAt) continue;
    await SecureStore.setItemAsync(secretKey(channel.id), JSON.stringify(secrets));
    mine.set(channel.id, channel);
    touched = true;
  }
  for (const [id, ts] of Object.entries(doc.deleted)) {
    const m = mine.get(id);
    if (!m || m.updatedAt > ts) continue;
    mine.delete(id);
    await SecureStore.deleteItemAsync(secretKey(id)).catch(() => {});
    touched = true;
  }
  deleted = { ...deleted, ...doc.deleted };
  saveItem(DELETED_KEY, JSON.stringify(deleted)).catch(() => {});
  if (!touched) return;
  set({ channels: [...mine.values()] });
  saveList();
  schedule();
}

// ---------- keeping up with the server list ----------

let timer: ReturnType<typeof setTimeout> | null = null;
function schedule(ms = 4000) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    if (!state.channels.length && !Object.keys(state.pushed).length) return;
    pushGlobalChannels().catch((e) => console.warn('channels', e));
  }, ms);
}

let listed = '';
const listKey = () =>
  real(allServers())
    .map((s) => `${s.id}=${s.name}`)
    .join('\n');

let started = false;
/** Call once at app start. */
export async function initGlobalChannels() {
  if (started) return;
  started = true;
  await Promise.all([globalChannelsReady, serversReady]);
  listed = listKey();
  const check = () => {
    const now = listKey();
    if (now === listed) return;
    listed = now;
    schedule();
  };
  subscribeServers(check);
  schedule(8000);
}
