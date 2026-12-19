import { SymbolView } from 'expo-symbols';
import { useCallback, useMemo, useRef, useState, type ReactElement } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, View } from 'react-native';

import { LogRow } from '@/components/log-row';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import type { LogEntry } from '@/lib/log-parse';

type Entry = LogEntry & { source?: string };

const keyOf = (e: Entry) => e.key ?? String(e.id);

/**
 * Log lines, the newest at the bottom like in a terminal. The list is drawn from the bottom up
 * (inverted): it opens right on the newest lines instead of drawing everything and scrolling
 * down to them. New lines don't move what is being read further up.
 */
export function LogList({
  entries,
  needle,
  fontSize,
  mask,
  onCopy,
  onOlder,
  loadingOlder,
  top,
  empty,
  jumpLabel,
}: {
  /** Oldest first. */
  entries: Entry[];
  needle: string;
  fontSize: number;
  mask: (s: string) => string;
  onCopy: (e: Entry) => void;
  /** The user came to the oldest line. */
  onOlder?: () => void;
  loadingOlder?: boolean;
  /** Above the oldest line. */
  top?: ReactElement | null;
  empty: string;
  jumpLabel?: string;
}) {
  const theme = useTheme();
  const list = useRef<FlatList<Entry>>(null);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const data = useMemo(() => [...entries].reverse(), [entries]);

  const toggle = useCallback(
    (e: Entry) =>
      setExpanded((s) => {
        const next = new Set(s);
        if (!next.delete(keyOf(e))) next.add(keyOf(e));
        return next;
      }),
    [],
  );

  if (!data.length)
    return (
      <View style={styles.empty}>
        {loadingOlder ? (
          <ActivityIndicator />
        ) : (
          <ThemedText style={[styles.emptyText, { color: theme.textSecondary }]}>
            {empty}
          </ThemedText>
        )}
        {top}
      </View>
    );

  return (
    <View style={styles.fill}>
      <FlatList
        ref={list}
        inverted
        data={data}
        extraData={expanded}
        keyExtractor={keyOf}
        renderItem={({ item }) => (
          <LogRow
            entry={item}
            source={item.source}
            needle={needle}
            open={expanded.has(keyOf(item))}
            onPress={toggle}
            onCopy={onCopy}
            mask={mask}
            fontSize={fontSize}
          />
        )}
        // At the bottom new lines show by themselves; further up the text stays put.
        maintainVisibleContentPosition={scrolledUp ? { minIndexForVisible: 0 } : undefined}
        onScroll={(e) => {
          const up = e.nativeEvent.contentOffset.y > 60;
          if (up !== scrolledUp) setScrolledUp(up);
        }}
        scrollEventThrottle={100}
        onEndReached={onOlder}
        onEndReachedThreshold={1.5}
        ListFooterComponent={
          <View>
            {top}
            {loadingOlder && <ActivityIndicator style={styles.older} />}
          </View>
        }
        initialNumToRender={20}
        maxToRenderPerBatch={20}
        windowSize={9}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.list}
      />
      {scrolledUp && (
        <Pressable
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
          accessibilityRole="button"
          style={[styles.jump, { backgroundColor: theme.text }]}>
          <SymbolView
            name={{ ios: 'arrow.down', android: 'arrow_downward', web: 'arrow_downward' }}
            size={13}
            weight="bold"
            tintColor={theme.background}
          />
          <ThemedText style={[styles.jumpText, { color: theme.background }]}>
            {jumpLabel ?? tr('В конец', 'To bottom')}
          </ThemedText>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // Upside down: a short log starts at the top of the screen, not at its bottom.
  list: { paddingVertical: 8, flexGrow: 1, justifyContent: 'flex-end' },
  older: { marginVertical: 16 },
  empty: { flex: 1, padding: 32, gap: 16 },
  emptyText: { textAlign: 'center', fontSize: 14, lineHeight: 20 },
  jump: {
    position: 'absolute',
    alignSelf: 'center',
    bottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    height: 34,
    borderRadius: 17,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  jumpText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
});
