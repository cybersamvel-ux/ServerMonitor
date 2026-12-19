import { router, usePathname } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { FadeInDown, FadeOutDown } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { askEnd } from '@/lib/terminal/ask-end';
import {
  closeSession,
  dockSessions,
  isDockHidden,
  targetParams,
  useSessionsVersion,
  type Session,
} from '@/lib/terminal/sessions';

/**
 * Minimised terminals: a pill at the bottom of every screen while a session runs.
 * Tap opens the terminal where it was; with several, a list. Long press ends them.
 */
export function TerminalDock() {
  useSessionsVersion();
  const path = usePathname();
  const insets = useSafeAreaInsets();
  const list = dockSessions().filter((s) => getServer(s.serverId));
  if (!list.length || isDockHidden() || path.endsWith('/terminal')) return null;

  const label = (s: Session) => {
    const server = getServer(s.serverId)?.name ?? '';
    return s.target.kind === 'host'
      ? `${server}${s.target.root ? ' (root)' : ''}${s.tab ? ` · ${s.tab + 1}` : ''}`
      : `${server} · ${s.title}`;
  };
  const open = (s: Session) =>
    router.push({
      pathname: '/server/[id]/terminal',
      params: targetParams(s.serverId, s.target, s.tab),
    });
  const onPress = () =>
    list.length === 1
      ? open(list[0])
      : showSheet(
          tr('Открытые терминалы', 'Open terminals'),
          undefined,
          list.map((s) => ({ text: label(s), run: () => open(s) })),
        );
  const onLongPress = () =>
    showSheet(tr('Терминалы', 'Terminals'), undefined, [
      ...list.map((s) => ({
        text: tr(`Завершить: ${label(s)}`, `End: ${label(s)}`),
        destructive: true,
        run: () => askEnd(s, label(s)),
      })),
      ...(list.length > 1
        ? [
            {
              text: tr('Завершить все', 'End all'),
              destructive: true,
              run: () =>
                Alert.alert(
                  tr('Завершить все терминалы?', 'End all terminals?'),
                  tr(
                    'Программы в них остановятся. Сеансы tmux останутся на серверах.',
                    'Programs in them stop. tmux sessions stay on the servers.',
                  ),
                  [
                    { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                    {
                      text: tr('Завершить все', 'End all'),
                      style: 'destructive',
                      onPress: () => list.forEach((s) => void closeSession(s.key)),
                    },
                  ],
                ),
            },
          ]
        : []),
    ]);

  const live = list.filter((s) => s.state === 'open').length;
  const first = list[0];
  return (
    <Animated.View
      entering={FadeInDown.duration(200)}
      exiting={FadeOutDown.duration(150)}
      pointerEvents="box-none"
      style={[styles.wrap, { bottom: insets.bottom + 12 }]}>
      <Pressable
        onPress={onPress}
        onLongPress={onLongPress}
        accessibilityRole="button"
        accessibilityLabel={tr('Открыть терминал', 'Open terminal')}
        accessibilityHint={tr('Удерживайте, чтобы завершить', 'Hold to end')}
        style={({ pressed }) => [styles.pill, pressed && { opacity: 0.8 }]}>
        <SymbolView
          name={{ ios: 'apple.terminal.fill', android: 'terminal', web: 'terminal' }}
          size={16}
          tintColor="#fff"
        />
        <Text style={styles.text} numberOfLines={1}>
          {list.length === 1
            ? label(first)
            : tr(`Терминалы: ${list.length}`, `Terminals: ${list.length}`)}
        </Text>
        <View style={[styles.dot, { backgroundColor: live ? '#30D158' : '#FFD60A' }]} />
        <SymbolView
          name={{ ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }}
          size={12}
          weight="semibold"
          tintColor="#c7c7cc"
        />
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    maxWidth: 360,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 22,
    backgroundColor: '#1c1f24',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  text: { color: '#fff', fontSize: 14, fontWeight: '600', flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4 },
});
