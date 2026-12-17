import { View } from 'react-native';
import Svg, { Defs, LinearGradient, Path, Stop } from 'react-native-svg';

type Props = {
  values: number[]; // 0..100, newest last
  slots?: number; // how many points fill the full width
  height?: number;
  color: string;
  /** Fixed 0–100 % scale instead of adapting to the values. */
  fullScale?: boolean;
};

// Drawn in a fixed coordinate space and stretched to the view's width, so the
// chart is there on the first frame (no onLayout round-trip when a card mounts).
const W = 300;

/**
 * Smooth area chart. The vertical scale adapts (min 10%) so a mostly idle
 * server still shows its shape instead of a flat line at the bottom.
 */
export function LineChart({ values, slots = 30, height = 40, color, fullScale }: Props) {
  const pts = values.slice(-slots);
  const top = fullScale ? 100 : Math.max(10, ...pts) * 1.15;
  const step = W / Math.max(1, slots - 1);
  const x0 = W - (pts.length - 1) * step;
  const xy = pts.map((v, i) => [x0 + i * step, height - 2 - (v / top) * (height - 4)] as const);

  let line = '';
  xy.forEach(([x, y], i) => {
    if (i === 0) {
      line = `M${x},${y}`;
      return;
    }
    const [px, py] = xy[i - 1];
    const cx = (px + x) / 2;
    line += ` C${cx},${py} ${cx},${y} ${x},${y}`;
  });
  const area = xy.length > 1 ? `${line} L${W},${height} L${xy[0][0]},${height} Z` : '';
  const id = `grad-${color.replace(/[^a-z0-9]/gi, '')}`;

  return (
    <View style={{ height }}>
      {xy.length > 1 && (
        <Svg width="100%" height={height} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none">
          <Defs>
            <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor={color} stopOpacity={0.3} />
              <Stop offset="1" stopColor={color} stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Path d={area} fill={`url(#${id})`} />
          <Path
            d={line}
            stroke={color}
            strokeWidth={2}
            fill="none"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </Svg>
      )}
    </View>
  );
}
