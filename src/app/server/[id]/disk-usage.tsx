import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { duCommand, parseDu } from '@/lib/disk';
import { formatBytes } from '@/lib/metrics';
import { useShellQuery } from '@/lib/shell-query';

/** One folder: its biggest folders and files; tap a folder to go inside. */
export default function DiskUsageScreen() {
  const { id, path: raw } = useLocalSearchParams<{ id: string; path?: string }>();
  const path = raw && raw.startsWith('/') ? raw : '/';
  const theme = useTheme();
  const q = useShellQuery(id, duCommand(path), (r) => parseDu(path, r.stdout), { root: true });
  const d = q.data;
  const title = path === '/' ? '/' : (path.replace(/\/+$/, '').split('/').pop() ?? path);

  const copy = (p: string) => {
    Clipboard.setStringAsync(p).then(() => {
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    });
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title }} />
      <Pressable onLongPress={() => copy(path)}>
        <ThemedText type="code" style={[styles.path, { color: theme.textSecondary }]}>
          {path}
        </ThemedText>
      </Pressable>

      {!d && q.loading && (
        <View style={styles.loading}>
          <ActivityIndicator />
          <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
            {path === '/'
              ? 'Считаю размер папок… На больших дисках это может занять до минуты'
              : 'Считаю размер папок…'}
          </ThemedText>
        </View>
      )}
      <ErrorText error={q.error} />

      {d && (
        <>
          <ThemedText style={styles.total}>{formatBytes(d.total)}</ThemedText>
          {d.partial && (
            <ThemedText style={[styles.small, { color: theme.warning }]}>
              Подсчёт прерван по времени — размеры неполные
            </ThemedText>
          )}
          {d.entries.length === 0 ? (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              Папка пуста
            </ThemedText>
          ) : (
            <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
              {d.entries.map((e, n) => {
                const pct = d.total ? (e.size / d.total) * 100 : 0;
                return (
                  <Pressable
                    key={e.path}
                    onPress={
                      e.dir
                        ? () =>
                            router.push({
                              pathname: '/server/[id]/disk-usage',
                              params: { id, path: e.path },
                            })
                        : undefined
                    }
                    onLongPress={() => copy(e.path)}
                    style={({ pressed }) => [
                      styles.row,
                      n > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.border,
                      },
                      pressed && e.dir && { backgroundColor: theme.backgroundSelected },
                    ]}>
                    <SymbolView
                      name={
                        e.dir
                          ? { ios: 'folder.fill', android: 'folder', web: 'folder' }
                          : { ios: 'doc.fill', android: 'description', web: 'description' }
                      }
                      size={20}
                      tintColor={e.dir ? '#FF9500' : theme.textSecondary}
                    />
                    <View style={styles.flex}>
                      <View style={styles.between}>
                        <ThemedText style={styles.name} numberOfLines={1}>
                          {e.name}
                        </ThemedText>
                        <ThemedText style={[styles.size, { color: theme.textSecondary }]}>
                          {formatBytes(e.size)}
                        </ThemedText>
                      </View>
                      <View style={[styles.bar, { backgroundColor: theme.backgroundSelected }]}>
                        <View
                          style={[
                            styles.barFill,
                            {
                              backgroundColor: pct >= 40 ? theme.warning : theme.accent,
                              width: `${Math.min(100, Math.max(1, pct))}%`,
                            },
                          ]}
                        />
                      </View>
                    </View>
                    {e.dir ? (
                      <SymbolView
                        name={{
                          ios: 'chevron.right',
                          android: 'chevron_right',
                          web: 'chevron_right',
                        }}
                        size={13}
                        tintColor={theme.textSecondary}
                      />
                    ) : (
                      <View style={styles.chevronGap} />
                    )}
                  </Pressable>
                );
              })}
            </View>
          )}
          <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
            Показаны 60 самых больших. Другие разделы диска (например, отдельный /home) считаются
            отдельно. Долгое нажатие — скопировать путь.
          </ThemedText>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, gap: 6 },
  path: { fontSize: 13, lineHeight: 18, paddingHorizontal: 4 },
  loading: { alignItems: 'center', gap: 10, paddingVertical: 24 },
  center: { textAlign: 'center', paddingHorizontal: 16 },
  small: { fontSize: 13, lineHeight: 18 },
  total: { fontSize: 28, lineHeight: 34, fontWeight: '700', paddingHorizontal: 4 },
  list: { borderRadius: 16, overflow: 'hidden' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  between: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 8,
  },
  name: { flex: 1, fontSize: 16, lineHeight: 21 },
  size: { fontSize: 14, lineHeight: 19, fontVariant: ['tabular-nums'] },
  bar: { height: 4, borderRadius: 2, overflow: 'hidden' },
  barFill: { height: 4, borderRadius: 2 },
  chevronGap: { width: 13 },
});
