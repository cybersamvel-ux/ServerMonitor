import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { getServer, type Server } from '@/lib/servers';
import { rebootAndWait, rebootPreflight } from '@/lib/updates';

/**
 * Reboot with checks first: sshd config valid, SSH enabled at boot, the
 * firewall lets SSH in, no package manager running. Then waits until the
 * server is back.
 */
export function useServerReboot(serverId: string, onDone?: () => void) {
  const [rebooting, setRebooting] = useState<string | null>(null);

  const go = async () => {
    const s = getServer(serverId);
    if (!s) return;
    setRebooting('Отправляю команду…');
    try {
      const sec = await rebootAndWait(s, setRebooting);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      Alert.alert('Сервер снова в сети', `Перезагрузка заняла ${sec} с.`);
    } catch (e) {
      Alert.alert('Перезагрузка', e instanceof Error ? e.message : String(e));
    } finally {
      setRebooting(null);
      onDone?.();
    }
  };

  const reboot = () => {
    const s = getServer(serverId);
    if (!s) return;
    Alert.alert(
      `Перезагрузить ${s.name}?`,
      'Сервер будет недоступен обычно 30–90 секунд: сайты и контейнеры остановятся и запустятся снова (если включён их автозапуск). Перед перезагрузкой приложение проверит, что SSH поднимется, а после — дождётся сервера.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Перезагрузить',
          style: 'destructive',
          onPress: async () => {
            setRebooting('Проверяю, что SSH поднимется…');
            let problems: string[];
            try {
              problems = await rebootPreflight(s);
            } catch (e) {
              setRebooting(null);
              Alert.alert('Не удалось проверить', e instanceof Error ? e.message : String(e));
              return;
            }
            if (!problems.length) return go();
            setRebooting(null);
            Alert.alert(
              'Перезагрузка опасна',
              `${problems.map((p) => `• ${p}`).join('\n')}\n\nЛучше сначала исправить это — иначе можно потерять доступ к серверу.`,
              [
                { text: 'Не перезагружать', style: 'cancel' },
                { text: 'Всё равно перезагрузить', style: 'destructive', onPress: go },
              ],
            );
          },
        },
      ],
    );
  };

  return { rebooting, reboot };
}

/** Server dashboard: a row to reboot the server. */
export function RebootSection({ server }: { server: Server }) {
  const theme = useTheme();
  const { rebooting, reboot } = useServerReboot(server.id);
  if (server.host === 'demo') return null;
  return (
    <ListSection header="Питание">
      <ListRow
        icon={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
        iconColor="#FF9500"
        title="Перезагрузить сервер"
        titleColor={rebooting ? undefined : theme.danger}
        subtitle={rebooting ?? 'с проверкой, что SSH поднимется'}
        onPress={rebooting ? undefined : reboot}
        right={rebooting ? <ActivityIndicator /> : undefined}
      />
    </ListSection>
  );
}
