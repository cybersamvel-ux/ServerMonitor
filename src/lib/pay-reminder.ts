/**
 * Monthly local notification the day before a server's bill is due.
 */
import * as Notifications from 'expo-notifications';

import { ALERTS_CHANNEL, requestNotificationPermission } from './notifications';
import { getServer, onServerChange, type Server } from './servers';
import { tr } from './i18n';

const idFor = (serverId: string) => `pay-${serverId}`;

/** Day of the reminder: the day before; months are short, so never past 28. */
export function reminderDay(payDay: number) {
  return Math.min(28, payDay > 1 ? payDay - 1 : 1);
}

/** What the reminder says: matches how far ahead it fires (28th for a bill on the 30th). */
function dueText(payDay: number) {
  const ahead = payDay - reminderDay(payDay);
  return ahead === 0
    ? tr('Сегодня день оплаты сервера', 'Server payment is due today')
    : ahead === 1
      ? tr('Завтра день оплаты сервера', 'Server payment is due tomorrow')
      : tr(`${payDay}-го числа день оплаты сервера`, `Server payment is due on day ${payDay}`);
}

/** `ask`: may show the permission prompt (the user just turned it on). */
export async function syncPayReminder(server: Server, ask = true) {
  const id = idFor(server.id);
  await Notifications.cancelScheduledNotificationAsync(id).catch(() => {});
  const n = server.notes;
  if (!n?.payReminder || !n.payDay) return true;
  if (ask) {
    if (!(await requestNotificationPermission())) return false;
  } else if (!(await Notifications.getPermissionsAsync()).granted) return false;
  const what = [n.provider, n.plan, n.price].filter(Boolean).join(' · ');
  await Notifications.scheduleNotificationAsync({
    identifier: id,
    content: {
      title: tr(`💳 Оплата: ${server.name}`, `💳 Payment: ${server.name}`),
      body: `${dueText(n.payDay)}${what ? ` (${what})` : ''}.`,
      data: { serverId: server.id, ruleId: 'payment' },
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.MONTHLY,
      day: reminderDay(n.payDay),
      hour: 10,
      minute: 0,
      channelId: ALERTS_CHANNEL,
    },
  });
  return true;
}

// A removed server takes its reminder with it; an edited or synced one gets it rescheduled
// (new provider/plan text, or a reminder turned on on another device), without prompting.
const lastKey = new Map<string, string>();
onServerChange((id, kind) => {
  if (kind === 'removed') {
    lastKey.delete(id);
    cancelPayReminder(id);
    return;
  }
  const s = getServer(id);
  if (!s) return;
  const n = s.notes;
  const key = JSON.stringify([s.name, n?.payReminder, n?.payDay, n?.provider, n?.plan, n?.price]);
  if (lastKey.get(id) === key) return;
  const first = !lastKey.has(id);
  lastKey.set(id, key);
  if (first && !n?.payReminder) return;
  void syncPayReminder(s, false);
});

export function cancelPayReminder(serverId: string) {
  return Notifications.cancelScheduledNotificationAsync(idFor(serverId)).catch(() => {});
}
