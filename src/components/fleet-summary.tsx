import { SymbolView } from 'expo-symbols';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { serverHealth, type MonitorState } from '@/lib/monitor';

export function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/**
 * Overall health of all servers. Built from each server's last known state:
 * the list only polls servers that are on screen, the rest show "not checked".
 */
export function FleetSummary({
  states,
  connections,
}: {
  states: MonitorState[];
  connections: number;
}) {
  const theme = useTheme();
  const health = states.map(serverHealth);
  const count = (h: string) => health.filter((x) => x === h).length;
  const offline = count('offline');
  const hot = count('hot');
  const unknown = count('unknown');
  const online = states.filter((s) => s.status === 'online');
  const avgCpu = online.length
    ? online.reduce((sum, s) => sum + (s.metrics?.cpu.usage ?? 0), 0) / online.length
    : null;

  const status =
    offline > 0
      ? {
          ios: 'xmark.octagon.fill' as const,
          android: 'error' as const,
          color: theme.danger,
          title: `Нет связи: ${offline} ${plural(offline, 'сервер', 'сервера', 'серверов')}`,
        }
      : hot > 0
        ? {
            ios: 'exclamationmark.triangle.fill' as const,
            android: 'warning' as const,
            color: theme.warning,
            title: `${hot} ${plural(hot, 'сервер требует', 'сервера требуют', 'серверов требуют')} внимания`,
          }
        : unknown === states.length
          ? {
              ios: 'arrow.triangle.2.circlepath' as const,
              android: 'sync' as const,
              color: theme.textSecondary,
              title: 'Подключение…',
            }
          : {
              ios: 'checkmark.circle.fill' as const,
              android: 'check_circle' as const,
              color: theme.success,
              title: 'Всё в порядке',
            };

  const details = [
    `${online.length} из ${states.length} онлайн`,
    unknown > 0 && unknown < states.length ? `${unknown} не проверено` : null,
    avgCpu != null ? `CPU ${Math.round(avgCpu)}%` : null,
    `SSH: ${connections}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View style={[styles.box, { backgroundColor: theme.backgroundElement }]}>
      <SymbolView
        name={{ ios: status.ios, android: status.android, web: status.android }}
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
