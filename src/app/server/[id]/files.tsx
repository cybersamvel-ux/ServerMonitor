import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useRef, useState } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { EXISTING_COMMAND, checkerFor } from '@/lib/config-edit';
import {
  download,
  fileSize,
  isDir,
  join,
  listCommandFor,
  makeDir,
  nameProblem,
  parent,
  parseListing,
  remove,
  rename,
  sortEntries,
  upload,
  type Entry,
} from '@/lib/files';
import { locale, tr } from '@/lib/i18n';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { isWindows } from '@/lib/platform';
import { usePlatformReady } from '@/lib/platform-ready';

type Sort = 'name' | 'size' | 'date';
type Transfer = { label: string; done: number; total: number; signal: { cancelled: boolean } };

const parse = (r: { stdout: string }) => parseListing(r.stdout);
const parseExisting = (r: { stdout: string }) =>
  r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('/'));

const PLACES_COMMAND = `for d in /etc /var/log /var/www /srv /opt /home; do [ -d "$d" ] && echo "$d"; done; echo __OK__`;

const PLACE_INFO: Record<string, { title: string; icon: SymbolViewProps['name']; color: string }> =
  {
    '/': {
      title: tr('Весь диск', 'Whole disk'),
      icon: { ios: 'internaldrive.fill', android: 'storage', web: 'storage' },
      color: '#8E8E93',
    },
    '/etc': {
      title: tr('Настройки системы', 'System settings'),
      icon: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
      color: '#636366',
    },
    '/var/log': {
      title: tr('Логи', 'Logs'),
      icon: { ios: 'doc.plaintext.fill', android: 'receipt_long', web: 'receipt_long' },
      color: '#FF9500',
    },
    '/var/www': {
      title: tr('Сайты', 'Websites'),
      icon: { ios: 'globe', android: 'language', web: 'language' },
      color: '#34C759',
    },
    '/srv': {
      title: tr('Данные сервисов', 'Service data'),
      icon: { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' },
      color: '#A2845E',
    },
    '/opt': {
      title: tr('Программы', 'Applications'),
      icon: { ios: 'square.stack.3d.up.fill', android: 'apps', web: 'apps' },
      color: '#5856D6',
    },
    '/home': {
      title: tr('Пользователи', 'Users'),
      icon: { ios: 'person.2.fill', android: 'group', web: 'group' },
      color: '#30B0C7',
    },
  };

const CONFIGS_SHOWN = 5;

const TEXT_EXT =
  /\.(conf|cfg|ini|ya?ml|json|toml|env|txt|md|log|sh|bash|py|js|ts|php|rb|go|service|timer|socket|xml|html?|css|sql|properties|rules|list|lua|caddyfile)$/i;
const TEXT_NAMES =
  /^(Caddyfile|Dockerfile|Makefile|hosts|fstab|crontab|environment|sudoers|\..*rc|\.env.*|authorized_keys|config)$/;

function iconFor(e: Entry): { icon: SymbolViewProps['name']; color: string } {
  if (isDir(e))
    return { icon: { ios: 'folder.fill', android: 'folder', web: 'folder' }, color: '#007AFF' };
  if (e.type === 'link')
    return { icon: { ios: 'link', android: 'link', web: 'link' }, color: '#8E8E93' };
  if (/\.(zip|tar|gz|tgz|xz|bz2|7z|rar|zst)$/i.test(e.name))
    return {
      icon: { ios: 'archivebox.fill', android: 'archive', web: 'archive' },
      color: '#A2845E',
    };
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/i.test(e.name))
    return { icon: { ios: 'photo.fill', android: 'image', web: 'image' }, color: '#FF9500' };
  if (/\.(sql|db|sqlite3?|dump)$/i.test(e.name))
    return {
      icon: { ios: 'cylinder.fill', android: 'database', web: 'database' },
      color: '#5856D6',
    };
  if (TEXT_EXT.test(e.name) || TEXT_NAMES.test(e.name))
    return {
      icon: { ios: 'doc.text.fill', android: 'description', web: 'description' },
      color: '#34C759',
    };
  return { icon: { ios: 'doc.fill', android: 'draft', web: 'draft' }, color: '#8E8E93' };
}

