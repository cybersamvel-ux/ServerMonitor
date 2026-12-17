import { StyleSheet, View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';

type Props = {
  value: number | null; // 0..100, null = unknown
  label: string;
  color: string;
  size?: number;
  stroke?: number;
};

/** Circular gauge with the percentage in the middle and a caption below. */
export function Ring({ value, label, color, size = 64, stroke = 6 }: Props) {
  const theme = useTheme();
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = value == null ? 0 : Math.max(0, Math.min(100, value));

  return (
    <View style={styles.wrap}>
      <View style={{ width: size, height: size }}>
        <Svg width={size} height={size} style={styles.svg}>
          <Circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            stroke={theme.backgroundSelected}
            strokeWidth={stroke}
            fill="none"
          />
          {value != null && (
            <Circle
              cx={size / 2}
              cy={size / 2}
              r={r}
              stroke={color}
              strokeWidth={stroke}
              strokeLinecap="round"
              fill="none"
              strokeDasharray={`${c} ${c}`}
              strokeDashoffset={c * (1 - v / 100)}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
            />
          )}
        </Svg>
        <View style={[StyleSheet.absoluteFill, styles.center]}>
          <ThemedText type="smallBold" style={styles.value}>
            {value == null ? '—' : `${Math.round(v)}%`}
          </ThemedText>
        </View>
      </View>
      <ThemedText type="small" themeColor="textSecondary" style={styles.label}>
        {label}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'center', gap: 4 },
  svg: { position: 'absolute' },
  center: { alignItems: 'center', justifyContent: 'center' },
  value: { fontSize: 14, fontVariant: ['tabular-nums'] },
  label: { fontSize: 12, lineHeight: 16 },
});
