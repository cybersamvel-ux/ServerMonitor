import { ActivityIndicator, Pressable, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useServerReboot } from '@/components/server-reboot';
import { ThemedText } from '@/components/themed-text';
import { confirmAction } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { updateServer, useServer } from '@/lib/servers';

/**
 * After the firewall is turned on: offers a reboot right away and, when it is put off,
 * keeps a reminder until the server has been rebooted from the app or the user declines.
 */
export function useFirewallReboot(serverId: string, onDone?: () => void) {
  const { reboot } = useServerReboot(serverId, onDone);
  return async () => {
    updateServer(serverId, { rebootAdvised: true });
    const now = await confirmAction(
      tr('Файрвол включён. Перезагрузить сервер?', 'The firewall is on. Reboot the server?'),
      tr(
        'Правила уже действуют для новых подключений. Перезагрузка разорвёт старые и покажет, что файрвол и SSH поднимаются сами.\n\nСервер будет недоступен обычно 30–90 секунд, сайты и контейнеры перезапустятся.',
        'The rules already apply to new connections. A reboot drops the old ones and shows that the firewall and SSH come back on their own.\n\nThe server is usually unavailable for 30–90 seconds, sites and containers restart.',
      ),
      tr('Перезагрузить', 'Reboot'),
    );
    if (now) await reboot(true);
  };
}

/** The reminder itself; nothing when no reboot is due. */
export function FirewallRebootNotice({
  serverId,
  onDone,
}: {
  serverId: string;
  onDone?: () => void;
}) {
  const theme = useTheme();
  const server = useServer(serverId);
  const { rebooting, reboot } = useServerReboot(serverId, onDone);
  if (!server?.rebootAdvised) return null;
  return (
    <ListSection
      footer={tr(
        'Файрвол включили без перезагрузки: она покажет, что он и SSH поднимаются сами.',
        'The firewall was turned on without a reboot: one shows that it and SSH come back on their own.',
      )}>
      <ListRow
        icon={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
        iconColor="#FF9500"
        title={tr('Перезагрузить сервер', 'Reboot the server')}
        subtitle={rebooting ?? tr('после включения файрвола', 'after turning the firewall on')}
        onPress={rebooting ? undefined : () => void reboot()}
        right={
          rebooting ? (
            <ActivityIndicator />
          ) : (
            <Pressable
              hitSlop={10}
              accessibilityRole="button"
              onPress={() => updateServer(serverId, { rebootAdvised: undefined })}>
              <ThemedText style={[styles.link, { color: theme.textSecondary }]}>
                {tr('Не нужно', 'Dismiss')}
              </ThemedText>
            </Pressable>
          )
        }
      />
    </ListSection>
  );
}

const styles = StyleSheet.create({ link: { fontSize: 15, lineHeight: 20 } });
