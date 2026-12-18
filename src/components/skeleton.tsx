import { useEffect } from 'react';
import {
  StyleSheet,
  View,
  type DimensionValue,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';

import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

/**
 * Placeholders shown while a screen or a block loads: grey shapes of the size the real
 * content will have, so nothing jumps when the data arrives.
 */

/** One gently pulsing grey shape. */
export function Skeleton({
  width = '100%',
  height = 14,
  radius = 6,
  style,
}: {
  width?: DimensionValue;
  height?: number;
  radius?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const o = useSharedValue(1);
  useEffect(() => {
    if (reduced) return;
    o.value = withRepeat(
      withTiming(0.45, { duration: 800, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    );
    return () => cancelAnimation(o);
  }, [o, reduced]);
  const anim = useAnimatedStyle(() => ({ opacity: o.value }));
  return (
    <Animated.View
      accessible={false}
      style={[
        { width, height, borderRadius: radius, backgroundColor: theme.backgroundSelected },
        anim,
        style,
      ]}
    />
  );
}

/** Widths that vary row to row, so the list doesn't look like a barcode. */
const TITLE_W: DimensionValue[] = ['58%', '42%', '66%', '50%', '36%', '62%'];
const SUB_W: DimensionValue[] = ['34%', '48%', '28%', '40%', '52%', '30%'];

/** One placeholder row, for use inside a real ListSection while its rows load. */
export function SkeletonRow({
  index = 0,
  icon = true,
  subtitle = true,
}: {
  /** Row number: varies the bar widths. */
  index?: number;
  icon?: boolean;
  subtitle?: boolean;
}) {
  return (
    <View style={styles.row}>
      {icon && <Skeleton width={30} height={30} radius={7} />}
      <View style={styles.texts}>
        <Skeleton width={TITLE_W[index % TITLE_W.length]} height={15} />
        {subtitle && <Skeleton width={SUB_W[index % SUB_W.length]} height={11} />}
      </View>
    </View>
  );
}

/** `n` placeholder rows as an array, to drop into a ListSection (it adds separators). */
export function skeletonRows(n: number, opts: { icon?: boolean; subtitle?: boolean } = {}) {
  return Array.from({ length: n }, (_, i) => <SkeletonRow key={`sk${i}`} index={i} {...opts} />);
}

/** A grouped-list card (like ListSection) with placeholder rows. */
export function SkeletonSection({
  rows = 3,
  header = true,
  icon = true,
  subtitle = true,
}: {
  rows?: number;
  /** Placeholder for the small caps header above the card. */
  header?: boolean;
  /** Rows have the colored square icon on the left. */
  icon?: boolean;
  /** Rows have a second line. */
  subtitle?: boolean;
}) {
  const theme = useTheme();
  return (
    <View style={styles.section}>
      {header && <Skeleton width={110} height={11} radius={4} style={styles.header} />}
      <View style={[styles.group, { backgroundColor: theme.backgroundElement }]}>
        {Array.from({ length: rows }, (_, i) => (
          <View key={i}>
            {i > 0 && (
              <View
                style={[
                  styles.separator,
                  !icon && styles.separatorPlain,
                  { backgroundColor: theme.border },
                ]}
              />
            )}
            <SkeletonRow index={i} icon={icon} subtitle={subtitle} />
          </View>
        ))}
      </View>
    </View>
  );
}

/** A big summary card (gauges, status banner, chart). */
export function SkeletonCard({ height = 140, lines = 2 }: { height?: number; lines?: number }) {
  const theme = useTheme();
  return (
    <View style={[styles.card, { minHeight: height, backgroundColor: theme.backgroundElement }]}>
      <Skeleton width="45%" height={20} />
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} width={i % 2 ? '60%' : '85%'} height={13} />
      ))}
    </View>
  );
}

/**
 * The usual screen while it loads for the first time: an optional summary card and a few
 * list sections. `sections` holds the row count of each section.
 */
export function ScreenSkeleton({
  card,
  sections = [4],
  icon = true,
  subtitle = true,
}: {
  /** Height of a summary card above the lists; none when omitted. */
  card?: number;
  sections?: number[];
  icon?: boolean;
  subtitle?: boolean;
}) {
  return (
    <View style={styles.screen} accessibilityLabel="…" accessibilityState={{ busy: true }}>
      {card != null && <SkeletonCard height={card} />}
      {sections.map((rows, i) => (
        <SkeletonSection
          key={i}
          rows={rows}
          icon={icon}
          subtitle={subtitle}
          header={i > 0 || card != null}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { gap: Spacing.three },
  section: { gap: 8 },
  header: { marginLeft: Spacing.three, marginTop: 2 },
  group: { borderRadius: 12, overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 16 + 30 + 12 },
  separatorPlain: { marginLeft: 16 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    minHeight: 56,
    paddingVertical: 10,
  },
  texts: { flex: 1, gap: 7 },
  card: { borderRadius: 12, padding: Spacing.three, gap: 12 },
  lines: { gap: 9, paddingVertical: 4 },
});

/** Lines of text being loaded (a log, a short description). */
export function SkeletonLines({ lines = 4 }: { lines?: number }) {
  return (
    <View style={styles.lines}>
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} width={TITLE_W[(i * 3) % TITLE_W.length]} height={12} />
      ))}
    </View>
  );
}
