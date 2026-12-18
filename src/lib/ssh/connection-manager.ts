import { AppState } from 'react-native';

import { loadSecret, type SshSecret } from '../secrets';
import { connectionKey, getServer, onServerChange, updateServer, type Server } from '../servers';
import { demoExecOutput } from '../metrics';
import { openConnection } from './native-client';
import {
  SshClientError,
  type Connection,
  type ExecResult,
  type LocalForward,
  type Shell,
  type ShellEvents,
  type ShellOptions,
  type SshAuth,
} from './types';
import { tr } from '../i18n';

/**
 * Connection pool: at most ONE SSH connection per server.
 *
 * - Concurrent callers share the same in-flight connect (no connect storms).
 * - Commands run over that connection, at most MAX_PARALLEL at a time (each is a
 *   channel; OpenSSH allows 10 per connection, terminals and tunnels use some), so
 *   a long command (apt upgrade, docker pull) doesn't hold up every other screen.
 * - Users of a server `acquire()` it; when the last one releases, the
 *   connection is closed after IDLE_MS (so quick screen switches reuse it).
 * - Editing/removing a server or backgrounding the app closes its connection.
 */
const IDLE_MS = 30_000;
const MAX_PARALLEL = 3;
/** No command runs longer than this (it waits on input that never comes). */
const EXEC_LIMIT_MS = 15 * 60_000;
/** A connection unused this long is checked before reuse (NAT / Wi-Fi may have dropped it). */
const STALE_MS = 25_000;
/** Handshakes at once across all servers (start-up and return from background). */
const MAX_CONNECTING = 4;

type Entry = {
  /** Key in `entries`: the server id, or id~term for the terminal connection. */
  mapKey: string;
  /** Shells open over this connection. */
  shells: number;
  key: string;
  conn: Connection | null;
  connecting: Promise<Connection> | null;
  refs: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  running: number;
  waiting: (() => void)[];
  /** Rejecters of the commands in flight: closing the entry fails them at once. */
  pending: Set<(e: Error) => void>;
  lastUsed: number;
};

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

/**
 * Lanes: commands of the screens go over one connection, terminals over a second
 * one. Each shell is a session channel and OpenSSH allows 10 per connection
 * (MaxSessions): with tabs they would otherwise take the channels the screens need.
 */
type Lane = 'cmd' | 'term';
const laneKey = (serverId: string, lane: Lane) => (lane === 'term' ? `${serverId}~term` : serverId);
/** Shells on one terminal connection (MaxSessions 10, one channel kept for a probe). */
const MAX_SHELLS = 8;

function entryFor(server: Server, lane: Lane = 'cmd'): Entry {
  const key = connectionKey(server);
  const mapKey = laneKey(server.id, lane);
  let entry = entries.get(mapKey);
  if (entry && entry.key !== key) {
    closeEntry(mapKey);
    entry = undefined;
  }
  if (!entry) {
    entry = {
      mapKey,
      shells: 0,
      key,
      conn: null,
      connecting: null,
      refs: 0,
      idleTimer: null,
      running: 0,
      waiting: [],
      pending: new Set(),
      lastUsed: 0,
    };
    entries.set(mapKey, entry);
  }
  return entry;
}

function closeEntry(serverId: string) {
  const entry = entries.get(serverId);
  if (!entry) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entries.delete(serverId);
  const conn = entry.conn;
  entry.conn = null;
  conn?.disconnect().catch(() => {});
  // A connect still in flight is closed as soon as it lands.
  entry.connecting?.then((c) => c.disconnect()).catch(() => {});
  // Commands in flight would otherwise wait for the watchdog and fail as a timeout.
  const err = new SshClientError(
    'CANCELLED',
    tr(
      'Соединение закрыто (приложение свёрнуто или сменилась сеть). Повторите.',
      'The connection was closed (app in the background or the network changed). Try again.',
    ),
  );
  entry.pending.forEach((r) => r(err));
  entry.pending.clear();
  entry.waiting.length = 0;
  emit();
}

/** Waits for a free channel slot on the entry; returns its release. */
function slot(entry: Entry): Promise<() => void> {
  return new Promise((resolve) => {
    const take = () => {
      entry.running++;
      let freed = false;
      resolve(() => {
        if (freed) return;
        freed = true;
        entry.running--;
        entry.lastUsed = Date.now();
        entry.waiting.shift()?.();
      });
    };
    if (entry.running < MAX_PARALLEL) take();
    else entry.waiting.push(take);
  });
}

