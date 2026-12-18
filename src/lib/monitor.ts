import { ensurePlatform } from './platform';
import { tr } from '@/lib/i18n';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { recordDisk } from './disk-history';
import { metricsCommandFor, parseMetrics, percent, type CpuSample, type Metrics } from './metrics';
import { levelOf, type Severity } from './levels';
import { onNetworkChange } from './network-watch';
import { connectionKey, getServer, onServerChange } from './servers';
import { acquire, closeServer, exec } from './ssh/connection-manager';
import { SshClientError, type SshErrorCode } from './ssh/types';

export type ConnectionStatus = 'connecting' | 'online' | 'offline';

export type MonitorState = {
  status: ConnectionStatus;
  metrics: Metrics | null;
  error: string | null;
  latency: number | null;
  cpuHistory: number[];
  memHistory: number[];
  /** When the last poll finished (ok or error), ms. */
  updatedAt: number | null;
};

export const HISTORY = 40;
const MAX_BACKOFF_MS = 30_000;
const FATAL_CODES: SshErrorCode[] = [
  'AUTH_FAILED',
  'HOST_KEY_REJECTED',
  'NO_CREDENTIALS',
  'UNAVAILABLE',
  'UNSUPPORTED_OS',
];

const initialState: MonitorState = {
  status: 'connecting',
  metrics: null,
  error: null,
  latency: null,
  cpuHistory: [],
  memHistory: [],
  updatedAt: null,
};

/**
 * One poller per server, shared by every screen that shows it (list card,
 * dashboard…). Polls at the fastest interval any subscriber asked for, and
 * holds the server's pooled SSH connection only while someone is watching.
 */
class Monitor {
  state: MonitorState = initialState;
  private listeners = new Set<() => void>();
  private intervals = new Map<symbol, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private release: (() => void) | null = null;
  private prevCpu: CpuSample | null = null;
  private failures = 0;
  /** Bumped to abandon a poll stuck on a dead connection. */
  private gen = 0;
  key: string | null = null;

  constructor(private serverId: string) {}

  subscribe(intervalMs: number, listener: () => void) {
    const token = Symbol();
    this.intervals.set(token, intervalMs);
    this.listeners.add(listener);
    if (this.intervals.size === 1) this.start();
    return () => {
      this.intervals.delete(token);
      this.listeners.delete(listener);
      if (this.intervals.size === 0) this.stop();
    };
  }

  /** Drop history and CPU baseline (e.g. after connection settings changed). */
  reset() {
    this.prevCpu = null;
    this.failures = 0;
    this.setState(initialState);
  }

  start() {
    const server = getServer(this.serverId);
    if (!server || this.release) return;
    this.key = connectionKey(server);
    this.release = acquire(server);
    this.tick();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.release?.();
    this.release = null;
  }

  get active() {
    return this.intervals.size > 0;
  }

  /** Poll right now, skipping any backoff (pull-to-refresh). */
  async refreshNow() {
    if (!this.release || this.inFlight) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.failures = 0;
    await this.tick();
  }

  /**
   * The phone's network changed and old connections were closed: forget the
   * backoff and any poll stuck on the dead socket, reconnect and poll now.
   */
  kick() {
    const server = getServer(this.serverId);
    if (!server || !this.release) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.failures = 0;
    this.gen++;
    this.inFlight = false;
    // The old pool entry is gone: hold the new one.
    this.release();
    this.release = acquire(server);
    void this.tick();
  }

  private interval() {
    return Math.min(...this.intervals.values());
  }

  private setState(next: MonitorState) {
    this.state = next;
    this.listeners.forEach((l) => l());
    bumpFleet();
  }

  private schedule() {
    if (!this.release) return;
    const base = this.interval();
    const delay = this.failures ? Math.min(base * 2 ** this.failures, MAX_BACKOFF_MS) : base;
    this.timer = setTimeout(() => this.tick(), delay);
  }

  private async tick() {
    this.timer = null;
    const server = getServer(this.serverId);
    if (!server || this.inFlight || !this.release) return;
    this.inFlight = true;
    const gen = this.gen;
    const started = Date.now();
    try {
      // Windows and FreeBSD need the agent's command: know the system first.
      const platform = (await ensurePlatform(server)) ?? undefined;
      const res = await exec(server, metricsCommandFor(platform, this.prevCpu == null));
      if (gen !== this.gen) return;
      if (!res.stdout.trim())
        throw new SshClientError('UNKNOWN', res.stderr || tr('Пустой ответ', 'Empty response'));
      const { metrics, cpuSample } = parseMetrics(res.stdout, this.prevCpu);
      this.prevCpu = cpuSample;
      this.failures = 0;
      if (metrics.disk) recordDisk(this.serverId, metrics.disk.used, metrics.disk.total);
      if (server.poweredOffAt) {
        // Required lazily: power imports this module.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require('./power') as typeof import('./power')).clearPoweredOff(this.serverId);
      }
      const prev = this.state;
      this.setState({
        status: 'online',
        metrics,
        error: null,
        latency: Date.now() - started,
        updatedAt: Date.now(),
        cpuHistory: [...prev.cpuHistory, metrics.cpu.usage].slice(-HISTORY),
        memHistory: [...prev.memHistory, percent(metrics.memory.used, metrics.memory.total)].slice(
          -HISTORY,
        ),
      });
    } catch (e) {
      if (gen !== this.gen) return;
      // The app closed the connection itself (background, network change): poll again.
      if (e instanceof SshClientError && e.code === 'CANCELLED') return;
      this.failures++;
      this.prevCpu = null;
      const message = e instanceof Error ? e.message : tr('Ошибка подключения', 'Connection error');
      this.setState({
        ...this.state,
        status: 'offline',
        error: message,
        latency: null,
        updatedAt: Date.now(),
      });
      // Wrong credentials / host key won't fix themselves: stop hammering the server.
      if (e instanceof SshClientError && FATAL_CODES.includes(e.code)) {
        this.failures = Math.max(this.failures, 5);
      }
    } finally {
      if (gen === this.gen) {
        this.inFlight = false;
        this.schedule();
      }
    }
  }
}

