import { router } from 'expo-router';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { untilText, useNow } from '@/lib/maintenance';
import { useServer, type Server } from '@/lib/servers';

/** The screen that silences these servers or brings their alerts back; none = all. */
export function openMute(ids?: string[]) {
  router.push({ pathname: '/mute', params: ids ? { ids: ids.join(',') } : {} });
}

/** «Silenced until 14:30» / «notifications off» / null. */
export function muteLabel(server: Server, now: number) {
  if ((server.mutedUntil ?? 0) > now)
    return tr(
      `тишина ${untilText(server.mutedUntil!, now)}`,
      `muted ${untilText(server.mutedUntil!, now)}`,
    );
  return server.alertsMuted ? tr('выключены на этом телефоне', 'off on this phone') : null;
}

/** The same, refreshed as time passes. */
export function useMuteLabel(server: Server | undefined) {
  const now = useNow();
  return server ? muteLabel(server, now) : null;
}

/** Dashboard row: is the server muted, and the way to change it. */
export function MaintenanceSection({ serverId }: { serverId: string }) {
  const theme = useTheme();
  const server = useServer(serverId);
  const label = useMuteLabel(server);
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
        title={tr('Тишина', 'Mute')}
        subtitle={
          label ??
          tr(
            'заглушить алерты на 30 минут, 2 часа или до утра',
            'mute alerts for 30 minutes, 2 hours or until morning',
          )
        }
        onPress={() => openMute([serverId])}
        chevron
      />
    </ListSection>
  );
}
