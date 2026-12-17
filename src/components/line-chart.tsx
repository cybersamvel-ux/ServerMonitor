import { useState } from 'react';
import { View } from 'react-native';
import Svg, { Defs, LinearGradient, Path, Stop } from 'react-native-svg';

type Props = {
  values: number[]; // 0..100, newest last
  slots?: number; // how many points fill the full width
  height?: number;
  color: string;
};

/**
 * Smooth area chart. The vertical scale adapts (min 10%) so a mostly idle
 * server still shows its shape instead of a flat line at the bottom.
 */
export function LineChart({ values, slots = 30, height = 40, color }: Props) {
  const [width, setWidth] = useState(0);
  const pts = values.slice(-slots);
  const top = Math.max(10, ...pts) * 1.15;
  const step = width / Math.max(1, slots - 1);
  const x0 = width - (pts.length - 1) * step;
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
  const area = xy.length > 1 ? `${line} L${width},${height} L${xy[0][0]},${height} Z` : '';
  const id = `grad-${color.replace(/[^a-z0-9]/gi, '')}`;

  return (
    <View style={{ height }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {width > 0 && xy.length > 1 && (
        <Svg width={width} height={height}>
          <Defs>
            <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor={color} stopOpacity={0.3} />
              <Stop offset="1" stopColor={color} stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Path d={area} fill={`url(#${id})`} />
          <Path d={line} stroke={color} strokeWidth={2} fill="none" strokeLinecap="round" />
        </Svg>
      )}
    </View>
  );
}
