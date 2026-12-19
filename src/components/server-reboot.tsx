import { withActivity } from '@/lib/live-activity';
import { tr, locale } from '@/lib/i18n';
import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { ActionSheetIOS, ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { useRebooting } from '@/lib/reboot-state';
import {
  cancelShutdown,
  rebootAndWait,
  rebootPreflight,
  shutdownServer,
  type ShutdownDelay,
} from '@/lib/power';
import { useNow } from '@/lib/maintenance';
import { isWindows, platformOf } from '@/lib/platform';
import { getServer, type Server } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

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
      const sec = await withActivity(
        `reboot:${s.id}`,
        { title: tr('Перезагрузка', 'Reboot'), server: s.name, serverId: s.id },
        (progress) => rebootAndWait(s, (text) => progress(text)),
      );
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      Alert.alert(
        tr('Сервер снова в сети', 'Server is back online'),
        tr(`Перезагрузка заняла ${sec} с.`, `Reboot took ${sec} s.`),
      );
    } catch (e) {
      Alert.alert(tr('Перезагрузка', 'Reboot'), e instanceof Error ? e.message : String(e));
    } finally {
      onDone?.();
    }
  };

  /** Checks that SSH will come back, then reboots. */
  const checkAndGo = async () => {
    const s = getServer(serverId);
    if (!s) return;
    setChecking(true);
    let problems: string[];
    try {
      problems = await rebootPreflight(s);
    } catch (e) {
      setChecking(false);
      Alert.alert(
        tr('Не удалось проверить', "Couldn't check"),
        e instanceof Error ? e.message : String(e),
      );
      return;
    }
    setChecking(false);
    if (!problems.length) return go();
    Alert.alert(
      tr('Перезагрузка опасна', 'Reboot is risky'),
      `${problems.map((p) => `• ${p}`).join('\n')}\n\n${tr('Лучше сначала исправить это — иначе можно потерять доступ к серверу.', 'Better fix this first, or you may lose access to the server.')}`,
      [
        { text: tr('Не перезагружать', "Don't reboot"), style: 'cancel' },
        {
          text: tr('Всё равно перезагрузить', 'Reboot anyway'),
          style: 'destructive',
          onPress: go,
        },
      ],
    );
  };

  /** Asks first, unless the user has already agreed. */
  const reboot = async (agreed = false) => {
    const s = getServer(serverId);
    if (!s) return;
    // Strictly true: as an onPress handler this gets the event.
    if (agreed === true) return checkAndGo();
    Alert.alert(
      tr(`Перезагрузить ${s.name}?`, `Reboot ${s.name}?`),
      isWindows(platformOf(s))
        ? tr(
            'Windows-сервер будет недоступен обычно 1–5 минут (дольше, если ставятся обновления): службы остановятся и запустятся снова. Перед перезагрузкой приложение проверит, что служба SSH поднимется, а после — дождётся сервера.',
            'A Windows server is usually unavailable for 1–5 minutes (longer if updates install): services will stop and start again. Before rebooting, the app checks that the SSH service will come back, and afterwards waits for the server.',
          )
        : tr(
            'Сервер будет недоступен обычно 30–90 секунд: сайты и контейнеры остановятся и запустятся снова (если включён их автозапуск). Перед перезагрузкой приложение проверит, что SSH поднимется, а после — дождётся сервера.',
            'The server is usually unavailable for 30–90 seconds: sites and containers will stop and start again (if autostart is on). Before rebooting, the app checks that SSH will come back, and afterwards waits for the server.',
          ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Перезагрузить', 'Reboot'),
          style: 'destructive',
          onPress: () => void checkAndGo(),
        },
      ],
    );
  };

  return {
    rebooting:
      rebooting ??
      (checking ? tr('Проверяю, что SSH поднимется…', 'Checking that SSH will come back…') : null),
    reboot,
  };
}

