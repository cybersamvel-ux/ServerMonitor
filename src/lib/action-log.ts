/**
 * Journal of what was done from this phone: which change, on which server,
 * when, and whether it worked. Kept on the phone only (90 days, 1000 entries).
 */
import { useEffect, useState } from 'react';

import { loadItem, saveItem } from './storage';
import { tr } from './i18n';

export type ActionEntry = {
  id: string;
  ts: number;
  serverId: string;
  serverName: string;
  title: string;
  detail?: string;
  ok: boolean;
  error?: string;
};

const KEY = 'action_log';
const KEEP_MS = 90 * 86_400_000;
const MAX = 1000;

let entries: ActionEntry[] | null = null;
let loading: Promise<ActionEntry[]> | null = null;
const listeners = new Set<() => void>();

function load(): Promise<ActionEntry[]> {
  if (entries) return Promise.resolve(entries);
  loading ??= loadItem(KEY)
    .then((raw) => {
      const v = raw ? (JSON.parse(raw) as ActionEntry[]) : [];
      return Array.isArray(v) ? v : [];
    })
    .catch(() => [] as ActionEntry[])
    .then((v) => (entries = v));
  return loading;
}

let saving = Promise.resolve();
function persist() {
  const snapshot = entries ?? [];
  saving = saving.then(() => saveItem(KEY, JSON.stringify(snapshot)).catch(() => {}));
}

/** Records one action. Never throws: the journal must not break the action itself. */
export function logAction(
  server: { id: string; name: string },
  title: string,
  opts: { detail?: string; ok?: boolean; error?: unknown } = {},
) {
  const now = Date.now();
  const entry: ActionEntry = {
    id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    ts: now,
    serverId: server.id,
    serverName: server.name,
    title,
    ...(opts.detail ? { detail: opts.detail.slice(0, 500) } : {}),
    ok: opts.ok ?? !opts.error,
    ...(opts.error
      ? {
          error: (opts.error instanceof Error ? opts.error.message : String(opts.error)).slice(
            0,
            300,
          ),
        }
      : {}),
  };
  load()
    .then((list) => {
      entries = [entry, ...list.filter((e) => now - e.ts < KEEP_MS)].slice(0, MAX);
      persist();
      listeners.forEach((l) => l());
    })
    .catch(() => {});
}

/**
 * Runs an action and records it with its outcome. The error is re-thrown
 * so callers keep their own handling.
 */
export async function logged<T>(
  server: { id: string; name: string },
  title: string,
  fn: () => Promise<T>,
  detail?: string,
): Promise<T> {
  try {
    const r = await fn();
    logAction(server, title, { detail });
    return r;
  } catch (e) {
    logAction(server, title, { detail, error: e });
    throw e;
  }
}

export async function clearActionLog(serverId?: string) {
  const list = await load();
  entries = serverId ? list.filter((e) => e.serverId !== serverId) : [];
  persist();
  listeners.forEach((l) => l());
}

export function useActionLog(serverId?: string) {
  const [list, setList] = useState<ActionEntry[] | null>(entries);
  useEffect(() => {
    let alive = true;
    const update = () => {
      if (alive) setList(entries ? [...entries] : []);
    };
    load().then(update);
    listeners.add(update);
    return () => {
      alive = false;
      listeners.delete(update);
    };
  }, []);
  return list && serverId ? list.filter((e) => e.serverId === serverId) : list;
}

// ---------- agent commands in words ----------

const AGENT_LABELS: [RegExp, (a: string[]) => string][] = [
  [
    /^docker (start|stop|restart|rm|pause|unpause) /,
    (a) => `Docker: ${DOCKER_VERB[a[1]] ?? a[1]} ${a[2]}`,
  ],
  [/^docker prune/, () => tr('Docker: очистка', 'Docker: cleanup')],
  [
    /^service (start|stop|restart|enable|disable|reload) /,
    (a) => tr(`Сервис ${a[2]}: `, `Service ${a[2]}: `) + (SERVICE_VERB[a[1]] ?? a[1]),
  ],
  [/^firewall /, (a) => `${tr('Файрвол', 'Firewall')}: ${a.slice(1, 4).join(' ')}`],
  [/^swap /, (a) => `Swap: ${a.slice(1, 3).join(' ')}`],
  [/^alerts set/, () => tr('Алерты: правила изменены', 'Alerts: rules changed')],
  [/^alerts events clear/, () => tr('Алерты: история очищена', 'Alerts: history cleared')],
  [
    /^push (add|remove)/,
    (a) => (a[1] === 'add' ? tr('Push включён', 'Push on') : tr('Push выключен', 'Push off')),
  ],
  [
    /^push mute/,
    (a) => (a[2] === '0' ? tr('Тишина выключена', 'Mute off') : tr('Включена тишина', 'Mute on')),
  ],
  [/^push quiet/, () => tr('Тихие часы', 'Quiet hours')],
  [
    /^push channel (set|remove)/,
    (a) =>
      a[2] === 'remove'
        ? tr('Канал уведомлений удалён', 'Alert channel removed')
        : tr('Канал уведомлений сохранён', 'Alert channel saved'),
  ],
  // Never show the key or the secret: fixed titles only.
  [
    /^push fcm/,
    (a) =>
      a[2] === 'off'
        ? tr('Firebase выключен', 'Firebase off')
        : tr('Ключ Firebase установлен', 'Firebase key set'),
  ],
  [
    /^push relay/,
    (a) =>
      a[2] === 'off'
        ? tr('Push-relay выключен', 'Push relay off')
        : tr('Push-relay настроен', 'Push relay set'),
  ],
  [
    /^traffic (set|reset)/,
    (a) =>
      a[1] === 'set'
        ? tr('Лимит трафика изменён', 'Traffic quota changed')
        : tr('Счётчик трафика сброшен', 'Traffic counter reset'),
  ],
  [/^sites set/, () => tr('Список сайтов изменён', 'Site list changed')],
];
const DOCKER_VERB: Record<string, string> = {
  start: tr('запуск', 'start'),
  stop: tr('остановка', 'stop'),
  restart: tr('перезапуск', 'restart'),
  rm: tr('удаление', 'remove'),
  pause: tr('пауза', 'pause'),
  unpause: tr('продолжить', 'resume'),
};
const SERVICE_VERB: Record<string, string> = {
  start: tr('запуск', 'start'),
  stop: tr('остановка', 'stop'),
  restart: tr('перезапуск', 'restart'),
  enable: tr('автозапуск вкл.', 'autostart on'),
  disable: tr('автозапуск выкл.', 'autostart off'),
  reload: tr('перечитать конфиг', 'reload config'),
};

/** Read-only agent calls aren't journalled. */
const READ_ONLY =
  /^(version|info|metrics|docker (ps|stats|logs|inspect)|service (list|status|logs)|firewall status|swap status|alerts (get|defaults|events$|events --|check)|push (status|test|lang|channel (list|test|chats))|traffic status|sites (list|check))/;

/** Human title for a changing agent call, or null for reads. */
export function describeAgentArgs(args: string[]): string | null {
  const line = args.join(' ');
  if (READ_ONLY.test(line)) return null;
  for (const [re, f] of AGENT_LABELS) if (re.test(line)) return f(args);
  return `smagent ${args
    .slice(0, 3)
    .map((a) => (a.length > 40 ? `${a.slice(0, 12)}…` : a))
    .join(' ')}`;
}
