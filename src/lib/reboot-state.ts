/**
 * Which servers are rebooting right now, shared by every screen: cards and
 * the dashboard say «Перезагружается…» instead of «Нет связи», and the
 * reboot row keeps its progress when you leave the screen and come back.
 */
import { useSyncExternalStore } from 'react';

let state: ReadonlyMap<string, string> = new Map();
const listeners = new Set<() => void>();

export function setRebooting(serverId: string, text: string | null) {
  const next = new Map(state);
  if (text == null) next.delete(serverId);
  else next.set(serverId, text);
  state = next;
  listeners.forEach((l) => l());
}

export function isRebooting(serverId: string) {
  return state.has(serverId);
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

const snapshot = () => state;

/** Progress text while the server reboots, else null. */
export function useRebooting(serverId: string | undefined) {
  const map = useSyncExternalStore(subscribe, snapshot, snapshot);
  return serverId ? (map.get(serverId) ?? null) : null;
}

// ---------- other work the app is doing on a server (agent update) ----------

let busy: ReadonlyMap<string, string> = new Map();
const busyListeners = new Set<() => void>();

export function setBusy(serverId: string, text: string | null) {
  const next = new Map(busy);
  if (text == null) next.delete(serverId);
  else next.set(serverId, text);
  busy = next;
  busyListeners.forEach((l) => l());
}

function subscribeBusy(l: () => void) {
  busyListeners.add(l);
  return () => {
    busyListeners.delete(l);
  };
}

const busySnapshot = () => busy;

/** What the app is doing on the server right now («Обновляю агент…»), else null. */
export function useBusy(serverId: string | undefined) {
  const map = useSyncExternalStore(subscribeBusy, busySnapshot, busySnapshot);
  return serverId ? (map.get(serverId) ?? null) : null;
}
