import Constants from 'expo-constants';
import * as Haptics from 'expo-haptics';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Switch, useColorScheme, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { PinFlow, type PinFlowMode } from '@/components/pin-flow';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, notify } from '@/components/ui';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { AGENT_REPO } from '@/lib/agent';
import { lockSupported } from '@/lib/app-lock';
import { loadAlertSettings, setBackgroundChecks } from '@/lib/background';
import { authenticate, biometricLabel } from '@/lib/biometrics';
import { requestNotificationPermission, showLocalNotification } from '@/lib/notifications';
import { useServers } from '@/lib/servers';
import { REFRESH_OPTIONS, updateSettings, useSettings, type ThemeMode } from '@/lib/settings';
import { closeAll, openConnectionCount, subscribeConnections } from '@/lib/ssh/connection-manager';

const THEMES: [ThemeMode, string][] = [
  ['auto', 'Авто'],
  ['light', 'Светлая'],
  ['dark', 'Тёмная'],
];

export default function SettingsScreen() {
  const theme = useTheme();
  const settings = useSettings();
  const { servers } = useServers();
  const connections = useSyncExternalStore(subscribeConnections, openConnectionCount, openConnectionCount);
  const [background, setBackground] = useState<boolean | null>(null);
  const [lockLabel, setLockLabel] = useState<string | null>(null);
  const [pinFlow, setPinFlow] = useState<PinFlowMode | null>(null);

  useEffect(() => {
    loadAlertSettings().then((s) => setBackground(s.background));
    biometricLabel().then(setLockLabel).catch(() => {});
  }, []);

  const toggleBackground = async (enabled: boolean) => {
    if (enabled && !(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления для приложения в настройках телефона.');
      return;
    }
    setBackground(enabled);
    await setBackgroundChecks(enabled);
  };

  const testNotification = async () => {
    if (!(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления для приложения в настройках телефона.');
      return;
    }
    await showLocalNotification('🔔 Проверка уведомлений', 'Если вы это видите, уведомления работают.');
  };

  const toggleBiometrics = async (enabled: boolean) => {
    if (!enabled) {
      updateSettings({ biometrics: false });
      return;
    }
    // Make sure Face ID actually works before relying on it.
    if (await authenticate(`Включить ${lockLabel ?? 'биометрию'}`)) {
      updateSettings({ biometrics: true });
    }
  };

  const resetConnections = async () => {
    if (
      await confirmAction(
        'Закрыть SSH-соединения?',
        'Все открытые соединения будут закрыты. Экраны переподключатся сами.',
        'Закрыть',
      )
    ) {
      closeAll();
      if (Platform.OS !== 'web') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  };

  const version = Constants.expoConfig?.version ?? '—';

  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic">
      <ListSection header="Оформление">
        <View style={styles.padded}>
          <Segmented
            value={settings.theme}
            options={THEMES}
            onChange={(theme) => updateSettings({ theme })}
          />
        </View>
      </ListSection>

      <ListSection
        header="Мониторинг"
        footer="Как часто обновляются карточки, видимые на главном экране. Остальные серверы (до 20) проверяются в фоне реже, раз в 30 секунд или реже. На каждый сервер одно SSH-соединение.">
        <View style={styles.padded}>
          <Segmented
            value={settings.refreshSeconds}
            options={REFRESH_OPTIONS.map((s) => [s, `${s} с`] as [number, string])}
            onChange={(refreshSeconds) => updateSettings({ refreshSeconds })}
          />
        </View>
      </ListSection>

      <ListSection
        header="Уведомления"
        footer="Телефон проверяет алерты серверов примерно раз в 15 минут (когда разрешит система) и при каждом открытии приложения. Правила алертов настраиваются на экране сервера.">
        <ListRow
          icon={{ ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' }}
          iconColor={theme.danger}
          title="Фоновая проверка"
          right={
            <Switch
              value={!!background}
              disabled={background == null}
              onValueChange={(v) => {
                toggleBackground(v);
              }}
            />
          }
        />
        <ListRow
          icon={{ ios: 'paperplane.fill', android: 'send', web: 'send' }}
          iconColor={theme.accent}
          title="Тестовое уведомление"
          onPress={testNotification}
        />
      </ListSection>

      {lockSupported && (
        <ListSection
          header="Безопасность"
          footer={
            settings.pinEnabled
              ? `Приложение блокируется при запуске и когда уходит в фон.${lockLabel ? ` ${lockLabel} — быстрый способ разблокировки, код-пароль работает всегда.` : ''}`
              : 'Код-пароль защищает доступ к серверам, если телефон окажется в чужих руках. Пароли и ключи серверов всегда хранятся в защищённом хранилище.'
          }>
          <ListRow
            icon={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
            iconColor={theme.success}
            title="Код-пароль"
            right={
              <Switch
                value={settings.pinEnabled}
                onValueChange={(v) => setPinFlow(v ? 'enable' : 'disable')}
              />
            }
          />
          {settings.pinEnabled && lockLabel && (
            <ListRow
              icon={{
                ios: lockLabel === 'Touch ID' ? 'touchid' : 'faceid',
                android: 'fingerprint',
                web: 'fingerprint',
              }}
              iconColor={theme.success}
              title={`Разблокировка по ${lockLabel}`}
              right={
                <Switch
                  value={settings.biometrics}
                  onValueChange={(v) => {
                    toggleBiometrics(v);
                  }}
                />
              }
            />
          )}
          {settings.pinEnabled && (
            <ListRow
              icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
              iconColor="#8E8E93"
              title="Сменить код-пароль"
              titleColor={theme.accent}
              onPress={() => setPinFlow('change')}
            />
          )}
        </ListSection>
      )}
      <PinFlow key={pinFlow ?? 'closed'} mode={pinFlow} onClose={() => setPinFlow(null)} />

      <ListSection
        header="Конфиденциальность"
        footer="IP-адреса и имена хостов показываются как •••.•••.•••.87 или w•••.com: удобно для скриншотов и показа экрана. В форме редактирования сервера адрес виден полностью.">
        <ListRow
          icon={{ ios: 'eye.slash.fill', android: 'visibility_off', web: 'visibility_off' }}
          iconColor="#5856D6"
          title="Скрывать IP и хосты"
          right={
            <Switch
              value={settings.hideAddresses}
              onValueChange={(hideAddresses) => updateSettings({ hideAddresses })}
            />
          }
        />
      </ListSection>

      <ListSection header="Подключения">
        <ListRow
          icon={{ ios: 'network', android: 'lan', web: 'lan' }}
          iconColor="#5856D6"
          title="Открытых SSH-соединений"
          right={<Value text={String(connections)} />}
        />
        <ListRow
          icon={{ ios: 'xmark.circle.fill', android: 'link_off', web: 'link_off' }}
          iconColor={theme.warning}
          title="Закрыть все соединения"
          onPress={resetConnections}
        />
      </ListSection>

      <ListSection header="О приложении">
        <ListRow
          icon={{ ios: 'info.circle.fill', android: 'info', web: 'info' }}
          iconColor="#8E8E93"
          title="Версия"
          right={<Value text={version} />}
        />
        <ListRow
          icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
          iconColor="#8E8E93"
          title="Серверов"
          right={<Value text={String(servers.length)} />}
        />
        <ListRow
          icon={{ ios: 'chevron.left.forwardslash.chevron.right', android: 'code', web: 'code' }}
          iconColor="#6E5494"
          title="Агент smagent на GitHub"
          onPress={() => Linking.openURL(`https://github.com/${AGENT_REPO}`)}
          right={<Chevron />}
        />
      </ListSection>
    </ScrollView>
  );
}

function Value({ text }: { text: string }) {
  return (
    <ThemedText themeColor="textSecondary" style={styles.value}>
      {text}
    </ThemedText>
  );
}

function Chevron() {
  const theme = useTheme();
  return (
    <ThemedText style={[styles.value, { color: theme.border }]}>›</ThemedText>
  );
}

function Segmented<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
}) {
  const theme = useTheme();
  const scheme = useColorScheme();
  const bg = scheme === 'dark' ? 'rgba(118,118,128,0.24)' : 'rgba(118,118,128,0.12)';
  return (
    <View style={[styles.segmented, { backgroundColor: bg }]}>
      {options.map(([key, label]) => {
        const active = key === value;
        return (
          <Pressable
            key={String(key)}
            onPress={() => {
              if (!active && Platform.OS !== 'web') Haptics.selectionAsync();
              onChange(key);
            }}
            style={[
              styles.segment,
              active && [
                styles.segmentActive,
                { backgroundColor: scheme === 'dark' ? '#636366' : theme.backgroundElement },
              ],
            ]}>
            <ThemedText type="small" style={[styles.segmentText, active && styles.segmentTextActive]}>
              {label}
            </ThemedText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
    padding: Spacing.three,
    paddingBottom: Spacing.six,
    gap: Spacing.four,
  },
  padded: { padding: 12 },
  value: { fontSize: 17, lineHeight: 22 },
  segmented: { flexDirection: 'row', borderRadius: 9, padding: 2 },
  segment: { flex: 1, alignItems: 'center', paddingVertical: 7, borderRadius: 7 },
  segmentActive: {
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  segmentText: { fontSize: 13, lineHeight: 18, fontWeight: '500' },
  segmentTextActive: { fontWeight: '600' },
});