let connectingNow = 0;
const connectWaiters: (() => void)[] = [];

async function limitedConnect<T>(fn: () => Promise<T>): Promise<T> {
  if (connectingNow >= MAX_CONNECTING) await new Promise<void>((r) => connectWaiters.push(r));
  connectingNow++;
  try {
    return await fn();
  } finally {
    connectingNow--;
    connectWaiters.shift()?.();
  }
}

/** Errors worth one more connect attempt: the network, not the credentials. */
function retryable(e: unknown) {
  return e instanceof SshClientError ? e.code === 'TIMEOUT' || e.code === 'UNKNOWN' : true;
}

function toAuth(server: Server, secret: SshSecret | null): SshAuth {
  if (server.authType === 'key') {
    if (!secret?.privateKey)
      throw new SshClientError(
        'NO_CREDENTIALS',
        tr('Не задан приватный ключ', 'No private key set'),
      );
    return {
      type: 'privateKey',
      privateKey: secret.privateKey,
      passphrase: secret.passphrase || undefined,
    };
  }
  if (!secret?.password)
    throw new SshClientError('NO_CREDENTIALS', tr('Не задан пароль', 'No password set'));
  return { type: 'password', password: secret.password };
}

/** Opens a connection. Shared by the pool and by the one-off "test" in the form. */
export async function connectTo(
  server: Server,
  secret: SshSecret | null,
  opts: {
    onHostKey?: (fingerprint: string, algorithm: string) => void;
    onHostKeyMismatch?: (fingerprint: string, algorithm: string) => void;
    onDisconnected?: () => void;
  } = {},
): Promise<Connection> {
  if (server.host === 'demo') return createDemoConnection();
  if (server.authType === 'key' && secret?.deviceKey) {
    // Required here: device-key imports this module.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { loadDeviceKey } = require('../device-key') as typeof import('../device-key');
    const key = await loadDeviceKey();
    if (!key)
      throw new SshClientError(
        'NO_CREDENTIALS',
        tr('Ключ этого телефона не найден', 'This phone’s key wasn’t found'),
      );
    secret = { ...secret, privateKey: key.privateKey, passphrase: undefined };
  }
  // Jump host: forward a local port through the bastion's own pooled connection
  // to host:port as the bastion sees it, then log in to the target over it.
  let fwd: LocalForward | null = null;
  if (server.jumpId) {
    const jump = getServer(server.jumpId);
    if (!jump)
      throw new SshClientError(
        'NO_CREDENTIALS',
        tr(
          'Сервер-посредник (jump-хост) удалён из приложения',
          'The jump host was removed from the app',
        ),
      );
    if (jump.jumpId)
      throw new SshClientError(
        'UNKNOWN',
        tr(
          'Цепочки jump-хостов не поддерживаются — только один посредник',
          'Jump host chains aren’t supported — only one jump host',
        ),
      );
    try {
      fwd = await openTunnel(jump, server.port, server.host);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new SshClientError(
        e instanceof SshClientError ? e.code : 'UNKNOWN',
        tr(`Через «${jump.name}»: ${msg}`, `Via “${jump.name}”: ${msg}`),
      );
    }
  }
  const viaJump = fwd;
  let conn: Connection;
  try {
    conn = await openConnection({
      host: viaJump ? '127.0.0.1' : server.host,
      port: viaJump ? viaJump.localPort : server.port,
      username: server.username,
      auth: toAuth(server, secret),
      verifyHostKey: (key) => {
        // Trust on first use: remember the fingerprint, then require it to match.
        if (server.hostKeyFingerprint && server.hostKeyFingerprint !== key.fingerprint) {
          opts.onHostKeyMismatch?.(key.fingerprint, key.algorithm);
          return false;
        }
        opts.onHostKey?.(key.fingerprint, key.algorithm);
        return true;
      },
      onDisconnected: () => {
        viaJump?.close().catch(() => {});
        opts.onDisconnected?.();
      },
    });
  } catch (e) {
    viaJump?.close().catch(() => {});
    throw e;
  }
  if (!viaJump) return conn;
  // A wrapper (the native object may not take new properties): closing the
  // connection also closes its port forward on the jump host.
  const inner = conn;
  return {
    exec: (command) => inner.exec(command),
    forwardLocal: inner.forwardLocal
      ? (options, events) => inner.forwardLocal!(options, events)
      : undefined,
    disconnect: async () => {
      try {
        await inner.disconnect();
      } finally {
        await viaJump.close().catch(() => {});
      }
    },
    get isConnected() {
      return inner.isConnected;
    },
  };
}

