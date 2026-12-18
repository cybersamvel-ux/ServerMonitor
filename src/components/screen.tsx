import { useEffect, useRef, useState, type ReactNode } from 'react';
import { RefreshControl, StyleSheet, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { LayoutAnimationConfig } from 'react-native-reanimated';

import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

type Props = {
  children: ReactNode;
  /** The data is being reloaded. Shown as the pull spinner only after a pull. */
  refreshing?: boolean;
  onRefresh?: () => void;
  /** Called when the user scrolls close to the bottom (infinite lists). */
  onEndReached?: () => void;
};

/**
 * Pull-to-refresh state that only follows the user's own pull.
 *
 * On iOS, turning a RefreshControl on from code (a reload after an action, polling) moves
 * the scroll position to show the spinner, and with the translucent header it doesn't come
 * back: the content ends up under the header. So the spinner shows only after a pull,
 * and stays until the reload it started has finished.
 */
export function usePullRefresh(refreshing: boolean | undefined, onRefresh?: () => void) {
  const [pulled, setPulled] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (!pulled) return;
    if (refreshing) started.current = true;
    else if (started.current) setPulled(false);
  }, [refreshing, pulled]);
  useEffect(() => {
    if (!pulled) return;
    // A refresh that never reported "loading" (or finished at once) still lets go.
    const t = setTimeout(() => !started.current && setPulled(false), 700);
    return () => clearTimeout(t);
  }, [pulled]);
  return {
    refreshing: pulled,
    onRefresh: () => {
      started.current = false;
      setPulled(true);
      onRefresh?.();
    },
  };
}

/**
 * Standard scrollable screen body. Uses keyboard-controller so focused inputs
 * glide above the keyboard smoothly (frame-synced with the keyboard animation).
 */
export function Screen({ children, refreshing, onRefresh, onEndReached }: Props) {
  const theme = useTheme();
  const pull = usePullRefresh(refreshing, onRefresh);
  return (
    <KeyboardAwareScrollView
      bottomOffset={Spacing.five}
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      scrollEventThrottle={onEndReached ? 200 : undefined}
      onScroll={
        onEndReached
          ? ({ nativeEvent: e }) => {
              if (e.layoutMeasurement.height + e.contentOffset.y >= e.contentSize.height - 800)
                onEndReached();
            }
          : undefined
      }
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustsScrollIndicatorInsets
      refreshControl={
        onRefresh ? (
          <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />
        ) : undefined
      }>
      {/* Rows and sections already there when the screen opens appear at once; only what
          arrives or leaves later (after loading, after an action) fades and slides. */}
      <LayoutAnimationConfig skipEntering skipExiting>
        <View style={styles.inner}>{children}</View>
      </LayoutAnimationConfig>
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  content: { flexDirection: 'row', justifyContent: 'center', paddingVertical: Spacing.three },
  inner: {
    flex: 1,
    maxWidth: MaxContentWidth,
    paddingHorizontal: Spacing.three,
    gap: Spacing.three,
    paddingBottom: Spacing.five,
  },
});
