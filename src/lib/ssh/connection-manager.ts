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
 * - Commands are queued and run one at a time over that connection.
 * - Users of a server `acquire()` it; when the last one releases, the
 *   connection is closed after IDLE_MS (so quick screen switches reuse it).
 * - Editing/removing a server or backgrounding the app closes its connection.
 */
const IDLE_MS = 30_000;

type Entry = {
  key: string;
  conn: Connection | null;
  connecting: Promise<Connection> | null;
  refs: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  queue: Promise<unknown>;
};

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

function entryFor(server: Server): Entry {
  const key = connectionKey(server);
  let entry = entries.get(server.id);
  if (entry && entry.key !== key) {
    closeEntry(server.id);
    entry = undefined;
  }
  if (!entry) {
    entry = {
      key,
      conn: null,
      connecting: null,
      refs: 0,
      idleTimer: null,
      queue: Promise.resolve(),
    };
    entries.set(server.id, entry);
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
  emit();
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

async function getConnection(server: Server): Promise<Connection> {
  const entry = entryFor(server);
  if (entry.conn?.isConnected) return entry.conn;
  if (entry.connecting) return entry.connecting;

  const promise = (async () => {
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
        if (entries.get(server.id)?.conn === conn) {
          entry.conn = null;
          emit();
        }
      },
    });
    return conn;
  })();

  entry.connecting = promise;
  try {
    const conn = await promise;
    if (entries.get(server.id) !== entry) {
      // Server was edited/removed while connecting.
      conn.disconnect().catch(() => {});
      throw new SshClientError('UNKNOWN', tr('Подключение отменено', 'Connection cancelled'));
    }
    entry.conn = conn;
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
const PROBE_TIMEOUT_MS = 8_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Answers a trivial command within PROBE_TIMEOUT_MS? */
async function probe(conn: Connection): Promise<boolean> {
  if (!conn.isConnected) return false;
  return Promise.race([
    conn.exec('true').then(
      () => true,
      () => false,
    ),
    sleep(PROBE_TIMEOUT_MS).then(() => false),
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
      const alive = await probe(conn);
      if (done) return;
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

export function exec(server: Server, command: string): Promise<ExecResult> {
  command = forLoginShell(server.id, command);
  const entry = entryFor(server);
  const run = entry.queue.then(async () => {
    const conn = await getConnection(server);
    try {
      return await watched(conn, conn.exec(command), () => dropDead(entry, conn));
    } catch (e) {
      // Broken connection: drop it so the next call reconnects.
      if (!conn.isConnected && entry.conn === conn) {
        entry.conn = null;
        emit();
      }
      throw e;
    }
  });
  entry.queue = run.catch(() => {});
  return run;
}

/** Mark the server as in use. Returns a release function. */
export function acquire(server: Server): () => void {
  const entry = entryFor(server);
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
    if (entry.refs <= 0 && entries.get(server.id) === entry) {
      entry.idleTimer = setTimeout(() => closeEntry(server.id), IDLE_MS);
    }
  };
}

/** Close the pooled connection of one server (it reconnects on next use). */
export function closeServer(serverId: string) {
  closeEntry(serverId);
}

export function closeAll() {
  [...entries.keys()].forEach(closeEntry);
}

/** Number of currently open SSH connections (for display/debugging). */
export function openConnectionCount() {
  let n = 0;
  entries.forEach((e) => {
    if (e.conn?.isConnected) n++;
  });
  return n;
}

export function subscribeConnections(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

onServerChange((id, kind) => {
  const entry = entries.get(id);
  const server = getServer(id);
  if (!entry) return;
  if (kind === 'removed' || !server || connectionKey(server) !== entry.key) closeEntry(id);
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
  const release = acquire(server);
  try {
    const conn = await getConnection(server);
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
        release();
        events.onClosed?.(code);
      },
    });
  } catch (e) {
    release();
    throw e;
  }
}
