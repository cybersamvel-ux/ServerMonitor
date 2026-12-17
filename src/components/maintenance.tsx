import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { ActionSheetIOS, ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { plural } from '@/lib/format';
import { setServerMuted } from '@/lib/agent-update';
import { nextMorning, setMaintenanceMany, untilText, useNow } from '@/lib/maintenance';
import { isMuted, useServer, type Server } from '@/lib/servers';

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
    { label: 'На 30 минут', until: now + 30 * 60_000 },
    { label: 'На 2 часа', until: now + 2 * 3600_000 },
    {
      label: `До утра (${untilText(nextMorning(now), now).replace('до ', '')})`,
      until: nextMorning(now),
    },
    { label: 'Пока не включу', until: 'forever' },
  ];
  if (anyMuted) choices.push({ label: 'Включить уведомления', until: null });
  const title =
    servers.length === 1
      ? `Тишина: ${servers[0].name}`
      : `Тишина: ${servers.length} ${plural(servers.length, 'сервер', 'сервера', 'серверов')}`;
  const message =
    'Режим обслуживания: алерты не присылаются, но пишутся в историю. По истечении времени уведомления включатся сами.';

  const run = async (c: Choice) => {
    setBusy(c.until === null ? 'Включаю уведомления…' : 'Выключаю уведомления…');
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
    if (errors.length) Alert.alert('Не везде получилось', errors.join('\n\n'));
    else if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        message,
        options: [...choices.map((c) => c.label), 'Отмена'],
        cancelButtonIndex: choices.length,
      },
      (i) => choices[i] && run(choices[i]),
    );
  } else {
    Alert.alert(title, message, [
      ...choices.map((c) => ({ text: c.label, onPress: () => run(c) })),
      { text: 'Отмена', style: 'cancel' as const },
    ]);
  }
}

/** «Silenced until 14:30» / «silenced» / null, refreshed as time passes. */
export function useMuteLabel(server: Server | undefined) {
  const now = useNow();
  if (!server) return null;
  if (server.alertsMuted) return 'уведомления выключены';
  if ((server.mutedUntil ?? 0) > now) return `тишина ${untilText(server.mutedUntil!, now)}`;
  return null;
}

/** Dashboard row: maintenance state and the menu. */
export function MaintenanceSection({ serverId }: { serverId: string }) {
  const theme = useTheme();
  const server = useServer(serverId);
  const label = useMuteLabel(server);
  const [busy, setBusy] = useState<string | null>(null);
  if (!server || server.host === 'demo') return null;
  return (
    <ListSection header="Уведомления">
      <ListRow
        icon={
          label
            ? { ios: 'bell.slash.fill', android: 'notifications_off', web: 'notifications_off' }
            : { ios: 'moon.fill', android: 'bedtime', web: 'bedtime' }
        }
        iconColor={label ? theme.warning : '#5856D6'}
        title="Режим обслуживания"
        subtitle={busy ?? label ?? 'заглушить алерты на 30 мин, 2 часа или до утра'}
        onPress={busy ? undefined : () => showMaintenanceSheet([server], setBusy)}
        right={busy ? <ActivityIndicator /> : undefined}
        chevron
      />
    </ListSection>
  );
}