async function getConnection(server: Server, lane: Lane = 'cmd'): Promise<Connection> {
  const entry = entryFor(server, lane);
  if (entry.conn?.isConnected) {
    const conn = entry.conn;
    // Idle for a while: the socket may be dead without the phone knowing.
    if (entry.running === 0 && entry.lastUsed && Date.now() - entry.lastUsed > STALE_MS) {
      entry.lastUsed = Date.now();
      if (!(await probe(conn, 4_000))) dropDead(entry, conn);
      else return conn;
    } else return conn;
  }
  if (entry.conn?.isConnected) return entry.conn;
  if (entry.connecting) return entry.connecting;

  const attempt = async () => {
    const secret = await loadSecret(server.id);
    const conn = await connectTo(getServer(server.id) ?? server, secret, {
      onHostKey: (fingerprint, algorithm) => {
        const s = getServer(server.id);
        if (!s) return;
        if (!s.hostKeyFingerprint) {
          updateServer(server.id, { hostKeyFingerprint: fingerprint, hostKeyAlgorithm: algorithm });
        } else if (s.hostKeyMismatch || !s.hostKeyAlgorithm) {
          // The trusted key is back (e.g. a DNS / IP mix-up was fixed).
          updateServer(server.id, { hostKeyMismatch: undefined, hostKeyAlgorithm: algorithm });
        }
      },
      onHostKeyMismatch: (fingerprint, algorithm) => {
        const s = getServer(server.id);
        if (s && s.hostKeyMismatch?.fingerprint !== fingerprint) {
          updateServer(server.id, {
            hostKeyMismatch: { fingerprint, algorithm, seenAt: Date.now() },
          });
        }
      },
      onDisconnected: () => {
        if (entries.get(entry.mapKey)?.conn === conn) {
          entry.conn = null;
          emit();
        }
      },
    });
    return conn;
  };
  const promise = limitedConnect(async () => {
    try {
      return await attempt();
    } catch (e) {
      // The radio often needs a moment after waking up: one more try.
      if (!retryable(e) || entries.get(entry.mapKey) !== entry) throw e;
      await sleep(1_500);
      return attempt();
    }
  });

  entry.connecting = promise;
  try {
    const conn = await promise;
    if (entries.get(entry.mapKey) !== entry) {
      // Server was edited/removed while connecting.
      conn.disconnect().catch(() => {});
      throw new SshClientError('UNKNOWN', tr('Подключение отменено', 'Connection cancelled'));
    }
    entry.conn = conn;
    entry.lastUsed = Date.now();
    emit();
    return conn;
  } finally {
    if (entry.connecting === promise) entry.connecting = null;
  }
}

// Watchdog: a command can legitimately run for minutes (apt upgrade, du on a
// big disk), so nothing is killed by time alone. Instead, while a command runs,
// the connection is probed with a tiny command on a separate channel; when
// the probe gets no answer the connection is dead (network gone, server hung):
// the command fails at once and the next call reconnects.
const FIRST_PROBE_MS = 8_000;
const PROBE_EVERY_MS = 20_000;
const PROBE_TIMEOUT_MS = 10_000;
/** Second probe after a failed one: a busy server (swap, OOM) answers late. */
const PROBE_RETRY_MS = 3_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Answers a trivial command in time? Any answer counts, even a refused channel (MaxSessions). */
async function probe(conn: Connection, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!conn.isConnected) return false;
  return Promise.race([
    conn.exec('true').then(
      () => true,
      () => conn.isConnected,
    ),
    sleep(timeoutMs).then(() => false),
  ]);
}

function watched<T>(conn: Connection, work: Promise<T>, onDead: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      done = true;
      if (timer) clearTimeout(timer);
    };
    work.then(
      (v) => {
        if (done) return;
        finish();
        resolve(v);
      },
      (e) => {
        if (done) return;
        finish();
        reject(e);
      },
    );
    const check = async () => {
      timer = null;
      if (done) return;
      let alive = await probe(conn);
      if (done) return;
      if (!alive && conn.isConnected) {
        await sleep(PROBE_RETRY_MS);
        if (done) return;
        alive = await probe(conn);
        if (done) return;
      }
      if (!alive) {
        finish();
        onDead();
        reject(
          new SshClientError(
            'TIMEOUT',
            tr(
              'Сервер перестал отвечать — соединение оборвалось. Повторите.',
              'The server stopped responding and the connection dropped. Try again.',
            ),
          ),
        );
        return;
      }
      timer = setTimeout(check, PROBE_EVERY_MS);
    };
    timer = setTimeout(check, FIRST_PROBE_MS);
  });
}

