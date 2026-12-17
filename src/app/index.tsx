import { SymbolView } from 'expo-symbols';
import { router, Stack } from 'expo-router';
import { useSyncExternalStore } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { EmptyServers } from '@/components/empty-servers';
import { FleetSummary } from '@/components/fleet-summary';
import { ServerCard } from '@/components/server-card';
import { ThemedText } from '@/components/themed-text';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useServers } from '@/lib/servers';
import { openConnectionCount, subscribeConnections } from '@/lib/ssh/connection-manager';

export default function ServersScreen() {
  const { servers, loaded } = useServers();
  const theme = useTheme();
  const openConnections = useSyncExternalStore(
    subscribeConnections,
    openConnectionCount,
    openConnectionCount,
  );

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="automatic">
        <View style={styles.inner}>
          <View style={styles.header}>
            <ThemedText style={styles.title}>Серверы</ThemedText>
            <Pressable
              accessibilityLabel="Добавить сервер"
              hitSlop={8}
              onPress={() => router.push('/add-server')}
              style={({ pressed }) => [
                styles.addButton,
                { backgroundColor: theme.accent },
                pressed && styles.pressed,
              ]}>
              <SymbolView
                name={{ ios: 'plus', android: 'add', web: 'add' }}
                size={18}
                weight="bold"
                tintColor="#ffffff"
              />
            </Pressable>
          </View>
          {!loaded ? (
            <ActivityIndicator style={styles.loader} />
          ) : servers.length === 0 ? (
            <EmptyServers />
          ) : (
            <>
              <FleetSummary servers={servers} />
              <View style={styles.sectionRow}>
                <ThemedText type="smallBold" themeColor="textSecondary" style={styles.section}>
                  ВСЕ СЕРВЕРЫ · {servers.length}
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary" style={styles.section}>
                  SSH-соединений: {openConnections}
                </ThemedText>
              </View>
              {servers.map((s) => (
                <ServerCard key={s.id} server={s} />
              ))}
              {Platform.OS !== 'web' && (
                <ThemedText type="small" themeColor="textSecondary" style={styles.hint}>
                  Удерживайте карточку, чтобы изменить или удалить сервер
                </ThemedText>
              )}
            </>
          )}
        </View>
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  content: { flexDirection: 'row', justifyContent: 'center', paddingBottom: Spacing.five },
  inner: {
    flex: 1,
    maxWidth: MaxContentWidth,
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.two,
    gap: Spacing.three,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: Spacing.two,
  },
  title: { fontSize: 34, lineHeight: 41, fontWeight: '700' },
  loader: { marginTop: Spacing.five },
  addButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { opacity: 0.7 },
  sectionRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: Spacing.one,
  },
  section: { fontSize: 12, lineHeight: 16, letterSpacing: 0.4 },
  hint: { textAlign: 'center', fontSize: 12, marginTop: Spacing.one },
});
