import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { Animated, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

export const BAR_HEIGHT = 52;
/** Scroll distance after which the large title is gone under the bar. */
export const LARGE_TITLE_HEIGHT = 64;

const glass = isLiquidGlassAvailable();

/** Total height covered by the pinned bar (status bar + bar). */
export function useHeaderHeight() {
  return useSafeAreaInsets().top + BAR_HEIGHT;
}

/**
 * Pinned bar over the list. Transparent at the top; while scrolling, a
 * background and hairline fade in and the compact title replaces the large one.
 */
export function HomeHeader({
  scrollY,
  title,
  onSettings,
  onAdd,
}: {
  /** Scroll offset where 0 = list at the top. */
  scrollY: Animated.AnimatedAddition;
  title: string;
  onSettings: () => void;
  onAdd: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const bgOpacity = scrollY.interpolate({
    inputRange: [0, 24],
    outputRange: [0, 1],
    extrapolate: 'clamp',
  });
  const titleOpacity = scrollY.interpolate({
    inputRange: [LARGE_TITLE_HEIGHT - 24, LARGE_TITLE_HEIGHT],
    outputRange: [0, 1],
    extrapolate: 'clamp',
  });
  const titleShift = scrollY.interpolate({
    inputRange: [LARGE_TITLE_HEIGHT - 24, LARGE_TITLE_HEIGHT],
    outputRange: [6, 0],
    extrapolate: 'clamp',
  });

  return (
    <View style={[styles.wrap, { height: insets.top + BAR_HEIGHT }]} pointerEvents="box-none">
      <Animated.View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: theme.background, opacity: bgOpacity },
          styles.bg,
        ]}>
        <View style={[styles.hairline, { backgroundColor: theme.border }]} />
      </Animated.View>
      <View style={[styles.bar, { marginTop: insets.top }]} pointerEvents="box-none">
        <HeaderButton
          label="Настройки"
          icon={{ ios: 'gearshape', android: 'settings', web: 'settings' }}
          onPress={onSettings}
        />
        <Animated.View
          style={{ opacity: titleOpacity, transform: [{ translateY: titleShift }] }}
          pointerEvents="none">
          <ThemedText style={styles.smallTitle}>{title}</ThemedText>
        </Animated.View>
        <HeaderButton
          label="Добавить сервер"
          icon={{ ios: 'plus', android: 'add', web: 'add' }}
          onPress={onAdd}
          weight="semibold"
        />
      </View>
    </View>
  );
}

function HeaderButton({
  label,
  icon,
  onPress,
  weight = 'medium',
}: {
  label: string;
  icon: SymbolViewProps['name'];
  onPress: () => void;
  weight?: SymbolViewProps['weight'];
}) {
  const theme = useTheme();
  const content = <SymbolView name={icon} size={20} weight={weight} tintColor={theme.text} />;
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => pressed && !glass && styles.pressed}>
      {glass ? (
        <GlassView isInteractive style={styles.button}>
          {content}
        </GlassView>
      ) : (
        <View style={[styles.button, { backgroundColor: theme.backgroundElement }]}>{content}</View>
      )}
    </Pressable>
  );
}

/** Big title that scrolls away under the bar, with today's date above it. */
export function LargeTitle({ title }: { title: string }) {
  const date = new Date().toLocaleDateString('ru-RU', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  return (
    <View style={styles.large}>
      <ThemedText type="small" themeColor="textSecondary" style={styles.date}>
        {date.toUpperCase()}
      </ThemedText>
      <ThemedText style={styles.largeTitle}>{title}</ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 10 },
  bg: { justifyContent: 'flex-end' },
  hairline: { height: StyleSheet.hairlineWidth },
  bar: {
    height: BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.three,
  },
  button: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  pressed: { opacity: 0.6 },
  smallTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  large: { gap: 2, height: LARGE_TITLE_HEIGHT, justifyContent: 'flex-end' },
  date: { fontSize: 13, lineHeight: 18, fontWeight: '600', letterSpacing: 0.3 },
  largeTitle: { fontSize: 34, lineHeight: 41, fontWeight: '700' },
});
