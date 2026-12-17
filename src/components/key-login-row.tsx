import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { useTheme } from '@/hooks/use-theme';
import { installDeviceKey, switchToDeviceKey, useDeviceKey } from '@/lib/device-key';
import { loadSecret } from '@/lib/secrets';
import type { Server } from '@/lib/servers';

const ICON_KEY = { ios: 'key.fill', android: 'key', web: 'key' } as const;

const ask = (title: string, message: string, ok: string) =>
  new Promise<boolean>((resolve) =>
    Alert.alert(title, message, [
      { text: 'Отмена', style: 'cancel', onPress: () => resolve(false) },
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
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadSecret(server.id).then((s) => !cancelled && setUsesPhoneKey(!!s?.deviceKey));
    return () => {
      cancelled = true;
    };
  }, [server.id, server.authType]);

  if (server.host === 'demo' || usesPhoneKey == null) return null;

  const switchNow = async () => {
    setBusy('Проверяю вход по ключу…');
    try {
      await switchToDeviceKey(server);
      setUsesPhoneKey(true);
      done();
      Alert.alert(
        'Готово',
        server.username === 'root'
          ? 'Приложение входит на сервер по ключу этого телефона.'
          : 'Приложение входит на сервер по ключу этого телефона. Пароль остался сохранённым — он нужен для sudo.',
      );
    } catch (e) {
      Alert.alert(
        'Не переключено',
        `${e instanceof Error ? e.message : String(e)}\n\nВход по паролю остался как был.`,
      );
    } finally {
      setBusy(null);
    }
  };

  const install = async () => {
    const ok = await ask(
      'Добавить ключ на сервер?',
      `${key ? '' : 'Приложение создаст SSH-ключ этого телефона (Ed25519). '}Публичная часть ключа запишется в ~/.ssh/authorized_keys пользователя ${server.username}, затем приложение проверит вход с ним. Пароль продолжит работать, на сервере больше ничего не меняется.`,
      'Добавить',
    );
    if (!ok) return;
    setBusy('Добавляю ключ и проверяю вход…');
    try {
      await installDeviceKey(server);
      done();
      setBusy(null);
      const now = await ask(
        'Ключ добавлен',
        'Вход по ключу проверен. Перейти на него сейчас? Это можно сделать и позже: «Изменить» → Вход → SSH-ключ.',
        'Перейти',
      );
      if (now) await switchNow();
    } catch (e) {
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  let title: string;
  let subtitle: string;
  let onPress: (() => void) | undefined;
  if (server.authType === 'key' && !usesPhoneKey) {
    title = 'Вход по своему SSH-ключу';
    subtitle = 'ключ указан в настройках сервера';
  } else if (server.authType === 'key') {
    title = 'Вход по ключу этого телефона';
    subtitle = key ? `Ed25519 · ${key.fingerprint.replace(/^SHA256:/, '').slice(0, 12)}…` : '';
  } else if (server.deviceKeyInstalled) {
    title = 'Перейти на вход по ключу';
    subtitle = 'ключ уже на сервере, вход с ним проверен';
    onPress = () =>
      ask(
        'Перейти на вход по ключу?',
        'Приложение ещё раз проверит вход с ключом и только потом переключится. Пароль останется сохранённым.',
        'Перейти',
      ).then((ok) => {
        if (ok) void switchNow();
      });
  } else {
    title = 'Добавить SSH-ключ на сервер';
    subtitle = 'надёжнее пароля; пароль продолжит работать';
    onPress = install;
  }

  return (
    <ListSection
      header="Вход"
      footer={
        server.authType === 'key'
          ? undefined
          : 'Приватная часть ключа хранится только на этом телефоне, в защищённом хранилище.'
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
        title="SSH-ключи на сервере"
        subtitle="кто может входить: добавить или отозвать"
        chevron
        onPress={() => router.push(`/server/${server.id}/ssh-keys`)}
      />
    </ListSection>
  );
}
