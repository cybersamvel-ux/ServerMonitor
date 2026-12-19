import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { Children, isValidElement, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, { FadeIn, FadeOut, LinearTransition } from 'react-native-reanimated';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

/** iOS-style inset grouped section with optional header and footer. */
export function ListSection({
  header,
  footer,
  children,
  plain,
  collapsed,
  onHeaderPress,
  headerRight,
}: {
  header?: string;
  footer?: string;
  children?: ReactNode;
  /** Rows without icons: separators start at the left edge. */
  plain?: boolean;
  /** Foldable section: tapping the header calls this; `collapsed` hides the rows. */
  onHeaderPress?: () => void;
  collapsed?: boolean;
  /** Shown at the right end of the header line. */
  headerRight?: ReactNode;
}) {
  const theme = useTheme();
  const rows = Children.toArray(children);
  // Long lists (files, processes) change in bulk: animating every row there costs more than
  // it gives, so they update in place.
  const animate = rows.length <= ANIMATED_ROWS_MAX;
  return (
    <Animated.View style={styles.section} layout={SECTION_LAYOUT}>
      {header && (onHeaderPress || headerRight) ? (
        <Pressable
          onPress={onHeaderPress}
          disabled={!onHeaderPress}
          accessibilityRole={onHeaderPress ? 'button' : undefined}
          accessibilityState={onHeaderPress ? { expanded: !collapsed } : undefined}
          style={({ pressed }) => [styles.headerRow, pressed && { opacity: 0.6 }]}>
          <ThemedText type="small" themeColor="textSecondary" style={styles.headerText}>
            {header.toUpperCase()}
          </ThemedText>
          {headerRight}
          {onHeaderPress && (
            <SymbolView
              name={{ ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }}
              size={11}
              weight="semibold"
              tintColor={theme.textSecondary}
              style={{ transform: [{ rotate: collapsed ? '-90deg' : '0deg' }] }}
            />
          )}
        </Pressable>
      ) : (
        header && (
          <ThemedText type="small" themeColor="textSecondary" style={styles.header}>
            {header.toUpperCase()}
          </ThemedText>
        )
      )}
      {!collapsed && rows.length > 0 && (
        <Animated.View
          style={[styles.group, { backgroundColor: theme.backgroundElement }]}
          layout={SECTION_LAYOUT}>
          {rows.map((row, i) => (
            // Keyed by the row's own key, so a removed or added item doesn't repaint its
            // neighbours: the row itself fades in or out and the rest slide into place.
            <Animated.View
              key={isValidElement(row) && row.key != null ? row.key : i}
              entering={animate ? ROW_IN : undefined}
              exiting={animate ? ROW_OUT : undefined}
              layout={animate ? SECTION_LAYOUT : undefined}>
              {i > 0 && (
                <View
                  style={[
                    styles.separator,
                    plain && styles.separatorPlain,
                    { backgroundColor: theme.border },
                  ]}
                />
              )}
              {row}
            </Animated.View>
          ))}
        </Animated.View>
      )}
      {footer && !collapsed && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.footer}>
          {footer}
        </ThemedText>
      )}
    </Animated.View>
  );
}

const ANIMATED_ROWS_MAX = 40;
const SECTION_LAYOUT = LinearTransition.duration(220);
const ROW_IN = FadeIn.duration(200);
const ROW_OUT = FadeOut.duration(140);

/** A row with a colored rounded-square icon, like in iOS Settings. */
export function ListRow({
  icon,
  iconColor,
  title,
  titleColor,
  subtitle,
  subtitleLines,
  value,
  right,
  onPress,
  onLongPress,
  chevron,
  extra,
}: {
  icon: SymbolViewProps['name'];
  iconColor: string;
  title: string;
  titleColor?: string;
  subtitle?: string;
  /** Cuts a long subtitle after this many lines. */
  subtitleLines?: number;
  /** Current value, in grey at the right. */
  value?: string;
  right?: ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
  /** Show a disclosure chevron (navigates somewhere). */
  chevron?: boolean;
  /** More content under the subtitle (tags, a code line…). */
  extra?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      disabled={!onPress}
      style={({ pressed }) => [
        styles.row,
        pressed && { backgroundColor: theme.backgroundSelected },
      ]}>
      <View style={[styles.icon, { backgroundColor: iconColor }]}>
        <SymbolView name={icon} size={17} tintColor="#ffffff" weight="semibold" />
      </View>
      <View style={styles.texts}>
        <ThemedText style={[styles.title, titleColor ? { color: titleColor } : null]}>
          {title}
        </ThemedText>
        {subtitle && (
          <ThemedText
            type="small"
            themeColor="textSecondary"
            style={styles.subtitle}
            numberOfLines={subtitleLines}>
            {subtitle}
          </ThemedText>
        )}
        {extra}
      </View>
      {value != null && (
        <ThemedText themeColor="textSecondary" style={styles.value} numberOfLines={1}>
          {value}
        </ThemedText>
      )}
      {right}
      {chevron && (
        <SymbolView
          name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
          size={14}
          weight="semibold"
          tintColor={theme.border}
        />
      )}
    </Pressable>
  );
}

/** At the right of a row that unfolds more rows under it. */
export function FoldIcon({ open }: { open: boolean }) {
  const theme = useTheme();
  return (
    <SymbolView
      name={
        open
          ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
          : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
      }
      size={14}
      weight="semibold"
      tintColor={theme.border}
    />
  );
}

/** Plain "label — value" row without an icon. */
export function InfoRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <View style={[styles.row, styles.infoRow]}>
      <ThemedText style={styles.title}>{label}</ThemedText>
      <ThemedText
        type={mono ? 'code' : 'default'}
        themeColor="textSecondary"
        style={[styles.infoValue, !mono && styles.title]}
        numberOfLines={1}
        selectable>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 6 },
  header: { fontSize: 13, lineHeight: 18, paddingHorizontal: Spacing.three },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: Spacing.three,
    minHeight: 24,
  },
  headerText: { fontSize: 13, lineHeight: 18, flex: 1 },
  footer: { fontSize: 13, lineHeight: 18, paddingHorizontal: Spacing.three },
  group: { borderRadius: 12, overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 16 + 30 + 12 },
  separatorPlain: { marginLeft: 16 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    minHeight: 48,
    paddingVertical: 8,
  },
  icon: { width: 30, height: 30, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
  texts: { flex: 1, gap: 1 },
  title: { fontSize: 17, lineHeight: 22 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  value: { fontSize: 17, lineHeight: 22, flexShrink: 0, maxWidth: '50%' },
  infoRow: { minHeight: 44 },
  infoValue: { flex: 1, textAlign: 'right' },
});
