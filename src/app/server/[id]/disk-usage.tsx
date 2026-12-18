import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { PathBar } from '@/components/path-bar';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { duCommand, parseDu, type DuEntry } from '@/lib/disk';
import { supports, unsupportedText } from '@/lib/capabilities';
import { remove } from '@/lib/files';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

/** One folder: its biggest folders and files; tap a folder to go inside. */
export default function DiskUsageScreen() {
  const { id, path: raw } = useLocalSearchParams<{ id: string; path?: string }>();
  const path = raw && raw.startsWith('/') ? raw : '/';
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const unsupported = !!platform && !supports(platform, 'disk');
  const q = useShellQuery(
    id,
    unsupported ? null : duCommand(path),
    (r) => parseDu(path, r.stdout),
    {
      root: true,
    },
  );
  const d = q.data;
  const title =
    path === '/'
      ? tr('Весь диск', 'Whole disk')
      : (path.replace(/\/+$/, '').split('/').pop() ?? path);

  const [deleting, setDeleting] = useBusyState<string | null>(null, 'deleting');

  /** Parts of the system where deleting by size is a bad idea. */
  const risky = (p: string) =>
    /^\/(usr|etc|boot|lib|lib64|bin|sbin|opt|snap)(\/|$)/.test(p) ||
    /^\/var\/lib\/(docker|containerd|mysql|postgresql|pgsql|mongodb|redis|dpkg|rpm|apt|pacman|apk)(\/|$)/.test(
      p,
    ) ||
    /^\/(lib\/apk|var\/db\/(pkg|postgres|mysql|freebsd-update))(\/|$)/.test(p);

  const del = (e: DuEntry) => {
    const s = getServer(id);
    if (!s) return;
    const dir = e.path.replace(/\/[^/]+\/?$/, '') || '/';
    Alert.alert(
      tr(`Удалить ${e.name}?`, `Delete ${e.name}?`),
      `${e.path}\n${formatBytes(e.size)}${e.dir ? tr(' — папка со всем содержимым', ' — folder with all its contents') : ''}${tr('. Без корзины, отменить нельзя.', '. There’s no trash; this can’t be undone.')}${
        risky(e.path)
          ? tr(
              '\n\n⚠️ Это системная папка или данные программы (база, Docker). Удаление может сломать сервер или потерять данные. Для Docker и пакетов лучше «Очистка» на экране «Диск».',
              '\n\n⚠️ This is a system folder or app data (a database, Docker). Deleting it can break the server or lose data. For Docker and packages, use Cleanup on the Disk screen instead.',
            )
          : ''
      }`,
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Удалить', 'Delete'),
          style: 'destructive',
          onPress: async () => {
            setDeleting(e.path);
            try {
              await remove(s, true, dir, {
                name: e.name,
                type: e.dir ? 'dir' : 'file',
                size: e.size,
                mtime: 0,
                mode: '',
                owner: '',
              });
              if (Platform.OS !== 'web')
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
            } catch (err) {
              Alert.alert(
                tr('Не удалено', 'Not deleted'),
                err instanceof Error ? err.message : String(err),
              );
            } finally {
              setDeleting(null);
              q.refresh();
            }
          },
        },
      ],
    );
  };

  const menu = (e: DuEntry) => {
    const dir = e.path.replace(/\/[^/]+\/?$/, '') || '/';
    const options = [
      { text: tr('Удалить', 'Delete'), run: () => del(e) },
      {
        text: tr('Показать в «Файлах»', 'Show in Files'),
        run: () =>
          router.push({
            pathname: '/server/[id]/files',
            params: { id, path: e.dir ? e.path : dir, root: '1' },
          }),
      },
      { text: tr('Скопировать путь', 'Copy path'), run: () => copy(e.path) },
    ];
    if (Platform.OS === 'ios')
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: e.name,
          message: `${e.path} · ${formatBytes(e.size)}`,
          options: [...options.map((o) => o.text), tr('Отмена', 'Cancel')],
          destructiveButtonIndex: 0,
          cancelButtonIndex: options.length,
        },
        (i) => options[i]?.run(),
      );
    else
      Alert.alert(e.name, `${e.path} · ${formatBytes(e.size)}`, [
        ...options.map((o, i) => ({
          text: o.text,
          style: i === 0 ? ('destructive' as const) : undefined,
          onPress: o.run,
        })),
        { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
      ]);
  };

  const copy = (p: string) => {
    Clipboard.setStringAsync(p).then(() => {
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    });
  };

  if (unsupported)
    return (
      <Screen>
        <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
          {unsupportedText(platform)}
        </ThemedText>
      </Screen>
    );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title }} />
      <PathBar
        dir={path}
        onGo={(p) => router.push({ pathname: '/server/[id]/disk-usage', params: { id, path: p } })}
        onLongPress={() => copy(path)}
      />

      {!d && q.loading && (
        <View style={styles.loading}>
          <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
            {path === '/'
              ? tr(
                  'Считаю размер папок… На больших дисках это может занять до минуты',
                  'Calculating folder sizes… On large disks this can take up to a minute',
                )
              : tr('Считаю размер папок…', 'Calculating folder sizes…')}
          </ThemedText>
        </View>
      )}
      {!d && q.loading && <ScreenSkeleton sections={[8]} />}
      <ErrorText error={q.error} />

      {d && (
        <>
          <View style={styles.totalBox}>
            <ThemedText style={styles.total}>{formatBytes(d.total)}</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {path === '/'
                ? tr('занято на системном разделе', 'used on the system partition')
                : tr('занимает эта папка', 'taken by this folder')}
            </ThemedText>
          </View>
          {d.partial && (
            <ThemedText style={[styles.small, { color: theme.warning }]}>
              {tr(
                'Подсчёт прерван по времени — размеры неполные',
                'The count timed out — sizes are incomplete',
              )}
            </ThemedText>
          )}
          {d.entries.length === 0 ? (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr('Папка пуста', 'The folder is empty')}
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
                    onLongPress={() => menu(e)}
                    disabled={deleting === e.path}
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
                    {deleting === e.path ? (
                      <ActivityIndicator />
                    ) : e.dir ? (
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
            {tr(
              'Показаны 60 самых больших. Другие разделы диска (например, отдельный /home) считаются отдельно. Долгое нажатие — удалить, открыть в «Файлах» или скопировать путь.',
              'Showing the 60 largest. Other partitions (such as a separate /home) are counted separately. Long-press to delete, show in Files or copy the path.',
            )}
          </ThemedText>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, gap: 6 },
  totalBox: { paddingHorizontal: 4, gap: 2 },
  loading: { alignItems: 'center', gap: 10, paddingVertical: 24 },
  center: { textAlign: 'center', paddingHorizontal: 16 },
  small: { fontSize: 13, lineHeight: 18 },
  total: { fontSize: 28, lineHeight: 34, fontWeight: '700' },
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
