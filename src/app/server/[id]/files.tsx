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
  listCommand,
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
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

type Sort = 'name' | 'size' | 'date';
type Transfer = { label: string; done: number; total: number; signal: { cancelled: boolean } };

const parse = (r: { stdout: string }) => parseListing(r.stdout);
const parseExisting = (r: { stdout: string }) =>
  r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('/'));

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
    ? d.toLocaleString('ru-RU', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : d.toLocaleDateString('ru-RU');
}

export default function FilesScreen() {
  const params = useLocalSearchParams<{ id: string; path?: string; root?: string }>();
  const id = params.id;
  const server = useServer(id);
  const theme = useTheme();
  const [root, setRoot] = useState(params.root === '1' || server?.username === 'root');
  const path = params.path || '~';
  const q = useShellQuery(id, listCommand(path), parse, { root });
  const atTop = !params.path;
  const configs = useShellQuery(id, atTop ? EXISTING_COMMAND : '', parseExisting, { root: true });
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
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
    const p = progress(`Скачиваю ${e.name}`);
    try {
      const file = await download(s, root, join(dir, e.name), e.size, p.onProgress, p.signal);
      setTransfer(null);
      if (Platform.OS === 'web' || !(await Sharing.isAvailableAsync())) {
        Alert.alert('Скачано', file.uri);
        return;
      }
      await Sharing.shareAsync(file.uri, { dialogTitle: e.name });
    } catch (err) {
      setTransfer(null);
      if (!p.signal.cancelled)
        Alert.alert('Не скачалось', err instanceof Error ? err.message : String(err));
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
      const p = progress(`Загружаю ${name}`);
      try {
        await upload(s, root, dir, new File(asset.uri), name, p.onProgress, p.signal);
        setTransfer(null);
        if (Platform.OS !== 'web')
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      } catch (err) {
        setTransfer(null);
        if (!p.signal.cancelled)
          Alert.alert('Не загрузилось', err instanceof Error ? err.message : String(err));
      } finally {
        q.refresh();
      }
    };
    if (!exists) return run();
    Alert.alert(`${name} уже есть`, 'Заменить файл на сервере?', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Заменить', style: 'destructive', onPress: run },
    ]);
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
    if (dirLike) options.push({ text: 'Открыть', run: () => go(join(dir, e.name)) });
    else {
      options.push({ text: 'Открыть как текст', run: () => openEditor(e) });
      options.push({ text: 'Скачать / поделиться', run: () => share(e) });
    }
    options.push({
      text: 'Переименовать',
      run: () =>
        setNaming({
          title: 'Новое имя',
          initial: e.name,
          run: (v) => rename(s, root, dir, e.name, v),
        }),
    });
    options.push({
      text: 'Удалить',
      destructive: true,
      run: () =>
        Alert.alert(
          `Удалить ${e.name}?`,
          dirLike
            ? 'Папка будет удалена вместе со всем содержимым. Это не отменить.'
            : 'Файл будет удалён без корзины. Это не отменить.',
          [
            { text: 'Отмена', style: 'cancel' },
            {
              text: 'Удалить',
              style: 'destructive',
              onPress: () => act(e.name, () => remove(s, root, dir, e)),
            },
          ],
        ),
    });
    const title = `${e.name}`;
    const message = `${dirLike ? 'папка' : fileSize(e.size)} · ${e.mode} · ${e.owner} · ${when(e.mtime)}`;
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          message,
          options: [...options.map((o) => o.text), 'Отмена'],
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
        { text: 'Отмена', style: 'cancel' as const },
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
      setNaming({ title: 'Новая папка', initial: '', run: (v) => makeDir(s, root, dir, v) });
    if (Platform.OS === 'ios')
      ActionSheetIOS.showActionSheetWithOptions(
        { options: ['Загрузить файл с телефона', 'Новая папка', 'Отмена'], cancelButtonIndex: 2 },
        (i) => (i === 0 ? pickAndUpload() : i === 1 ? newFolder() : undefined),
      );
    else
      Alert.alert(dir, undefined, [
        { text: 'Загрузить файл с телефона', onPress: pickAndUpload },
        { text: 'Новая папка', onPress: newFolder },
        { text: 'Отмена', style: 'cancel' },
      ]);
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen
        options={{
          title: dir ? (dir === '/' ? '/' : (dir.split('/').pop() ?? dir)) : 'Файлы',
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

      {/* Path + options */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.crumbs}>
        {(dir || '~')
          .split('/')
          .map((part, i, all) => ({ part: part || '/', p: all.slice(0, i + 1).join('/') || '/' }))
          .filter((x, i) => i === 0 || x.part !== '/')
          .map((x, i, all) => (
            <Pressable
              key={x.p}
              disabled={i === all.length - 1}
              onPress={() => go(x.p)}
              style={styles.crumb}>
              <ThemedText
                style={[
                  styles.crumbText,
                  { color: i === all.length - 1 ? theme.text : theme.accent },
                ]}>
                {x.part}
              </ThemedText>
              {i < all.length - 1 && (
                <SymbolView
                  name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                  size={11}
                  tintColor={theme.textSecondary}
                />
              )}
            </Pressable>
          ))}
      </ScrollView>
      <View style={styles.chips}>
        {(['name', 'date', 'size'] as Sort[]).map((k) => (
          <Chip
            key={k}
            label={k === 'name' ? 'По имени' : k === 'date' ? 'Новые' : 'Большие'}
            active={sort === k}
            onPress={() => setSort(k)}
          />
        ))}
        {hiddenCount > 0 && (
          <Chip
            label={`Скрытые · ${hiddenCount}`}
            active={hidden}
            onPress={() => setHidden((v) => !v)}
          />
        )}
        {server?.username !== 'root' && (
          <Chip
            label="root"
            active={root}
            onPress={() => {
              setRoot((v) => !v);
            }}
          />
        )}
      </View>

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

      {atTop && (configs.data?.length ?? 0) > 0 && (
        <ListSection
          header="Конфиги"
          footer="Перед сохранением приложение делает копию и проверяет файл (nginx -t, sshd -t…).">
          {configs.data!.map((p) => (
            <ListRow
              key={p}
              icon={{ ios: 'gearshape.fill', android: 'settings', web: 'settings' }}
              iconColor="#8E8E93"
              title={p}
              subtitle={checkerFor(p)?.label ? `проверка: ${checkerFor(p)?.label}` : undefined}
              chevron
              onPress={() =>
                /\.[a-z]+$|Caddyfile|hosts|fstab|crontab|environment|sshd_config$|jail\.local$/.test(
                  p,
                )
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
          ))}
        </ListSection>
      )}

      {q.data && (
        <ListSection
          footer={
            q.data.truncated
              ? 'Показаны первые 3000 — папка слишком большая.'
              : !q.data.writable
                ? `Только чтение${root ? '' : ' — включите root, чтобы менять файлы здесь'}.`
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
              title="Пусто"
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
                  subtitle={`${isDir(e) ? (e.type === 'link' ? 'ссылка на папку' : 'папка') : fileSize(e.size)} · ${when(e.mtime)}`}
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
                ? `${fileSize(transfer.done)} из ${fileSize(transfer.total)}`
                : 'Начинаю…'}
            </ThemedText>
            <Button
              title="Отменить"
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
              <Button title="Отмена" variant="secondary" onPress={onClose} />
            </View>
            <View style={styles.flex}>
              <Button
                title="Готово"
                loading={saving}
                disabled={!value.trim() || !!problem || value === state?.initial || saving}
                onPress={async () => {
                  if (!state) return;
                  setSaving(true);
                  try {
                    await state.run(value.trim());
                    onDone();
                  } catch (e) {
                    Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
  crumbs: { alignItems: 'center', gap: 2, paddingVertical: 2 },
  crumb: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  crumbText: { fontSize: 15, lineHeight: 20, fontWeight: '500', paddingHorizontal: 2 },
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
