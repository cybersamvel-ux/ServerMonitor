import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, type StyleProp, type ViewStyle } from 'react-native';

import { Spacing } from '@/constants/theme';

/**
 * A horizontal row (chips, filters) that scrolls from screen edge to screen edge: it
 * steps out of the screen's side padding and puts that padding inside instead, so the
 * first item lines up with the content and the rest slides under the edge.
 */
export function EdgeScroll({
  children,
  inset = Spacing.three,
  contentContainerStyle,
}: {
  children: ReactNode;
  /** The side padding of the container the row sits in. */
  inset?: number;
  contentContainerStyle?: StyleProp<ViewStyle>;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={{ marginHorizontal: -inset }}
      contentContainerStyle={[styles.row, contentContainerStyle, { paddingHorizontal: inset }]}>
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { alignItems: 'center' },
});
