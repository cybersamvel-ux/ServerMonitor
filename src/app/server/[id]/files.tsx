import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { ALL_ORIENTATIONS, MaxContentWidth } from '@/constants/theme';
import * as Haptics from 'expo-haptics';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import * as Clipboard from 'expo-clipboard';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/button';
import { RowActions, type RowAction } from '@/components/row-actions';
import { askText } from '@/components/text-prompt';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { PathBar } from '@/components/path-bar';
import { HeaderActions } from '@/components/header-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input, confirmAction, notify } from '@/components/ui';
import { ScreenSkeleton, SkeletonSection, skeletonRows } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import {
  CONTAINER_CONFIGS_COMMAND,
  EXISTING_COMMAND,
  checkerFor,
  parseConfigs as readConfigs,
} from '@/lib/config-edit';
import {
  ARCHIVE,
  measure,
  modeProblem,
  ownerProblem,
  pack,
  pasteInto,
  removeAll,
  setClip,
  setRights,
  unpack,
  useClip,
  type OpResult,
} from '@/lib/file-ops';
import {
  MAX_TEXT,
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
import { locale, pl, tr } from '@/lib/i18n';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { isWindows } from '@/lib/platform';
import { usePlatformReady } from '@/lib/platform-ready';
import { useBusyState } from '@/lib/refresh-tracker';
import { setDockHidden } from '@/lib/terminal/sessions';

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

const parseConfigs = (r: { stdout: string }) => readConfigs(r.stdout);

const CONFIGS_SHOWN = 5;
/** Rows drawn at first: a folder may hold thousands of files. */
const PAGE = 200;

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
  const configs = useShellQuery(id, atTop && ready && !win ? EXISTING_COMMAND : '', parseConfigs);
  const mounted = useShellQuery(
    id,
    atTop && ready && !win ? CONTAINER_CONFIGS_COMMAND : '',
    parseConfigs,
    { root: true },
  );
  const places = useShellQuery(id, atTop && ready && !win ? PLACES_COMMAND : '', parseExisting);
  const [allConfigs, setAllConfigs] = useState(false);
  const [sort, setSort] = useState<Sort>('name');
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [naming, setNaming] = useState<{
    title: string;
    initial: string;
    run: (v: string) => Promise<unknown>;
  } | null>(null);
  const transferRef = useRef<Transfer | null>(null);

  const dir = q.data?.path ?? (path === '~' ? '' : path);
  const entries = q.data?.entries;
  const [filter, setFilter] = useState('');
  const [shown, setShown] = useState(PAGE);
  const list = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const all = entries ? sortEntries(entries, sort, hidden || !!f) : [];
    return f ? all.filter((e) => e.name.toLowerCase().includes(f)) : all;
  }, [entries, sort, hidden, filter]);
  const allConfigList = [
    ...(mounted.data ?? []),
    ...(configs.data ?? []).filter((c) => !mounted.data?.some((m) => m.path === c.path)),
  ];

  /** null: normal list; a set of names: several entries being chosen. */
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const selecting = selected != null;
  const [barHeight, setBarHeight] = useState(0);
  const insets = useSafeAreaInsets();
  const clip = useClip(id);
  const chosen = list.filter((e) => selected?.has(e.name));
  // The bar takes the bottom of the screen: the terminal dock steps aside.
  useEffect(() => {
    setDockHidden(selecting);
    return () => setDockHidden(false);
  }, [selecting]);
  const hiddenCount = q.data ? q.data.entries.filter((e) => e.name.startsWith('.')).length : 0;

  const go = (p: string) =>
    router.push({
      pathname: '/server/[id]/files',
      params: { id, path: p, root: root ? '1' : '0' },
    });

  /** Runs an action that answers for each path; what failed is told and stays selected. */
  const run = async (label: string, fn: () => Promise<OpResult[]>) => {
    if (busy) return false;
    setBusy(label);
    let failed: OpResult[] = [];
    let ok = false;
    try {
      const r = await fn();
      failed = r.filter((x) => x.error);
      ok = !failed.length;
      if (failed.length)
        notify(
          r.length > 1
            ? tr(
                `Не получилось: ${failed.length} из ${r.length}`,
                `Failed: ${failed.length} of ${r.length}`,
              )
            : tr('Не получилось', 'Didn’t work'),
          failed
            .slice(0, 8)
            .map((x) => (r.length > 1 ? `${x.path.split('/').pop()}: ${x.error}` : x.error))
            .join('\n'),
        );
    } catch (e) {
      notify(tr('Не получилось', 'Didn’t work'), e instanceof Error ? e.message : String(e));
    }
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(
        ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
      ).catch(() => {});
    if (ok) setSelected(null);
    else if (failed.length)
      setSelected((was) => was && new Set(failed.map((x) => x.path.split('/').pop() ?? '')));
    setBusy(null);
    q.refresh();
    return ok;
  };

  const things = (n: number) => `${n} ${pl(n, 'объект', 'объекта', 'объектов', 'item', 'items')}`;

  const deleteList = async (what: Entry[]) => {
    const s = getServer(id);
    if (!s || !what.length || busy) return;
    const paths = what.map((e) => join(dir, e.name));
    const one = what.length === 1 ? what[0] : null;
    let amount = '';
    if (!win && what.some((e) => e.type === 'dir')) {
      setBusy(tr('Считаю, что внутри', 'Counting what is inside'));
      amount = (await measure(s, root, paths).catch(() => null)) ?? '';
      setBusy(null);
    }
    const names = what
      .slice(0, 5)
      .map((e) => e.name)
      .join(', ');
    const sure = await confirmAction(
      one
        ? tr(`Удалить ${one.name}?`, `Delete ${one.name}?`)
        : tr(`Удалить ${things(what.length)}?`, `Delete ${things(what.length)}?`),
      [
        one ? '' : `${names}${what.length > 5 ? '…' : ''}`,
        amount ? tr(`Внутри: ${amount}.`, `Inside: ${amount}.`) : '',
        one?.type === 'link'
          ? tr(
              'Удалится только ссылка, то, на что она ведёт, останется.',
              'Only the link goes; what it points at stays.',
            )
          : tr('Корзины нет, отменить не получится.', 'There is no trash, this can’t be undone.'),
      ]
        .filter(Boolean)
        .join('\n\n'),
      tr('Удалить', 'Delete'),
    );
    if (!sure) return;
    await run(tr('Удаляю', 'Deleting'), async () => {
      if (!win) return removeAll(s, root, paths);
      const out: OpResult[] = [];
      for (const e of what)
        try {
          await remove(s, root, dir, e);
          out.push({ path: join(dir, e.name), error: null });
        } catch (err) {
          out.push({
            path: join(dir, e.name),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      return out;
    });
  };

  const take = (what: Entry[], mode: 'copy' | 'move') => {
    setClip({ serverId: id, paths: what.map((e) => join(dir, e.name)), mode });
    setSelected(null);
  };

  const paste = async () => {
    const s = getServer(id);
    if (!s || !clip || !dir) return;
    const { paths, mode } = clip;
    const ok = await run(
      mode === 'copy' ? tr('Копирую', 'Copying') : tr('Перемещаю', 'Moving'),
      () => pasteInto(s, root, paths, dir, mode),
    );
    if (ok) setClip(null);
  };

  const packList = async (what: Entry[]) => {
    const s = getServer(id);
    if (!s || !what.length) return;
    const name = await askText({
      title: tr('Имя архива', 'Archive name'),
      message: tr(`Появится в этой папке: ${dir}`, `It will be in this folder: ${dir}`),
      value: `${what.length === 1 ? what[0].name : dir.split('/').pop() || 'files'}.tar.gz`,
    });
    if (!name) return;
    const problem = nameProblem(name);
    if (problem) return notify(tr('Не получилось', 'Didn’t work'), problem);
    await run(tr('Собираю архив', 'Packing'), () =>
      pack(
        s,
        root,
        dir,
        what.map((e) => e.name),
        name,
      ),
    );
  };

  const rights = async (e: Entry, what: 'mode' | 'owner') => {
    const s = getServer(id);
    if (!s) return;
    const octal = [1, 4, 7]
      .map((i) =>
        [4, 2, 1].reduce((n, v, k) => n + (/[rwxst]/.test(e.mode[i + k] ?? '') ? v : 0), 0),
      )
      .join('');
    const value = await askText({
      title: what === 'mode' ? tr('Права доступа', 'Access rights') : tr('Владелец', 'Owner'),
      message:
        what === 'mode'
          ? tr(
              '644: менять может владелец, читать все. 600: только владелец. 755: для папок и программ.',
              '644: the owner writes, everyone reads. 600: the owner only. 755: for folders and programs.',
            )
          : tr('Например www-data или www-data:www-data', 'E.g. www-data or www-data:www-data'),
      value: what === 'mode' ? octal : e.owner,
    });
    if (!value) return;
    const problem = what === 'mode' ? modeProblem(value) : ownerProblem(value);
    if (problem) return notify(tr('Не получилось', 'Didn’t work'), problem);
    const path = join(dir, e.name);
    const go = (inside: boolean) =>
      void run(tr('Меняю права', 'Changing rights'), async () => {
        await setRights(s, root, path, what, value, inside);
        return [{ path, error: null }];
      });
    if (e.type !== 'dir') return go(false);
    showSheet(e.name, tr(`Новое значение: ${value}`, `New value: ${value}`), [
      { text: tr('Только для папки', 'Only the folder'), run: () => go(false) },
      {
        text: tr('И для всего внутри', 'Everything inside too'),
        destructive: true,
        run: () => go(true),
      },
    ]);
  };

  const newFile = async () => {
    const name = await askText({
      title: tr('Новый файл', 'New file'),
      message: dir,
      placeholder: 'config.yml',
    });
    if (!name) return;
    const problem = nameProblem(name);
    if (problem) return notify(tr('Не получилось', 'Didn’t work'), problem);
    router.push({
      pathname: '/server/[id]/edit-file',
      params: { id, path: join(dir, name), root: root ? '1' : '0' },
    });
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
      multiple: true,
    });
    if (res.canceled || !res.assets?.length) return;
    const files = res.assets.map((a) => ({ uri: a.uri, name: a.name.replace(/\//g, '_') }));
    const taken = files.filter((f) => q.data?.entries.some((e) => e.name === f.name));
    if (taken.some((f) => q.data?.entries.some((e) => e.name === f.name && isDir(e))))
      return notify(
        tr('Не загрузилось', 'Upload failed'),
        tr('Здесь есть папка с таким именем.', 'There is a folder with that name here.'),
      );
    const run = async () => {
      const p = progress('');
      try {
        for (const [i, f] of files.entries()) {
          const count = files.length > 1 ? ` (${i + 1}/${files.length})` : '';
          const label = tr(`Загружаю ${f.name}${count}`, `Uploading ${f.name}${count}`);
          const local = new File(f.uri);
          await upload(
            s,
            root,
            dir,
            local,
            f.name,
            (done, total) => setTransfer((was) => (was ? { ...was, label, done, total } : was)),
            p.signal,
          );
          // The picker's copy in the cache has done its job.
          try {
            local.delete();
          } catch {}
        }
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
    if (!taken.length) return run();
    const which = taken.map((f) => f.name).join(', ');
    Alert.alert(
      tr('Такие файлы уже есть', 'These files already exist'),
      tr(`Заменить на сервере: ${which}?`, `Replace on the server: ${which}?`),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Заменить', 'Replace'), style: 'destructive', onPress: run },
      ],
    );
  };

  const openEditor = (e: Entry, tail = false) =>
    router.push({
      pathname: '/server/[id]/edit-file',
      params: {
        id,
        path: join(dir, e.name),
        root: root ? '1' : '0',
        ...(tail ? { tail: '1' } : {}),
      },
    });

  const menu = (e: Entry) => {
    const s = getServer(id);
    if (!s || !dir) return;
    const dirLike = isDir(e);
    const options: { text: string; destructive?: boolean; run: () => void }[] = [];
    if (dirLike) options.push({ text: tr('Открыть', 'Open'), run: () => go(join(dir, e.name)) });
    else if (e.type !== 'other') {
      if (e.size <= MAX_TEXT)
        options.push({ text: tr('Открыть как текст', 'Open as text'), run: () => openEditor(e) });
      else if (!win)
        options.push({
          text: tr('Показать конец файла', 'Show the end of the file'),
          run: () => openEditor(e, true),
        });
      options.push({ text: tr('Скачать / поделиться', 'Download / share'), run: () => share(e) });
    }
    options.push({
      text: tr('Скопировать путь', 'Copy path'),
      run: () => void Clipboard.setStringAsync(join(dir, e.name)),
    });
    if (!win) {
      if (e.type === 'file' && ARCHIVE.test(e.name))
        options.push({
          text: tr('Распаковать', 'Unpack'),
          run: () =>
            void run(tr('Распаковываю', 'Unpacking'), () => unpack(s, root, join(dir, e.name))),
        });
      options.push({ text: tr('Копировать', 'Copy'), run: () => take([e], 'copy') });
      options.push({ text: tr('Переместить', 'Move'), run: () => take([e], 'move') });
      options.push({ text: tr('Упаковать в архив', 'Pack'), run: () => void packList([e]) });
      if (e.type !== 'link') {
        options.push({ text: tr('Права доступа', 'Rights'), run: () => void rights(e, 'mode') });
        options.push({ text: tr('Владелец', 'Owner'), run: () => void rights(e, 'owner') });
      }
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
      run: () => void deleteList([e]),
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
    showSheet(title, message, options);
  };

  const toggle = (e: Entry) =>
    setSelected((was) => {
      const next = new Set(was);
      if (!next.delete(e.name)) next.add(e.name);
      return next;
    });

  const tap = (e: Entry) => {
    if (selecting) return toggle(e);
    if (isDir(e)) return go(join(dir, e.name));
    if (
      e.type === 'file' &&
      (TEXT_EXT.test(e.name) || TEXT_NAMES.test(e.name)) &&
      e.size <= MAX_TEXT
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
    showSheet('', dir, [
      { text: tr('Загрузить файлы с телефона', 'Upload files from phone'), run: pickAndUpload },
      { text: tr('Новый файл', 'New file'), run: () => void newFile() },
      { text: tr('Новая папка', 'New folder'), run: newFolder },
    ]);
  };

  const all = chosen.length > 0 && chosen.length === list.length;
  const bulk: RowAction[] = win
    ? []
    : [
        {
          icon: { ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' },
          label: tr('Копировать', 'Copy'),
          onPress: () => take(chosen, 'copy'),
        },
        {
          icon: { ios: 'folder', android: 'drive_file_move', web: 'drive_file_move' },
          label: tr('Переместить', 'Move'),
          onPress: () => take(chosen, 'move'),
        },
        {
          icon: { ios: 'archivebox', android: 'archive', web: 'archive' },
          label: tr('В архив', 'Pack'),
          onPress: () => void packList(chosen),
        },
      ];
  bulk.push({
    icon: { ios: 'trash', android: 'delete', web: 'delete' },
    label: tr('Удалить', 'Delete'),
    danger: true,
    onPress: () => void deleteList(chosen),
  });

  return (
    <View style={styles.flex}>
      <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
        <Stack.Screen
          options={{
            title: atTop
              ? tr('Файлы', 'Files')
              : dir === '/'
                ? tr('Весь диск', 'Whole disk')
                : (dir.split(/[\\/]/).filter(Boolean).pop() ?? dir),
          }}
        />
        <HeaderActions
          actions={[
            {
              icon: selecting
                ? { ios: 'xmark', android: 'close' }
                : { ios: 'checklist', android: 'checklist' },
              label: selecting
                ? tr('Закончить выбор', 'Stop choosing')
                : tr('Выбрать несколько', 'Choose several'),
              disabled: !q.data || !!busy || (dir === '/' && win),
              onPress: () => setSelected(selecting ? null : new Set()),
            },
            {
              icon: { ios: 'plus', android: 'add' },
              label: tr('Добавить', 'Add'),
              disabled: !q.data || selecting || !!busy,
              onPress: addMenu,
            },
          ]}
        />

        <ErrorText error={q.error} />
        {q.error && !root && !win && (
          <Button
            title={tr('Открыть с правами root', 'Open as root')}
            onPress={() => setRoot(true)}
          />
        )}
        {clip && !selecting && q.data && (
          <View style={[styles.clip, { backgroundColor: theme.backgroundElement }]}>
            <ThemedText style={styles.body}>
              {clip.mode === 'copy'
                ? tr('Скопировать сюда: ', 'Copy here: ')
                : tr('Переместить сюда: ', 'Move here: ')}
              {clip.paths.length === 1 ? clip.paths[0] : things(clip.paths.length)}
            </ThemedText>
            <View style={styles.row}>
              <View style={styles.flex}>
                <Button
                  title={tr('Отмена', 'Cancel')}
                  variant="secondary"
                  disabled={!!busy}
                  onPress={() => setClip(null)}
                />
              </View>
              <View style={styles.flex}>
                <Button
                  title={tr('Вставить', 'Paste')}
                  loading={!!busy}
                  disabled={!!busy}
                  onPress={() => void paste()}
                />
              </View>
            </View>
          </View>
        )}
        {busy && !selecting && !clip && (
          <View style={styles.busy}>
            <ActivityIndicator size="small" />
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{busy}…</ThemedText>
          </View>
        )}
        {q.loading && !q.data && <ScreenSkeleton sections={[8]} />}

        {atTop && !win && !selecting && (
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
            {places.loading && !places.data && skeletonRows(3)}
          </ListSection>
        )}

        {/* Holds the configs' place while they load, so the listing below doesn't jump. */}
        {atTop && !win && !configs.data && !configs.error && <SkeletonSection rows={4} />}
        {atTop && !selecting && allConfigList.length > 0 && (
          <ListSection
            header={tr(`Конфиги · ${allConfigList.length}`, `Configs · ${allConfigList.length}`)}
            footer={tr(
              'Перед сохранением приложение делает копию и проверяет файл (nginx -t, sshd -t…).',
              'Before saving, the app makes a backup and checks the file (nginx -t, sshd -t…).',
            )}>
            {(allConfigs ? allConfigList : allConfigList.slice(0, CONFIGS_SHOWN)).map((c) => {
              const p = c.path;
              const file = !c.dir;
              const check = c.container ? null : checkerFor(p);
              const checked = check?.check || check?.precheck ? check.label : '';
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
                    c.container ? tr(`контейнер ${c.container}`, `container ${c.container}`) : '',
                    checked ? tr(`проверка ${checked}`, `${checked} check`) : '',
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
            {allConfigList.length > CONFIGS_SHOWN && (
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
                        `Все конфиги · ещё ${allConfigList.length - CONFIGS_SHOWN}`,
                        `All configs · ${allConfigList.length - CONFIGS_SHOWN} more`,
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
        {(q.data?.entries.length ?? 0) > 20 && (
          <Input
            value={filter}
            onChangeText={(v) => {
              setFilter(v);
              setShown(PAGE);
            }}
            placeholder={tr('Найти в этой папке', 'Find in this folder')}
            clearButtonMode="while-editing"
            returnKeyType="search"
          />
        )}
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
            {dir !== '/' && !selecting && (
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
                title={filter ? tr('Ничего не нашлось', 'Nothing found') : tr('Пусто', 'Empty')}
              />
            )}
            {list.slice(0, shown).map((e) => {
              const ic = iconFor(e);
              const on = !!selected?.has(e.name);
              return (
                <ListRow
                  key={e.name}
                  icon={ic.icon}
                  iconColor={ic.color}
                  title={e.name}
                  subtitle={`${isDir(e) ? (e.type === 'link' ? tr('ссылка на папку', 'folder link') : tr('папка', 'folder')) : fileSize(e.size)} · ${when(e.mtime)}`}
                  onPress={busy ? undefined : () => tap(e)}
                  onLongPress={() => (selecting ? toggle(e) : menu(e))}
                  right={
                    selecting ? (
                      <SymbolView
                        name={
                          on
                            ? {
                                ios: 'checkmark.circle.fill',
                                android: 'check_circle',
                                web: 'check_circle',
                              }
                            : {
                                ios: 'circle',
                                android: 'radio_button_unchecked',
                                web: 'radio_button_unchecked',
                              }
                        }
                        size={22}
                        tintColor={on ? theme.accent : theme.textSecondary}
                      />
                    ) : (
                      <Pressable
                        onPress={() => menu(e)}
                        disabled={!!busy || (dir === '/' && win)}
                        hitSlop={12}
                        accessibilityRole="button"
                        accessibilityLabel={tr(`Действия: ${e.name}`, `Actions: ${e.name}`)}>
                        <SymbolView
                          name={{ ios: 'ellipsis', android: 'more_vert', web: 'more_vert' }}
                          size={18}
                          tintColor={theme.textSecondary}
                        />
                      </Pressable>
                    )
                  }
                />
              );
            })}
            {list.length > shown && (
              <ListRow
                icon={{ ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }}
                iconColor={theme.accent}
                title={tr(
                  `Показать ещё · ${list.length - shown}`,
                  `Show more · ${list.length - shown}`,
                )}
                titleColor={theme.accent}
                onPress={() => setShown((n) => n + PAGE)}
              />
            )}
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

        <Modal
          supportedOrientations={ALL_ORIENTATIONS}
          visible={!!transfer}
          transparent
          animationType="fade"
          onRequestClose={() => {}}>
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
        {selecting && <View style={{ height: barHeight }} />}
      </Screen>
      {selecting && (
        <View
          pointerEvents="box-none"
          style={[styles.barPlace, { paddingBottom: insets.bottom + 10 }]}>
          <View
            onLayout={(e) => setBarHeight(e.nativeEvent.layout.height)}
            style={[styles.selBar, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.barHead}>
              {busy && <ActivityIndicator size="small" />}
              <ThemedText style={[styles.flex, styles.barTitle]} numberOfLines={1}>
                {busy ??
                  (chosen.length
                    ? `${tr('Выбрано', 'Selected')}: ${chosen.length}`
                    : tr('Выберите файлы и папки', 'Choose files and folders'))}
              </ThemedText>
              {!busy && list.length > 0 && (
                <Pressable
                  hitSlop={10}
                  accessibilityRole="button"
                  onPress={() => setSelected(new Set(all ? [] : list.map((e) => e.name)))}>
                  <ThemedText style={[styles.link, { color: theme.accent }]}>
                    {all ? tr('Снять все', 'None') : tr('Выбрать все', 'All')}
                  </ThemedText>
                </Pressable>
              )}
            </View>
            {chosen.length > 0 && <RowActions actions={bulk} disabled={!!busy} />}
          </View>
        </View>
      )}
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
  const [saving, setSaving] = useBusyState(false, 'NameModal.saving');
  const problem = value ? nameProblem(value) : null;
  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible={!!state}
      transparent
      animationType="fade"
      onShow={() => {
        if (!saving) setValue(state?.initial ?? '');
      }}
      onRequestClose={saving ? () => {} : onClose}>
      <KeyboardAvoidingView behavior="padding" style={styles.overlay}>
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
              <Button
                title={tr('Отмена', 'Cancel')}
                variant="secondary"
                onPress={onClose}
                disabled={saving}
              />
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
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  row: { flexDirection: 'row', gap: 10 },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  clip: { borderRadius: 16, padding: 14, gap: 12 },
  busy: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  barPlace: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  selBar: {
    width: '100%',
    maxWidth: MaxContentWidth - 32,
    borderRadius: 20,
    padding: 14,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  barHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  barTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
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
  progressBox: { width: '100%', maxWidth: 420, borderRadius: 18, padding: 20, gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  body: { fontSize: 16, lineHeight: 21 },
  small: { fontSize: 13, lineHeight: 18 },
  bar: { height: 6, borderRadius: 3, overflow: 'hidden' },
  barFill: { height: 6, borderRadius: 3 },
  input: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, fontSize: 16 },
});
