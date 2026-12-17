import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { Platform, Pressable, StyleSheet, useColorScheme, View } from 'react-native';
import Animated, { useAnimatedStyle, withSpring } from 'react-native-reanimated';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';

type Option<T> = { value: T; label: string; color?: string };

/** iOS-style segmented control; the selected pill slides between options. */
export function SegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Option<T>[];
  onChange: (v: T) => void;
}) {
  const theme = useTheme();
  const scheme = useColorScheme();
  const [width, setWidth] = useState(0);
  const index = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const segment = width / options.length;

  const pill = useAnimatedStyle(() => ({
    width: segment,
    transform: [{ translateX: withSpring(index * segment, { damping: 22, stiffness: 260 }) }],
  }));

  return (
    <View
      style={[
        styles.track,
        {
          backgroundColor: scheme === 'dark' ? 'rgba(118,118,128,0.24)' : 'rgba(118,118,128,0.12)',
        },
      ]}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width - 4)}>
      {width > 0 && (
        <Animated.View
          style={[
            styles.pill,
            { backgroundColor: scheme === 'dark' ? '#636366' : theme.backgroundElement },
            pill,
          ]}
        />
      )}
      {options.map((o) => {
        const active = o.value === value;
        return (
          <Pressable
            key={String(o.value)}
            style={styles.segment}
            onPress={() => {
              if (active) return;
              if (Platform.OS !== 'web') Haptics.selectionAsync();
              onChange(o.value);
            }}>
            <ThemedText
              type="small"
              style={[styles.text, active && styles.textActive, o.color ? { color: o.color } : null]}>
              {o.label}
            </ThemedText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: { flexDirection: 'row', borderRadius: 9, padding: 2 },
  pill: {
    position: 'absolute',
    top: 2,
    bottom: 2,
    left: 2,
    borderRadius: 7,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  segment: { flex: 1, alignItems: 'center', paddingVertical: 7 },
  text: { fontSize: 13, lineHeight: 18, fontWeight: '500' },
  textActive: { fontWeight: '600' },
});
