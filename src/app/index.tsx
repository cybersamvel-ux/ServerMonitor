import { router } from 'expo-router';
import { useSyncExternalStore } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ServerCard } from '@/components/server-card';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { addServer, useServers } from '@/lib/servers';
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
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic">
      <View style={styles.inner}>
        <View style={styles.header}>
          <ThemedText type="small" themeColor="textSecondary">
            Открытых SSH-соединений: {openConnections}
          </ThemedText>
          <Button title="+ Добавить" onPress={() => router.push('/add-server')} />
        </View>

        {!loaded ? (
          <ActivityIndicator style={styles.loader} />
        ) : servers.length === 0 ? (
          <ThemedView type="backgroundElement" style={styles.empty}>
            <ThemedText type="default">Пока нет серверов</ThemedText>
            <ThemedText type="small" themeColor="textSecondary" style={styles.center}>
              Добавьте свой Linux-сервер по SSH (пароль или ключ) или посмотрите, как всё
              работает, на демо-сервере.
            </ThemedText>
            <View style={styles.emptyActions}>
              <Button title="Добавить сервер" onPress={() => router.push('/add-server')} />
              <Button
                title="Демо-сервер"
                variant="secondary"
                onPress={() =>
                  addServer({
                    name: 'Demo VPS',
                    host: 'demo',
                    port: 22,
                    username: 'demo',
                    authType: 'password',
                  })
                }
              />
            </View>
          </ThemedView>
        ) : (
          servers.map((s) => <ServerCard key={s.id} server={s} />)
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { flexDirection: 'row', justifyContent: 'center', paddingVertical: Spacing.three },
  inner: { flex: 1, maxWidth: MaxContentWidth, paddingHorizontal: Spacing.three, gap: Spacing.three },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  loader: { marginTop: Spacing.five },
  empty: {
    borderRadius: Spacing.three,
    padding: Spacing.four,
    alignItems: 'center',
    gap: Spacing.two,
  },
  center: { textAlign: 'center' },
  emptyActions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, marginTop: Spacing.two },
});
