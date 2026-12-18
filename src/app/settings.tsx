import { getLanguageSetting, locale, pl, setLanguage, tr } from '@/lib/i18n';
import { router, useLocalSearchParams } from 'expo-router';
import Constants from 'expo-constants';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { SymbolView } from 'expo-symbols';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  useColorScheme,
  View,
  type ScrollViewInstance,
} from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { FirebaseSection } from '@/components/firebase-section';
import { SyncSection } from '@/components/sync-section';
import { TransferSection } from '@/components/transfer-section';
import { PinFlow, type PinFlowMode } from '@/components/pin-flow';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, Input, notify } from '@/components/ui';
import { SearchResults } from '@/components/search-results';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { AGENT_REPO } from '@/lib/agent';
import { describeResults, updateAgents, useLatestAgentVersion } from '@/lib/agent-update';
import { lockSupported } from '@/lib/app-lock';
import {
  createDeviceKey,
  deleteDeviceKey,
  describeKeyResults,
  phoneKeyUsage,
  rotateDeviceKey,
  useDeviceKey,
} from '@/lib/device-key';
import { loadAlertSettings, setBackgroundChecks } from '@/lib/background';
import { authenticate, biometricLabel } from '@/lib/biometrics';
import { requestNotificationPermission, showLocalNotification } from '@/lib/notifications';
import { syncQuietHoursAll } from '@/lib/maintenance';
import { NOTIFY_MIN_AGENT, sendDigestNow, syncNotifyPrefsAll } from '@/lib/notify-extras';
import { isMuted, useServers } from '@/lib/servers';
import {
  REFRESH_OPTIONS,
  updateSettings,
  useSettings,
  type AppSettings,
  type ThemeMode,
} from '@/lib/settings';
import { closeAll, openConnectionCount, subscribeConnections } from '@/lib/ssh/connection-manager';
import { useBusyState } from '@/lib/refresh-tracker';
import { useHeaderInset } from '@/components/screen';

const THEMES: [ThemeMode, string][] = [
  ['auto', tr('Авто', 'Auto')],
  ['light', tr('Светлая', 'Light')],
  ['dark', tr('Тёмная', 'Dark')],
];

