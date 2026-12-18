import { useSyncExternalStore } from 'react';

import { loadItem, saveItem } from './storage';

/** Servers opened most recently, newest first (global search, quick actions). */
const KEY = 'recent-servers';
let recent: string[] = [];
const listeners = new Set<() => void>();

void loadItem(KEY)
  .then((raw) => {
    if (raw) {
      recent = JSON.parse(raw) as string[];
      listeners.forEach((l) => l());
    }
  })
  .catch(() => {});

export function noteRecentServer(id: string) {
  if (recent[0] === id) return;
  recent = [id, ...recent.filter((x) => x !== id)].slice(0, 10);
  listeners.forEach((l) => l());
  saveItem(KEY, JSON.stringify(recent)).catch(() => {});
}

export function recentServers() {
  return recent;
}

export function useRecentServers() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => recent,
    () => recent,
  );
}
