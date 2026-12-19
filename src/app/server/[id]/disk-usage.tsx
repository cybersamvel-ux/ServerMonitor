import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { SymbolView } from 'expo-symbols';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { PathBar } from '@/components/path-bar';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { Skeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { deletedSince, duCommand, holdsData, markDeleted, parseDu, type DuEntry } from '@/lib/disk';
import { supports, unsupportedText } from '@/lib/capabilities';
import { remove } from '@/lib/files';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { usePrivacy } from '@/lib/privacy';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

/** One folder: its biggest folders and files; tap a folder to go inside. */
export default function DiskUsageScreen() {
  const {
    id,
    path: raw,
    size,
  } = useLocalSearchParams<{
    id: string;
    path?: string;
    /** Its size, when the folder above has already counted it. */
    size?: string;
  }>();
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
  const privacy = usePrivacy();

  // Something was deleted deeper inside: this folder's size has changed too.
  const { refresh, updatedAt } = q;
  useFocusEffect(
    useCallback(() => {
      if (updatedAt && deletedSince(id, updatedAt)) refresh();
    }, [id, updatedAt, refresh]),
  );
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

  const del = async (e: DuEntry) => {
    const s = getServer(id);
    if (!s || deleting) return;
    if (holdsData(e.path)) {
      notify(
        tr('Здесь могут быть данные', 'There may be data here'),
        tr(
          `${e.path}: тут хранятся базы данных или тома и контейнеры Docker, поэтому отсюда это не удаляется. Том или контейнер можно удалить на экране Docker.`,
          `${e.path}: databases or Docker volumes and containers live here, so this can’t be deleted from this screen. A volume or a container can be deleted on the Docker screen.`,
        ),
      );
      return;
    }
    const dir = e.path.replace(/\/[^/]+\/?$/, '') || '/';
    if (
      !(await confirmAction(
        tr(`Удалить ${e.name}?`, `Delete ${e.name}?`),
        `${e.path}\n${formatBytes(e.size)}${e.dir ? tr(', папка со всем содержимым', ', the folder with all its contents') : ''}${tr('. Корзины нет, вернуть будет нельзя.', '. There’s no trash, this can’t be undone.')}${
          risky(e.path)
            ? tr(
                '\n\nЭто системная папка или данные программы (база, Docker). Удаление может сломать сервер. Логи, пакеты и Docker безопаснее чистить на экране «Диск».',
                '\n\nThis is a system folder or a program’s data (a database, Docker). Deleting it can break the server. Logs, packages and Docker are safer to clean on the Disk screen.',
              )
            : ''
        }`,
        tr('Удалить', 'Delete'),
      ))
    )
      return;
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
      markDeleted(id);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (err) {
      notify(
        tr('Не удалено', 'Not deleted'),
        privacy.text(err instanceof Error ? err.message : String(err)),
      );
    } finally {
      setDeleting(null);
      q.refresh();
    }
  };

  const menu = (e: DuEntry) => {
    const dir = e.path.replace(/\/[^/]+\/?$/, '') || '/';
    showSheet(e.name, `${e.path}\n${formatBytes(e.size)}`, [
      {
        text: tr('Показать в «Файлах»', 'Show in Files'),
        run: () =>
          router.push({
            pathname: '/server/[id]/files',
            params: { id, path: e.dir ? e.path : dir, root: '1' },
          }),
      },
      { text: tr('Скопировать путь', 'Copy path'), run: () => copy(e.path) },
      { text: tr('Удалить', 'Delete'), destructive: true, run: () => void del(e) },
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
    // The path shows at once; the wait below has the shape of the real list.
    <Screen skeleton={false} refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title }} />
      <PathBar
        dir={path}
        onGo={(p) => router.push({ pathname: '/server/[id]/disk-usage', params: { id, path: p } })}
        onLongPress={() => copy(path)}
      />

      {!d && q.loading && <Counting known={Number(size) || 0} />}
      <ErrorText error={q.error && privacy.text(q.error.message)} />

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
                'Не успел посчитать всё, размеры неполные',
                'Ran out of time, the sizes are incomplete',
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
                              params: { id, path: e.path, size: String(e.size) },
                            })
                        : () => menu(e)
                    }
                    onLongPress={() => menu(e)}
                    disabled={deleting === e.path}
                    style={({ pressed }) => [
                      styles.row,
                      n > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.border,
                      },
                      pressed && { backgroundColor: theme.backgroundSelected },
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
                          {privacy.text(e.name)}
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
              `${d.entries.length >= 60 ? 'Показаны 60 самых больших. ' : ''}Нажмите на файл или задержите палец на папке, чтобы удалить, открыть в «Файлах» или скопировать путь. Отдельные разделы диска сюда не входят.`,
              `${d.entries.length >= 60 ? 'The 60 largest are shown. ' : ''}Tap a file or hold a folder to delete it, show it in Files or copy the path. Separate partitions are not included.`,
            )}
          </ThemedText>
        </>
      )}
    </Screen>
  );
}

const NAME_W = ['46%', '62%', '34%', '54%', '40%', '58%', '30%', '50%'] as const;
const BAR_W = ['86%', '52%', '38%', '26%', '18%', '12%', '8%', '5%'] as const;

/** The folder while `du` counts it: same places and heights as the result, so nothing jumps. */
function Counting({ known }: { known: number }) {
  const theme = useTheme();
  const [sec, setSec] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setSec((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <>
      <View style={styles.totalBox}>
        {known ? (
          <ThemedText style={styles.total}>{formatBytes(known)}</ThemedText>
        ) : (
          <View style={styles.totalWait}>
            <Skeleton width={130} height={24} radius={8} />
          </View>
        )}
        <View style={styles.status}>
          <ActivityIndicator size="small" style={styles.spinner} />
          <ThemedText style={[styles.small, styles.statusText, { color: theme.textSecondary }]}>
            {sec < 5
              ? tr('Считаю размер папок…', 'Counting folder sizes…')
              : tr(
                  `Считаю размер папок, ${sec} с. Большой диск занимает до двух минут`,
                  `Counting folder sizes, ${sec} s. A large disk takes up to two minutes`,
                )}
          </ThemedText>
        </View>
      </View>
      <View
        accessibilityState={{ busy: true }}
        style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
        {NAME_W.map((w, n) => (
          <View
            key={n}
            style={[
              styles.row,
              n > 0 && {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.border,
              },
            ]}>
            <Skeleton width={20} height={20} radius={5} />
            <View style={styles.flex}>
              <View style={[styles.between, styles.nameWait]}>
                <Skeleton width={w} height={13} />
                <Skeleton width={52} height={12} />
              </View>
              <Skeleton width={BAR_W[n]} height={4} radius={2} />
            </View>
            <View style={styles.chevronGap} />
          </View>
        ))}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, gap: 6 },
  totalBox: { paddingHorizontal: 4, gap: 2 },
  totalWait: { height: 34, justifyContent: 'center' },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  // Smaller than the line of text, so the row keeps the text's height.
  spinner: { width: 16, height: 16, transform: [{ scale: 0.75 }] },
  statusText: { flex: 1 },
  nameWait: { height: 21, alignItems: 'center' },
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