/** Forget a dead connection of this entry so the next call reconnects. */
function dropDead(entry: Entry, conn: Connection) {
  if (entry.conn !== conn) return;
  entry.conn = null;
  conn.disconnect().catch(() => {});
  emit();
}

/** Run a command over the server's shared connection (queued, one at a time). */
// Servers whose login shell isn't POSIX (csh, fish): commands go to sh.
const wrapShell = new Set<string>();

/** platform.ts tells which servers need their commands run through sh. */
export function setLoginShellWrap(serverId: string, on: boolean) {
  if (on) wrapShell.add(serverId);
  else wrapShell.delete(serverId);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function utf8Base64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[n & 63] : '=';
  }
  return out;
}

/**
 * csh/fish don't speak sh: hand them the script base64-encoded (only
 * letters, digits, + / =) and let sh run it.
 */
function forLoginShell(serverId: string, command: string) {
  const p = getServer(serverId)?.platform;
  const nonPosix = p ? p.family !== 'windows' && p.shell !== 'sh' : false;
  if (!wrapShell.has(serverId) && !nonPosix) return command;
  return `printf %s ${utf8Base64(command)} | sh -c 'base64 -d 2>/dev/null || b64decode -r' | sh`;
}

/**
 * A command that asks a question (apt conffile, sudo without -n, ssh-keygen) would
 * wait forever: give it no input. Only for POSIX servers already identified.
 */
function noStdin(serverId: string, command: string) {
  const p = getServer(serverId)?.platform;
  if (!p || p.family === 'windows') return command;
  return `{ ${command}\n} </dev/null`;
}

export function exec(server: Server, command: string): Promise<ExecResult> {
  command = forLoginShell(server.id, noStdin(server.id, command));
  const entry = entryFor(server);
  return new Promise<ExecResult>((resolve, reject) => {
    let settled = false;
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      entry.pending.delete(fail);
      reject(e);
    };
    entry.pending.add(fail);
    void (async () => {
      const free = await slot(entry);
      if (settled) return free();
      let limit: ReturnType<typeof setTimeout> | undefined;
      try {
        const conn = await getConnection(server);
        if (settled) return;
        const work = new Promise<ExecResult>((res, rej) => {
          limit = setTimeout(
            () =>
              rej(
                new SshClientError(
                  'TIMEOUT',
                  tr(
                    'Команда выполнялась дольше 15 минут и была прервана',
                    'The command ran longer than 15 minutes and was stopped',
                  ),
                ),
              ),
            EXEC_LIMIT_MS,
          );
          conn.exec(command).then(res, rej);
        });
        try {
          const out = await watched(conn, work, () => dropDead(entry, conn));
          if (!settled) {
            settled = true;
            entry.pending.delete(fail);
            resolve(out);
          }
        } catch (e) {
          // Broken connection: drop it so the next call reconnects.
          if (!conn.isConnected && entry.conn === conn) {
            entry.conn = null;
            emit();
          }
          throw e;
        }
      } catch (e) {
        fail(e);
      } finally {
        if (limit) clearTimeout(limit);
        free();
      }
    })();
  });
}

/** Mark the server as in use. Returns a release function. */
export function acquire(server: Server, lane: Lane = 'cmd'): () => void {
  const entry = entryFor(server, lane);
  entry.refs++;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.refs--;
    if (entry.refs <= 0 && entries.get(entry.mapKey) === entry) {
      entry.idleTimer = setTimeout(() => closeEntry(entry.mapKey), IDLE_MS);
    }
  };
}

/** Close the pooled connection of one server (it reconnects on next use). */
export function closeServer(serverId: string) {
  closeEntry(laneKey(serverId, 'cmd'));
  closeEntry(laneKey(serverId, 'term'));
}

export function closeAll() {
  [...entries.keys()].forEach(closeEntry);
}

