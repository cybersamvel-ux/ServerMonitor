/**
 * Feeds the Home Screen widget: the last known health of every server,
 * problems first. Updated from the live monitors while the app is open and
 * from the background alert check; kept on disk so a restart doesn't blank it.
 */
import { Platform } from 'react-native';

import { pl, tr } from './i18n';
import { SEVERITY_ORDER } from './levels';
import { percent } from './metrics';
import { onFleetChange, serverHealth, type MonitorState } from './monitor';
import { allServers, onServerChange, ordered, serversReady } from './servers';
import { publishServerCatalog } from './siri';
import { loadItem, saveItem } from './storage';
import type { ServersWidgetProps, WidgetSeverity } from '../widgets/servers-widget';

const KEY = 'widget.state.v1';
type Entry = { sev: WidgetSeverity; text: string; at: number };

let entries: Record<string, Entry> = {};
let loaded = false;
let timer: ReturnType<typeof setTimeout> | null = null;

type WidgetHandle = { updateSnapshot(p: ServersWidgetProps): void };
let widget: WidgetHandle | null | undefined;
function getWidget(): WidgetHandle | null {
  if (widget !== undefined) return widget;
  widget = null;
  if (Platform.OS !== 'ios') return null;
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
  onServerChange((id, kind) => {
    if (kind === 'removed') delete entries[id];
    schedule();
  });
  void flushWidget();
}
