import { StyleSheet, View } from 'react-native';

import { useTheme } from '@/hooks/use-theme';

type Props = {
  values: number[]; // 0..100
  slots?: number;
  height?: number;
  color?: string;
};

/** Simple bar sparkline, newest value on the right. No SVG dependency. */
export function Sparkline({ values, slots = 40, height = 64, color }: Props) {
  const theme = useTheme();
  const padded = [...Array(Math.max(0, slots - values.length)).fill(null), ...values.slice(-slots)];
  return (
    <View style={[styles.row, { height }]}>
      {padded.map((v, i) => (
        <View
          key={i}
          style={[
            styles.bar,
            {
              height: v == null ? 2 : Math.max(2, (Math.min(100, v) / 100) * height),
              backgroundColor: v == null ? theme.backgroundSelected : (color ?? theme.accent),
            },
          ]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-end', gap: 2 },
  bar: { flex: 1, borderRadius: 1.5 },
});