/**
 * After a network change: keep the connections that still answer (terminals,
 * tunnels survive an IPv6 address rotation), close the rest.
 */
export async function revalidateAll() {
  await Promise.all(
    [...entries.entries()].map(async ([id, entry]) => {
      const conn = entry.conn;
      if (!conn) return;
      if (!(await probe(conn, 3_000)) && entries.get(id) === entry) closeEntry(id);
    }),
  );
}

/** Number of currently open SSH connections (for display/debugging). */
export function openConnectionCount() {
  // Servers connected (a terminal's own connection doesn't count twice).
  const ids = new Set<string>();
  entries.forEach((e, k) => {
    if (e.conn?.isConnected) ids.add(k.replace(/~term$/, ''));
  });
  return ids.size;
}

export function subscribeConnections(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

onServerChange((id, kind) => {
  const server = getServer(id);
  for (const k of [laneKey(id, 'cmd'), laneKey(id, 'term')]) {
    const entry = entries.get(k);
    if (entry && (kind === 'removed' || !server || connectionKey(server) !== entry.key))
      closeEntry(k);
  }
});

AppState.addEventListener('change', (state) => {
  // The OS kills sockets in the background anyway; close them cleanly.
  if (state === 'background') closeAll();
});

// ---------- demo ----------

function createDemoConnection(): Connection {
  let connected = true;
  return {
    get isConnected() {
      return connected;
    },
    async exec(command) {
      await new Promise((r) => setTimeout(r, 40 + Math.random() * 80));
      return { stdout: demoExecOutput(command), stderr: '', exitCode: 0 };
    },
    async disconnect() {
      connected = false;
    },
  };
}

/**
 * Forward 127.0.0.1:<free port> on the phone to remoteHost:remotePort as seen
 * from the server, over the server's one shared connection. Keeps the
 * connection in use until the tunnel is closed.
 */
export async function openTunnel(
  server: Server,
  remotePort: number,
  remoteHost = '127.0.0.1',
  onClosed?: (reason: string | undefined) => void,
): Promise<LocalForward> {
  if (server.host === 'demo')
    throw new SshClientError(
      'UNAVAILABLE',
      tr('В демо-режиме туннелей нет', 'No tunnels in demo mode'),
    );
  const release = acquire(server);
  try {
    const conn = await getConnection(server);
    if (typeof conn.forwardLocal !== 'function')
      throw new SshClientError(
        'UNAVAILABLE',
        tr(
          'Туннели заработают после обновления приложения (нужна новая сборка)',
          'Tunnels will work after an app update (a new build is required)',
        ),
      );
    const fwd = await conn.forwardLocal(
      { remoteHost, remotePort },
      {
        onClosed: (reason) => {
          release();
          onClosed?.(reason);
        },
      },
    );
    return fwd;
  } catch (e) {
    release();
    throw e;
  }
}

/**
 * Opens an interactive shell (PTY) over the server's shared connection; keeps the
 * connection in use until the shell closes.
 */
export async function openShell(
  server: Server,
  options: ShellOptions,
  events: ShellEvents,
): Promise<Shell> {
  if (server.host === 'demo')
    throw new SshClientError(
      'UNAVAILABLE',
      tr('В демо-режиме терминала нет', 'No terminal in demo mode'),
    );
  const entry = entryFor(server, 'term');
  if (entry.shells >= MAX_SHELLS)
    throw new SshClientError(
      'UNAVAILABLE',
      tr(
        `Открыто слишком много терминалов на этом сервере (максимум ${MAX_SHELLS}). Закройте лишние вкладки.`,
        `Too many terminals are open on this server (at most ${MAX_SHELLS}). Close some tabs.`,
      ),
    );
  entry.shells++;
  let shellDone = false;
  const shellGone = () => {
    if (shellDone) return;
    shellDone = true;
    entry.shells--;
  };
  const release = acquire(server, 'term');
  try {
    const conn = await getConnection(server, 'term');
    if (typeof conn.openShell !== 'function')
      throw new SshClientError(
        'UNAVAILABLE',
        tr(
          'Терминал заработает после обновления приложения (нужна новая сборка)',
          'The terminal will work after an app update (a new build is required)',
        ),
      );
    return await conn.openShell(options, {
      onData: events.onData,
      onClosed: (code) => {
        shellGone();
        release();
        events.onClosed?.(code);
      },
    });
  } catch (e) {
    shellGone();
    release();
    throw e;
  }
}
