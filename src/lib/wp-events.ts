/** A WordPress site was added or removed on a server: lists showing its sites reload. */
const listeners = new Set<(serverId: string) => void>();

export function onWpSitesChanged(fn: (serverId: string) => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function wpSitesChanged(serverId: string) {
  for (const fn of listeners) fn(serverId);
}
