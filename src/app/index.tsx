import { router, Stack } from 'expo-router';
import { useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Platform,
  RefreshControl,
  StyleSheet,
  View,
} from 'react-native';

import Animated, {
  FadeIn,
  FadeOut,
  LayoutAnimationConfig,
  LinearTransition,
  useAnimatedScrollHandler,
  useSharedValue,
} from 'react-native-reanimated';

import { EmptyServers } from '@/components/empty-servers';
import { HomeHeader, LargeTitle, useHeaderHeight } from '@/components/home-header';
import { FleetSummary } from '@/components/fleet-summary';
import { SegmentedControl } from '@/components/segmented-control';
import { ServerCard } from '@/components/server-card';
import { ThemedText } from '@/components/themed-text';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { refreshMonitors, serverHealth, useFleetStates, useWatchServers } from '@/lib/monitor';
import { useServers, type Server } from '@/lib/servers';
import { useSettings } from '@/lib/settings';
import { openConnectionCount, subscribeConnections } from '@/lib/ssh/connection-manager';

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
  const [refreshing, setRefreshing] = useState(false);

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
  const visible = servers.filter(
    (s) =>
      (!showTools || filter === 'all' || problemIds.has(s.id)) &&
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
    await refreshMonitors();
    setRefreshing(false);
  };


  const header = (
    <View style={styles.headerBlock}>
      <LargeTitle title="Серверы" />

      {servers.length > 0 && (
        <FleetSummary servers={servers} states={states} connections={openConnections} />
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
              <ServerCard server={item} />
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
            visible.length > 0 && Platform.OS !== 'web' ? (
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
    </>
  );
}

function Separator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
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
  footer: { fontSize: 13, lineHeight: 18, textAlign: 'center', marginTop: Spacing.three },
});
