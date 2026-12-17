/**
 * Powering a server off. It can only be turned back on from the hosting
 * panel, so the app remembers it did this and shows that instead of
 * "no connection"; a later successful poll clears the mark.
 */
import { logged } from './action-log';
import { runShell } from './agent';
import { setMaintenance } from './maintenance';
import { refreshServer } from './monitor';
import { getServer, updateServer, type Server } from './servers';
import { closeServer } from './ssh/connection-manager';

/** Minutes until power-off; 0 = right now. */
export type ShutdownDelay = 0 | 5 | 15;

async function shutdownRaw(server: Server, delay: ShutdownDelay) {
  const at = Date.now() + delay * 60_000;
  // Agent alerts would fire while services stop; the agent dies with the server anyway.
  await setMaintenance(server, at + 30 * 60_000).catch(() => {});
  const cmd = delay
    ? `shutdown -h +${delay} 'ServerMonitor: сервер выключается' >/dev/null 2>&1 && echo __OFF__`
    : "SS=; command -v setsid >/dev/null 2>&1 && SS=setsid; $SS nohup sh -c 'sleep 2; systemctl poweroff || poweroff' > /dev/null 2>&1 < /dev/null & echo __OFF__";
  const r = await runShell(server, cmd, { root: true });
  if (!r.stdout.includes('__OFF__'))
    throw new Error(
      r.stderr.trim().split('\n').slice(-2).join('\n') || 'Не удалось выключить сервер',
    );
  updateServer(server.id, { poweredOffAt: at });
  if (!delay) closeServer(server.id);
}

export function shutdownServer(server: Server, delay: ShutdownDelay) {
  return logged(server, delay ? `Выключение через ${delay} мин` : 'Сервер выключен', () =>
    shutdownRaw(server, delay),
  );
}

async function cancelRaw(server: Server) {
  const r = await runShell(server, 'shutdown -c >/dev/null 2>&1; echo __OK__', { root: true });
  if (!r.stdout.includes('__OK__')) throw new Error('Не удалось отменить');
  updateServer(server.id, { poweredOffAt: undefined });
  await setMaintenance(getServer(server.id) ?? server, null).catch(() => {});
  refreshServer(server.id).catch(() => {});
}

export function cancelShutdown(server: Server) {
  return logged(server, 'Выключение отменено', () => cancelRaw(server));
}

/** Called after a successful poll: the server is up, so it isn't "powered off" any more. */
export function clearPoweredOff(serverId: string, now = Date.now()) {
  const s = getServer(serverId);
  // A scheduled power-off that hasn't happened yet stays.
  if (s?.poweredOffAt && s.poweredOffAt < now - 30_000)
    updateServer(serverId, { poweredOffAt: undefined });
}
