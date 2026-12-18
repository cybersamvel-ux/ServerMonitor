import { useSyncExternalStore } from 'react';

import { tr } from './i18n';
import { allServers, updateServer, type Server } from './servers';
import { loadItem, saveItem } from './storage';

/** How the home screen lists servers. */
export type HomeView = 'groups' | 'tags' | 'list';

/** Group folders: each server is in at most one (Server.group holds its name). */
type GroupsState = {
  /** Group names in the user's order, including empty groups made in advance. */
  order: string[];
  colors: Record<string, string>;
  /** Section keys folded on the home screen. */
  collapsed: string[];
  view: HomeView;
};

export const GROUP_COLORS = [
  '#0A84FF',
  '#30D158',
  '#FF9F0A',
  '#FF453A',
  '#BF5AF2',
  '#64D2FF',
  '#FFD60A',
  '#FF375F',
  '#8E8E93',
];

const KEY = 'groups.v1';
let state: GroupsState = { order: [], colors: {}, collapsed: [], view: 'groups' };
const listeners = new Set<() => void>();

function set(next: Partial<GroupsState>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
  saveItem(KEY, JSON.stringify(state)).catch(() => {});
}

export const groupsReady = (async () => {
  try {
    const raw = await loadItem(KEY);
    if (raw) {
      state = { ...state, ...(JSON.parse(raw) as Partial<GroupsState>) };
      listeners.forEach((l) => l());
    }
  } catch {}
})();

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export const subscribeGroups = subscribe;

/** From another device (sync): group order and colours; folding stays per device. */
export function applySyncedGroups(g: {
  order: string[];
  colors: Record<string, string>;
  view?: HomeView;
}) {
  set({ order: g.order, colors: g.colors, ...(g.view ? { view: g.view } : {}) });
}

export function useGroupsState() {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}

export function getGroupsState() {
  return state;
}

/** Group names: the user's order first, then groups that only servers know (synced in). */
export function groupNames(servers: Server[], s: Pick<GroupsState, 'order'> = state) {
  const used = new Set(servers.map((x) => x.group).filter((g): g is string => !!g));
  const extra = [...used].filter((g) => !s.order.includes(g)).sort((a, b) => a.localeCompare(b));
  return [...s.order, ...extra];
}

export function groupColor(name: string, s: Pick<GroupsState, 'colors' | 'order'> = state) {
  if (s.colors[name]) return s.colors[name];
  // A stable colour for groups nobody picked one for.
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length];
}

export const UNGROUPED = '\u0000none';

export type HomeSection = {
  key: string;
  title: string;
  color?: string;
  servers: Server[];
  collapsed: boolean;
  /** Group folder name (not for tag sections or "Without group"). */
  group?: string;
};

/**
 * The home list split into sections. `servers` is already filtered and ordered.
 * Groups view: one section per group (in the user's order), then "Without group".
 * Tags view: one per tag, a server with two tags shows in both, then "Without tags".
 * Returns null when there is nothing to split by (the plain list is shown).
 */
export function homeSections(
  view: HomeView,
  servers: Server[],
  everyone: Server[],
  s: GroupsState = state,
): HomeSection[] | null {
  if (view === 'list') return null;
  const folded = new Set(s.collapsed);
  const out: HomeSection[] = [];
  if (view === 'groups') {
    const names = groupNames(everyone, s);
    if (!names.length) return null;
    for (const g of names) {
      const list = servers.filter((x) => x.group === g);
      if (list.length)
        out.push({
          key: `g:${g}`,
          title: g,
          color: groupColor(g, s),
          servers: list,
          collapsed: folded.has(`g:${g}`),
          group: g,
        });
    }
    const rest = servers.filter((x) => !x.group || !names.includes(x.group));
    if (rest.length)
      out.push({
        key: `g:${UNGROUPED}`,
        title: tr('Без группы', 'No group'),
        servers: rest,
        collapsed: folded.has(`g:${UNGROUPED}`),
      });
  } else {
    const tags = [...new Set(everyone.flatMap((x) => x.tags ?? []))].sort((a, b) =>
      a.localeCompare(b, 'ru'),
    );
    if (!tags.length) return null;
    for (const t of tags) {
      const list = servers.filter((x) => x.tags?.includes(t));
      if (list.length)
        out.push({ key: `t:${t}`, title: t, servers: list, collapsed: folded.has(`t:${t}`) });
    }
    const rest = servers.filter((x) => !x.tags?.length);
    if (rest.length)
      out.push({
        key: `t:${UNGROUPED}`,
        title: tr('Без меток', 'No tags'),
        servers: rest,
        collapsed: folded.has(`t:${UNGROUPED}`),
      });
  }
  // A single catch-all section adds nothing over the plain list.
  if (out.length === 1 && !out[0].group && out[0].key.endsWith(UNGROUPED)) return null;
  return out;
}

export function setHomeView(view: HomeView) {
  set({ view });
}

export function toggleCollapsed(key: string) {
  const has = state.collapsed.includes(key);
  set({ collapsed: has ? state.collapsed.filter((k) => k !== key) : [...state.collapsed, key] });
}

const clean = (name: string) => name.trim().replace(/\s+/g, ' ').slice(0, 40);

/** Adds an (empty) group; returns its name, or null when the name is empty. */
export function createGroup(raw: string, color?: string) {
  const name = clean(raw);
  if (!name) return null;
  const order = groupNames(allServers());
  set({
    order: order.includes(name) ? order : [...order, name],
    colors: color ? { ...state.colors, [name]: color } : state.colors,
  });
  return name;
}

export function renameGroup(from: string, raw: string) {
  const to = clean(raw);
  if (!to || to === from) return;
  for (const s of allServers()) if (s.group === from) updateServer(s.id, { group: to });
  // Servers already carry the new name; it takes the old one's place in the order.
  const order = groupNames(allServers());
  const nextOrder = order.map((g) => (g === from ? to : g)).filter((g, i, a) => a.indexOf(g) === i);
  const { [from]: color, ...colors } = state.colors;
  set({
    order: nextOrder,
    colors: color ? { ...colors, [to]: color } : colors,
    collapsed: state.collapsed.map((k) => (k === `g:${from}` ? `g:${to}` : k)),
  });
}

/** Removes the group; its servers stay, without a group. */
export function deleteGroup(name: string) {
  for (const s of allServers()) if (s.group === name) updateServer(s.id, { group: undefined });
  const { [name]: _, ...colors } = state.colors;
  set({
    order: groupNames(allServers()).filter((g) => g !== name),
    colors,
    collapsed: state.collapsed.filter((k) => k !== `g:${name}`),
  });
}

export function setGroupColor(name: string, color: string) {
  set({ colors: { ...state.colors, [name]: color } });
}

export function moveGroup(name: string, delta: number) {
  const order = groupNames(allServers());
  const i = order.indexOf(name);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= order.length) return;
  const next = [...order];
  [next[i], next[j]] = [next[j], next[i]];
  set({ order: next });
}

/** Puts servers into a group (null: out of any group). */
export function setServersGroup(ids: string[], name: string | null) {
  const g = name ? createGroup(name) : null;
  for (const id of ids) updateServer(id, { group: g ?? undefined });
}
