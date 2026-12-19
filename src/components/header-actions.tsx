import { Stack } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import type { SFSymbol } from 'sf-symbols-typescript';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';

type AndroidSymbol = Extract<React.ComponentProps<typeof SymbolView>['name'], object>['android'];

export type HeaderAction = {
  icon: { ios: SFSymbol; android: NonNullable<AndroidSymbol> };
  /** Spoken by VoiceOver / TalkBack. */
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** Default: the text colour. */
  color?: string;
  /** A number on the icon; none when 0. */
  badge?: number;
};

/**
 * Buttons at the right of a screen's header.
 *
 * On iOS they are real bar buttons. A React view put there with `headerRight` lets the tap
 * through to the bar, and iOS answers a tap on the bar by scrolling the screen to the top.
 */
export function HeaderActions({ actions }: { actions: HeaderAction[] }) {
  const theme = useTheme();
  const latest = useRef(actions);
  useLayoutEffect(() => {
    latest.current = actions;
  });
  // Screens re-render with every poll: the native buttons are rebuilt only when they look
  // different, and call whatever handler is current.
  const look = JSON.stringify(actions.map((a) => ({ ...a, color: a.color ?? theme.text })));
  return useMemo(() => {
    const items = JSON.parse(look) as (Omit<HeaderAction, 'onPress'> & { color: string })[];
    const press = (i: number) => () => latest.current[i]?.onPress();
    if (Platform.OS === 'ios')
      return (
        <Stack.Toolbar placement="right">
          {items.map((a, i) => (
            <Stack.Toolbar.Button
              key={a.label}
              onPress={press(i)}
              disabled={a.disabled}
              tintColor={a.color}
              accessibilityLabel={a.label}>
              <Stack.Toolbar.Icon sf={a.icon.ios} />
              {a.badge ? <Stack.Toolbar.Badge>{String(a.badge)}</Stack.Toolbar.Badge> : null}
            </Stack.Toolbar.Button>
          ))}
        </Stack.Toolbar>
      );
    return (
      <Stack.Screen
        options={{
          headerRight: () => (
            <View style={styles.row}>
              {items.map((a, i) => (
                <Pressable
                  key={a.label}
                  hitSlop={8}
                  disabled={a.disabled}
                  accessibilityRole="button"
                  accessibilityLabel={a.label}
                  onPress={press(i)}
                  style={({ pressed }) => [
                    styles.button,
                    (pressed || a.disabled) && { opacity: 0.5 },
                  ]}>
                  <SymbolView
                    name={{ ...a.icon, web: a.icon.android }}
                    size={20}
                    weight="medium"
                    tintColor={a.color}
                  />
                  {a.badge ? (
                    <View style={styles.badge}>
                      <ThemedText style={styles.badgeText}>{a.badge}</ThemedText>
                    </View>
                  ) : null}
                </Pressable>
              ))}
            </View>
          ),
        }}
      />
    );
  }, [look]);
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 4 },
  button: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  badge: {
    position: 'absolute',
    top: 0,
    right: 0,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FF3B30',
  },
  badgeText: { color: '#fff', fontSize: 10, lineHeight: 13, fontWeight: '700' },
});
