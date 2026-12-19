import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useSideInsets } from '@/hooks/use-side-insets';
import { useState } from 'react';
import { Pressable, StyleSheet, TextInput, useColorScheme, View } from 'react-native';
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { locale, tr } from '@/lib/i18n';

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
  search,
  onSelect,
  selection,
}: {
  /** Scroll offset where 0 = list at the top. */
  scrollY: SharedValue<number>;
  title: string;
  onSettings: () => void;
  onAdd: () => void;
  /** Search in the bar; omit to hide the search button. */
  search?: {
    active: boolean;
    query: string;
    onChange: (q: string) => void;
    onOpen: () => void;
    onClose: () => void;
  } | null;
  /** Shows the "select" button that starts bulk selection. */
  onSelect?: () => void;
  /** Bulk selection in progress: the bar shows the count and Готово. */
  selection?: {
    count: number;
    total: number;
    onToggleAll: () => void;
    onDone: () => void;
  } | null;
}) {
  const theme = useTheme();
  const scheme = useColorScheme();
  const insets = useSafeAreaInsets();
  const side = useSideInsets(Spacing.three);
  const fieldBg = scheme === 'dark' ? 'rgba(118,118,128,0.24)' : 'rgba(118,118,128,0.12)';
  // Glass can't be faded with opacity, so its style switches (natively animated).
  const [scrolled, setScrolled] = useState(false);
  useAnimatedReaction(
    () => scrollY.value > 4,
    (now, prev) => {
      if (now !== prev) scheduleOnRN(setScrolled, now);
    },
  );
  const bgStyle = useAnimatedStyle(() => ({
    opacity: interpolate(scrollY.value, [0, 24], [0, 1], Extrapolation.CLAMP),
  }));
  const titleStyle = useAnimatedStyle(() => ({
    opacity: interpolate(
      scrollY.value,
      [LARGE_TITLE_HEIGHT - 24, LARGE_TITLE_HEIGHT],
      [0, 1],
      Extrapolation.CLAMP,
    ),
    transform: [
      {
        translateY: interpolate(
          scrollY.value,
          [LARGE_TITLE_HEIGHT - 24, LARGE_TITLE_HEIGHT],
          [6, 0],
          Extrapolation.CLAMP,
        ),
      },
    ],
  }));

  return (
    <View style={[styles.wrap, { height: insets.top + BAR_HEIGHT }]} pointerEvents="box-none">
      {glass ? (
        // Light blur: Liquid Glass behind the bar once the list scrolls under it.
        <GlassView
          style={[StyleSheet.absoluteFill, styles.glassBg]}
          glassEffectStyle={{
            style: scrolled || search?.active ? 'regular' : 'none',
            animate: true,
            animationDuration: 0.25,
          }}
          colorScheme={scheme === 'dark' ? 'dark' : 'light'}
        />
      ) : (
        <Animated.View
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.background }, bgStyle]}
        />
      )}
      <Animated.View style={[styles.hairline, { backgroundColor: theme.border }, bgStyle]} />
      {selection ? (
        <View style={[styles.bar, side, { marginTop: insets.top }]}>
          <Pressable onPress={selection.onToggleAll} hitSlop={8} style={styles.textBtn}>
            <ThemedText style={[styles.cancel, styles.noMargin, { color: theme.accent }]}>
              {selection.count === selection.total
                ? tr('Снять все', 'Deselect all')
                : tr('Выбрать все', 'Select all')}
            </ThemedText>
          </Pressable>
          <View style={styles.centerTitle} pointerEvents="none">
            <ThemedText style={styles.smallTitle}>
              {tr(`Выбрано: ${selection.count}`, `${selection.count} selected`)}
            </ThemedText>
          </View>
          <Pressable onPress={selection.onDone} hitSlop={8} style={styles.textBtn}>
            <ThemedText
              style={[styles.cancel, styles.noMargin, styles.done, { color: theme.accent }]}>
              {tr('Готово', 'Done')}
            </ThemedText>
          </Pressable>
        </View>
      ) : search?.active ? (
        <View style={[styles.bar, side, { marginTop: insets.top }]}>
          <View style={[styles.field, { backgroundColor: fieldBg }]}>
            <SymbolView
              name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
              size={17}
              tintColor={theme.textSecondary}
            />
            <TextInput
              autoFocus
              value={search.query}
              onChangeText={search.onChange}
              placeholder={tr('Имя, адрес или пользователь', 'Name, address or user')}
              placeholderTextColor={theme.textSecondary}
              style={[styles.input, { color: theme.text }]}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              returnKeyType="search"
            />
          </View>
          <Pressable onPress={search.onClose} hitSlop={8}>
            <ThemedText style={[styles.cancel, { color: theme.accent }]}>
              {tr('Отмена', 'Cancel')}
            </ThemedText>
          </Pressable>
        </View>
      ) : (
        <View style={[styles.bar, side, { marginTop: insets.top }]} pointerEvents="box-none">
          <View style={styles.side}>
            <HeaderButton
              label={tr('Настройки', 'Settings')}
              icon={{ ios: 'gearshape', android: 'settings', web: 'settings' }}
              onPress={onSettings}
            />
            {onSelect && (
              <HeaderButton
                label={tr('Выбрать несколько', 'Select multiple')}
                icon={{ ios: 'checklist', android: 'checklist', web: 'checklist' }}
                onPress={onSelect}
              />
            )}
          </View>
          <Animated.View style={[styles.centerTitle, titleStyle]} pointerEvents="none">
            <ThemedText style={styles.smallTitle}>{title}</ThemedText>
          </Animated.View>
          <View style={styles.side}>
            {search && (
              <HeaderButton
                label={tr('Поиск', 'Search')}
                icon={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
                onPress={search.onOpen}
              />
            )}
            <HeaderButton
              label={tr('Добавить сервер', 'Add server')}
              icon={{ ios: 'plus', android: 'add', web: 'add' }}
              onPress={onAdd}
              weight="semibold"
            />
          </View>
        </View>
      )}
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
  const date = new Date().toLocaleDateString(locale, {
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
  // Past the screen's edges: the glass has a bright rim that showed as a frame around the bar.
  glassBg: { borderRadius: 0, top: -24, left: -24, right: -24 },
  hairline: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: StyleSheet.hairlineWidth,
  },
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
  centerTitle: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  side: { flexDirection: 'row', gap: 10 },
  field: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 12,
    paddingHorizontal: 10,
    height: 38,
  },
  input: { flex: 1, fontSize: 17, paddingVertical: 0 },
  cancel: { fontSize: 17, lineHeight: 22, marginLeft: 12 },
  noMargin: { marginLeft: 0 },
  done: { fontWeight: '600' },
  textBtn: { zIndex: 1 },
  smallTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  large: { gap: 2, height: LARGE_TITLE_HEIGHT, justifyContent: 'flex-end' },
  date: { fontSize: 13, lineHeight: 18, fontWeight: '600', letterSpacing: 0.3 },
  largeTitle: { fontSize: 34, lineHeight: 41, fontWeight: '700' },
});
