import { SymbolView } from 'expo-symbols';
import { router } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { addServer } from '@/lib/servers';
import { tr } from '@/lib/i18n';

const FEATURES = [
  {
    icon: { ios: 'lock.shield', android: 'shield', web: 'shield' },
    text: tr(
      'SSH по паролю или ключу, секреты в защищённом хранилище',
      'SSH with a password or key, secrets in secure storage',
    ),
  },
  {
    icon: { ios: 'shippingbox', android: 'inventory_2', web: 'inventory_2' },
    text: tr(
      'Docker, порты, файрвол, swap и сервисы',
      'Docker, ports, firewall, swap and services',
    ),
  },
  {
    icon: { ios: 'bell.badge', android: 'notifications', web: 'notifications' },
    text: tr(
      'Алерты по CPU, памяти, диску и контейнерам',
      'Alerts on CPU, memory, disk and containers',
    ),
  },
] as const;

export function EmptyServers() {
  const theme = useTheme();
  return (
    <View style={styles.wrap}>
      <View style={[styles.iconCircle, { backgroundColor: theme.backgroundElement }]}>
        <SymbolView
          name={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
          size={40}
          tintColor={theme.accent}
        />
      </View>
      <ThemedText type="subtitle" style={styles.title}>
        {tr('Подключите первый сервер', 'Connect your first server')}
      </ThemedText>
      <ThemedText themeColor="textSecondary" style={styles.subtitle}>
        {tr(
          'Метрики в реальном времени и управление прямо с телефона',
          'Real-time metrics and control right from your phone',
        )}
      </ThemedText>

      <View style={[styles.features, { backgroundColor: theme.backgroundElement }]}>
        {FEATURES.map((f) => (
          <View key={f.text} style={styles.feature}>
            <SymbolView name={f.icon} size={20} tintColor={theme.accent} />
            <ThemedText type="small" style={styles.featureText}>
              {f.text}
            </ThemedText>
          </View>
        ))}
      </View>

      <View style={styles.actions}>
        <Button
          title={tr('Добавить сервер', 'Add server')}
          onPress={() => router.push('/add-server')}
        />
        <Button
          title={tr('Импорт списка серверов', 'Import a server list')}
          variant="secondary"
          onPress={() => router.push('/import-servers')}
        />
        <Button
          title={tr('Посмотреть демо', 'Try the demo')}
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
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'center', gap: Spacing.three, paddingTop: Spacing.four },
  iconCircle: {
    width: 88,
    height: 88,
    borderRadius: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { textAlign: 'center', fontSize: 26, lineHeight: 32 },
  subtitle: { textAlign: 'center', marginTop: -Spacing.two },
  features: { alignSelf: 'stretch', borderRadius: 20, padding: Spacing.three, gap: Spacing.three },
  feature: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  featureText: { flex: 1 },
  actions: { alignSelf: 'stretch', gap: Spacing.two },
});
