import { SymbolView } from 'expo-symbols';
import { router, Stack } from 'expo-router';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Switch, View } from 'react-native';

import { EmptyServers } from '@/components/empty-servers';
import { FleetSummary } from '@/components/fleet-summary';
import { ListRow, ListSection } from '@/components/grouped-list';
import { ServerCard } from '@/components/server-card';
import { ThemedText } from '@/components/themed-text';
import { notify } from '@/components/ui';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { loadAlertSettings, setBackgroundChecks } from '@/lib/background';
import { requestNotificationPermission } from '@/lib/notifications';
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

  const [background, setBackground] = useState<boolean | null>(null);
  useEffect(() => {
    loadAlertSettings().then((s) => setBackground(s.background));
  }, []);
  const toggleBackground = async (enabled: boolean) => {
    if (enabled && !(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления для приложения в настройках телефона.');
      return;
    }
    setBackground(enabled);
    await setBackgroundChecks(enabled);
  };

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

          {!loaded ? (
            <ActivityIndicator style={styles.loader} />
          ) : servers.length === 0 ? (
            <EmptyServers />
          ) : (
            <>
              <FleetSummary servers={servers} connections={openConnections} />

              <View style={styles.cards}>
                <ThemedText type="small" themeColor="textSecondary" style={styles.sectionHeader}>
                  {`МОИ СЕРВЕРЫ · ${servers.length}`}
                </ThemedText>
                {servers.map((s) => (
                  <ServerCard key={s.id} server={s} />
                ))}
                {Platform.OS !== 'web' && (
                  <ThemedText type="small" themeColor="textSecondary" style={styles.sectionFooter}>
                    Удерживайте карточку, чтобы изменить или удалить сервер.
                  </ThemedText>
                )}
              </View>

              <ListSection
                header="Уведомления"
                footer="Телефон сам проверяет серверы примерно раз в 15 минут (когда разрешит iOS) и при каждом открытии приложения. Правила алертов настраиваются на экране сервера.">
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
              </ListSection>

              <ListSection>
                <ListRow
                  icon={{ ios: 'plus', android: 'add', web: 'add' }}
                  iconColor={theme.accent}
                  title="Добавить сервер"
                  titleColor={theme.accent}
                  onPress={() => router.push('/add-server')}
                />
              </ListSection>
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
    gap: Spacing.four,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: Spacing.two,
    marginBottom: -Spacing.two,
  },
  title: { fontSize: 34, lineHeight: 41, fontWeight: '700' },
  addButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { opacity: 0.6 },
  loader: { marginTop: Spacing.five },
  cards: { gap: Spacing.two + 4 },
  sectionHeader: { fontSize: 13, lineHeight: 18, paddingHorizontal: Spacing.three, marginBottom: -6 },
  sectionFooter: { fontSize: 13, lineHeight: 18, paddingHorizontal: Spacing.three, marginTop: -6 },
});
