/** Sites or projects changed on a server: screens that list them reload. */
type Topic = 'sites' | 'apps' | 'langs' | 'blocked' | 'trusted';
const listeners = new Set<(topic: Topic, serverId: string) => void>();

export function onServerChanged(topic: Topic, fn: (serverId: string) => void) {
  const l = (t: Topic, id: string) => {
    if (t === topic) fn(id);
  };
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function serverChanged(topic: Topic, serverId: string) {
  for (const fn of listeners) fn(topic, serverId);
}