function askShutdown(server: Server, setBusy: (b: boolean) => void) {
  const run = (delay: ShutdownDelay) =>
    Alert.alert(
      delay
        ? tr(
            `Выключить ${server.name} через ${delay} мин?`,
            `Shut down ${server.name} in ${delay} min?`,
          )
        : tr(`Выключить ${server.name} сейчас?`, `Shut down ${server.name} now?`),
      tr(
        'Включить сервер обратно из приложения нельзя — только в панели хостинга (или кнопкой на самом компьютере). Сайты, контейнеры и сервисы будут недоступны до включения.',
        "The server can't be turned back on from the app — only in the hosting panel (or with the power button on the machine). Sites, containers and services will be unavailable until then.",
      ) +
        (delay
          ? '\n\n' +
            tr(
              'До выключения его можно отменить здесь же.',
              'You can cancel it here before it shuts down.',
            )
          : ''),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Выключить', 'Shut down'),
          style: 'destructive',
          onPress: async () => {
            setBusy(true);
            try {
              await shutdownServer(server, delay);
              if (Platform.OS !== 'web')
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
            } catch (e) {
              Alert.alert(
                tr('Не выключен', 'Not shut down'),
                e instanceof Error ? e.message : String(e),
              );
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  const options: { label: string; delay: ShutdownDelay }[] = [
    { label: tr('Выключить сейчас', 'Shut down now'), delay: 0 },
    { label: tr('Через 5 минут', 'In 5 minutes'), delay: 5 },
    { label: tr('Через 15 минут', 'In 15 minutes'), delay: 15 },
  ];
  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: tr('Выключить сервер', 'Shut down server'),
        message: tr(
          'Обратно его можно включить только в панели хостинга.',
          'It can only be turned back on in the hosting panel.',
        ),
        options: [...options.map((o) => o.label), tr('Отмена', 'Cancel')],
        cancelButtonIndex: options.length,
        destructiveButtonIndex: 0,
      },
      (i) => options[i] && run(options[i].delay),
    );
  } else {
    Alert.alert(
      tr('Выключить сервер', 'Shut down server'),
      tr(
        'Обратно его можно включить только в панели хостинга.',
        'It can only be turned back on in the hosting panel.',
      ),
      [
        ...options.map((o) => ({ text: o.label, onPress: () => run(o.delay) })),
        { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
      ],
    );
  }
}

/** Server dashboard: reboot and power off. */
export function RebootSection({ server }: { server: Server }) {
  const theme = useTheme();
  const { rebooting, reboot } = useServerReboot(server.id);
  const [busy, setBusy] = useBusyState(false, `RebootSection.busy:${server.id}`);
  const now = useNow(15_000);
  if (server.host === 'demo') return null;
  const scheduled = server.poweredOffAt && server.poweredOffAt > now ? server.poweredOffAt : null;
  const off = server.poweredOffAt && !scheduled;
  return (
    <ListSection
      header={tr('Питание', 'Power')}
      footer={
        scheduled
          ? tr(
              'Сервер выключится в указанное время. Включить его обратно можно только в панели хостинга.',
              'The server will shut down at the set time. It can only be turned back on in the hosting panel.',
            )
          : undefined
      }>
      <ListRow
        icon={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
        iconColor="#FF9500"
        title={tr('Перезагрузить сервер', 'Reboot server')}
        titleColor={rebooting ? undefined : theme.danger}
        subtitle={
          rebooting ?? tr('с проверкой, что SSH поднимется', 'with a check that SSH comes back')
        }
        onPress={rebooting ? undefined : () => void reboot()}
        right={rebooting ? <ActivityIndicator /> : undefined}
      />
      {scheduled ? (
        <ListRow
          icon={{ ios: 'power', android: 'power_settings_new', web: 'power_settings_new' }}
          iconColor="#8E8E93"
          title={tr('Отменить выключение', 'Cancel shutdown')}
          titleColor={theme.accent}
          subtitle={
            tr('выключится в ', 'shuts down at ') +
            new Date(scheduled).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
          }
          onPress={
            busy
              ? undefined
              : async () => {
                  setBusy(true);
                  try {
                    await cancelShutdown(server);
                  } catch (e) {
                    Alert.alert(
                      tr('Не получилось', "Didn't work"),
                      e instanceof Error ? e.message : String(e),
                    );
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
          title={
            off
              ? tr('Выключен с телефона', 'Shut down from phone')
              : tr('Выключить сервер', 'Shut down server')
          }
          titleColor={off || rebooting ? undefined : theme.danger}
          subtitle={
            off
              ? tr('включите его в панели хостинга', 'turn it on in the hosting panel')
              : tr(
                  'включить обратно — только в панели хостинга',
                  'can only be turned back on in the hosting panel',
                )
          }
          onPress={busy || rebooting || off ? undefined : () => askShutdown(server, setBusy)}
          right={busy ? <ActivityIndicator /> : undefined}
        />
      )}
    </ListSection>
  );
}
