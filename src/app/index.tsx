import * as Haptics from 'expo-haptics';
import { router, Stack } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import Animated, {
  FadeIn,
  FadeOut,
  LayoutAnimationConfig,
  LinearTransition,
  useAnimatedScrollHandler,
  useSharedValue,
} from 'react-native-reanimated';

import { AgentUpdateBanner } from '@/components/agent-update-banner';
import { showMaintenanceSheet } from '@/components/maintenance';
import { EmptyServers } from '@/components/empty-servers';
import { HomeHeader, LargeTitle, useHeaderHeight } from '@/components/home-header';
import { FleetSummary } from '@/components/fleet-summary';
import { SegmentedControl } from '@/components/segmented-control';
import { ServerCard } from '@/components/server-card';
import { ThemedText } from '@/components/themed-text';
import { Chip } from '@/components/ui';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  describeResults,
  latestAgentVersion,
  maybeAutoUpdateAgents,
  agentOutdated,
  updateAgents,
  useLatestAgentVersion,
} from '@/lib/agent-update';
import { plural } from '@/lib/format';
import { refreshMonitors, serverHealth, useFleetStates, useWatchServers } from '@/lib/monitor';
import {
  describeKeyResults,
  installDeviceKeyMany,
  loadDeviceKey,
  switchManyToDeviceKey,
} from '@/lib/device-key';
import { deleteSecret } from '@/lib/secrets';
import {
  allTags,
  ordered,
  removeServer,
  serversReady,
  useServers,
  type Server,
} from '@/lib/servers';
import { getSettings, settingsReady, useSettings } from '@/lib/settings';
import { openConnectionCount, subscribeConnections } from '@/lib/ssh/connection-manager';
import { describeBulk, upgradeMany } from '@/lib/updates';

/** Search and the problems filter appear once the list stops fitting on one screen. */
const TOOLS_FROM = 4;

type Filter = 'all' | 'problems';

const isIOS = Platform.OS === 'ios';

