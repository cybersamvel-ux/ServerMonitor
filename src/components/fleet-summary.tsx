import { SymbolView } from 'expo-symbols';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { percent } from '@/lib/metrics';
import { useFleetStates } from '@/lib/monitor';
import type { Server } from '@/lib/servers';

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** One status row: overall health of all servers, like a system status banner. */
export function FleetSummary({
  servers,
  connections,
}: {
  servers: Server[];
  connections: number;
}) {
  const theme = useTheme();
  const states = useFleetStates(servers.map((s) => s.id));

  const online = states.filter((s) => s.status === 'online');
  const offline = states.filter((s) => s.status === 'offline').length;
  const connecting = states.filter((s) => s.status === 'connecting').length;
  const hot = online.filter((s) => {
    const m = s.metrics;
    if (!m) return false;
    const disk = m.disk ? percent(m.disk.used, m.disk.total) : 0;
    return Math.max(m.cpu.usage, percent(m.memory.used, m.memory.total), disk) >= 85;
  }).length;
  const avgCpu = online.length
    ? online.reduce((sum, s) => sum + (s.metrics?.cpu.usage ?? 0), 0) / online.length
    : null;

  const status =
    offline > 0
      ? {
          icon: 'xmark.octagon.fill' as const,
          android: 'error' as const,
          color: theme.danger,
          title: `Нет связи: ${offline} ${plural(offline, 'сервер', 'сервера', 'серверов')}`,
        }
      : hot > 0
        ? {
            icon: 'exclamationmark.triangle.fill' as const,
            android: 'warning' as const,
            color: theme.warning,
            title: `${hot} ${plural(hot, 'сервер требует', 'сервера требуют', 'серверов требуют')} внимания`,
          }
        : connecting > 0
          ? {
              icon: 'arrow.triangle.2.circlepath' as const,
              android: 'sync' as const,
              color: theme.textSecondary,
              title: 'Подключение…',
            }
          : {
              icon: 'checkmark.circle.fill' as const,
              android: 'check_circle' as const,
              color: theme.success,
              title: 'Всё в порядке',
            };

  const details = [
    `${online.length} из ${servers.length} онлайн`,
    avgCpu != null ? `CPU ${Math.round(avgCpu)}%` : null,
    `SSH: ${connections}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View style={[styles.box, { backgroundColor: theme.backgroundElement }]}>
      <SymbolView
        name={{ ios: status.icon, android: status.android, web: status.android }}
        size={30}
        tintColor={status.color}
      />
      <View style={styles.texts}>
        <ThemedText style={styles.title}>{status.title}</ThemedText>
        <ThemedText type="small" themeColor="textSecondary" style={styles.details}>
          {details}
        </ThemedText>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  texts: { flex: 1, gap: 2 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  details: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
});
