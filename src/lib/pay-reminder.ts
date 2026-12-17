/**
 * Monthly local notification the day before a server's bill is due.
 */
import * as Notifications from 'expo-notifications';

import { requestNotificationPermission } from './notifications';
import { onServerChange, type Server } from './servers';
import { tr } from './i18n';

const idFor = (serverId: string) => `pay-${serverId}`;

/** Day of the reminder: the day before; months are short, so never past 28. */
export function reminderDay(payDay: number) {
  return Math.min(28, payDay > 1 ? payDay - 1 : 1);
}

export async function syncPayReminder(server: Server) {
  const id = idFor(server.id);
  await Notifications.cancelScheduledNotificationAsync(id).catch(() => {});
  const n = server.notes;
  if (!n?.payReminder || !n.payDay) return true;
  if (!(await requestNotificationPermission())) return false;
  const what = [n.provider, n.plan, n.price].filter(Boolean).join(' · ');
  await Notifications.scheduleNotificationAsync({
    identifier: id,
    content: {
      title: tr(`💳 Оплата: ${server.name}`, `💳 Payment: ${server.name}`),
      body: tr(
        `${n.payDay > 1 ? 'Завтра' : 'Сегодня'} день оплаты сервера${what ? ` (${what})` : ''}.`,
        `Server payment is due ${n.payDay > 1 ? 'tomorrow' : 'today'}${what ? ` (${what})` : ''}.`,
      ),
      data: { serverId: server.id },
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.MONTHLY,
      day: reminderDay(n.payDay),
      hour: 10,
      minute: 0,
    },
  });
  return true;
}

// A removed server takes its reminder with it.
onServerChange((id, kind) => {
  if (kind === 'removed') cancelPayReminder(id);
});

export function cancelPayReminder(serverId: string) {
  return Notifications.cancelScheduledNotificationAsync(idFor(serverId)).catch(() => {});
}