export default function ServersScreen() {
  const { servers, loaded } = useServers();
  const theme = useTheme();
  const openConnections = useSyncExternalStore(
    subscribeConnections,
    openConnectionCount,
    openConnectionCount,
  );
  const ids = servers.map((s) => s.id);
  const states = useFleetStates(ids);
  const { refreshSeconds } = useSettings();
  // Off-screen servers: slower background polling keeps the summary and filter honest.
  useWatchServers(ids, Math.max(refreshSeconds * 3, 30) * 1000);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [tag, setTag] = useState<string | null>(null);
  const tagList = allTags(servers);
  const activeTag = tag && tagList.includes(tag) ? tag : null;
  const [refreshing, setRefreshing] = useState(false);
  // null = normal mode; a set = bulk selection.
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [bulk, setBulk] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const selecting = selected != null;

  // Automatic agent update (if on in settings): on launch and when the app comes back.
  useEffect(() => {
    const run = () =>
      Promise.all([serversReady, settingsReady]).then(() => maybeAutoUpdateAgents());
    run();
    const sub = AppState.addEventListener('change', (s) => s === 'active' && run());
    return () => sub.remove();
  }, []);

  const startSelect = (first?: string) => {
    if (Platform.OS !== 'web') Haptics.selectionAsync();
    setSelected(new Set(first ? [first] : []));
  };
  const toggleSelect = (sid: string) =>
    setSelected((cur) => {
      const next = new Set(cur ?? []);
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });
  const chosen = servers.filter((s) => selected?.has(s.id));
  const n = chosen.length;
  const nServers = `${n} ${plural(n, 'сервер', 'сервера', 'серверов')}`;

  const latestAgent = useLatestAgentVersion();
  const outdated = servers.filter((s, i) =>
    agentOutdated(states[i]?.metrics?.agentVersion, latestAgent),
  );
  const updateOutdated = async () => {
    const total = outdated.length;
    setBulk(`Обновляю агент: 0 из ${total}`);
    const results = await updateAgents(outdated, {
      onProgress: (done, all) => setBulk(`Обновляю агент: ${done} из ${all}`),
    });
    setBulk(null);
    const failed = results.filter((r) => r.outcome.kind === 'error');
    if (failed.length) Alert.alert('Агент', describeResults(results) || 'Готово');
    else if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  const bulkUpdate = async () => {
    const latest = await latestAgentVersion(true);
    const go = async (install: boolean) => {
      setBulk(`Обновление агента: 0 из ${n}`);
      const results = await updateAgents(chosen, {
        install,
        onProgress: (done, total) => setBulk(`Обновление агента: ${done} из ${total}`),
      });
      setBulk(null);
      setSelected(null);
      Alert.alert('Агент', describeResults(results) || 'Готово');
    };
    Alert.alert(
      `Обновить агент на ${nServers}?`,
      `${latest ? `Будет установлена версия ${latest} с GitHub. ` : ''}Где агент уже последней версии, ничего не изменится.`,
      [
        { text: 'Обновить', onPress: () => go(false) },
        { text: 'Обновить и установить, где нет', onPress: () => go(true) },
        { text: 'Отмена', style: 'cancel' },
      ],
    );
  };

  const bulkKey = async () => {
    const targets = chosen.filter((s) => s.host !== 'demo');
    if (!targets.length) return;
    const t = `${targets.length} ${plural(targets.length, 'сервер', 'сервера', 'серверов')}`;
    const hasKey = !!(await loadDeviceKey());
    const ok = await new Promise<boolean>((resolve) =>
      Alert.alert(
        `Добавить SSH-ключ на ${t}?`,
        `${hasKey ? '' : 'Сначала будет создан ключ этого телефона (Ed25519). '}Публичная часть допишется в ~/.ssh/authorized_keys, существующие ключи не меняются. На каждом сервере вход с ключом будет проверен. Как приложение входит сейчас — не изменится.`,
        [
          { text: 'Отмена', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Добавить', onPress: () => resolve(true) },
        ],
      ),
    );
    if (!ok) return;
    setBulk(`SSH-ключ: 0 из ${targets.length}`);
    try {
      const results = await installDeviceKeyMany(targets, (done, all) =>
        setBulk(`SSH-ключ: ${done} из ${all}`),
      );
      setBulk(null);
      setSelected(null);
      const onPassword = results.filter((r) => r.ok && r.server.authType === 'password');
      const summary = describeKeyResults(results);
      if (!onPassword.length) {
        Alert.alert('SSH-ключ', summary);
        return;
      }
      const m = `${onPassword.length} ${plural(onPassword.length, 'сервер', 'сервера', 'серверов')}`;
      Alert.alert(
        'SSH-ключ',
        `${summary}\n\nПерейти на вход по ключу на ${m}, где сейчас пароль? Пароль останется сохранённым для sudo.`,
        [
          { text: 'Позже', style: 'cancel' },
          {
            text: 'Перейти',
            onPress: async () => {
              setBulk('Переключаю вход…');
              const sw = await switchManyToDeviceKey(onPassword.map((r) => r.server));
              setBulk(null);
              Alert.alert('Вход по ключу', describeKeyResults(sw));
            },
          },
        ],
      );
    } catch (e) {
      setBulk(null);
      Alert.alert('SSH-ключ', e instanceof Error ? e.message : String(e));
    }
  };

  const bulkPackages = (kind: 'upgrade-security' | 'upgrade-all') => {
    const safe = getSettings().safeUpdates;
    Alert.alert(
      kind === 'upgrade-all'
        ? `Обновить все пакеты на ${nServers}?`
        : `Обновления безопасности на ${nServers}?`,
      [
        'По 3 сервера одновременно; на каждом обновление идёт в фоне и не прервётся, если закрыть приложение.',
        safe
          ? 'Безопасный режим: проверка перед обновлением, копия /etc и версий пакетов, после — проверка входа по SSH (сломанный конфиг SSH вернётся из копии). Откатить можно на экране «Обновления» сервера.'
          : 'Безопасный режим выключен (его включают на экране «Обновления»).',
        'Серверы не перезагружаются.',
      ].join('\n\n'),
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Обновить',
          onPress: async () => {
            setBulk(`Пакеты: 0 из ${n}`);
            const results = await upgradeMany(chosen, kind, {
              safe,
              onProgress: (done, total) => setBulk(`Пакеты: ${done} из ${total}`),
            });
            setBulk(null);
            setSelected(null);
            Alert.alert('Обновление пакетов', describeBulk(results) || 'Готово');
          },
        },
      ],
    );
  };

  const bulkUpdateMenu = () => {
    const pick = (i: number) =>
      i === 0
        ? bulkUpdate()
        : i === 1
          ? bulkPackages('upgrade-security')
          : i === 2
            ? bulkPackages('upgrade-all')
            : undefined;
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: `Обновить ${nServers}`,
          options: ['Агент smagent', 'Пакеты: только безопасность', 'Пакеты: все', 'Отмена'],
          cancelButtonIndex: 3,
        },
        pick,
      );
    } else {
      Alert.alert(`Обновить ${nServers}`, undefined, [
        { text: 'Агент smagent', onPress: () => pick(0) },
        { text: 'Пакеты: безопасность', onPress: () => pick(1) },
        { text: 'Пакеты: все', onPress: () => pick(2) },
        { text: 'Отмена', style: 'cancel' },
      ]);
    }
  };

  const bulkMute = () => showMaintenanceSheet(chosen, setBulk);

  const bulkDelete = () =>
    Alert.alert(
      `Удалить ${nServers}?`,
      'Серверы и их пароли или ключи будут удалены из приложения. На самих серверах ничего не изменится — агент останется.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: () => {
            for (const s of chosen) {
              removeServer(s.id);
              deleteSecret(s.id).catch(() => {});
            }
            setSelected(null);
          },
        },
      ],
    );

  const problemIds = new Set(
    servers
      .filter((_, i) => {
        const h = serverHealth(states[i]);
        return h === 'offline' || h === 'critical' || h === 'warn';
      })
      .map((s) => s.id),
  );
  const showTools = servers.length >= TOOLS_FROM;
  const q = query.trim().toLowerCase();
  const visible = ordered(servers).filter(
    (s) =>
      (!showTools || filter === 'all' || problemIds.has(s.id)) &&
      (!activeTag || !!s.tags?.includes(activeTag)) &&
      (!q || `${s.name} ${s.host} ${s.username}`.toLowerCase().includes(q)),
  );

  const headerHeight = useHeaderHeight();
  // 0 when the list is at the top (iOS offsets start at -inset).
  const scrollY = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((e) => {
    scrollY.value = e.contentOffset.y + (isIOS ? headerHeight : 0);
  });

  const onRefresh = async () => {
    setRefreshing(true);
    // Pulling down also rechecks GitHub for a new agent release.
    await Promise.all([refreshMonitors(), latestAgentVersion(true)]);
    setRefreshing(false);
  };

  const header = (
    <View style={styles.headerBlock}>
      <LargeTitle title="Серверы" />

      {servers.length > 0 && (
        <FleetSummary servers={servers} states={states} connections={openConnections} />
      )}

      {servers.filter((s) => s.host !== 'demo').length > 1 && !selecting && (
        <Pressable
          onPress={() => router.push('/compare')}
          style={({ pressed }) => [styles.compareLink, pressed && { opacity: 0.6 }]}>
          <ThemedText type="small" style={{ color: theme.accent }}>
            Сравнить серверы за неделю ›
          </ThemedText>
        </Pressable>
      )}

      {outdated.length > 0 && !selecting && (
        <AgentUpdateBanner
          title={`Доступен агент ${latestAgent}`}
          subtitle={`Старая версия на ${outdated.length} ${plural(outdated.length, 'сервере', 'серверах', 'серверах')}: ${outdated
            .slice(0, 3)
            .map((s) => s.name)
            .join(', ')}${outdated.length > 3 ? '…' : ''}`}
          busy={bulk}
          onPress={updateOutdated}
        />
      )}

      {showTools && (
        <>
          <SegmentedControl
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: `Все · ${servers.length}` },
              {
                value: 'problems',
                label: `Проблемы · ${problemIds.size}`,
                color: problemIds.size > 0 ? theme.danger : undefined,
              },
            ]}
          />
        </>
      )}

      {tagList.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tags}>
          <Chip label="Все группы" active={!activeTag} onPress={() => setTag(null)} />
          {tagList.map((t) => (
            <Chip
              key={t}
              label={`${t} · ${servers.filter((s) => s.tags?.includes(t)).length}`}
              active={activeTag === t}
              onPress={() => setTag(activeTag === t ? null : t)}
            />
          ))}
        </ScrollView>
      )}

      {servers.length > 0 && !showTools && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.sectionHeader}>
          МОИ СЕРВЕРЫ
        </ThemedText>
      )}
    </View>
  );

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <HomeHeader
        scrollY={scrollY}
        title="Серверы"
        onSettings={() => router.push('/settings')}
        onAdd={() => router.push('/add-server')}
        onSelect={servers.length > 1 ? () => startSelect() : undefined}
        selection={
          selecting
            ? {
                count: n,
                total: visible.length,
                onToggleAll: () =>
                  setSelected(n === visible.length ? new Set() : new Set(visible.map((s) => s.id))),
                onDone: () => setSelected(null),
              }
            : null
        }
        search={
          showTools
            ? {
                active: searching,
                query,
                onChange: setQuery,
                onOpen: () => setSearching(true),
                onClose: () => {
                  setSearching(false);
                  setQuery('');
                },
              }
            : null
        }
      />
      {/* Cards present at first render don't fade in; later ones (filter, scroll) do. */}
      <LayoutAnimationConfig skipEntering>
        <Animated.FlatList<Server>
          style={{ backgroundColor: theme.background }}
          contentContainerStyle={[styles.content, !isIOS && { paddingTop: headerHeight }]}
          contentInsetAdjustmentBehavior="never"
          // iOS: inset keeps pull-to-refresh below the bar; Android uses padding instead.
          contentInset={isIOS ? { top: headerHeight } : undefined}
          contentOffset={isIOS ? { x: 0, y: -headerHeight } : undefined}
          scrollIndicatorInsets={isIOS ? { top: headerHeight } : undefined}
          onScroll={onScroll}
          scrollEventThrottle={16}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          data={loaded ? visible : []}
          keyExtractor={(s) => s.id}
          renderItem={({ item }) => (
            <Animated.View entering={FadeIn.duration(220)} exiting={FadeOut.duration(150)}>
              <ServerCard
                server={item}
                selecting={selecting}
                selected={!!selected?.has(item.id)}
                onToggleSelect={() => toggleSelect(item.id)}
                onStartSelect={servers.length > 1 ? () => startSelect(item.id) : undefined}
              />
            </Animated.View>
          )}
          // Cards that stay slide to their new place instead of jumping.
          itemLayoutAnimation={LinearTransition.duration(260)}
          ItemSeparatorComponent={Separator}
          ListHeaderComponent={header}
          ListEmptyComponent={
            !loaded ? (
              <ActivityIndicator style={styles.loader} />
            ) : servers.length === 0 ? (
              <EmptyServers />
            ) : (
              <View style={styles.nothing}>
                <ThemedText themeColor="textSecondary" style={styles.center}>
                  {filter === 'problems' && !q
                    ? 'Проблем нет: все проверенные серверы в порядке'
                    : 'Ничего не найдено'}
                </ThemedText>
              </View>
            )
          }
          ListFooterComponent={
            selecting ? (
              <View style={styles.barSpace} />
            ) : visible.length > 0 && Platform.OS !== 'web' ? (
              <ThemedText type="small" themeColor="textSecondary" style={styles.footer}>
                Удерживайте карточку, чтобы изменить или удалить сервер
              </ThemedText>
            ) : undefined
          }
          refreshControl={
            servers.length > 0 ? (
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                progressViewOffset={isIOS ? 0 : headerHeight}
              />
            ) : undefined
          }
          // Cards off screen unmount; their servers are still watched at a slower interval.
          initialNumToRender={6}
          maxToRenderPerBatch={4}
          windowSize={5}
        />
      </LayoutAnimationConfig>

      {selecting && (
        <View
          style={[
            styles.actionBar,
            { backgroundColor: theme.backgroundElement, bottom: insets.bottom + 10 },
          ]}>
          {bulk ? (
            <View style={styles.bulkRow}>
              <ActivityIndicator />
              <ThemedText style={styles.bulkText}>{bulk}</ThemedText>
            </View>
          ) : (
            <>
              <BarAction
                icon={{ ios: 'arrow.down.circle', android: 'system_update', web: 'system_update' }}
                label="Обновить"
                disabled={!n}
                onPress={bulkUpdateMenu}
              />
              {Platform.OS !== 'web' && (
                <BarAction
                  icon={{ ios: 'key', android: 'key', web: 'key' }}
                  label="SSH-ключ"
                  disabled={!n}
                  onPress={bulkKey}
                />
              )}
              <BarAction
                icon={{ ios: 'terminal', android: 'terminal', web: 'terminal' }}
                label="Команда"
                disabled={!n}
                onPress={() =>
                  router.push({
                    pathname: '/snippets',
                    params: { servers: chosen.map((s) => s.id).join(',') },
                  })
                }
              />
              <BarAction
                icon={{ ios: 'moon', android: 'bedtime', web: 'bedtime' }}
                label="Тишина"
                disabled={!n}
                onPress={bulkMute}
              />
              <BarAction
                icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                label="Удалить"
                color={theme.danger}
                disabled={!n}
                onPress={bulkDelete}
              />
            </>
          )}
        </View>
      )}
    </>
  );
}

