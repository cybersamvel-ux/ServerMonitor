import { StyleSheet, View } from 'react-native';
import Svg, { Path, Rect } from 'react-native-svg';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { axisLabels, chartPaths, downtimeStrips, type Chart, type Report } from '@/lib/report';

// Drawn in fixed units and stretched to the card's width.
const W = 300;
const H = 64;

/** One metric of the report over time, with the downtime marked. */
export function ReportChart({ report, chart: c }: { report: Report; chart: Chart }) {
  const theme = useTheme();
  const main = chartPaths(report, c.value, c.top, W, H);
  const spikes = c.spikes ? chartPaths(report, c.spikes, c.top, W, H).line : null;
  const line = { fill: 'none', stroke: c.color, vectorEffect: 'non-scaling-stroke' } as const;
  return (
    <View style={styles.chart} accessible accessibilityLabel={`${c.title}: ${c.note}`}>
      <View>
        <ThemedText style={styles.title}>{c.title}</ThemedText>
        <ThemedText style={[styles.note, { color: theme.textSecondary }]}>{c.note}</ThemedText>
      </View>
      <View>
        <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {downtimeStrips(report, W, 1.5).map(([x, w], i) => (
            <Rect key={i} x={x} y={0} width={w} height={H} fill={theme.danger} fillOpacity={0.3} />
          ))}
          {spikes && <Path d={spikes} {...line} strokeWidth={1} strokeOpacity={0.35} />}
          <Path d={main.area} fill={c.color} fillOpacity={0.15} />
          <Path d={main.line} {...line} strokeWidth={2} strokeLinejoin="round" />
        </Svg>
        <View style={[styles.axis, { borderTopColor: theme.border }]}>
          {axisLabels(report).map((l, i) => (
            <ThemedText key={i} style={[styles.tick, { color: theme.textSecondary }]}>
              {l}
            </ThemedText>
          ))}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  chart: { gap: 6 },
  title: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  note: { fontSize: 13, lineHeight: 18 },
  axis: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 3,
  },
  tick: { fontSize: 11, lineHeight: 14, fontVariant: ['tabular-nums'] },
});