export default function SettingsScreen() {
  const theme = useTheme();
  const inset = useHeaderInset();
  const [query, setQuery] = useState('');
  const { section } = useLocalSearchParams<{ section?: string }>();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const marks = useRef<Record<string, number>>({});
  const anchor = (id: string) => (
    <View
      key={`a-${id}`}
      onLayout={(e) => {
        marks.current[id] = e.nativeEvent.layout.y;
      }}
    />
  );
  // Opened from search: scroll to the section once the layout is known.
  useEffect(() => {
    if (!section) return;
    const t = setTimeout(() => {
      const y = marks.current[section];
      if (y != null) scrollRef.current?.scrollTo({ y: Math.max(0, y - 12), animated: true });
    }, 350);
    return () => clearTimeout(t);
  }, [section]);
  const settings = useSettings();
  const { servers } = useServers();
  const connections = useSyncExternalStore(
    subscribeConnections,
    openConnectionCount,
    openConnectionCount,
  );
  const [background, setBackground] = useState<boolean | null>(null);
  const [lockLabel, setLockLabel] = useState<string | null>(null);
  const [pinFlow, setPinFlow] = useState<PinFlowMode | null>(null);

  const latest = useLatestAgentVersion();
  const [updating, setUpdating] = useState<string | null>(null);

  useEffect(() => {
    loadAlertSettings().then((s) => setBackground(s.background));
    biometricLabel()
      .then(setLockLabel)
      .catch(() => {});
  }, []);

  const toggleBackground = async (enabled: boolean) => {
    if (enabled && !(await requestNotificationPermission())) {
      notify(
        tr('Нет разрешения', 'No permission'),
        tr(
          'Разрешите уведомления для приложения в настройках телефона.',
          'Allow notifications for the app in the phone settings.',
        ),
      );
      return;
    }
    setBackground(enabled);
    await setBackgroundChecks(enabled);
  };

  const testNotification = async () => {
    if (!(await requestNotificationPermission())) {
      notify(
        tr('Нет разрешения', 'No permission'),
        tr(
          'Разрешите уведомления для приложения в настройках телефона.',
          'Allow notifications for the app in the phone settings.',
        ),
      );
      return;
    }
    await showLocalNotification(
      tr('🔔 Проверка уведомлений', '🔔 Notification test'),
      tr('Если вы это видите, уведомления работают.', 'If you see this, notifications work.'),
    );
  };

  const toggleBiometrics = async (enabled: boolean) => {
    if (!enabled) {
      updateSettings({ biometrics: false });
      return;
    }
    // Make sure Face ID actually works before relying on it.
    if (
      await authenticate(
        tr(`Включить ${lockLabel ?? 'биометрию'}`, `Enable ${lockLabel ?? 'biometrics'}`),
      )
    ) {
      updateSettings({ biometrics: true });
    }
  };

  const updateAll = () => {
    const list = servers.filter((s) => s.host !== 'demo');
    if (!list.length) return;
    Alert.alert(
      tr('Обновить агент на всех серверах?', 'Update the agent on all servers?'),
      (latest ? tr(`Версия ${latest} с GitHub. `, `Version ${latest} from GitHub. `) : '') +
        tr(
          'Серверы с последней версией и без агента пропускаются.',
          'Servers already up to date or without the agent are skipped.',
        ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Обновить', 'Update'),
          onPress: async () => {
            setUpdating(tr(`0 из ${list.length}`, `0 of ${list.length}`));
            const results = await updateAgents(list, {
              onProgress: (done, total) =>
                setUpdating(tr(`${done} из ${total}`, `${done} of ${total}`)),
            });
            setUpdating(null);
            Alert.alert(tr('Агент', 'Agent'), describeResults(results) || tr('Готово', 'Done'));
          },
        },
      ],
    );
  };

  const resetConnections = async () => {
    if (
      await confirmAction(
        tr('Закрыть SSH-соединения?', 'Close SSH connections?'),
        tr(
          'Все открытые соединения будут закрыты. Экраны переподключатся сами.',
          'All open connections will be closed. Screens will reconnect on their own.',
        ),
        tr('Закрыть', 'Close'),
      )
    ) {
      closeAll();
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  };

  const version = Constants.expoConfig?.version ?? '—';
  const muted = servers.filter((s) => isMuted(s)).length;

  return (
    <ScrollView
      ref={scrollRef}
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={[styles.content, inset.padTop ? { paddingTop: inset.padTop } : null]}
      keyboardShouldPersistTaps="handled"
      {...inset.scrollProps}>
      <Input
        value={query}
        onChangeText={setQuery}
        placeholder={tr('Поиск по приложению', 'Search the app')}
        returnKeyType="search"
        clearButtonMode="while-editing"
      />
      {query.trim() ? (
        <SearchResults query={query} onOpen={() => setQuery('')} />
      ) : (
        <>
          {/* App card */}
          <View style={[styles.appCard, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.appIcon}>
              <SymbolView
                name={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
                size={30}
                tintColor="#fff"
              />
            </View>
            <View style={styles.flex}>
              <ThemedText style={styles.appName}>ServerMonitor</ThemedText>
              <ThemedText style={[styles.appSub, { color: theme.textSecondary }]}>
                {tr('Версия', 'Version')} {version} · {servers.length}{' '}
                {pl(servers.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}
              </ThemedText>
              <View style={styles.tags}>
                <Tag
                  icon={
                    settings.pinEnabled
                      ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                      : { ios: 'lock.open', android: 'lock_open', web: 'lock_open' }
                  }
                  text={
                    settings.pinEnabled
                      ? tr('Защищено', 'Protected')
                      : tr('Без код-пароля', 'No passcode')
                  }
                  color={settings.pinEnabled ? theme.success : theme.warning}
                />
                <Tag
                  icon={
                    background
                      ? { ios: 'bell.fill', android: 'notifications', web: 'notifications' }
                      : {
                          ios: 'bell.slash',
                          android: 'notifications_off',
                          web: 'notifications_off',
                        }
                  }
                  text={
                    background ? tr('Фон вкл.', 'Background on') : tr('Фон выкл.', 'Background off')
                  }
                  color={background ? theme.success : theme.textSecondary}
                />
              </View>
            </View>
          </View>

          {anchor('appearance')}
          <ListSection header={tr('Оформление', 'Appearance')}>
            <View style={styles.themes}>
              {THEMES.map(([mode, label]) => (
                <ThemeTile
                  key={mode}
                  mode={mode}
                  label={label}
                  active={settings.theme === mode}
                  onPress={() => {
                    if (settings.theme !== mode && Platform.OS !== 'web') Haptics.selectionAsync();
                    updateSettings({ theme: mode });
                  }}
                />
              ))}
            </View>
          </ListSection>

          <ListSection
            header="Язык / Language"
            footer={tr(
              'Приложение перезапустится. Сообщения самого агента переводятся на английский начиная с агента 0.3.2.',
              "The app will restart. The agent's own messages are in English starting with agent 0.3.2.",
            )}>
            <View style={styles.padded}>
              <Segmented
                value={getLanguageSetting()}
                options={[
                  ['auto', tr('Как в системе', 'System')],
                  ['ru', 'Русский'],
                  ['en', 'English'],
                ]}
                onChange={(v) => {
                  if (v !== getLanguageSetting()) void setLanguage(v);
                }}
              />
            </View>
          </ListSection>

          {anchor('refresh')}
          <ListSection
            header={tr('Обновление данных', 'Data refresh')}
            footer={tr(
              'Как часто обновляются карточки серверов, которые видны на экране. Остальные проверяются реже, раз в 30 секунд. Меньше интервал — свежее данные, но больше трафика и заряда.',
              'How often the server cards on screen refresh. Others are checked less often, every 30 seconds. A shorter interval means fresher data but more traffic and battery use.',
            )}>
            <View style={styles.padded}>
              <Segmented
                value={settings.refreshSeconds}
                options={REFRESH_OPTIONS.map(
                  (s) => [s, tr(`${s} с`, `${s} s`)] as [number, string],
                )}
                onChange={(refreshSeconds) => updateSettings({ refreshSeconds })}
              />
            </View>
          </ListSection>

          {anchor('notifications')}
          <ListSection
            header={tr('Уведомления', 'Notifications')}
            footer={tr(
              'Боты, правила и тишина для многих серверов — в «Алерты и боты», для одного — на его экране «Алерты».',
              'Bots, rules and mute for many servers are in Alerts and bots, for one server on its Alerts screen.',
            )}>
            <ListRow
              icon={{ ios: 'message.fill', android: 'chat', web: 'chat' }}
              iconColor="#1A62F2"
              title={tr('Алерты и боты', 'Alerts and bots')}
              subtitle={tr(
                'A-chat, Telegram и правила для всех серверов',
                'A-chat, Telegram and rules for all servers',
              )}
              chevron
              onPress={() => router.push('/alerts')}
            />
            <ListRow
              icon={{ ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' }}
              iconColor={theme.danger}
              title={tr('Фоновая проверка', 'Background check')}
              subtitle={tr(
                'примерно раз в 15 мин, когда разрешит iOS',
                'about every 15 min, when iOS allows',
              )}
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
              title={tr('Тестовое уведомление', 'Test notification')}
              subtitle={tr(
                'проверить, что уведомления приходят',
                'check that notifications arrive',
              )}
              onPress={testNotification}
            />
            {muted > 0 && (
              <ListRow
                icon={{
                  ios: 'bell.slash.fill',
                  android: 'notifications_off',
                  web: 'notifications_off',
                }}
                iconColor="#8E8E93"
                title={tr('Серверы без уведомлений', 'Servers without notifications')}
                subtitle={tr('выключены или на обслуживании', 'muted or in maintenance')}
                right={<Value text={String(muted)} />}
              />
            )}
            {Platform.OS !== 'web' && (
              <ListRow
                icon={{ ios: 'gear', android: 'settings', web: 'settings' }}
                iconColor="#8E8E93"
                title={tr('Разрешения в настройках телефона', 'Permissions in phone settings')}
                onPress={() => Linking.openSettings()}
                chevron
              />
            )}
          </ListSection>

          {anchor('sync')}
          <SyncSection />
          {anchor('transfer')}
          <TransferSection />
          {anchor('quiet')}
          <QuietHoursSection />
          {anchor('reminders')}
          <RemindersSection />
          <FirebaseSection />
          {anchor('digest')}
          <DigestSection />

          {anchor('security')}
          {lockSupported && (
            <ListSection
              header={tr('Безопасность', 'Security')}
              footer={
                settings.pinEnabled
                  ? tr(
                      'Приложение блокируется при запуске и когда уходит в фон.',
                      'The app locks on launch and when it goes to the background.',
                    ) +
                    (lockLabel
                      ? tr(
                          ` ${lockLabel} — быстрый способ разблокировки, код-пароль работает всегда.`,
                          ` ${lockLabel} is a quick way to unlock; the passcode always works.`,
                        )
                      : '')
                  : tr(
                      'Код-пароль защищает доступ к серверам, если телефон окажется в чужих руках. Пароли и ключи серверов всегда хранятся в защищённом хранилище.',
                      'A passcode protects access to your servers if the phone falls into the wrong hands. Server passwords and keys are always kept in secure storage.',
                    )
              }>
              <ListRow
                icon={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                iconColor={theme.success}
                title={tr('Код-пароль', 'Passcode')}
                subtitle={
                  settings.pinEnabled
                    ? tr(
                        'при запуске и возврате в приложение',
                        'on launch and when returning to the app',
                      )
                    : tr('выключен', 'off')
                }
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
                  title={tr(`Разблокировка по ${lockLabel}`, `Unlock with ${lockLabel}`)}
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
                  title={tr('Сменить код-пароль', 'Change passcode')}
                  titleColor={theme.accent}
                  onPress={() => setPinFlow('change')}
                />
              )}
            </ListSection>
          )}
          <PinFlow key={pinFlow ?? 'closed'} mode={pinFlow} onClose={() => setPinFlow(null)} />

          <ListSection
            footer={tr(
              'Что и когда делалось с этого телефона на серверах.',
              'What was done on the servers from this phone, and when.',
            )}>
            <ListRow
              icon={{ ios: 'terminal.fill', android: 'terminal', web: 'terminal' }}
              iconColor="#34C759"
              title={tr('Команды', 'Commands')}
              subtitle={tr('сохранённые команды для серверов', 'saved commands for servers')}
              chevron
              onPress={() => router.push('/snippets')}
            />
            <ListRow
              icon={{ ios: 'list.bullet.rectangle.fill', android: 'list_alt', web: 'list_alt' }}
              iconColor="#5856D6"
              title={tr('Журнал действий', 'Activity log')}
              chevron
              onPress={() => router.push('/action-log')}
            />
          </ListSection>

          {anchor('agent')}
          <ListSection
            header={tr('Агент smagent', 'smagent agent')}
            footer={tr(
              'Агент — небольшая программа на сервере: алерты, Docker, файрвол. При автообновлении приложение раз в несколько часов проверяет GitHub и обновляет агент там, где он уже установлен. На сервер, где агента нет, он сам не ставится.',
              'The agent is a small program on the server: alerts, Docker, firewall. With auto-update on, the app checks GitHub every few hours and updates the agent where it is already installed. It is never installed on a server that doesn’t have it.',
            )}>
            <ListRow
              icon={{ ios: 'arrow.triangle.2.circlepath', android: 'autorenew', web: 'autorenew' }}
              iconColor="#34C759"
              title={tr('Обновлять автоматически', 'Update automatically')}
              subtitle={
                latest
                  ? tr(`последняя версия ${latest}`, `latest version ${latest}`)
                  : tr('когда выходит новая версия', 'when a new version is released')
              }
              right={
                <Switch
                  value={settings.autoUpdateAgent}
                  onValueChange={(autoUpdateAgent) => updateSettings({ autoUpdateAgent })}
                />
              }
            />
            <ListRow
              icon={{
                ios: 'arrow.down.circle.fill',
                android: 'system_update',
                web: 'system_update',
              }}
              iconColor="#007AFF"
              title={tr('Обновить на всех серверах', 'Update on all servers')}
              titleColor={theme.accent}
              subtitle={
                updating
                  ? tr(`обновление: ${updating}`, `updating: ${updating}`)
                  : tr('проверить и обновить сейчас', 'check and update now')
              }
              onPress={updating ? undefined : updateAll}
              right={updating ? <ActivityIndicator /> : undefined}
            />
          </ListSection>

          {anchor('phonekey')}
          <PhoneKeySection />

          {anchor('privacy')}
          <ListSection
            header={tr('Конфиденциальность', 'Privacy')}
            footer={tr(
              'Удобно для скриншотов и показа экрана. В форме редактирования сервера адрес виден полностью.',
              'Handy for screenshots and screen sharing. The full address is still shown in the server edit form.',
            )}>
            <ListRow
              icon={{ ios: 'eye.slash.fill', android: 'visibility_off', web: 'visibility_off' }}
              iconColor="#5856D6"
              title={tr('Скрывать IP и хосты', 'Hide IPs and hosts')}
              subtitle={tr('•••.•••.•••.87 и w•••.com', '•••.•••.•••.87 and w•••.com')}
              right={
                <Switch
                  value={settings.hideAddresses}
                  onValueChange={(hideAddresses) => updateSettings({ hideAddresses })}
                />
              }
            />
          </ListSection>

          {anchor('connections')}
          <ListSection
            header={tr('Подключения', 'Connections')}
            footer={tr(
              'На каждый сервер одно SSH-соединение, его используют все экраны. Закройте все, если что-то зависло — экраны переподключатся сами.',
              'One SSH connection per server, shared by all screens. Close them all if something hangs — screens will reconnect on their own.',
            )}>
            <ListRow
              icon={{ ios: 'network', android: 'lan', web: 'lan' }}
              iconColor="#5856D6"
              title={tr('Открыто SSH-соединений', 'Open SSH connections')}
              right={<Value text={String(connections)} />}
            />
            <ListRow
              icon={{ ios: 'xmark.circle.fill', android: 'link_off', web: 'link_off' }}
              iconColor={theme.warning}
              title={tr('Закрыть все соединения', 'Close all connections')}
              titleColor={connections ? theme.danger : undefined}
              onPress={connections ? resetConnections : undefined}
            />
          </ListSection>

          {anchor('about')}
          <ListSection header={tr('О приложении', 'About')}>
            <ListRow
              icon={{
                ios: 'chevron.left.forwardslash.chevron.right',
                android: 'code',
                web: 'code',
              }}
              iconColor="#24292F"
              title={tr('Исходный код на GitHub', 'Source code on GitHub')}
              subtitle={tr('приложение и агент smagent', 'the app and the smagent agent')}
              onPress={() => Linking.openURL(`https://github.com/${AGENT_REPO}`)}
              chevron
            />
          </ListSection>
          <ThemedText style={[styles.bottom, { color: theme.textSecondary }]}>
            ServerMonitor {version}
          </ThemedText>
        </>
      )}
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

function Tag({
  icon,
  text,
  color,
}: {
  icon: React.ComponentProps<typeof SymbolView>['name'];
  text: string;
  color: string;
}) {
  return (
    <View style={[styles.tag, { backgroundColor: `${color}1F` }]}>
      <SymbolView name={icon} size={11} tintColor={color} />
      <ThemedText style={[styles.tagText, { color }]}>{text}</ThemedText>
    </View>
  );
}

const PREVIEW = {
  light: { bg: '#F2F2F7', card: '#FFFFFF', line: '#D1D1D6' },
  dark: { bg: '#000000', card: '#1C1C1E', line: '#3A3A3C' },
};

function MiniScreen({ scheme }: { scheme: 'light' | 'dark' }) {
  const c = PREVIEW[scheme];
  return (
    <View style={[styles.mini, { backgroundColor: c.bg }]}>
      <View style={[styles.miniCard, { backgroundColor: c.card }]}>
        <View style={[styles.miniDot, { backgroundColor: '#34C759' }]} />
        <View style={[styles.miniLine, { backgroundColor: c.line }]} />
      </View>
      <View style={[styles.miniCard, { backgroundColor: c.card }]}>
        <View style={[styles.miniDot, { backgroundColor: '#FF9500' }]} />
        <View style={[styles.miniLine, { backgroundColor: c.line, width: '50%' }]} />
      </View>
    </View>
  );
}

function ThemeTile({
  mode,
  label,
  active,
  onPress,
}: {
  mode: ThemeMode;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={onPress} style={styles.themeTile}>
      <View
        style={[
          styles.themeFrame,
          { borderColor: active ? theme.accent : theme.border, borderWidth: active ? 2 : 1 },
        ]}>
        {mode === 'auto' ? (
          <View style={styles.split}>
            <View style={styles.half}>
              <MiniScreen scheme="light" />
            </View>
            <View style={styles.half}>
              <MiniScreen scheme="dark" />
            </View>
          </View>
        ) : (
          <MiniScreen scheme={mode} />
        )}
      </View>
      <ThemedText style={[styles.themeLabel, active && { color: theme.accent, fontWeight: '600' }]}>
        {label}
      </ThemedText>
      <SymbolView
        name={
          active
            ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
            : { ios: 'circle', android: 'radio_button_unchecked', web: 'radio_button_unchecked' }
        }
        size={20}
        tintColor={active ? theme.accent : theme.border}
      />
    </Pressable>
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
            <ThemedText
              type="small"
              style={[styles.segmentText, active && styles.segmentTextActive]}>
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
  flex: { flex: 1 },
  appCard: { borderRadius: 16, padding: 16, flexDirection: 'row', alignItems: 'center', gap: 14 },
  appIcon: {
    width: 60,
    height: 60,
    borderRadius: 14,
    backgroundColor: '#0A84FF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  appName: { fontSize: 20, lineHeight: 25, fontWeight: '700' },
  appSub: { fontSize: 13, lineHeight: 18 },
  tags: { flexDirection: 'row', gap: 6, marginTop: 6, flexWrap: 'wrap' },
  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  tagText: { fontSize: 12, lineHeight: 16, fontWeight: '600' },
  themes: { flexDirection: 'row', justifyContent: 'space-around', paddingVertical: 16 },
  themeTile: { alignItems: 'center', gap: 6, width: 90 },
  themeFrame: { width: 64, height: 100, borderRadius: 12, overflow: 'hidden' },
  split: { flex: 1, flexDirection: 'row' },
  half: { flex: 1, overflow: 'hidden' },
  mini: { flex: 1, padding: 5, gap: 4, paddingTop: 14 },
  miniCard: { borderRadius: 4, padding: 4, gap: 3 },
  miniDot: { width: 5, height: 5, borderRadius: 2.5 },
  miniLine: { height: 3, borderRadius: 1.5, width: '80%' },
  themeLabel: { fontSize: 14, lineHeight: 18 },
  bottom: { fontSize: 12, lineHeight: 16, textAlign: 'center' },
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

/** This phone's SSH key: create it once, copy or share the public half. */
function PhoneKeySection() {
  const theme = useTheme();
  const { key, ready } = useDeviceKey();
  const { servers } = useServers();
  const [creating, setCreating] = useBusyState(false, 'PhoneKey.creating');
  const [working, setWorking] = useBusyState<string | null>(null, 'PhoneKey.working');
  const [usage, setUsage] = useState<{ login: number; installed: number } | null>(null);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    phoneKeyUsage(servers).then(
      (u) => !cancelled && setUsage({ login: u.login.length, installed: u.installed.length }),
    );
    return () => {
      cancelled = true;
    };
  }, [key, servers]);

  if (!ready || Platform.OS === 'web') return null;

  const ask = (
    title: string,
    message: string,
    buttons: { text: string; value: string; destructive?: boolean }[],
  ) =>
    new Promise<string | null>((resolve) =>
      Alert.alert(title, message, [
        ...buttons.map((b) => ({
          text: b.text,
          style: b.destructive ? ('destructive' as const) : ('default' as const),
          onPress: () => resolve(b.value),
        })),
        { text: tr('Отмена', 'Cancel'), style: 'cancel' as const, onPress: () => resolve(null) },
      ]),
    );

  const replace = async () => {
    const n = usage?.installed ?? 0;
    const choice = await ask(
      tr('Заменить ключ?', 'Replace the key?'),
      n
        ? tr(
            `Новый ключ добавится на ${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')}, где есть текущий, и вход с ним будет проверен. Если на каком-то сервере не получится, он продолжит входить со старым ключом — доступ не пропадёт.`,
            `The new key will be added to ${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')} that have the current one, and login with it will be tested. If it fails on a server, that server keeps using the old key — access won't be lost.`,
          )
        : tr(
            'Создастся новый ключ. Текущий ни на один сервер не добавлен.',
            "A new key will be created. The current one isn't added to any server.",
          ),
      n
        ? [
            {
              text: tr('Заменить и отозвать старый', 'Replace and revoke the old one'),
              value: 'revoke',
            },
            { text: tr('Заменить, старый оставить', 'Replace, keep the old one'), value: 'keep' },
          ]
        : [{ text: tr('Заменить', 'Replace'), value: 'keep' }],
    );
    if (!choice) return;
    setWorking(tr('Создаю новый ключ…', 'Creating a new key…'));
    try {
      const results = await rotateDeviceKey(servers, {
        revokeOld: choice === 'revoke',
        onProgress: setWorking,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      if (results.length) notify(tr('Ключ заменён', 'Key replaced'), describeKeyResults(results));
    } catch (e) {
      notify(
        tr('Не удалось заменить ключ', "Couldn't replace the key"),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setWorking(null);
    }
  };

  const remove = async () => {
    if (usage?.login) {
      notify(
        tr('Ключ используется', 'Key in use'),
        tr(
          `Этим ключом приложение входит на ${usage.login} ${pl(usage.login, 'сервер', 'сервера', 'серверов', 'server', 'servers')}. Сначала переключите там вход на пароль («Изменить» → Вход) или замените ключ.`,
          `The app uses this key to log in to ${usage.login} ${pl(usage.login, 'сервер', 'сервера', 'серверов', 'server', 'servers')}. First switch their login to a password (Edit → Login) or replace the key.`,
        ),
      );
      return;
    }
    const n = usage?.installed ?? 0;
    const choice = await ask(
      tr('Удалить ключ?', 'Delete the key?'),
      tr(
        'Приватная часть исчезнет с телефона навсегда, восстановить её нельзя.',
        "The private part will be removed from the phone forever; it can't be recovered.",
      ) +
        (n
          ? tr(
              ` Ключ добавлен на ${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')} — его можно сразу отозвать там.`,
              ` The key is on ${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')} — you can revoke it there right away.`,
            )
          : ''),
      n
        ? [
            {
              text: tr(`Удалить и отозвать с ${n}`, `Delete and revoke from ${n}`),
              value: 'revoke',
              destructive: true,
            },
            {
              text: tr('Удалить только с телефона', 'Delete from phone only'),
              value: 'local',
              destructive: true,
            },
          ]
        : [{ text: tr('Удалить', 'Delete'), value: 'local', destructive: true }],
    );
    if (!choice) return;
    setWorking(
      choice === 'revoke'
        ? tr('Отзываю ключ с серверов…', 'Revoking the key from servers…')
        : tr('Удаляю…', 'Deleting…'),
    );
    try {
      const results = await deleteDeviceKey(servers, { revoke: choice === 'revoke' });
      if (results.length) notify(tr('Ключ удалён', 'Key deleted'), describeKeyResults(results));
    } catch (e) {
      notify(
        tr('Не удалось удалить ключ', "Couldn't delete the key"),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setWorking(null);
    }
  };

  const create = async () => {
    setCreating(true);
    try {
      await createDeviceKey();
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (e) {
      notify(
        tr('Не удалось создать ключ', "Couldn't create the key"),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setCreating(false);
    }
  };

  const copy = async () => {
    if (!key) return;
    await Clipboard.setStringAsync(key.publicKey);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const share = () => key && Share.share({ message: key.publicKey });

  return (
    <ListSection
      header={tr('SSH-ключ этого телефона', "This phone's SSH key")}
      footer={
        key
          ? tr(
              'На сервер ключ добавляется кнопкой «Добавить SSH-ключ на сервер» на экране сервера. Приватная часть не покидает телефон; копируется и отправляется только публичная.',
              'The key is added to a server with the “Add an SSH key to the server” button on the server screen. The private part never leaves the phone; only the public part is copied and shared.',
            )
          : tr(
              'Ключ Ed25519 создаётся на телефоне и хранится в защищённом хранилище. Им можно входить на серверы вместо пароля.',
              'An Ed25519 key is created on the phone and kept in secure storage. You can use it to log in to servers instead of a password.',
            )
      }>
      {key ? (
        <>
          <ListRow
            icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
            iconColor="#FF9500"
            title="Ed25519"
            subtitle={`${key.fingerprint.replace('SHA256:', '').slice(0, 16)}… · ${tr('создан', 'created')} ${new Date(key.createdAt).toLocaleDateString(locale)}${
              usage
                ? tr(
                    ` · на ${usage.installed} ${pl(usage.installed, 'сервере', 'серверах', 'серверах', 'server', 'servers')}${usage.login ? `, вход на ${usage.login}` : ''}`,
                    ` · on ${usage.installed} ${pl(usage.installed, 'сервере', 'серверах', 'серверах', 'server', 'servers')}${usage.login ? `, login on ${usage.login}` : ''}`,
                  )
                : ''
            }`}
          />
          <ListRow
            icon={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
            iconColor="#007AFF"
            title={tr('Скопировать публичный ключ', 'Copy public key')}
            titleColor={theme.accent}
            onPress={copy}
          />
          <ListRow
            icon={{ ios: 'square.and.arrow.up', android: 'share', web: 'share' }}
            iconColor="#34C759"
            title={tr('Отправить публичный ключ', 'Share public key')}
            titleColor={theme.accent}
            onPress={share}
          />
          <ListRow
            icon={{ ios: 'arrow.triangle.2.circlepath', android: 'autorenew', web: 'autorenew' }}
            iconColor="#5856D6"
            title={tr('Заменить ключ', 'Replace key')}
            titleColor={theme.accent}
            subtitle={
              working ??
              tr(
                'новый ключ на все серверы, где есть этот',
                'a new key on every server that has this one',
              )
            }
            onPress={working ? undefined : replace}
            right={working ? <ActivityIndicator /> : undefined}
          />
          <ListRow
            icon={{ ios: 'trash.fill', android: 'delete', web: 'delete' }}
            iconColor="#FF3B30"
            title={tr('Удалить ключ', 'Delete key')}
            titleColor={theme.danger}
            onPress={working ? undefined : remove}
          />
        </>
      ) : (
        <ListRow
          icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
          iconColor="#FF9500"
          title={tr('Создать ключ', 'Create key')}
          titleColor={theme.accent}
          subtitle={
            creating
              ? tr('создаю…', 'creating…')
              : tr('один раз для всех серверов', 'once for all servers')
          }
          onPress={creating ? undefined : create}
          right={creating ? <ActivityIndicator /> : undefined}
        />
      )}
    </ListSection>
  );
}

const QUIET_STARTS = ['21:00', '22:00', '23:00', '00:00'];
const QUIET_ENDS = ['06:00', '07:00', '08:00', '09:00'];

/** Quiet hours: kept by each server's agent, so they work with the app closed. */
function QuietHoursSection() {
  const theme = useTheme();
  const { quietHours: q } = useSettings();
  const [syncing, setSyncing] = useState(false);

  const change = async (patch: Partial<typeof q>) => {
    const next = { ...q, ...patch };
    updateSettings({ quietHours: next });
    if (Platform.OS !== 'web') Haptics.selectionAsync();
    setSyncing(true);
    const r = await syncQuietHoursAll(next).finally(() => setSyncing(false));
    if (r.total && r.ok < r.total)
      notify(
        tr('Тихие часы', 'Quiet hours'),
        tr(
          `Применено на ${r.ok} из ${r.total} ${pl(r.total, 'сервера', 'серверов', 'серверов', 'server', 'servers')}. На остальных нужен агент 0.2.7 или новее и включённые push-уведомления.`,
          `Applied on ${r.ok} of ${r.total} ${pl(r.total, 'сервера', 'серверов', 'серверов', 'server', 'servers')}. The rest need agent 0.2.7 or newer and push notifications turned on.`,
        ),
      );
  };

  return (
    <ListSection
      header={tr('Тихие часы', 'Quiet hours')}
      footer={tr(
        'Ночью алерты приходят без звука и не будят экран — кроме важных: недоступен сервер или сайт, заполнен или сломан диск, кончилась память, упал контейнер или сервис. Работает и с закрытым приложением: время хранит агент на каждом сервере (нужна версия 0.2.7+).',
        'At night alerts arrive silently and don’t wake the screen — except important ones: a server or site down, a full or failing disk, out of memory, a container or service down. Works with the app closed too: each server’s agent keeps the schedule (needs version 0.2.7+).',
      )}>
      <ListRow
        icon={{ ios: 'moon.fill', android: 'bedtime', web: 'bedtime' }}
        iconColor="#5856D6"
        title={tr('Тихие часы', 'Quiet hours')}
        subtitle={
          q.enabled
            ? tr(`с ${q.start} до ${q.end}`, `${q.start} to ${q.end}`)
            : tr('выключены', 'off')
        }
        right={
          syncing ? (
            <ActivityIndicator />
          ) : (
            <Switch value={q.enabled} onValueChange={(enabled) => change({ enabled })} />
          )
        }
      />
      {q.enabled && (
        <View style={[styles.padded, { gap: 10 }]}>
          <ThemedText type="small" style={{ color: theme.textSecondary }}>
            {tr('Начало', 'Start')}
          </ThemedText>
          <Segmented
            value={q.start}
            options={QUIET_STARTS.map((t) => [t, t] as [string, string])}
            onChange={(start) => change({ start })}
          />
          <ThemedText type="small" style={{ color: theme.textSecondary }}>
            {tr('Конец', 'End')}
          </ThemedText>
          <Segmented
            value={q.end}
            options={QUIET_ENDS.map((t) => [t, t] as [string, string])}
            onChange={(end) => change({ end })}
          />
        </View>
      )}
    </ListSection>
  );
}

/** Applies reminder / digest settings to every server and reports what didn't take. */
function useNotifySync() {
  const [syncing, setSyncing] = useState(false);
  const apply = async (patch: Partial<AppSettings>, title: string) => {
    updateSettings(patch);
    if (Platform.OS !== 'web') Haptics.selectionAsync();
    setSyncing(true);
    const r = await syncNotifyPrefsAll().finally(() => setSyncing(false));
    if (r.total && r.ok < r.total)
      notify(
        title,
        tr(
          `Применено на ${r.ok} из ${r.total} ${pl(r.total, 'сервера', 'серверов', 'серверов', 'server', 'servers')}.`,
          `Applied on ${r.ok} of ${r.total} ${pl(r.total, 'сервера', 'серверов', 'серверов', 'server', 'servers')}.`,
        ) +
          (r.old
            ? tr(
                ` Нужен агент ${NOTIFY_MIN_AGENT} или новее — обновите его в разделе «Агент».`,
                ` Agent ${NOTIFY_MIN_AGENT} or newer is needed — update it in the Agent section.`,
              )
            : '') +
          tr(' Нужны и включённые push-уведомления.', ' Push notifications must be on too.'),
      );
  };
  return { syncing, apply };
}

const REPEAT_OPTIONS: [number, string][] = [
  [0, tr('Нет', 'Off')],
  [15, tr('15 мин', '15 min')],
  [30, tr('30 мин', '30 min')],
  [60, tr('1 час', '1 hour')],
];

/** Escalation: the agent repeats the push while the problem lasts. */
function RemindersSection() {
  const { repeatMin } = useSettings();
  const { syncing, apply } = useNotifySync();
  return (
    <ListSection
      header={tr('Напоминания', 'Reminders')}
      footer={tr(
        'Пока проблема не решена, сервер повторяет уведомление с этим интервалом (не больше 24 раз). В режиме обслуживания молчит. Нужен агент 0.3.0+.',
        'While a problem persists, the server repeats the notification at this interval (up to 24 times). Silent in maintenance mode. Needs agent 0.3.0+.',
      )}>
      <ListRow
        icon={{
          ios: 'bell.badge.fill',
          android: 'notification_important',
          web: 'notification_important',
        }}
        iconColor="#FF3B30"
        title={tr('Повторять, если не решено', 'Repeat until resolved')}
        right={syncing ? <ActivityIndicator /> : undefined}
      />
      <View style={styles.padded}>
        <Segmented
          value={repeatMin}
          options={REPEAT_OPTIONS}
          onChange={(v) => apply({ repeatMin: v }, tr('Напоминания', 'Reminders'))}
        />
      </View>
    </ListSection>
  );
}

const DIGEST_TIMES = ['08:00', '09:00', '12:00', '20:00'];
const WEEKDAYS: [string, string][] = [
  ['mon', tr('Пн', 'Mon')],
  ['tue', tr('Вт', 'Tue')],
  ['wed', tr('Ср', 'Wed')],
  ['thu', tr('Чт', 'Thu')],
  ['fri', tr('Пт', 'Fri')],
  ['sat', tr('Сб', 'Sat')],
  ['sun', tr('Вс', 'Sun')],
];

/** Daily / weekly digest, sent by each server's agent as a silent push. */
function DigestSection() {
  const theme = useTheme();
  const { digest: d } = useSettings();
  const { syncing, apply } = useNotifySync();
  const [sending, setSending] = useBusyState(false, 'Digest.sending');
  const change = (patch: Partial<typeof d>) =>
    apply({ digest: { ...d, ...patch } }, tr('Сводка', 'Digest'));

  const testNow = async () => {
    setSending(true);
    try {
      const r = await sendDigestNow();
      notify(
        tr('Сводка отправлена', 'Digest sent'),
        tr(
          `${r.ok} из ${r.total} ${pl(r.total, 'сервера', 'серверов', 'серверов', 'server', 'servers')} — придёт тихим уведомлением.`,
          `${r.ok} of ${r.total} ${pl(r.total, 'сервера', 'серверов', 'серверов', 'server', 'servers')} — it will arrive as a silent notification.`,
        ),
      );
    } catch (e) {
      notify(tr('Не отправлено', 'Not sent'), e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  return (
    <ListSection
      header={tr('Сводка', 'Digest')}
      footer={tr(
        'Тихое уведомление от каждого сервера: сколько было алертов, что не решено, CPU, память, диск, контейнеры, трафик, аптайм. Время — по часовому поясу телефона. Нужен агент 0.3.0+.',
        'A silent notification from each server: how many alerts there were, what is unresolved, CPU, memory, disk, containers, traffic, uptime. Time follows the phone’s time zone. Needs agent 0.3.0+.',
      )}>
      <ListRow
        icon={{ ios: 'doc.text.fill', android: 'summarize', web: 'summarize' }}
        iconColor="#30B0C7"
        title={tr('Присылать сводку', 'Send digest')}
        right={syncing ? <ActivityIndicator /> : undefined}
      />
      <View style={[styles.padded, { gap: 10 }]}>
        <Segmented
          value={d.every}
          options={[
            ['off', tr('Нет', 'Off')],
            ['day', tr('Каждый день', 'Daily')],
            ['week', tr('Раз в неделю', 'Weekly')],
          ]}
          onChange={(every) => change({ every })}
        />
        {d.every !== 'off' && (
          <>
            <ThemedText type="small" style={{ color: theme.textSecondary }}>
              {tr('Время', 'Time')}
            </ThemedText>
            <Segmented
              value={d.at}
              options={DIGEST_TIMES.map((t) => [t, t] as [string, string])}
              onChange={(at) => change({ at })}
            />
          </>
        )}
        {d.every === 'week' && (
          <>
            <ThemedText type="small" style={{ color: theme.textSecondary }}>
              {tr('День', 'Day')}
            </ThemedText>
            <Segmented
              value={d.weekday}
              options={WEEKDAYS}
              onChange={(weekday) => change({ weekday })}
            />
          </>
        )}
      </View>
      <ListRow
        icon={{ ios: 'paperplane.fill', android: 'send', web: 'send' }}
        iconColor="#0A84FF"
        title={tr('Прислать сводку сейчас', 'Send digest now')}
        titleColor={theme.accent}
        onPress={sending ? undefined : testNow}
        right={sending ? <ActivityIndicator /> : undefined}
      />
    </ListSection>
  );
}