function BarAction({
  icon,
  label,
  color,
  disabled,
  onPress,
}: {
  icon: SymbolViewProps['name'];
  label: string;
  color?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const c = color ?? theme.accent;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.barAction, { opacity: disabled ? 0.35 : pressed ? 0.6 : 1 }]}>
      <SymbolView name={icon} size={22} tintColor={c} />
      <ThemedText style={[styles.barLabel, { color: c }]} numberOfLines={1}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function Separator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  tags: { gap: 6, paddingVertical: 2 },
  compareLink: { alignSelf: 'flex-start', paddingVertical: 2 },
  content: {
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.five,
  },
  headerBlock: { gap: Spacing.three, marginBottom: Spacing.three },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: Spacing.two,
  },
  headerButtons: { flexDirection: 'row', gap: Spacing.two + 4 },
  title: { fontSize: 34, lineHeight: 41, fontWeight: '700' },
  addButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { opacity: 0.6 },
  sectionHeader: {
    fontSize: 13,
    lineHeight: 18,
    paddingHorizontal: Spacing.three,
    marginTop: Spacing.two,
    marginBottom: -Spacing.two,
  },
  separator: { height: Spacing.two + 4 },
  loader: { marginTop: Spacing.five },
  nothing: { paddingVertical: Spacing.five },
  center: { textAlign: 'center' },
  barSpace: { height: 90 },
  actionBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    borderRadius: 20,
    paddingVertical: 10,
    paddingHorizontal: 6,
    flexDirection: 'row',
    minHeight: 64,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  barAction: { flex: 1, alignItems: 'center', gap: 4 },
  barLabel: { fontSize: 11, lineHeight: 14, fontWeight: '600' },
  bulkRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  bulkText: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  footer: { fontSize: 13, lineHeight: 18, textAlign: 'center', marginTop: Spacing.three },
});
