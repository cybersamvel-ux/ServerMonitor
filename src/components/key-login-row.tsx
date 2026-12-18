import { tr } from '@/lib/i18n';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { installDeviceKey, switchToDeviceKey, useDeviceKey } from '@/lib/device-key';
import { keysFileLabel } from '@/lib/authorized-keys';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { loadSecret } from '@/lib/secrets';
import type { Server } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

const ICON_KEY = { ios: 'key.fill', android: 'key', web: 'key' } as const;

const ask = (title: string, message: string, ok: string) =>
  new Promise<boolean>((resolve) =>
    Alert.alert(title, message, [
      { text: tr('Отмена', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
      { text: ok, onPress: () => resolve(true) },
    ]),
  );

const done = () => {
  if (Platform.OS !== 'web')
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
};

/** Server dashboard: add this phone's key to the server, then switch to it. */
export function KeyLoginSection({ server }: { server: Server }) {
  const theme = useTheme();
  const { key } = useDeviceKey();
  const [usesPhoneKey, setUsesPhoneKey] = useState<boolean | null>(null);
  const [busy, setBusy] = useBusyState<string | null>(null, `KeyLogin.busy:${server.id}`);
  const platform = useServerPlatform(server.id);
  const win = isWindows(platform);
  const keysFile = win
    ? tr(
        'administrators_authorized_keys (для администраторов) или %USERPROFILE%\\.ssh\\authorized_keys',
        'administrators_authorized_keys (for administrators) or %USERPROFILE%\\.ssh\\authorized_keys',
      )
    : keysFileLabel(platform);

  useEffect(() => {
    let cancelled = false;
    loadSecret(server.id).then((s) => !cancelled && setUsesPhoneKey(!!s?.deviceKey));
    return () => {
      cancelled = true;
    };
  }, [server.id, server.authType]);

  if (server.host === 'demo' || usesPhoneKey == null) return null;

  const switchNow = async () => {
    setBusy(tr('Проверяю вход по ключу…', 'Checking key login…'));
    try {
      await switchToDeviceKey(server);
      setUsesPhoneKey(true);
      done();
      Alert.alert(
        tr('Готово', 'Done'),
        server.username === 'root' || win
          ? tr(
              'Приложение входит на сервер по ключу этого телефона.',
              "The app logs in to the server with this phone's key.",
            )
          : tr(
              'Приложение входит на сервер по ключу этого телефона. Пароль остался сохранённым — он нужен для sudo.',
              "The app logs in to the server with this phone's key. The password stays saved — it's needed for sudo.",
            ),
      );
    } catch (e) {
      Alert.alert(
        tr('Не переключено', 'Not switched'),
        `${e instanceof Error ? e.message : String(e)}\n\n${tr('Вход по паролю остался как был.', 'Password login is unchanged.')}`,
      );
    } finally {
      setBusy(null);
    }
  };

  const install = async () => {
    const ok = await ask(
      tr('Добавить ключ на сервер?', 'Add a key to the server?'),
      tr(
        `${key ? '' : 'Приложение создаст SSH-ключ этого телефона (Ed25519). '}Публичная часть ключа запишется в ${keysFile} пользователя ${server.username}, затем приложение проверит вход с ним. Пароль продолжит работать, на сервере больше ничего не меняется.`,
        `${key ? '' : "The app will create this phone's SSH key (Ed25519). "}The public part of the key will be added to ${keysFile} of user ${server.username}, then the app will test logging in with it. The password keeps working; nothing else changes on the server.`,
      ),
      tr('Добавить', 'Add'),
    );
    if (!ok) return;
    setBusy(tr('Добавляю ключ и проверяю вход…', 'Adding the key and checking login…'));
    try {
      await installDeviceKey(server);
      done();
      setBusy(null);
      const now = await ask(
        tr('Ключ добавлен', 'Key added'),
        tr(
          'Вход по ключу проверен. Перейти на него сейчас? Это можно сделать и позже: «Изменить» → Вход → SSH-ключ.',
          'Key login works. Switch to it now? You can also do it later: Edit → Login → SSH key.',
        ),
        tr('Перейти', 'Switch'),
      );
      if (now) await switchNow();
    } catch (e) {
      Alert.alert(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  let title: string;
  let subtitle: string;
  let onPress: (() => void) | undefined;
  if (server.authType === 'key' && !usesPhoneKey) {
    title = tr('Вход по своему SSH-ключу', 'Login with your own SSH key');
    subtitle = tr('ключ указан в настройках сервера', 'key set in server settings');
  } else if (server.authType === 'key') {
    title = tr('Вход по ключу этого телефона', "Login with this phone's key");
    subtitle = key ? `Ed25519 · ${key.fingerprint.replace(/^SHA256:/, '').slice(0, 12)}…` : '';
  } else if (server.deviceKeyInstalled) {
    title = tr('Перейти на вход по ключу', 'Switch to key login');
    subtitle = tr('ключ уже на сервере, вход с ним проверен', 'key is on the server, login tested');
    onPress = () =>
      ask(
        tr('Перейти на вход по ключу?', 'Switch to key login?'),
        tr(
          'Приложение ещё раз проверит вход с ключом и только потом переключится. Пароль останется сохранённым.',
          'The app will test key login once more before switching. The password stays saved.',
        ),
        tr('Перейти', 'Switch'),
      ).then((ok) => {
        if (ok) void switchNow();
      });
  } else {
    title = tr('Добавить SSH-ключ на сервер', 'Add an SSH key to the server');
    subtitle = tr(
      'надёжнее пароля; пароль продолжит работать',
      'safer than a password; the password keeps working',
    );
    onPress = install;
  }

  return (
    <ListSection
      header={tr('Вход', 'Login')}
      footer={
        server.authType === 'key'
          ? undefined
          : tr(
              'Приватная часть ключа хранится только на этом телефоне, в защищённом хранилище.',
              'The private part of the key is stored only on this phone, in secure storage.',
            )
      }>
      <ListRow
        icon={ICON_KEY}
        iconColor="#FF9500"
        title={title}
        titleColor={onPress ? theme.accent : undefined}
        subtitle={busy ?? subtitle}
        onPress={busy ? undefined : onPress}
        right={busy ? <ActivityIndicator /> : undefined}
      />
      <ListRow
        icon={{ ios: 'list.bullet.rectangle', android: 'list', web: 'list' }}
        iconColor="#8E8E93"
        title={tr('SSH-ключи на сервере', 'SSH keys on the server')}
        subtitle={tr('кто может входить: добавить или отозвать', 'who can log in: add or revoke')}
        chevron
        onPress={() => router.push(`/server/${server.id}/ssh-keys`)}
      />
    </ListSection>
  );
}