function when(sec: number) {
  const d = new Date(sec * 1000);
  const now = new Date();
  return d.getFullYear() === now.getFullYear()
    ? d.toLocaleString(locale, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : d.toLocaleDateString(locale);
}

export default function FilesScreen() {
  const params = useLocalSearchParams<{ id: string; path?: string; root?: string }>();
  const id = params.id;
  const server = useServer(id);
  const theme = useTheme();
  const { platform, ready } = usePlatformReady(id);
  // Windows: an admin's SSH session is already elevated; no owners or modes to speak of.
  const win = isWindows(platform);
  const [root, setRoot] = useState(params.root === '1' || server?.username === 'root');
  const path = params.path || '~';
  const q = useShellQuery(id, ready ? listCommandFor(platform, path) : null, parse, {
    root: root && !win,
  });
  const atTop = !params.path;
  const configs = useShellQuery(id, atTop && ready && !win ? EXISTING_COMMAND : '', parseExisting, {
    root: true,
  });
  const places = useShellQuery(id, atTop && ready && !win ? PLACES_COMMAND : '', parseExisting, {
    root: true,
  });
  const [allConfigs, setAllConfigs] = useState(false);
  const [sort, setSort] = useState<Sort>('name');
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [naming, setNaming] = useState<{
    title: string;
    initial: string;
    run: (v: string) => Promise<unknown>;
  } | null>(null);
  const transferRef = useRef<Transfer | null>(null);

  const dir = q.data?.path ?? (path === '~' ? '' : path);
  const list = q.data ? sortEntries(q.data.entries, sort, hidden) : [];
  const hiddenCount = q.data ? q.data.entries.filter((e) => e.name.startsWith('.')).length : 0;

  const go = (p: string) =>
    router.push({
      pathname: '/server/[id]/files',
      params: { id, path: p, root: root ? '1' : '0' },
    });

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const progress = (label: string) => {
    const t: Transfer = { label, done: 0, total: 0, signal: { cancelled: false } };
    transferRef.current = t;
    setTransfer(t);
    return {
      signal: t.signal,
      onProgress: (done: number, total: number) => setTransfer({ ...t, done, total }),
    };
  };

  const share = async (e: Entry) => {
    const s = getServer(id);
    if (!s || !dir) return;
    const p = progress(tr(`Скачиваю ${e.name}`, `Downloading ${e.name}`));
    try {
      const file = await download(s, root, join(dir, e.name), e.size, p.onProgress, p.signal);
      setTransfer(null);
      if (Platform.OS === 'web' || !(await Sharing.isAvailableAsync())) {
        Alert.alert(tr('Скачано', 'Downloaded'), file.uri);
        return;
      }
      await Sharing.shareAsync(file.uri, { dialogTitle: e.name });
    } catch (err) {
      setTransfer(null);
      if (!p.signal.cancelled)
        Alert.alert(
          tr('Не скачалось', 'Download failed'),
          err instanceof Error ? err.message : String(err),
        );
    }
  };

  const pickAndUpload = async () => {
    const s = getServer(id);
    if (!s || !dir) return;
    const res = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled || !res.assets?.[0]) return;
    const asset = res.assets[0];
    const name = asset.name.replace(/\//g, '_');
    const exists = q.data?.entries.some((e) => e.name === name);
    const run = async () => {
      const p = progress(tr(`Загружаю ${name}`, `Uploading ${name}`));
      try {
        await upload(s, root, dir, new File(asset.uri), name, p.onProgress, p.signal);
        setTransfer(null);
        if (Platform.OS !== 'web')
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      } catch (err) {
        setTransfer(null);
        if (!p.signal.cancelled)
          Alert.alert(
            tr('Не загрузилось', 'Upload failed'),
            err instanceof Error ? err.message : String(err),
          );
      } finally {
        q.refresh();
      }
    };
    if (!exists) return run();
    Alert.alert(
      tr(`${name} уже есть`, `${name} already exists`),
      tr('Заменить файл на сервере?', 'Replace the file on the server?'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Заменить', 'Replace'), style: 'destructive', onPress: run },
      ],
    );
  };

  const openEditor = (e: Entry) =>
    router.push({
      pathname: '/server/[id]/edit-file',
      params: { id, path: join(dir, e.name), root: root ? '1' : '0' },
    });

  const menu = (e: Entry) => {
    const s = getServer(id);
    if (!s || !dir) return;
    const dirLike = isDir(e);
    const options: { text: string; destructive?: boolean; run: () => void }[] = [];
    if (dirLike) options.push({ text: tr('Открыть', 'Open'), run: () => go(join(dir, e.name)) });
    else {
      options.push({ text: tr('Открыть как текст', 'Open as text'), run: () => openEditor(e) });
      options.push({ text: tr('Скачать / поделиться', 'Download / share'), run: () => share(e) });
    }
    options.push({
      text: tr('Переименовать', 'Rename'),
      run: () =>
        setNaming({
          title: tr('Новое имя', 'New name'),
          initial: e.name,
          run: (v) => rename(s, root, dir, e.name, v),
        }),
    });
    options.push({
      text: tr('Удалить', 'Delete'),
      destructive: true,
      run: () =>
        Alert.alert(
          tr(`Удалить ${e.name}?`, `Delete ${e.name}?`),
          dirLike
            ? tr(
                'Папка будет удалена вместе со всем содержимым. Это не отменить.',
                'The folder and everything in it will be deleted. This can’t be undone.',
              )
            : tr(
                'Файл будет удалён без корзины. Это не отменить.',
                'The file will be deleted permanently. This can’t be undone.',
              ),
          [
            { text: tr('Отмена', 'Cancel'), style: 'cancel' },
            {
              text: tr('Удалить', 'Delete'),
              style: 'destructive',
              onPress: () => act(e.name, () => remove(s, root, dir, e)),
            },
          ],
        ),
    });
    const title = `${e.name}`;
    const message = [
      dirLike ? tr('папка', 'folder') : fileSize(e.size),
      win ? '' : e.mode,
      e.owner,
      e.mtime ? when(e.mtime) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          message,
          options: [...options.map((o) => o.text), tr('Отмена', 'Cancel')],
          cancelButtonIndex: options.length,
          destructiveButtonIndex: options.findIndex((o) => o.destructive),
        },
        (i) => options[i]?.run(),
      );
    } else {
      Alert.alert(title, message, [
        ...options.map((o) => ({
          text: o.text,
          style: o.destructive ? ('destructive' as const) : undefined,
          onPress: o.run,
        })),
        { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
      ]);
    }
  };

  const tap = (e: Entry) => {
    if (isDir(e)) return go(join(dir, e.name));
    if (
      e.type === 'file' &&
      (TEXT_EXT.test(e.name) || TEXT_NAMES.test(e.name)) &&
      e.size < 512 * 1024
    )
      return openEditor(e);
    menu(e);
  };

  const addMenu = () => {
    const s = getServer(id);
    if (!s || !dir) return;
    const newFolder = () =>
      setNaming({
        title: tr('Новая папка', 'New folder'),
        initial: '',
        run: (v) => makeDir(s, root, dir, v),
      });
    if (Platform.OS === 'ios')
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [
            tr('Загрузить файл с телефона', 'Upload file from phone'),
            tr('Новая папка', 'New folder'),
            tr('Отмена', 'Cancel'),
          ],
          cancelButtonIndex: 2,
        },
        (i) => (i === 0 ? pickAndUpload() : i === 1 ? newFolder() : undefined),
      );
    else
      Alert.alert(dir, undefined, [
        { text: tr('Загрузить файл с телефона', 'Upload file from phone'), onPress: pickAndUpload },
        { text: tr('Новая папка', 'New folder'), onPress: newFolder },
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      ]);
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen
        options={{
          title: atTop
            ? tr('Файлы', 'Files')
            : dir === '/'
              ? tr('Весь диск', 'Whole disk')
              : (dir.split(/[\\/]/).filter(Boolean).pop() ?? dir),
          headerRight: () => (
            <Pressable onPress={addMenu} hitSlop={10} disabled={!q.data}>
              <SymbolView
                name={{ ios: 'plus', android: 'add', web: 'add' }}
                size={22}
                tintColor={theme.accent}
              />
            </Pressable>
          ),
        }}
      />

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

      {atTop && !win && (
        <ListSection header={tr('Папки', 'Folders')}>
          {['/', ...(places.data ?? [])].map((p) => {
            const info = PLACE_INFO[p];
            return (
              <ListRow
                key={p}
                icon={info?.icon ?? { ios: 'folder.fill', android: 'folder', web: 'folder' }}
                iconColor={info?.color ?? '#007AFF'}
                title={info?.title ?? p}
                subtitle={p}
                chevron
                onPress={() => go(p)}
              />
            );
          })}
        </ListSection>
      )}

      {atTop && (configs.data?.length ?? 0) > 0 && (
        <ListSection
          header={tr(`Конфиги · ${configs.data!.length}`, `Configs · ${configs.data!.length}`)}
          footer={tr(
            'Перед сохранением приложение делает копию и проверяет файл (nginx -t, sshd -t…).',
            'Before saving, the app makes a backup and checks the file (nginx -t, sshd -t…).',
          )}>
          {(allConfigs ? configs.data! : configs.data!.slice(0, CONFIGS_SHOWN)).map((p) => {
            const file =
              /\.[a-z]+$|Caddyfile|hosts|fstab|crontab|environment|sshd_config$|jail\.local$/.test(
                p,
              );
            const check = checkerFor(p)?.label;
            return (
              <ListRow
                key={p}
                icon={
                  file
                    ? { ios: 'doc.badge.gearshape.fill', android: 'settings', web: 'settings' }
                    : {
                        ios: 'folder.badge.gearshape',
                        android: 'folder_special',
                        web: 'folder_special',
                      }
                }
                iconColor={file ? '#8E8E93' : '#007AFF'}
                title={p.split('/').pop() || p}
                subtitle={[
                  p.replace(/\/[^/]*$/, '') || '/',
                  check ? tr(`проверка ${check}`, `${check} check`) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                chevron
                onPress={() =>
                  file
                    ? router.push({
                        pathname: '/server/[id]/edit-file',
                        params: { id, path: p, root: '1' },
                      })
                    : router.push({
                        pathname: '/server/[id]/files',
                        params: { id, path: p, root: '1' },
                      })
                }
              />
            );
          })}
          {configs.data!.length > CONFIGS_SHOWN && (
            <ListRow
              icon={
                allConfigs
                  ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                  : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
              }
              iconColor={theme.accent}
              title={
                allConfigs
                  ? tr('Свернуть', 'Show less')
                  : tr(
                      `Все конфиги · ещё ${configs.data!.length - CONFIGS_SHOWN}`,
                      `All configs · ${configs.data!.length - CONFIGS_SHOWN} more`,
                    )
              }
              titleColor={theme.accent}
              onPress={() => setAllConfigs((v) => !v)}
            />
          )}
        </ListSection>
      )}

      {/* Path + options: they apply to the listing below */}
      {dir ? <PathBar dir={dir} onGo={go} /> : null}
      <View style={styles.chips}>
        {(['name', 'date', 'size'] as Sort[]).map((k) => (
          <Chip
            key={k}
            label={
              k === 'name'
                ? tr('По имени', 'Name')
                : k === 'date'
                  ? tr('Новые', 'Newest')
                  : tr('Большие', 'Largest')
            }
            active={sort === k}
            onPress={() => setSort(k)}
          />
        ))}
        {hiddenCount > 0 && (
          <Chip
            label={tr(`Скрытые · ${hiddenCount}`, `Hidden · ${hiddenCount}`)}
            active={hidden}
            onPress={() => setHidden((v) => !v)}
          />
        )}
        {server?.username !== 'root' && !win && (
          <Chip
            label="root"
            active={root}
            onPress={() => {
              setRoot((v) => !v);
            }}
          />
        )}
      </View>

      {q.data && (
        <ListSection
          header={
            atTop
              ? tr(`Домашняя папка · ${dir}`, `Home folder · ${dir}`)
              : tr(`Содержимое · ${list.length}`, `Contents · ${list.length}`)
          }
          footer={
            q.data.truncated
              ? tr(
                  'Показаны первые 3000 — папка слишком большая.',
                  'Showing the first 3000 — the folder is too large.',
                )
              : !q.data.writable
                ? dir === '/' && win
                  ? undefined
                  : tr(
                      `Только чтение${root || win ? '' : ' — включите root, чтобы менять файлы здесь'}.`,
                      `Read-only${root || win ? '' : ' — turn on root to change files here'}.`,
                    )
                : undefined
          }>
          {dir !== '/' && (
            <ListRow
              icon={{ ios: 'arrow.turn.left.up', android: 'turn_left', web: 'turn_left' }}
              iconColor="#C7C7CC"
              title=".."
              onPress={() => go(parent(dir))}
            />
          )}
          {list.length === 0 && (
            <ListRow
              icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
              iconColor="#C7C7CC"
              title={tr('Пусто', 'Empty')}
            />
          )}
          {list.map((e) => {
            const ic = iconFor(e);
            return (
              <Pressable key={e.name} onLongPress={() => menu(e)} delayLongPress={350}>
                <ListRow
                  icon={ic.icon}
                  iconColor={ic.color}
                  title={e.name}
                  subtitle={`${isDir(e) ? (e.type === 'link' ? tr('ссылка на папку', 'folder link') : tr('папка', 'folder')) : fileSize(e.size)} · ${when(e.mtime)}`}
                  chevron={isDir(e)}
                  onPress={busy ? undefined : () => tap(e)}
                  right={busy === e.name ? <ActivityIndicator /> : undefined}
                />
              </Pressable>
            );
          })}
        </ListSection>
      )}

      <NameModal
        state={naming}
        onClose={() => setNaming(null)}
        onDone={() => {
          setNaming(null);
          q.refresh();
        }}
      />

      <Modal visible={!!transfer} transparent animationType="fade">
        <View style={styles.overlay}>
          <View style={[styles.progressBox, { backgroundColor: theme.backgroundElement }]}>
            <ThemedText style={styles.body} numberOfLines={2}>
              {transfer?.label}
            </ThemedText>
            <View style={[styles.bar, { backgroundColor: theme.backgroundSelected }]}>
              <View
                style={[
                  styles.barFill,
                  {
                    backgroundColor: theme.accent,
                    width: `${transfer?.total ? Math.round((transfer.done / transfer.total) * 100) : 0}%`,
                  },
                ]}
              />
            </View>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {transfer?.total
                ? tr(
                    `${fileSize(transfer.done)} из ${fileSize(transfer.total)}`,
                    `${fileSize(transfer.done)} of ${fileSize(transfer.total)}`,
                  )
                : tr('Начинаю…', 'Starting…')}
            </ThemedText>
            <Button
              title={tr('Отменить', 'Cancel')}
              variant="secondary"
              onPress={() => {
                if (transferRef.current) transferRef.current.signal.cancelled = true;
                setTransfer(null);
              }}
            />
          </View>
        </View>
      </Modal>
    </Screen>
  );
}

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
function PathBar({ dir, onGo }: { dir: string; onGo: (p: string) => void }) {
  const theme = useTheme();
  const ref = useRef<ScrollViewInstance>(null);
  const crumbs = crumbsOf(dir);
  return (
    <View style={[styles.pathBar, { backgroundColor: theme.backgroundElement }]}>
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
                  last && { backgroundColor: theme.backgroundSelected },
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
    </View>
  );
}

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[styles.chip, { backgroundColor: active ? theme.text : theme.backgroundElement }]}>
      <ThemedText style={[styles.chipText, { color: active ? theme.background : theme.text }]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function NameModal({
  state,
  onClose,
  onDone,
}: {
  state: { title: string; initial: string; run: (v: string) => Promise<unknown> } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const theme = useTheme();
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const problem = value ? nameProblem(value) : null;
  return (
    <Modal
      visible={!!state}
      transparent
      animationType="fade"
      onShow={() => setValue(state?.initial ?? '')}
      onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={[styles.progressBox, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={styles.title}>{state?.title}</ThemedText>
          <TextInput
            value={value}
            onChangeText={setValue}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            selectTextOnFocus
            style={[styles.input, { color: theme.text, backgroundColor: theme.background }]}
          />
          {problem && (
            <ThemedText style={[styles.small, { color: theme.danger }]}>{problem}</ThemedText>
          )}
          <View style={styles.row}>
            <View style={styles.flex}>
              <Button title={tr('Отмена', 'Cancel')} variant="secondary" onPress={onClose} />
            </View>
            <View style={styles.flex}>
              <Button
                title={tr('Готово', 'Done')}
                loading={saving}
                disabled={!value.trim() || !!problem || value === state?.initial || saving}
                onPress={async () => {
                  if (!state) return;
                  setSaving(true);
                  try {
                    await state.run(value.trim());
                    onDone();
                  } catch (e) {
                    Alert.alert(
                      tr('Не получилось', 'Something went wrong'),
                      e instanceof Error ? e.message : String(e),
                    );
                  } finally {
                    setSaving(false);
                  }
                }}
              />
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  row: { flexDirection: 'row', gap: 10 },
  loader: { marginTop: 40 },
  pathBar: { borderRadius: 12, paddingHorizontal: 6, paddingVertical: 6 },
  crumbs: { alignItems: 'center', gap: 2 },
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
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  chipText: { fontSize: 13, lineHeight: 17, fontWeight: '500' },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  progressBox: { alignSelf: 'stretch', borderRadius: 18, padding: 20, gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  body: { fontSize: 16, lineHeight: 21 },
  small: { fontSize: 13, lineHeight: 18 },
  bar: { height: 6, borderRadius: 3, overflow: 'hidden' },
  barFill: { height: 6, borderRadius: 3 },
  input: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, fontSize: 16 },
});