const monitors = new Map<string, Monitor>();

// Passive fleet-wide snapshot (doesn't start polling). A new object on every change,
// so memoized consumers (React Compiler) recompute.
let fleetSnapshot: ReadonlyMap<string, MonitorState> = new Map();
const fleetListeners = new Set<() => void>();
function bumpFleet() {
  fleetSnapshot = new Map([...monitors].map(([id, m]) => [id, m.state]));
  fleetListeners.forEach((l) => l());
}
function subscribeFleet(listener: () => void) {
  fleetListeners.add(listener);
  return () => {
    fleetListeners.delete(listener);
  };
}
const getFleet = () => fleetSnapshot;

/** Every state change of any polled server (widget data, etc.). */
export function onFleetChange(listener: (fleet: ReadonlyMap<string, MonitorState>) => void) {
  return subscribeFleet(() => listener(fleetSnapshot));
}

/** Re-poll one server now (pull-to-refresh on its screen). */
export async function refreshServer(serverId: string) {
  await monitors.get(serverId)?.refreshNow();
}

/** Re-poll every server currently on screen. Resolves when all answered or failed. */
export async function refreshMonitors() {
  await Promise.all([...monitors.values()].filter((m) => m.active).map((m) => m.refreshNow()));
}

export type ServerHealth = Severity;

/** Data older than this isn't trusted: the server counts as "not checked". */
export const STALE_MS = 5 * 60_000;

/** Worst of CPU, RAM and disk, 0..100. */
export function worstUsage(m: Metrics) {
  const disk = m.disk ? percent(m.disk.used, m.disk.total) : 0;
  return Math.max(m.cpu.usage, percent(m.memory.used, m.memory.total), disk);
}

/** Overall health from the last known state; 'unknown' = not checked or stale. */
export function serverHealth(s: MonitorState): ServerHealth {
  if (s.updatedAt == null || Date.now() - s.updatedAt > STALE_MS) return 'unknown';
  if (s.status === 'offline') return 'offline';
  if (s.status !== 'online' || !s.metrics) return 'unknown';
  return levelOf(worstUsage(s.metrics));
}

/** Current states of the given servers. Doesn't poll by itself: cards on screen do. */
export function useFleetStates(serverIds: string[]): MonitorState[] {
  const fleet = useSyncExternalStore(subscribeFleet, getFleet, getFleet);
  return serverIds.map((id) => fleet.get(id) ?? initialState);
}

/** Above this many servers only cards on screen are polled. */
export const WATCH_ALL_LIMIT = 20;

/**
 * Keeps every server polled at a slow interval, so the fleet summary and the
 * "Problems" filter stay correct for servers that aren't on screen. Cards on
 * screen still poll at their own, faster interval (a monitor uses the
 * shortest one). Still one connection per server.
 */
export function useWatchServers(serverIds: string[], intervalMs: number) {
  const key = serverIds.length <= WATCH_ALL_LIMIT ? serverIds.join(',') : '';
  useEffect(() => {
    if (!key) return;
    const unsubs = key.split(',').map((id) => monitorFor(id).subscribe(intervalMs, () => {}));
    return () => unsubs.forEach((u) => u());
  }, [key, intervalMs]);
}

function monitorFor(serverId: string) {
  let m = monitors.get(serverId);
  if (!m) {
    m = new Monitor(serverId);
    monitors.set(serverId, m);
  }
  return m;
}

onServerChange((id, kind) => {
  const m = monitors.get(id);
  if (!m) return;
  if (kind === 'removed') {
    m.stop();
    monitors.delete(id);
    return;
  }
  const server = getServer(id);
  // Only connection settings matter; e.g. remembering the host key changes nothing.
  if (server && m.key === connectionKey(server)) return;
  m.stop();
  m.reset();
  if (m.active) m.start();
});

onNetworkChange(() => monitors.forEach((m) => m.kick()));

AppState.addEventListener('change', (state) => {
  monitors.forEach((m) => {
    if (state === 'active') {
      if (m.active) m.start();
    } else if (state === 'background') {
      m.stop();
    }
  });
});

/**
 * Pause polling and close the pooled connection of a server, e.g. while the
 * settings form runs a one-off test connection. Returns a resume function.
 */
export function suspendServer(serverId: string): () => void {
  const m = monitors.get(serverId);
  m?.stop();
  closeServer(serverId);
  return () => {
    if (m?.active && monitors.get(serverId) === m) m.start();
  };
}

export function useServerMonitor(serverId: string | undefined, intervalMs: number): MonitorState {
  const subscribe = useCallback(
    (listener: () => void) =>
      serverId ? monitorFor(serverId).subscribe(intervalMs, listener) : () => {},
    [serverId, intervalMs],
  );
  const getSnapshot = () => (serverId ? monitorFor(serverId).state : initialState);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
