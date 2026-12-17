import { router } from 'expo-router';
import Constants from 'expo-constants';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState, useSyncExternalStore } from 'react';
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
} from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { TransferSection } from '@/components/transfer-section';
import { PinFlow, type PinFlowMode } from '@/components/pin-flow';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, notify } from '@/components/ui';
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
import { plural } from '@/lib/format';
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

const THEMES: [ThemeMode, string][] = [
  ['auto', 'Авто'],
  ['light', 'Светлая'],
  ['dark', 'Тёмная'],
];

export default function SettingsScreen() {
  const theme = useTheme();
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
    await showLocalNotification(
      '🔔 Проверка уведомлений',
      'Если вы это видите, уведомления работают.',
    );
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

  const updateAll = () => {
    const list = servers.filter((s) => s.host !== 'demo');
    if (!list.length) return;
    Alert.alert(
      'Обновить агент на всех серверах?',
      `${latest ? `Версия ${latest} с GitHub. ` : ''}Серверы с последней версией и без агента пропускаются.`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Обновить',
          onPress: async () => {
            setUpdating(`0 из ${list.length}`);
            const results = await updateAgents(list, {
              onProgress: (done, total) => setUpdating(`${done} из ${total}`),
            });
            setUpdating(null);
            Alert.alert('Агент', describeResults(results) || 'Готово');
          },
        },
      ],
    );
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
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  };

  const version = Constants.expoConfig?.version ?? '—';
  const muted = servers.filter((s) => isMuted(s)).length;

  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic">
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
            Версия {version} · {servers.length}{' '}
            {plural(servers.length, 'сервер', 'сервера', 'серверов')}
          </ThemedText>
          <View style={styles.tags}>
            <Tag
              icon={
                settings.pinEnabled
                  ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                  : { ios: 'lock.open', android: 'lock_open', web: 'lock_open' }
              }
              text={settings.pinEnabled ? 'Защищено' : 'Без код-пароля'}
              color={settings.pinEnabled ? theme.success : theme.warning}
            />
            <Tag
              icon={
                background
                  ? { ios: 'bell.fill', android: 'notifications', web: 'notifications' }
                  : { ios: 'bell.slash', android: 'notifications_off', web: 'notifications_off' }
              }
              text={background ? 'Фон вкл.' : 'Фон выкл.'}
              color={background ? theme.success : theme.textSecondary}
            />
          </View>
        </View>
      </View>

      <ListSection header="Оформление">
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
        header="Обновление данных"
        footer="Как часто обновляются карточки серверов, которые видны на экране. Остальные проверяются реже, раз в 30 секунд. Меньше интервал — свежее данные, но больше трафика и заряда.">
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
        footer="Что именно присылать, настраивается для каждого сервера на экране «Алерты».">
        <ListRow
          icon={{ ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' }}
          iconColor={theme.danger}
          title="Фоновая проверка"
          subtitle="примерно раз в 15 мин, когда разрешит iOS"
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
          subtitle="проверить, что уведомления приходят"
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
            title="Серверы без уведомлений"
            subtitle="выключены или на обслуживании"
            right={<Value text={String(muted)} />}
          />
        )}
        {Platform.OS !== 'web' && (
          <ListRow
            icon={{ ios: 'gear', android: 'settings', web: 'settings' }}
            iconColor="#8E8E93"
            title="Разрешения в настройках телефона"
            onPress={() => Linking.openSettings()}
            chevron
          />
        )}
      </ListSection>

      <TransferSection />
      <QuietHoursSection />
      <RemindersSection />
      <DigestSection />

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
            subtitle={settings.pinEnabled ? 'при запуске и возврате в приложение' : 'выключен'}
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

      <ListSection footer="Что и когда делалось с этого телефона на серверах.">
        <ListRow
          icon={{ ios: 'terminal.fill', android: 'terminal', web: 'terminal' }}
          iconColor="#34C759"
          title="Команды"
          subtitle="сохранённые команды для серверов"
          chevron
          onPress={() => router.push('/snippets')}
        />
        <ListRow
          icon={{ ios: 'list.bullet.rectangle.fill', android: 'list_alt', web: 'list_alt' }}
          iconColor="#5856D6"
          title="Журнал действий"
          chevron
          onPress={() => router.push('/action-log')}
        />
      </ListSection>

      <ListSection
        header="Агент smagent"
        footer="Агент — небольшая программа на сервере: алерты, Docker, файрвол. При автообновлении приложение раз в несколько часов проверяет GitHub и обновляет агент там, где он уже установлен. На сервер, где агента нет, он сам не ставится.">
        <ListRow
          icon={{ ios: 'arrow.triangle.2.circlepath', android: 'autorenew', web: 'autorenew' }}
          iconColor="#34C759"
          title="Обновлять автоматически"
          subtitle={latest ? `последняя версия ${latest}` : 'когда выходит новая версия'}
          right={
            <Switch
              value={settings.autoUpdateAgent}
              onValueChange={(autoUpdateAgent) => updateSettings({ autoUpdateAgent })}
            />
          }
        />
        <ListRow
          icon={{ ios: 'arrow.down.circle.fill', android: 'system_update', web: 'system_update' }}
          iconColor="#007AFF"
          title="Обновить на всех серверах"
          titleColor={theme.accent}
          subtitle={updating ? `обновление: ${updating}` : 'проверить и обновить сейчас'}
          onPress={updating ? undefined : updateAll}
          right={updating ? <ActivityIndicator /> : undefined}
        />
      </ListSection>

      <PhoneKeySection />

      <ListSection
        header="Конфиденциальность"
        footer="Удобно для скриншотов и показа экрана. В форме редактирования сервера адрес виден полностью.">
        <ListRow
          icon={{ ios: 'eye.slash.fill', android: 'visibility_off', web: 'visibility_off' }}
          iconColor="#5856D6"
          title="Скрывать IP и хосты"
          subtitle="•••.•••.•••.87 и w•••.com"
          right={
            <Switch
              value={settings.hideAddresses}
              onValueChange={(hideAddresses) => updateSettings({ hideAddresses })}
            />
          }
        />
      </ListSection>

      <ListSection
        header="Подключения"
        footer="На каждый сервер одно SSH-соединение, его используют все экраны. Закройте все, если что-то зависло — экраны переподключатся сами.">
        <ListRow
          icon={{ ios: 'network', android: 'lan', web: 'lan' }}
          iconColor="#5856D6"
          title="Открыто SSH-соединений"
          right={<Value text={String(connections)} />}
        />
        <ListRow
          icon={{ ios: 'xmark.circle.fill', android: 'link_off', web: 'link_off' }}
          iconColor={theme.warning}
          title="Закрыть все соединения"
          titleColor={connections ? theme.danger : undefined}
          onPress={connections ? resetConnections : undefined}
        />
      </ListSection>

      <ListSection header="О приложении">
        <ListRow
          icon={{ ios: 'chevron.left.forwardslash.chevron.right', android: 'code', web: 'code' }}
          iconColor="#24292F"
          title="Исходный код на GitHub"
          subtitle="приложение и агент smagent"
          onPress={() => Linking.openURL(`https://github.com/${AGENT_REPO}`)}
          chevron
        />
      </ListSection>
      <ThemedText style={[styles.bottom, { color: theme.textSecondary }]}>
        ServerMonitor {version}
      </ThemedText>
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
  const [creating, setCreating] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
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
        { text: 'Отмена', style: 'cancel' as const, onPress: () => resolve(null) },
      ]),
    );

  const replace = async () => {
    const n = usage?.installed ?? 0;
    const choice = await ask(
      'Заменить ключ?',
      n
        ? `Новый ключ добавится на ${n} ${plural(n, 'сервер', 'сервера', 'серверов')}, где есть текущий, и вход с ним будет проверен. Если на каком-то сервере не получится, он продолжит входить со старым ключом — доступ не пропадёт.`
        : 'Создастся новый ключ. Текущий ни на один сервер не добавлен.',
      n
        ? [
            { text: 'Заменить и отозвать старый', value: 'revoke' },
            { text: 'Заменить, старый оставить', value: 'keep' },
          ]
        : [{ text: 'Заменить', value: 'keep' }],
    );
    if (!choice) return;
    setWorking('Создаю новый ключ…');
    try {
      const results = await rotateDeviceKey(servers, {
        revokeOld: choice === 'revoke',
        onProgress: setWorking,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      if (results.length) notify('Ключ заменён', describeKeyResults(results));
    } catch (e) {
      notify('Не удалось заменить ключ', e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(null);
    }
  };

  const remove = async () => {
    if (usage?.login) {
      notify(
        'Ключ используется',
        `Этим ключом приложение входит на ${usage.login} ${plural(usage.login, 'сервер', 'сервера', 'серверов')}. Сначала переключите там вход на пароль («Изменить» → Вход) или замените ключ.`,
      );
      return;
    }
    const n = usage?.installed ?? 0;
    const choice = await ask(
      'Удалить ключ?',
      'Приватная часть исчезнет с телефона навсегда, восстановить её нельзя.' +
        (n
          ? ` Ключ добавлен на ${n} ${plural(n, 'сервер', 'сервера', 'серверов')} — его можно сразу отозвать там.`
          : ''),
      n
        ? [
            { text: `Удалить и отозвать с ${n}`, value: 'revoke', destructive: true },
            { text: 'Удалить только с телефона', value: 'local', destructive: true },
          ]
        : [{ text: 'Удалить', value: 'local', destructive: true }],
    );
    if (!choice) return;
    setWorking(choice === 'revoke' ? 'Отзываю ключ с серверов…' : 'Удаляю…');
    try {
      const results = await deleteDeviceKey(servers, { revoke: choice === 'revoke' });
      if (results.length) notify('Ключ удалён', describeKeyResults(results));
    } catch (e) {
      notify('Не удалось удалить ключ', e instanceof Error ? e.message : String(e));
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
      notify('Не удалось создать ключ', e instanceof Error ? e.message : String(e));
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
      header="SSH-ключ этого телефона"
      footer={
        key
          ? 'На сервер ключ добавляется кнопкой «Добавить SSH-ключ на сервер» на экране сервера. Приватная часть не покидает телефон; копируется и отправляется только публичная.'
          : 'Ключ Ed25519 создаётся на телефоне и хранится в защищённом хранилище. Им можно входить на серверы вместо пароля.'
      }>
      {key ? (
        <>
          <ListRow
            icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
            iconColor="#FF9500"
            title="Ed25519"
            subtitle={`${key.fingerprint.replace('SHA256:', '').slice(0, 16)}… · создан ${new Date(key.createdAt).toLocaleDateString('ru-RU')}${
              usage
                ? ` · на ${usage.installed} ${plural(usage.installed, 'сервере', 'серверах', 'серверах')}${usage.login ? `, вход на ${usage.login}` : ''}`
                : ''
            }`}
          />
          <ListRow
            icon={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
            iconColor="#007AFF"
            title="Скопировать публичный ключ"
            titleColor={theme.accent}
            onPress={copy}
          />
          <ListRow
            icon={{ ios: 'square.and.arrow.up', android: 'share', web: 'share' }}
            iconColor="#34C759"
            title="Отправить публичный ключ"
            titleColor={theme.accent}
            onPress={share}
          />
          <ListRow
            icon={{ ios: 'arrow.triangle.2.circlepath', android: 'autorenew', web: 'autorenew' }}
            iconColor="#5856D6"
            title="Заменить ключ"
            titleColor={theme.accent}
            subtitle={working ?? 'новый ключ на все серверы, где есть этот'}
            onPress={working ? undefined : replace}
            right={working ? <ActivityIndicator /> : undefined}
          />
          <ListRow
            icon={{ ios: 'trash.fill', android: 'delete', web: 'delete' }}
            iconColor="#FF3B30"
            title="Удалить ключ"
            titleColor={theme.danger}
            onPress={working ? undefined : remove}
          />
        </>
      ) : (
        <ListRow
          icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
          iconColor="#FF9500"
          title="Создать ключ"
          titleColor={theme.accent}
          subtitle={creating ? 'создаю…' : 'один раз для всех серверов'}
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
        'Тихие часы',
        `Применено на ${r.ok} из ${r.total} ${plural(r.total, 'сервера', 'серверов', 'серверов')}. На остальных нужен агент 0.2.7 или новее и включённые push-уведомления.`,
      );
  };

  return (
    <ListSection
      header="Тихие часы"
      footer="Ночью алерты приходят без звука и не будят экран — кроме важных: заполнен диск, кончилась память, упал контейнер или сервис. Работает и с закрытым приложением: время хранит агент на каждом сервере (нужна версия 0.2.7+).">
      <ListRow
        icon={{ ios: 'moon.fill', android: 'bedtime', web: 'bedtime' }}
        iconColor="#5856D6"
        title="Тихие часы"
        subtitle={q.enabled ? `с ${q.start} до ${q.end}` : 'выключены'}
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
            Начало
          </ThemedText>
          <Segmented
            value={q.start}
            options={QUIET_STARTS.map((t) => [t, t] as [string, string])}
            onChange={(start) => change({ start })}
          />
          <ThemedText type="small" style={{ color: theme.textSecondary }}>
            Конец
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
        `Применено на ${r.ok} из ${r.total} ${plural(r.total, 'сервера', 'серверов', 'серверов')}.${
          r.old
            ? ` Нужен агент ${NOTIFY_MIN_AGENT} или новее — обновите его в разделе «Агент».`
            : ''
        } Нужны и включённые push-уведомления.`,
      );
  };
  return { syncing, apply };
}

const REPEAT_OPTIONS: [number, string][] = [
  [0, 'Нет'],
  [15, '15 мин'],
  [30, '30 мин'],
  [60, '1 час'],
];

/** Escalation: the agent repeats the push while the problem lasts. */
function RemindersSection() {
  const { repeatMin } = useSettings();
  const { syncing, apply } = useNotifySync();
  return (
    <ListSection
      header="Напоминания"
      footer="Пока проблема не решена, сервер повторяет уведомление с этим интервалом (не больше 24 раз). В режиме обслуживания молчит. Нужен агент 0.3.0+.">
      <ListRow
        icon={{
          ios: 'bell.badge.fill',
          android: 'notification_important',
          web: 'notification_important',
        }}
        iconColor="#FF3B30"
        title="Повторять, если не решено"
        right={syncing ? <ActivityIndicator /> : undefined}
      />
      <View style={styles.padded}>
        <Segmented
          value={repeatMin}
          options={REPEAT_OPTIONS}
          onChange={(v) => apply({ repeatMin: v }, 'Напоминания')}
        />
      </View>
    </ListSection>
  );
}

const DIGEST_TIMES = ['08:00', '09:00', '12:00', '20:00'];
const WEEKDAYS: [string, string][] = [
  ['mon', 'Пн'],
  ['tue', 'Вт'],
  ['wed', 'Ср'],
  ['thu', 'Чт'],
  ['fri', 'Пт'],
  ['sat', 'Сб'],
  ['sun', 'Вс'],
];

/** Daily / weekly digest, sent by each server's agent as a silent push. */
function DigestSection() {
  const theme = useTheme();
  const { digest: d } = useSettings();
  const { syncing, apply } = useNotifySync();
  const [sending, setSending] = useState(false);
  const change = (patch: Partial<typeof d>) => apply({ digest: { ...d, ...patch } }, 'Сводка');

  const testNow = async () => {
    setSending(true);
    try {
      const r = await sendDigestNow();
      notify(
        'Сводка отправлена',
        `${r.ok} из ${r.total} ${plural(r.total, 'сервера', 'серверов', 'серверов')} — придёт тихим уведомлением.`,
      );
    } catch (e) {
      notify('Не отправлено', e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  return (
    <ListSection
      header="Сводка"
      footer="Тихое уведомление от каждого сервера: сколько было алертов, что не решено, CPU, память, диск, контейнеры, трафик, аптайм. Время — по часовому поясу телефона. Нужен агент 0.3.0+.">
      <ListRow
        icon={{ ios: 'doc.text.fill', android: 'summarize', web: 'summarize' }}
        iconColor="#30B0C7"
        title="Присылать сводку"
        right={syncing ? <ActivityIndicator /> : undefined}
      />
      <View style={[styles.padded, { gap: 10 }]}>
        <Segmented
          value={d.every}
          options={[
            ['off', 'Нет'],
            ['day', 'Каждый день'],
            ['week', 'Раз в неделю'],
          ]}
          onChange={(every) => change({ every })}
        />
        {d.every !== 'off' && (
          <>
            <ThemedText type="small" style={{ color: theme.textSecondary }}>
              Время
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
              День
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
        title="Прислать сводку сейчас"
        titleColor={theme.accent}
        onPress={sending ? undefined : testNow}
        right={sending ? <ActivityIndicator /> : undefined}
      />
    </ListSection>
  );
}
