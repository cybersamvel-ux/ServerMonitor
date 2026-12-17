/**
 * Maintenance mode (no alerts until a time, kept by the agent so it ends by
 * itself even with the app closed) and quiet hours (only critical alerts
 * make a sound at night).
 */
import { useEffect, useState } from 'react';

import { AgentError, runAgent } from './agent';
import { setServerMuted } from './agent-update';
import { getPushToken } from './notifications';
import { allServers, updateServer, type Server } from './servers';
import { QUIET_DEFAULT, getSettings, type QuietHours } from './settings';
import { tr } from './i18n';

export { isMuted } from './servers';
export { QUIET_DEFAULT, type QuietHours };

/** Re-renders every 30 s: for «до 14:30» labels that must disappear on time. */
export function useNow(everyMs = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** Next 08:00 local time. */
export function nextMorning(now = Date.now()) {
  const d = new Date(now);
  d.setHours(8, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** «до 14:30», «до завтра 08:00». */
export function untilText(ms: number, now = Date.now()) {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const today = new Date(now).toDateString() === d.toDateString();
  return today ? tr(`до ${hm}`, `until ${hm}`) : tr(`до завтра ${hm}`, `until tomorrow ${hm}`);
}

const NEED_AGENT = tr(
  'Нужен агент 0.2.7 или новее — обновите его, и режим обслуживания заработает.',
  'Requires agent 0.2.7 or later — update it to use maintenance mode.',
);

function agentError(e: unknown) {
  if (e instanceof AgentError && (e.code === 'BAD_ARGS' || e.code === 'NOT_INSTALLED'))
    return new Error(
      e.code === 'NOT_INSTALLED' ? tr('Агент не установлен', 'Agent not installed') : NEED_AGENT,
    );
  return e instanceof Error ? e : new Error(String(e));
}

/**
 * Silences alerts until `until` (ms), or ends maintenance with null. The
 * agent keeps the time, so alerts come back by themselves.
 */
export async function setMaintenance(server: Server, until: number | null) {
  if (until == null) {
    updateServer(server.id, { mutedUntil: undefined });
    if (server.alertsMuted) {
      await setServerMuted(server, false);
      syncQuietHours(server);
    }
    await runAgent(server, ['push', 'mute', '0'], { root: true }).catch(() => {});
    return;
  }
  const sec = Math.max(60, Math.ceil((until - Date.now()) / 1000));
  try {
    await runAgent(server, ['push', 'mute', String(sec)], { root: true });
  } catch (e) {
    throw agentError(e);
  }
  updateServer(server.id, { mutedUntil: until });
}

/** Before a reboot: 10 minutes of silence, unless already muted for longer. */
export async function muteForReboot(server: Server) {
  const until = Date.now() + 10 * 60_000;
  if (server.alertsMuted || (server.mutedUntil ?? 0) >= until) return;
  await setMaintenance(server, until).catch(() => {});
}

export async function setMaintenanceMany(servers: Server[], until: number | null) {
  const results = await Promise.all(
    servers.map((s) =>
      setMaintenance(s, until).then(
        () => ({ server: s, error: null as string | null }),
        (e: Error) => ({ server: s, error: e.message }),
      ),
    ),
  );
  return results;
}

// ---------- quiet hours ----------

function timeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return tz;
  } catch {}
  return String(-new Date().getTimezoneOffset());
}

/** Sends this phone's quiet hours to one server's agent (silently skips old agents). */
export async function syncQuietHours(server: Server, q = getSettings().quietHours) {
  if (server.host === 'demo') return false;
  const token = await getPushToken().catch(() => null);
  if (!token) return false;
  const args = q.enabled
    ? ['push', 'quiet', token, `${q.start}-${q.end}`, timeZone()]
    : ['push', 'quiet', token, 'off'];
  return runAgent(server, args, { root: true }).then(
    () => true,
    () => false,
  );
}

/** All servers; returns how many took the setting. */
export async function syncQuietHoursAll(q = getSettings().quietHours) {
  const res = await Promise.all(
    allServers()
      .filter((s) => !s.alertsMuted)
      .map((s) => syncQuietHours(s, q)),
  );
  return { ok: res.filter(Boolean).length, total: res.length };
}
