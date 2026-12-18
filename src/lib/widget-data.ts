import { requireOptionalNativeModule } from 'expo';
/**
 * Feeds the Home Screen widget: the last known health of every server,
 * problems first. Updated from the live monitors while the app is open and
 * from the background alert check; kept on disk so a restart doesn't blank it.
 */
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { WatchConnect } from '../../modules/watch-connect';
import { locale, pl, tr } from './i18n';
import { SEVERITY_LABEL, SEVERITY_ORDER } from './levels';
import { percent } from './metrics';
import { onFleetChange, serverHealth, type MonitorState } from './monitor';
import { allServers, onServerChange, ordered, serversReady } from './servers';
import { publishServerCatalog } from './siri';
import { loadItem, saveItem } from './storage';
import type { ServersWidgetProps, WidgetSeverity } from '../widgets/servers-widget';

const KEY = 'widget.state.v1';
type Entry = { sev: WidgetSeverity; text: string; at: number };
/** Recent alerts per server for the watch: [ts ms, text]. */
type Alerts = Record<string, [number, string][]>;
const ALERTS_KEY = 'widget.alerts.v1';
let alerts: Alerts = {};

let entries: Record<string, Entry> = {};
let loaded = false;
let timer: ReturnType<typeof setTimeout> | null = null;

type WidgetHandle = { updateSnapshot(p: ServersWidgetProps): void };
let widget: WidgetHandle | null | undefined;
function getWidget(): WidgetHandle | null {
  if (widget !== undefined) return widget;
  widget = null;
  // Builds without expo-widgets have no native module: don't even load the code
  // (a module that throws while loading shows a red error in development).
  if (Platform.OS !== 'ios' || !requireOptionalNativeModule('ExpoWidgets')) return null;
  try {
    // Lazy: builds made before expo-widgets was added have no native module.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    widget = (require('../widgets/servers-widget') as typeof import('../widgets/servers-widget'))
      .default as WidgetHandle;
  } catch {
    widget = null;
  }
  return widget;
}

async function load() {
  if (loaded) return;
  loaded = true;
  try {
    entries = { ...JSON.parse((await loadItem(KEY)) ?? '{}'), ...entries };
    const saved = JSON.parse((await loadItem(ALERTS_KEY)) ?? '{}') as Alerts;
    for (const [id, list] of Object.entries(alerts)) saved[id] = [...(saved[id] ?? []), ...list];
    alerts = saved;
  } catch {
    // keep what we have
  }
}

function issueText(s: MonitorState): string {
  if (s.status === 'offline') return tr('нет связи', 'offline');
  const m = s.metrics;
  if (!m) return '';
  const parts: [string, number][] = [
    ['CPU', m.cpu.usage],
    ['RAM', percent(m.memory.used, m.memory.total)],
    [tr('Диск', 'Disk'), m.disk ? percent(m.disk.used, m.disk.total) : 0],
  ];
  const [k, v] = parts.sort((a, b) => b[1] - a[1])[0];
  return `${k} ${Math.round(v)}%`;
}

const rank = (s: WidgetSeverity) => SEVERITY_ORDER.indexOf(s);

function props(): ServersWidgetProps {
  const servers = ordered(allServers()).filter((s) => s.host !== 'demo');
  const rows = servers.map((s) => {
    const e = entries[s.id];
    return { id: s.id, name: s.name, sev: e?.sev ?? 'unknown', text: e?.text ?? '' };
  });
  // Stable sort: problems first, the user's own order inside each group.
  rows.sort((a, b) => rank(a.sev) - rank(b.sev));
  const problems = rows.filter(
    (r) => r.sev === 'offline' || r.sev === 'critical' || r.sev === 'warn',
  ).length;
  return {
    rows,
    problems,
    total: rows.length,
    title: tr('Серверы', 'Servers'),
    okLabel: tr('Всё в порядке', 'All good'),
    problemsLabel: `${problems} ${pl(problems, 'проблема', 'проблемы', 'проблем', 'problem', 'problems')}`,
    emptyLabel: tr('Добавьте сервер в приложении', 'Add a server in the app'),
    updatedAt: Math.max(0, ...Object.values(entries).map((e) => e.at)),
  };
}

