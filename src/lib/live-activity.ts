import { requireOptionalNativeModule } from 'expo';
/**
 * Live Activities for long operations: one per key (e.g. "upd:<serverId>"),
 * started on the first progress report and ended when the work finishes.
 * No-op off iOS and in builds without expo-widgets.
 */
import { AppState, Platform } from 'react-native';

import { tr } from './i18n';
import type { JobActivityProps } from '../widgets/job-activity';

type Instance = {
  update(p: JobActivityProps): Promise<void>;
  end(policy?: 'default' | 'immediate', p?: JobActivityProps): Promise<void>;
};
type Factory = {
  start(p: JobActivityProps, url?: string): Instance;
  getInstances(): Instance[];
};

let factory: Factory | null | undefined;
function getFactory(): Factory | null {
  if (factory !== undefined) return factory;
  factory = null;
  // Builds without expo-widgets have no native module: don't even load the code
  // (a module that throws while loading shows a red error in development).
  if (Platform.OS !== 'ios' || !requireOptionalNativeModule('ExpoWidgets')) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    factory = (require('../widgets/job-activity') as typeof import('../widgets/job-activity'))
      .default as unknown as Factory;
  } catch {
    factory = null;
  }
  return factory;
}

const live = new Map<string, { inst: Instance; props: JobActivityProps; sentAt: number }>();

export type ActivityInfo = {
  title: string;
  server: string;
  /** Server id: tapping the activity opens it. */
  serverId?: string;
  step?: string;
  /** 0..1 */
  progress?: number;
};

/** Starts or updates the activity for `key`. Updates are throttled to one per 3 s. */
export function activityProgress(key: string, info: ActivityInfo) {
  const f = getFactory();
  if (!f) return;
  const cur = live.get(key);
  const props: JobActivityProps = {
    title: info.title,
    server: info.server,
    step: info.step?.trim() || cur?.props.step || tr('Выполняется…', 'Running…'),
    state: 'running',
    stateLabel: '',
    startedAt: cur?.props.startedAt ?? Date.now(),
    progress: info.progress ?? -1,
  };
  try {
    if (!cur) {
      // ActivityKit only starts activities while the app is in the foreground.
      if (AppState.currentState !== 'active') return;
      const url = info.serverId ? `servermonitor://server/${info.serverId}` : undefined;
      live.set(key, { inst: f.start(props, url), props, sentAt: Date.now() });
      return;
    }
    if (cur.props.step === props.step && cur.props.progress === props.progress) return;
    cur.props = props;
    if (Date.now() - cur.sentAt < 3000) return;
    cur.sentAt = Date.now();
    void cur.inst.update(props).catch(() => {});
  } catch (e) {
    console.warn('live activity failed', e);
  }
}

/** Ends the activity for `key`, leaving the result on the Lock Screen for a while. */
export function activityDone(key: string, ok: boolean, step?: string) {
  const cur = live.get(key);
  if (!cur) return;
  live.delete(key);
  const props: JobActivityProps = {
    ...cur.props,
    step: step?.trim() || cur.props.step,
    state: ok ? 'ok' : 'fail',
    stateLabel: ok
      ? cur.props.kind === 'alert'
        ? tr('На связи', 'Online')
        : tr('Готово', 'Done')
      : tr('Ошибка', 'Failed'),
    progress: ok ? 1 : cur.props.progress,
  };
  void cur.inst.end('default', props).catch(() => {});
}

/** Wraps a promise in an activity: started now, ended with its result. */
export async function withActivity<T>(
  key: string,
  info: ActivityInfo,
  work: (progress: (step: string, fraction?: number) => void) => Promise<T>,
): Promise<T> {
  activityProgress(key, info);
  try {
    const r = await work((step, fraction) =>
      activityProgress(key, { ...info, step, progress: fraction }),
    );
    activityDone(key, true);
    return r;
  } catch (e) {
    activityDone(key, false, e instanceof Error ? e.message.split('\n')[0] : undefined);
    throw e;
  }
}

// ---------- incidents ----------

const DOWN_AFTER_MS = 60_000;
const MAX_INCIDENTS = 3;

/**
 * A server on screen stops answering for a minute: a red activity with the downtime
 * on the Lock Screen and in the Dynamic Island, closed with «снова на связи».
 */
export function watchIncidents() {
  if (!getFactory()) return;
  // Required lazily: monitor pulls in the SSH layer.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { onFleetChange } = require('./monitor') as typeof import('./monitor');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getServer, isMuted } = require('./servers') as typeof import('./servers');
  const downSince = new Map<string, number>();
  onFleetChange((fleet) => {
    const now = Date.now();
    for (const [id, st] of fleet) {
      const key = `down:${id}`;
      const server = getServer(id);
      if (st.status === 'online') {
        downSince.delete(id);
        if (live.has(key)) activityDone(key, true, tr('Снова на связи', 'Back online'));
        continue;
      }
      if (st.status !== 'offline' || !server || isMuted(server) || server.poweredOffAt) continue;
      const since = downSince.get(id) ?? now;
      downSince.set(id, since);
      const incidents = [...live.keys()].filter((k) => k.startsWith('down:')).length;
      if (live.has(key) || now - since < DOWN_AFTER_MS || incidents >= MAX_INCIDENTS) continue;
      const f = getFactory();
      if (!f || AppState.currentState !== 'active') continue;
      const props: JobActivityProps = {
        title: tr('Сервер не отвечает', 'Server is down'),
        server: server.name,
        step: st.error?.split('\n')[0] ?? tr('нет ответа', 'no response'),
        state: 'running',
        stateLabel: '',
        startedAt: since,
        progress: -1,
        kind: 'alert',
      };
      try {
        live.set(key, {
          inst: f.start(props, `servermonitor://server/${id}`),
          props,
          sentAt: now,
        });
      } catch (e) {
        console.warn('live activity failed', e);
      }
    }
  });
}

/** At launch: activities left from a previous run that was killed can't be finished — end them. */
export function endOrphanActivities() {
  try {
    for (const inst of getFactory()?.getInstances() ?? [])
      void inst.end('immediate').catch(() => {});
  } catch {
    // nothing to clean
  }
}
