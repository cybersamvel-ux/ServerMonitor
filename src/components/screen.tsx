import type { ReactNode } from 'react';
import { RefreshControl, StyleSheet, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

type Props = {
  children: ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
  /** Called when the user scrolls close to the bottom (infinite lists). */
  onEndReached?: () => void;
};

/**
 * Standard scrollable screen body. Uses keyboard-controller so focused inputs
 * glide above the keyboard smoothly (frame-synced with the keyboard animation).
 */
export function Screen({ children, refreshing, onRefresh, onEndReached }: Props) {
  const theme = useTheme();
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
      refreshControl={
        onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} /> : undefined
      }>
      <View style={styles.inner}>{children}</View>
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
