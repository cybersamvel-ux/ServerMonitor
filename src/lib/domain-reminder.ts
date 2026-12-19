/** Notifications on the phone before a domain's registration ends. */
import * as Notifications from 'expo-notifications';

import { reminderTimes, type Registration } from './domains';
import { locale, tr } from './i18n';
import { toUnicode } from './idn';
import { ALERTS_CHANNEL } from './notifications';
import { onServerChange, type Server } from './servers';
import { loadItem, saveItem } from './storage';

const KEY = 'domain_remind';

export const remindersOn = async () => (await loadItem(KEY)) !== 'off';

async function cancelOf(serverId: string, keep: Set<string> = new Set()) {
  const list = await Notifications.getAllScheduledNotificationsAsync();
  for (const n of list) {
    const d = n.content.data as { serverId?: string; ruleId?: string; zone?: string } | null;
    if (d?.ruleId === 'domain' && d.serverId === serverId && !keep.has(d.zone ?? ''))
      await Notifications.cancelScheduledNotificationAsync(n.identifier);
  }
}

/** One at a time: two runs side by side would cancel each other's. */
let chain: Promise<unknown> = Promise.resolve();

/** `regs`: what is known now. A zone without an answer keeps the reminders it has. */
export function syncDomainReminders(server: Server, regs: Record<string, Registration | null>) {
  const work = async () => {
    if (!(await remindersOn())) return cancelOf(server.id);
    if (!(await Notifications.getPermissionsAsync()).granted) return;
    await cancelOf(server.id, new Set(Object.keys(regs).filter((z) => !regs[z]?.expires)));
    for (const [zone, r] of Object.entries(regs)) {
      if (!r?.expires) continue;
      const date = new Date(r.expires).toLocaleDateString(locale, {
        day: 'numeric',
        month: 'long',
      });
      const name = toUnicode(zone);
      for (const { days, at } of reminderTimes(r.expires, Date.now()))
        await Notifications.scheduleNotificationAsync({
          identifier: `domain-${zone}-${days}`,
          content: {
            title: tr(`🌐 Домен ${name}`, `🌐 Domain ${name}`),
            body: tr(
              `Оплачен до ${date}. Проверьте, что он продлён или включено автопродление.`,
              `Paid until ${date}. Check that it is renewed or auto-renewal is on.`,
            ),
            data: { serverId: server.id, ruleId: 'domain', zone },
          },
          trigger: {
            type: Notifications.SchedulableTriggerInputTypes.DATE,
            date: at,
            channelId: ALERTS_CHANNEL,
          },
        });
    }
  };
  chain = chain.then(work).catch(() => {});
  return chain;
}

export const setReminders = (on: boolean) => saveItem(KEY, on ? 'on' : 'off');

onServerChange((id, kind) => {
  if (kind === 'removed') void cancelOf(id).catch(() => {});
});
