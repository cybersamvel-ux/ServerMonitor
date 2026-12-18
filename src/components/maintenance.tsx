import * as Haptics from 'expo-haptics';
import { ActionSheetIOS, ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { setServerMuted } from '@/lib/agent-update';
import { nextMorning, setMaintenanceMany, untilText, useNow } from '@/lib/maintenance';
import { isMuted, useServer, type Server } from '@/lib/servers';
import { pl, tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

type Choice = { label: string; until: number | 'forever' | null };

/**
 * «Тишина» for one or several servers: 30 min / 2 h / until morning (the
 * agent ends it by itself), «пока не включу», or alerts back on.
 */
export function showMaintenanceSheet(servers: Server[], setBusy: (text: string | null) => void) {
  if (!servers.length) return;
  const now = Date.now();
  const anyMuted = servers.some((s) => isMuted(s, now));
  const choices: Choice[] = [
    { label: tr('На 30 минут', 'For 30 minutes'), until: now + 30 * 60_000 },
    { label: tr('На 2 часа', 'For 2 hours'), until: now + 2 * 3600_000 },
    {
      label: tr(
        `До утра (${untilText(nextMorning(now), now).replace('до ', '')})`,
        `Until morning (${untilText(nextMorning(now), now).replace('until ', '')})`,
      ),
      until: nextMorning(now),
    },
    { label: tr('Пока не включу', 'Until I turn it off'), until: 'forever' },
  ];
  if (anyMuted)
    choices.push({ label: tr('Включить уведомления', 'Turn notifications on'), until: null });
  const title =
    servers.length === 1
      ? `${tr('Тишина', 'Mute')}: ${servers[0].name}`
      : `${tr('Тишина', 'Mute')}: ${servers.length} ${pl(servers.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`;
  const message = tr(
    'Режим обслуживания: алерты не присылаются, но пишутся в историю. По истечении времени уведомления включатся сами.',
    "Maintenance mode: alerts aren't sent but are still recorded in history. Notifications turn back on when the time is up.",
  );

  const run = async (c: Choice) => {
    setBusy(
      c.until === null
        ? tr('Включаю уведомления…', 'Turning notifications on…')
        : tr('Выключаю уведомления…', 'Turning notifications off…'),
    );
    let errors: string[] = [];
    try {
      if (c.until === 'forever') {
        await Promise.all(servers.map((s) => setServerMuted(s, true)));
      } else {
        const res = await setMaintenanceMany(servers, c.until);
        errors = res.filter((r) => r.error).map((r) => `${r.server.name}: ${r.error}`);
      }
    } finally {
      setBusy(null);
    }
    if (errors.length)
      Alert.alert(tr('Не везде получилось', "Didn't work everywhere"), errors.join('\n\n'));
    else if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        message,
        options: [...choices.map((c) => c.label), tr('Отмена', 'Cancel')],
        cancelButtonIndex: choices.length,
      },
      (i) => choices[i] && run(choices[i]),
    );
  } else {
    Alert.alert(title, message, [
      ...choices.map((c) => ({ text: c.label, onPress: () => run(c) })),
      { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
    ]);
  }
}

/** «Silenced until 14:30» / «silenced» / null, refreshed as time passes. */
export function useMuteLabel(server: Server | undefined) {
  const now = useNow();
  if (!server) return null;
  if (server.alertsMuted) return tr('уведомления выключены', 'notifications off');
  if ((server.mutedUntil ?? 0) > now)
    return tr(
      `тишина ${untilText(server.mutedUntil!, now)}`,
      `muted ${untilText(server.mutedUntil!, now)}`,
    );
  return null;
}

/** Dashboard row: maintenance state and the menu. */
export function MaintenanceSection({ serverId }: { serverId: string }) {
  const theme = useTheme();
  const server = useServer(serverId);
  const label = useMuteLabel(server);
  const [busy, setBusy] = useBusyState<string | null>(null, `MaintenanceSection.busy:${serverId}`);
  if (!server || server.host === 'demo') return null;
  return (
    <ListSection header={tr('Уведомления', 'Notifications')}>
      <ListRow
        icon={
          label
            ? { ios: 'bell.slash.fill', android: 'notifications_off', web: 'notifications_off' }
            : { ios: 'moon.fill', android: 'bedtime', web: 'bedtime' }
        }
        iconColor={label ? theme.warning : '#5856D6'}
        title={tr('Режим обслуживания', 'Maintenance mode')}
        subtitle={
          busy ??
          label ??
          tr(
            'заглушить алерты на 30 мин, 2 часа или до утра',
            'mute alerts for 30 min, 2 hours or until morning',
          )
        }
        onPress={busy ? undefined : () => showMaintenanceSheet([server], setBusy)}
        right={busy ? <ActivityIndicator /> : undefined}
        chevron
      />
    </ListSection>
  );
}
