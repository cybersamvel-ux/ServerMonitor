import { SymbolView } from 'expo-symbols';
import * as Haptics from 'expo-haptics';
import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import {
  GestureDetector,
  GestureHandlerRootView,
  usePanGesture,
} from 'react-native-gesture-handler';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import {
  allServers,
  ordered,
  setServerOrder,
  updateServer,
  useServers,
  type Server,
} from '@/lib/servers';
import { tr } from '@/lib/i18n';
import { useHeaderInset } from '@/components/screen';
import { MaxContentWidth } from '@/constants/theme';

const ROW = 60;

/** Server order on the home screen: drag by the handle, pin to keep on top. */
export default function ReorderScreen() {
  const theme = useTheme();
  const inset = useHeaderInset();
  const { servers } = useServers();
  const list = ordered(servers);
  const [drag, setDragState] = useState<Drag | null>(null);
  // Gesture callbacks fire outside React's render: they read the latest drag here.
  const dragRef = useRef<Drag | null>(null);
  const setDrag = (d: Drag | null) => {
    dragRef.current = d;
    setDragState(d);
  };

  const target = drag ? clampIndex(drag.from + Math.round(drag.dy / ROW), list, drag.id) : -1;

  const drop = () => {
    const d = dragRef.current;
    if (!d) return;
    const cur = ordered(allServers());
    const to = clampIndex(d.from + Math.round(d.dy / ROW), cur, d.id);
    const ids = cur.map((s) => s.id);
    const [moved] = ids.splice(d.from, 1);
    ids.splice(to, 0, moved);
    setDrag(null);
    if (to !== d.from) {
      setServerOrder(ids);
      if (Platform.OS !== 'web') Haptics.selectionAsync();
    }
  };

  return (
    <GestureHandlerRootView style={styles.flex}>
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={[styles.content, inset.padTop ? { paddingTop: inset.padTop } : null]}
        scrollEnabled={!drag}
        {...inset.scrollProps}>
        <ThemedText style={[styles.hint, { color: theme.textSecondary }]}>
          {tr(
            'Перетащите сервер за ≡. Закреплённые всегда сверху и двигаются только между собой. Внутри групп на главном экране серверы идут в этом же порядке.',
            'Drag a server by ≡. Pinned servers always stay on top and move only among themselves. Within home-screen groups servers keep this order.',
          )}
        </ThemedText>
        <View style={[styles.group, { backgroundColor: theme.backgroundElement }]}>
          {list.map((s, i) => {
            const dragging = drag?.id === s.id;
            // Rows between the old and new place make room for the dragged one.
            let shift = 0;
            if (drag && !dragging) {
              if (drag.from < i && i <= target) shift = -ROW;
              if (target <= i && i < drag.from) shift = ROW;
            }
            return (
              <Row
                key={s.id}
                server={s}
                index={i}
                dragging={dragging}
                offset={dragging ? (drag?.dy ?? 0) : shift}
                onStart={() => {
                  if (Platform.OS !== 'web') Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  setDrag({ id: s.id, from: i, dy: 0 });
                }}
                onMove={(dy) => dragRef.current && setDrag({ ...dragRef.current, dy })}
                onEnd={drop}
              />
            );
          })}
        </View>
      </ScrollView>
    </GestureHandlerRootView>
  );
}

type Drag = { id: string; from: number; dy: number };

/** Pinned servers stay above the rest, the rest below. */
function clampIndex(i: number, list: Server[], id: string) {
  const pinned = list.filter((s) => s.pinned).length;
  const isPinned = !!list.find((s) => s.id === id)?.pinned;
  const lo = isPinned ? 0 : pinned;
  const hi = isPinned ? pinned - 1 : list.length - 1;
  return Math.max(lo, Math.min(hi, i));
}

function Row({
  server,
  index,
  dragging,
  offset,
  onStart,
  onMove,
  onEnd,
}: {
  server: Server;
  index: number;
  dragging: boolean;
  offset: number;
  onStart: () => void;
  onMove: (dy: number) => void;
  onEnd: () => void;
}) {
  const theme = useTheme();
  // The gesture may keep the callbacks of its first render: route through a ref.
  const cb = useRef({ onStart, onMove, onEnd });
  useEffect(() => {
    cb.current = { onStart, onMove, onEnd };
  });
  const pan = usePanGesture({
    runOnJS: true,
    minDistance: 2,
    onActivate: () => cb.current.onStart(),
    onUpdate: (e) => cb.current.onMove(e.translationY),
    onDeactivate: () => cb.current.onEnd(),
    onFinalize: () => cb.current.onEnd(),
  });
  return (
    <View
      style={[
        styles.row,
        {
          transform: [{ translateY: offset }],
          zIndex: dragging ? 10 : 0,
          backgroundColor: theme.backgroundElement,
          borderTopColor: index ? theme.border : 'transparent',
        },
        dragging && styles.lifted,
      ]}>
      <Pressable
        hitSlop={8}
        onPress={() => updateServer(server.id, { pinned: server.pinned ? undefined : true })}
        accessibilityLabel={
          server.pinned ? tr('Открепить', 'Unpin') : tr('Закрепить сверху', 'Pin to top')
        }>
        <SymbolView
          name={
            server.pinned
              ? { ios: 'pin.fill', android: 'push_pin', web: 'push_pin' }
              : { ios: 'pin', android: 'keep', web: 'keep' }
          }
          size={18}
          tintColor={server.pinned ? theme.accent : theme.textSecondary}
        />
      </Pressable>
      <View style={styles.flex}>
        <ThemedText style={styles.name} numberOfLines={1}>
          {server.name}
        </ThemedText>
        {!!(server.group || server.tags?.length) && (
          <ThemedText style={[styles.tags, { color: theme.textSecondary }]} numberOfLines={1}>
            {[server.group && `📁 ${server.group}`, server.tags?.join(', ')]
              .filter(Boolean)
              .join(' · ')}
          </ThemedText>
        )}
      </View>
      <GestureDetector gesture={pan}>
        <View style={styles.handle} accessibilityLabel={tr('Перетащить', 'Drag')}>
          <SymbolView
            name={{ ios: 'line.3.horizontal', android: 'drag_handle', web: 'drag_handle' }}
            size={20}
            tintColor={theme.textSecondary}
          />
        </View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, gap: 10, width: '100%', maxWidth: MaxContentWidth, alignSelf: 'center' },
  hint: { fontSize: 13, lineHeight: 18, paddingHorizontal: 4 },
  group: { borderRadius: 14, overflow: 'visible' },
  row: {
    height: ROW,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingLeft: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
  },
  lifted: {
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  name: { fontSize: 16, fontWeight: '500' },
  tags: { fontSize: 12, lineHeight: 16 },
  handle: { width: 52, height: ROW, alignItems: 'center', justifyContent: 'center' },
});
