import { SymbolView } from 'expo-symbols';
import { router, Stack } from 'expo-router';
import { useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  TextInput,
  useColorScheme,
  View,
} from 'react-native';

import { EmptyServers } from '@/components/empty-servers';
import { FleetSummary } from '@/components/fleet-summary';
import { ServerCard } from '@/components/server-card';
import { ThemedText } from '@/components/themed-text';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { refreshMonitors, serverHealth, useFleetStates } from '@/lib/monitor';
import { useServers, type Server } from '@/lib/servers';
import { openConnectionCount, subscribeConnections } from '@/lib/ssh/connection-manager';

/** Search and the problems filter appear once the list stops fitting on one screen. */
const TOOLS_FROM = 4;

type Filter = 'all' | 'problems';

export default function ServersScreen() {
  const { servers, loaded } = useServers();
  const theme = useTheme();
  const scheme = useColorScheme();
  const openConnections = useSyncExternalStore(
    subscribeConnections,
    openConnectionCount,
    openConnectionCount,
  );
  const states = useFleetStates(servers.map((s) => s.id));
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [refreshing, setRefreshing] = useState(false);

  const problemIds = new Set(
    servers
      .filter((_, i) => {
        const h = serverHealth(states[i]);
        return h === 'offline' || h === 'hot';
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

  const onRefresh = async () => {
    setRefreshing(true);
    await refreshMonitors();
    setRefreshing(false);
  };

  const fieldBg = scheme === 'dark' ? 'rgba(118,118,128,0.24)' : 'rgba(118,118,128,0.12)';

  const header = (
    <View style={styles.headerBlock}>
      <View style={styles.titleRow}>
        <ThemedText style={styles.title}>Серверы</ThemedText>
        <View style={styles.headerButtons}>
          <Pressable
            accessibilityLabel="Настройки"
            hitSlop={8}
            onPress={() => router.push('/settings')}
            style={({ pressed }) => [
              styles.addButton,
              { backgroundColor: theme.backgroundElement },
              pressed && styles.pressed,
            ]}>
            <SymbolView
              name={{ ios: 'gearshape', android: 'settings', web: 'settings' }}
              size={20}
              weight="medium"
              tintColor={theme.accent}
            />
          </Pressable>
          <Pressable
            accessibilityLabel="Добавить сервер"
            hitSlop={8}
            onPress={() => router.push('/add-server')}
            style={({ pressed }) => [
              styles.addButton,
              { backgroundColor: theme.backgroundElement },
              pressed && styles.pressed,
            ]}>
            <SymbolView
              name={{ ios: 'plus', android: 'add', web: 'add' }}
              size={20}
              weight="semibold"
              tintColor={theme.accent}
            />
          </Pressable>
        </View>
      </View>

      {servers.length > 0 && <FleetSummary servers={servers} states={states} connections={openConnections} />}

      {showTools && (
        <>
          <View style={[styles.search, { backgroundColor: fieldBg }]}>
            <SymbolView
              name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
              size={17}
              tintColor={theme.textSecondary}
            />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Поиск по имени или адресу"
              placeholderTextColor={theme.textSecondary}
              style={[styles.searchInput, { color: theme.text }]}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              returnKeyType="search"
            />
          </View>
          <View style={[styles.segmented, { backgroundColor: fieldBg }]}>
            {(
              [
                ['all', `Все · ${servers.length}`],
                ['problems', `Проблемы · ${problemIds.size}`],
              ] as const
            ).map(([key, label]) => {
              const active = filter === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setFilter(key)}
                  style={[
                    styles.segment,
                    active && [styles.segmentActive, { backgroundColor: theme.backgroundElement }],
                  ]}>
                  <ThemedText
                    type="small"
                    style={[
                      styles.segmentText,
                      active && styles.segmentTextActive,
                      key === 'problems' && problemIds.size > 0 && { color: theme.danger },
                    ]}>
                    {label}
                  </ThemedText>
                </Pressable>
              );
            })}
          </View>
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
      <FlatList<Server>
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        data={loaded ? visible : []}
        keyExtractor={(s) => s.id}
        renderItem={({ item }) => <ServerCard server={item} />}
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
          servers.length > 0 && Platform.OS !== 'web' ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.footer}>
              Удерживайте карточку, чтобы изменить или удалить сервер
            </ThemedText>
          ) : undefined
        }
        refreshControl={
          servers.length > 0 ? (
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
          ) : undefined
        }
        // Cards off screen unmount and stop polling: only visible servers hold SSH connections.
        initialNumToRender={6}
        maxToRenderPerBatch={4}
        windowSize={5}
      />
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
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 10,
    paddingHorizontal: 8,
    height: 38,
  },
  searchInput: { flex: 1, fontSize: 17, paddingVertical: 0 },
  segmented: { flexDirection: 'row', borderRadius: 9, padding: 2 },
  segment: { flex: 1, alignItems: 'center', paddingVertical: 6, borderRadius: 7 },
  segmentActive: {
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  segmentText: { fontSize: 13, lineHeight: 18, fontWeight: '500' },
  segmentTextActive: { fontWeight: '600' },
  sectionHeader: { fontSize: 13, lineHeight: 18, paddingHorizontal: Spacing.three, marginTop: Spacing.two, marginBottom: -Spacing.two },
  separator: { height: Spacing.two + 4 },
  loader: { marginTop: Spacing.five },
  nothing: { paddingVertical: Spacing.five },
  center: { textAlign: 'center' },
  footer: { fontSize: 13, lineHeight: 18, textAlign: 'center', marginTop: Spacing.three },
});
