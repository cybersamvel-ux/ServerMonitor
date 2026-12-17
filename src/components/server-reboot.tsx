import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { ActionSheetIOS, ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { useRebooting } from '@/lib/reboot-state';
import { cancelShutdown, shutdownServer, type ShutdownDelay } from '@/lib/power';
import { useNow } from '@/lib/maintenance';
import { getServer, type Server } from '@/lib/servers';
import { rebootAndWait, rebootPreflight } from '@/lib/updates';

/**
 * Reboot with checks first: sshd config valid, SSH enabled at boot, the
 * firewall lets SSH in, no package manager running. Then waits until the
 * server is back.
 */
export function useServerReboot(serverId: string, onDone?: () => void) {
  // Shared: progress survives leaving the screen and shows on cards too.
  const rebooting = useRebooting(serverId);
  const [checking, setChecking] = useState(false);

  const go = async () => {
    const s = getServer(serverId);
    if (!s) return;
    try {
      const sec = await rebootAndWait(s);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      Alert.alert('Сервер снова в сети', `Перезагрузка заняла ${sec} с.`);
    } catch (e) {
      Alert.alert('Перезагрузка', e instanceof Error ? e.message : String(e));
    } finally {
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
            setChecking(true);
            let problems: string[];
            try {
              problems = await rebootPreflight(s);
            } catch (e) {
              setChecking(false);
              Alert.alert('Не удалось проверить', e instanceof Error ? e.message : String(e));
              return;
            }
            setChecking(false);
            if (!problems.length) return go();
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

  return { rebooting: rebooting ?? (checking ? 'Проверяю, что SSH поднимется…' : null), reboot };
}

function askShutdown(server: Server, setBusy: (b: boolean) => void) {
  const run = (delay: ShutdownDelay) =>
    Alert.alert(
      delay ? `Выключить ${server.name} через ${delay} мин?` : `Выключить ${server.name} сейчас?`,
      'Включить сервер обратно из приложения нельзя — только в панели хостинга (или кнопкой на самом компьютере). Сайты, контейнеры и сервисы будут недоступны до включения.' +
        (delay ? '\n\nДо выключения его можно отменить здесь же.' : ''),
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Выключить',
          style: 'destructive',
          onPress: async () => {
            setBusy(true);
            try {
              await shutdownServer(server, delay);
              if (Platform.OS !== 'web')
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
            } catch (e) {
              Alert.alert('Не выключен', e instanceof Error ? e.message : String(e));
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  const options: { label: string; delay: ShutdownDelay }[] = [
    { label: 'Выключить сейчас', delay: 0 },
    { label: 'Через 5 минут', delay: 5 },
    { label: 'Через 15 минут', delay: 15 },
  ];
  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: 'Выключить сервер',
        message: 'Обратно его можно включить только в панели хостинга.',
        options: [...options.map((o) => o.label), 'Отмена'],
        cancelButtonIndex: options.length,
        destructiveButtonIndex: 0,
      },
      (i) => options[i] && run(options[i].delay),
    );
  } else {
    Alert.alert('Выключить сервер', 'Обратно его можно включить только в панели хостинга.', [
      ...options.map((o) => ({ text: o.label, onPress: () => run(o.delay) })),
      { text: 'Отмена', style: 'cancel' as const },
    ]);
  }
}

/** Server dashboard: reboot and power off. */
export function RebootSection({ server }: { server: Server }) {
  const theme = useTheme();
  const { rebooting, reboot } = useServerReboot(server.id);
  const [busy, setBusy] = useState(false);
  const now = useNow(15_000);
  if (server.host === 'demo') return null;
  const scheduled = server.poweredOffAt && server.poweredOffAt > now ? server.poweredOffAt : null;
  const off = server.poweredOffAt && !scheduled;
  return (
    <ListSection
      header="Питание"
      footer={
        scheduled
          ? 'Сервер выключится в указанное время. Включить его обратно можно только в панели хостинга.'
          : undefined
      }>
      <ListRow
        icon={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
        iconColor="#FF9500"
        title="Перезагрузить сервер"
        titleColor={rebooting ? undefined : theme.danger}
        subtitle={rebooting ?? 'с проверкой, что SSH поднимется'}
        onPress={rebooting ? undefined : reboot}
        right={rebooting ? <ActivityIndicator /> : undefined}
      />
      {scheduled ? (
        <ListRow
          icon={{ ios: 'power', android: 'power_settings_new', web: 'power_settings_new' }}
          iconColor="#8E8E93"
          title="Отменить выключение"
          titleColor={theme.accent}
          subtitle={`выключится в ${new Date(scheduled).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`}
          onPress={
            busy
              ? undefined
              : async () => {
                  setBusy(true);
                  try {
                    await cancelShutdown(server);
                  } catch (e) {
                    Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
                  } finally {
                    setBusy(false);
                  }
                }
          }
          right={busy ? <ActivityIndicator /> : undefined}
        />
      ) : (
        <ListRow
          icon={{ ios: 'power', android: 'power_settings_new', web: 'power_settings_new' }}
          iconColor="#8E8E93"
          title={off ? 'Выключен с телефона' : 'Выключить сервер'}
          titleColor={off || rebooting ? undefined : theme.danger}
          subtitle={
            off ? 'включите его в панели хостинга' : 'включить обратно — только в панели хостинга'
          }
          onPress={busy || rebooting || off ? undefined : () => askShutdown(server, setBusy)}
          right={busy ? <ActivityIndicator /> : undefined}
        />
      )}
    </ListSection>
  );
}
