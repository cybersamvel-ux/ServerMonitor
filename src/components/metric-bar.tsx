import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

export function useLevelColor() {
  const theme = useTheme();
  return (value: number) => (value >= 85 ? theme.danger : value >= 65 ? theme.warning : theme.success);
}

type Props = {
  label: string;
  value: number; // 0..100
  detail?: string;
};

export function MetricBar({ label, value, detail }: Props) {
  const theme = useTheme();
  const levelColor = useLevelColor();
  const v = Math.max(0, Math.min(100, value));
  return (
    <View style={styles.container}>
      <View style={styles.row}>
        <ThemedText type="smallBold">{label}</ThemedText>
        <ThemedText type="small" themeColor="textSecondary">
          {detail ? `${detail} · ` : ''}
          {v.toFixed(0)}%
        </ThemedText>
      </View>
      <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
        <View style={[styles.fill, { width: `${v}%`, backgroundColor: levelColor(v) }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: Spacing.one },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 4 },
});
