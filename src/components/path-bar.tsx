import { SymbolView } from 'expo-symbols';
import { useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';

type Crumb = { label: string; p: string; root?: boolean };

/** "/var/www/site" → Disk › var › www › site; "C:\\Users\\x" → C: › Users › x. */
function crumbsOf(dir: string): Crumb[] {
  const win = /^[A-Za-z]:/.test(dir);
  const sep = win ? '\\' : '/';
  const parts = dir.split(/[\\/]/).filter(Boolean);
  if (win) {
    const drive = parts.shift() ?? dir.slice(0, 2);
    const out: Crumb[] = [{ label: drive, p: `${drive}\\`, root: true }];
    parts.forEach((x, i) => out.push({ label: x, p: [drive, ...parts.slice(0, i + 1)].join(sep) }));
    return out;
  }
  const out: Crumb[] = [{ label: tr('Диск', 'Disk'), p: '/', root: true }];
  parts.forEach((x, i) => out.push({ label: x, p: `/${parts.slice(0, i + 1).join('/')}` }));
  return out;
}

/** Where we are: tap a folder to go up to it; scrolled to the end on long paths. */
export function PathBar({
  dir,
  onGo,
  onLongPress,
}: {
  dir: string;
  onGo: (p: string) => void;
  /** E.g. copy the path. */
  onLongPress?: () => void;
}) {
  const theme = useTheme();
  const ref = useRef<ScrollViewInstance>(null);
  const crumbs = crumbsOf(dir);
  return (
    // Edge to edge like the other scrolling rows: it leaves the screen's side padding and
    // keeps the first crumb's text in line with the content below.
    <Pressable onLongPress={onLongPress} style={styles.pathBar}>
      <ScrollView
        ref={ref}
        horizontal
        showsHorizontalScrollIndicator={false}
        onContentSizeChange={() => ref.current?.scrollToEnd({ animated: false })}
        contentContainerStyle={styles.crumbs}>
        {crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return (
            <View key={c.p} style={styles.crumb}>
              <Pressable
                disabled={last}
                onPress={() => onGo(c.p)}
                hitSlop={6}
                style={({ pressed }) => [
                  styles.crumbBtn,
                  last && { backgroundColor: theme.backgroundElement },
                  pressed && { opacity: 0.5 },
                ]}>
                {c.root && (
                  <SymbolView
                    name={{ ios: 'internaldrive', android: 'storage', web: 'storage' }}
                    size={14}
                    tintColor={last ? theme.text : theme.accent}
                  />
                )}
                <ThemedText
                  numberOfLines={1}
                  style={[
                    styles.crumbText,
                    { color: last ? theme.text : theme.accent },
                    last && styles.crumbLast,
                  ]}>
                  {c.label}
                </ThemedText>
              </Pressable>
              {!last && (
                <SymbolView
                  name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                  size={10}
                  tintColor={theme.textSecondary}
                />
              )}
            </View>
          );
        })}
      </ScrollView>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pathBar: { marginHorizontal: -Spacing.three },
  // The crumb's own padding (8) plus this lines its text up with the screen's padding.
  crumbs: { alignItems: 'center', gap: 2, paddingHorizontal: Spacing.three - 8 },
  crumb: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  crumbBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    maxWidth: 220,
  },
  crumbText: { fontSize: 14, lineHeight: 18, fontWeight: '500' },
  crumbLast: { fontWeight: '600' },
});
