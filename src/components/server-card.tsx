import { Link } from 'expo-router';
import { Pressable, StyleSheet, View } from 'react-native';

import { MetricBar } from '@/components/metric-bar';
import { StatusDot, statusLabel } from '@/components/status-dot';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { percent } from '@/lib/metrics';
import { useServerMonitor } from '@/lib/monitor';
import { serverAddress, type Server } from '@/lib/servers';

export function ServerCard({ server }: { server: Server }) {
  const { status, metrics, error, latency } = useServerMonitor(server.id, 10000);

  return (
    <Link href={{ pathname: '/server/[id]', params: { id: server.id } }} asChild>
      <Pressable style={({ pressed }) => pressed && styles.pressed}>
        <ThemedView type="backgroundElement" style={styles.card}>
          <View style={styles.header}>
            <View style={styles.titleBlock}>
              <ThemedText type="default" numberOfLines={1}>
                {server.name}
              </ThemedText>
              <ThemedText type="code" themeColor="textSecondary" numberOfLines={1}>
                {serverAddress(server)}
              </ThemedText>
            </View>
            <View style={styles.status}>
              <StatusDot status={status} />
              <ThemedText type="small" themeColor="textSecondary">
                {status === 'online' && latency != null ? `${latency} мс` : statusLabel(status)}
              </ThemedText>
            </View>
          </View>

          {metrics && status === 'online' ? (
            <View style={styles.metrics}>
              <MetricBar label="CPU" value={metrics.cpu.usage} />
              <MetricBar label="RAM" value={percent(metrics.memory.used, metrics.memory.total)} />
            </View>
          ) : status === 'offline' ? (
            <ThemedText type="small" themeColor="textSecondary">
              {error}
            </ThemedText>
          ) : null}
        </ThemedView>
      </Pressable>
    </Link>
  );
}

const styles = StyleSheet.create({
  pressed: { opacity: 0.7 },
  card: { borderRadius: Spacing.three, padding: Spacing.three, gap: Spacing.three },
  header: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  titleBlock: { flex: 1, gap: Spacing.half },
  status: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one },
  metrics: { gap: Spacing.two },
});