/** Pushes the current state to the widget now (WidgetKit has its own refresh budget). */
export async function flushWidget() {
  if (timer) clearTimeout(timer);
  timer = null;
  await serversReady;
  await load();
  const p = props();
  const hosts = new Map(allServers().map((s) => [s.id, s.host]));
  void publishServerCatalog(p.rows.map((r) => ({ ...r, host: hosts.get(r.id) ?? '' })));
  sendToWatch(p, hosts);
  await saveItem(ALERTS_KEY, JSON.stringify(alerts));
  const w = getWidget();
  if (!w) return;
  try {
    w.updateSnapshot(p);
  } catch (e) {
    console.warn('widget update failed', e);
  }
  await saveItem(KEY, JSON.stringify(entries));
}

function schedule() {
  if (timer) return;
  timer = setTimeout(() => void flushWidget(), 10_000);
}

/** Remembers an alert for the watch's server screen (last 5 of the past day). */
export function noteAlert(serverId: string, text: string) {
  const day = Date.now() - 86_400_000;
  alerts[serverId] = [...(alerts[serverId] ?? []), [Date.now(), text] as [number, string]]
    .filter(([ts]) => ts > day)
    .slice(-5);
  schedule();
}

function sendToWatch(p: ServersWidgetProps, hosts: Map<string, string>) {
  if (!WatchConnect) return;
  const day = Date.now() - 86_400_000;
  const time = (ts: number) =>
    new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  const snapshot = {
    rows: p.rows.map((r) => ({
      ...r,
      host: hosts.get(r.id) ?? '',
      alerts: (alerts[r.id] ?? [])
        .filter(([ts]) => ts > day)
        .reverse()
        .map(([ts, t]) => `${time(ts)} ${t}`),
    })),
    problems: p.problems,
    updatedAt: p.updatedAt,
    labels: {
      title: p.title,
      allGood: p.okLabel,
      problems: p.problemsLabel,
      empty: p.emptyLabel,
      updated: tr('Обновлено', 'Updated'),
      refresh: tr('Обновить', 'Refresh'),
      alerts: tr('Алерты за сутки', 'Alerts, last 24 h'),
      noAlerts: tr('Не было', 'None'),
      phoneAway: tr('iPhone не на связи', 'iPhone not reachable'),
      state: SEVERITY_LABEL,
    },
  };
  try {
    WatchConnect.updateSnapshot(JSON.stringify(snapshot));
  } catch (e) {
    console.warn('watch update failed', e);
  }
}

/** Records one server's health; the widget is refreshed shortly after. */
export function setWidgetHealth(serverId: string, sev: WidgetSeverity, text: string) {
  const prev = entries[serverId];
  entries[serverId] = { sev, text, at: Date.now() };
  // Reload the widget only when what it shows changes (numbers move all the time).
  if (!prev || prev.sev !== sev || (sev !== 'ok' && prev.text !== text)) schedule();
}

let started = false;
/** Call once at app start. */
export function initWidgetData() {
  if (started || Platform.OS !== 'ios') return;
  started = true;
  onFleetChange((fleet) => {
    for (const [id, st] of fleet) {
      if (st.updatedAt == null) continue;
      const sev = serverHealth(st);
      if (sev === 'unknown') continue;
      setWidgetHealth(id, sev, issueText(st));
    }
  });
  // Alerts that arrive while the app is open (agent pushes, local checks).
  Notifications.addNotificationReceivedListener((n) => {
    const c = n.request.content;
    const data = (c.data ?? {}) as {
      serverId?: string;
      serverHostname?: string;
      ruleId?: string;
      state?: string;
    };
    // Good news, digests and reminders aren't problems.
    if (data.state === 'resolved' || /^(digest|agent-update|payment)$/.test(data.ruleId ?? ''))
      return;

    const server =
      allServers().find((x) => x.id === data.serverId) ??
      allServers().find((x) => x.agentHostname && x.agentHostname === data.serverHostname);
    if (server && c.body) noteAlert(server.id, c.body);
  });
  // The watch asks for fresh data: poll every server once, then send.
  WatchConnect?.addListener('onRefreshRequest', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { checkAlertsNow } = require('./background') as typeof import('./background');
    void checkAlertsNow().finally(() => void flushWidget());
  });
  onServerChange((id, kind) => {
    if (kind === 'removed') delete entries[id];
    schedule();
  });
  void flushWidget();
}
