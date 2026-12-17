import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { percent } from '@/lib/metrics';
import { useFleetStates } from '@/lib/monitor';
import type { Server } from '@/lib/servers';

/** Three tiles on top of the list: online count, servers needing attention, average CPU. */
export function FleetSummary({ servers }: { servers: Server[] }) {
  const theme = useTheme();
  const states = useFleetStates(servers.map((s) => s.id));

  const online = states.filter((s) => s.status === 'online');
  const offline = states.filter((s) => s.status === 'offline').length;
  const hot = online.filter((s) => {
    const m = s.metrics;
    if (!m) return false;
    const disk = m.disk ? percent(m.disk.used, m.disk.total) : 0;
    return Math.max(m.cpu.usage, percent(m.memory.used, m.memory.total), disk) >= 85;
  }).length;
  const attention = offline + hot;
  const avgCpu = online.length
    ? online.reduce((sum, s) => sum + (s.metrics?.cpu.usage ?? 0), 0) / online.length
    : null;

  return (
    <View style={styles.row}>
      <Tile
        label="Онлайн"
        value={`${online.length}/${servers.length}`}
        color={online.length === servers.length ? theme.success : theme.warning}
      />
      <Tile
        label="Внимание"
        value={String(attention)}
        color={attention ? theme.danger : theme.textSecondary}
      />
      <Tile
        label="CPU ср."
        value={avgCpu == null ? '—' : `${Math.round(avgCpu)}%`}
        color={theme.text}
      />
    </View>
  );
}

function Tile({ label, value, color }: { label: string; value: string; color: string }) {
  const theme = useTheme();
  return (
    <View style={[styles.tile, { backgroundColor: theme.backgroundElement }]}>
      <ThemedText style={[styles.value, { color }]}>{value}</ThemedText>
      <ThemedText type="small" themeColor="textSecondary" style={styles.label}>
        {label}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: Spacing.two },
  tile: { flex: 1, borderRadius: 16, paddingVertical: Spacing.three, paddingHorizontal: Spacing.three, gap: 2 },
  value: { fontSize: 24, lineHeight: 30, fontWeight: '700', fontVariant: ['tabular-nums'] },
  label: { fontSize: 12, lineHeight: 16 },
});
