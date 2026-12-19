import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams, usePreventRemove } from 'expo-router';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { useEffect, useState } from 'react';
import { SymbolView } from 'expo-symbols';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { SkeletonCard } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { HeaderActions } from '@/components/header-actions';
import { showSheet } from '@/lib/action-sheet';
import {
  CheckError,
  applyFile,
  checkerFor,
  containerChecker,
  containerUses,
  fileStamp,
  listBackups,
  restoreBackup,
  saveFile,
  type Checker,
} from '@/lib/config-edit';
import { encodeText, fileSize, readTail, readText, type TextFile } from '@/lib/files';
import { plainTyped } from '@/lib/plain-text';
import { pl, tr } from '@/lib/i18n';
import { getServer, useServer } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

type Loaded = TextFile & { stamp: string };

const NEW_FILE: TextFile = { text: '', crlf: false, bom: false, lossy: false };
/** Prose: a typed long dash or quote is meant there. */
const PROSE = /\.(md|txt|html?|tex|rst)$/i;

export default function EditFileScreen() {
  const {
    id,
    path = '',
    root: rootParam,
    tail,
  } = useLocalSearchParams<{
    id: string;
    path: string;
    root?: string;
    /** Only the end of a large file, to read. */
    tail?: string;
  }>();
  const server = useServer(id);
  const [asRoot, setAsRoot] = useState(false);
  const root = rootParam === '1' || asRoot || server?.username === 'root';
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  // The iOS header is transparent: start below it.
  const headerHeight = useHeaderHeight();
  const { width } = useWindowDimensions();
  // A file mounted into a container is checked and applied by the container's own program.
  const [inContainer, setInContainer] = useState<Checker | null>(null);
  const checker = checkerFor(path) ?? inContainer;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useBusyState(false, 'saving');
  const [wrap, setWrap] = useState(true);
  const dirty = !!loaded && text !== loaded.text;
  const [leaving, setLeaving] = useState(false);

  const load = async () => {
    const s = getServer(id);
    if (!s) return;
    try {
      const stamp = await fileStamp(s, root, path);
      const t =
        stamp === 'none'
          ? NEW_FILE
          : tail === '1'
            ? await readTail(s, root, path)
            : await readText(s, root, path);
      setError(null);
      setLoaded({ ...t, stamp });
      setText(t.text);
      if (tail !== '1' && !checkerFor(path))
        containerUses(s, path)
          .then((u) => setInContainer(containerChecker(u)))
          .catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, path, root]);

  // Unsaved changes: ask before leaving.
  usePreventRemove(dirty && !leaving, ({ repeat }) =>
    Alert.alert(
      tr('Изменения не сохранены', 'Unsaved changes'),
      tr('Выйти без сохранения?', 'Leave without saving?'),
      [
        { text: tr('Остаться', 'Stay'), style: 'cancel' },
        {
          text: tr('Выйти', 'Leave'),
          style: 'destructive',
          onPress: () => {
            setLeaving(true);
            repeat();
          },
        },
      ],
    ),
  );

  const readOnly = tail === '1' || !!loaded?.lossy;

  /** An earlier version goes into the editor: it is checked and saved like any edit. */
  const versions = async () => {
    const s = getServer(id);
    if (!s || !loaded || saving) return;
    setSaving(true);
    try {
      const list = await listBackups(s, root, path);
      setSaving(false);
      if (!list.length)
        return Alert.alert(
          tr('Прежних версий нет', 'No earlier versions'),
          tr(
            'Копия появляется при каждом сохранении из приложения, хранятся последние 10.',
            'A copy is made each time you save from the app; the last 10 are kept.',
          ),
        );
      showSheet(
        tr('Прежние версии', 'Earlier versions'),
        tr(
          'Время замены по часам сервера. Текст откроется здесь, на сервере ничего не изменится, пока вы не сохраните.',
          'When each was replaced, server time. The text opens here; nothing changes on the server until you save.',
        ),
        list.map((b) => ({
          text: `${b.at} · ${fileSize(b.size)}`,
          run: () => {
            setSaving(true);
            readText(s, root, b.file)
              .then((f) => setText(f.text))
              .catch((e) =>
                Alert.alert(
                  tr('Не открылось', 'Couldn’t open'),
                  e instanceof Error ? e.message : String(e),
                ),
              )
              .finally(() => setSaving(false));
          },
        })),
      );
    } catch (e) {
      setSaving(false);
      Alert.alert(tr('Не получилось', 'Didn’t work'), e instanceof Error ? e.message : String(e));
    }
  };

  /** The program didn't take the new settings: put the old ones back and apply them. */
  const goBack = async (backup: string) => {
    const s = getServer(id);
    if (!s || !checker) return;
    setSaving(true);
    try {
      await restoreBackup(s, root, path, backup);
      await applyFile(s, path, checker, null);
      Alert.alert(
        tr('Прежняя версия возвращена', 'Earlier version restored'),
        tr('Ваша правка осталась в редакторе.', 'Your edit is still in the editor.'),
      );
    } catch (e) {
      Alert.alert(tr('Не применилось', 'Not applied'), e instanceof Error ? e.message : String(e));
    } finally {
      // The file is the old one now: the edit counts as unsaved again.
      const [stamp, f] = await Promise.all([
        fileStamp(s, root, path),
        readText(s, root, path),
      ]).catch(() => [null, null] as const);
      if (stamp && f) setLoaded({ ...f, stamp });
      setSaving(false);
    }
  };

  const apply = async (backup: string | null) => {
    const s = getServer(id);
    if (!s || !checker?.reload) return;
    setSaving(true);
    try {
      const out = await applyFile(s, path, checker, backup);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      Alert.alert(tr('Применено', 'Applied'), out || checker.reloadLabel);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // For SSH the app has already put the old file back.
      if (checker.sshd || !backup) {
        Alert.alert(tr('Не применилось', 'Not applied'), message);
        const [stamp, f] = await Promise.all([
          fileStamp(s, root, path),
          readText(s, root, path),
        ]).catch(() => [null, null] as const);
        if (stamp && f) setLoaded({ ...f, stamp });
      } else
        Alert.alert(tr('Не применилось', 'Not applied'), message, [
          { text: tr('Исправлю сам', 'I’ll fix it'), style: 'cancel' },
          {
            text: tr('Вернуть прежнюю версию', 'Restore the old version'),
            onPress: () => void goBack(backup),
          },
        ]);
    } finally {
      setSaving(false);
    }
  };

  const save = async (force = false) => {
    const s = getServer(id);
    if (!s || !loaded) return;
    setSaving(true);
    try {
      const r = await saveFile(
        s,
        root,
        path,
        encodeText(text, loaded),
        loaded.stamp,
        checker,
        force,
      );
      const stamp = await fileStamp(s, root, path).catch(() => loaded.stamp);
      setLoaded({ ...loaded, text, stamp });
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      const where = r.backup
        ? tr(`\n\nКопия прежней версии: ${r.backup}`, `\n\nPrevious version saved as: ${r.backup}`)
        : '';
      const check =
        !checker?.check && !checker?.precheck
          ? ''
          : force
            ? tr('\nСохранено без проверки.', '\nSaved without the check.')
            : r.skipped
              ? tr(
                  '\nПроверить файл нечем: нужной программы на сервере нет.',
                  '\nNot checked: the server doesn’t have the program for it.',
                )
              : tr(`\nПроверка ${checker.label} пройдена.`, `\n${checker.label} check passed.`);
      setSaving(false);
      if (checker?.reload)
        Alert.alert(
          tr('Сохранено', 'Saved'),
          tr(
            `Файл записан.${check}${where}\n\nИзменения вступят в силу после перезагрузки.`,
            `File written.${check}${where}\n\nChanges take effect after a reload.`,
          ),
          [
            { text: tr('Позже', 'Later'), style: 'cancel' },
            {
              text: checker.reloadLabel ?? tr('Применить', 'Apply'),
              onPress: () => apply(r.backup),
            },
          ],
        );
      else
        Alert.alert(
          tr('Сохранено', 'Saved'),
          tr(`Файл записан.${check}${where}`, `File written.${check}${where}`),
        );
    } catch (e) {
      setSaving(false);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      Alert.alert(
        e instanceof CheckError
          ? tr('Ошибка в файле', 'Error in file')
          : tr('Не сохранено', 'Not saved'),
        e instanceof Error ? e.message : String(e),
        e instanceof CheckError && e.canForce
          ? [
              { text: tr('Исправить', 'Fix it'), style: 'cancel' },
              {
                text: tr('Сохранить всё равно', 'Save anyway'),
                style: 'destructive',
                onPress: () => void save(true),
              },
            ]
          : undefined,
      );
    }
  };

  const textLines = text ? text.split('\n') : [];
  const lines = textLines.length;
  const longest = textLines.reduce((m, l) => Math.max(m, l.length), 0);
  const dir = path.replace(/\/[^/]*$/, '') || '/';
  const name = path.split('/').pop() || tr('Файл', 'File');
  const kb = useKeyboardState();
  const keyboard = kb.isVisible ? kb.height : 0;
  const tint = (c: string) => `${c}22`;

  const editor = (
    <TextInput
      value={text}
      // The phone turns typed quotes and double dashes into typographic ones: they break configs.
      onChangeText={(v) => setText((was) => (PROSE.test(path) ? v : plainTyped(was, v)))}
      editable={!readOnly}
      multiline
      scrollEnabled={wrap}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      autoComplete="off"
      textAlignVertical="top"
      selectionColor={theme.accent}
      style={[
        styles.editor,
        { color: theme.text },
        wrap ? styles.flex : { minWidth: Math.max(width - 24, longest * 7.9 + 32) },
      ]}
    />
  );

  return (
    <View
      style={[
        styles.flex,
        {
          backgroundColor: theme.background,
          paddingTop: headerHeight,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        },
      ]}>
      <Stack.Screen options={{ title: name }} />
      {!readOnly && (
        <HeaderActions
          actions={[
            {
              icon: { ios: 'clock.arrow.circlepath', android: 'history' },
              label: tr('Прежние версии', 'Earlier versions'),
              disabled: !loaded || saving,
              onPress: () => void versions(),
            },
          ]}
        />
      )}

      {/* File: folder, facts, warnings */}
      <View style={styles.head}>
        <View style={styles.pathRow}>
          <SymbolView
            name={{ ios: 'folder', android: 'folder', web: 'folder' }}
            size={14}
            tintColor={theme.textSecondary}
          />
          <ThemedText
            style={[styles.path, { color: theme.textSecondary }]}
            numberOfLines={1}
            ellipsizeMode="head">
            {dir}
          </ThemedText>
        </View>
        <View style={styles.badges}>
          {loaded && (
            <Badge
              text={`${lines} ${pl(lines, 'строка', 'строки', 'строк', 'line', 'lines')}`}
              color={theme.textSecondary}
              bg={theme.backgroundElement}
            />
          )}
          {(checker?.check || checker?.precheck) && (
            <Badge
              text={tr(`проверка ${checker.label}`, `${checker.label} check`)}
              color={theme.success}
              bg={tint(theme.success)}
            />
          )}
          {root && <Badge text="root" color={theme.warning} bg={tint(theme.warning)} />}
          <View style={styles.flex} />
          <Pressable
            onPress={() => setWrap((w) => !w)}
            hitSlop={8}
            style={[styles.wrapBtn, { backgroundColor: theme.backgroundElement }]}>
            <SymbolView
              name={
                wrap
                  ? { ios: 'text.alignleft', android: 'wrap_text', web: 'wrap_text' }
                  : { ios: 'arrow.left.and.right', android: 'swap_horiz', web: 'swap_horiz' }
              }
              size={13}
              tintColor={theme.accent}
            />
            <ThemedText style={[styles.badgeText, { color: theme.accent }]}>
              {wrap ? tr('Перенос строк', 'Wrap lines') : tr('Без переноса', 'No wrap')}
            </ThemedText>
          </Pressable>
        </View>
        {checker?.warning && (
          <Banner text={checker.warning} color={theme.warning} bg={tint(theme.warning)} />
        )}
        {tail === '1' && loaded && (
          <Banner
            text={tr(
              'Показан конец файла, только для чтения.',
              'This is the end of the file, read-only.',
            )}
            color={theme.accent}
            bg={tint(theme.accent)}
          />
        )}
        {loaded?.lossy && tail !== '1' && (
          <Banner
            text={tr(
              'Файл не в кодировке UTF-8. Сохранение отсюда испортило бы буквы, поэтому он открыт только для чтения.',
              'The file isn’t UTF-8. Saving it from here would ruin its letters, so it is read-only.',
            )}
            color={theme.warning}
            bg={tint(theme.warning)}
          />
        )}
        {loaded?.stamp === 'none' && (
          <Banner
            text={tr(
              'Файла ещё нет — он будет создан при сохранении.',
              'The file doesn’t exist yet — it will be created when you save.',
            )}
            color={theme.accent}
            bg={tint(theme.accent)}
          />
        )}
      </View>

      {/* Text */}
      {error ? (
        <View style={styles.center}>
          <ThemedText style={[styles.body, { color: theme.danger }]}>{error}</ThemedText>
          {!root && (
            <Button
              title={tr('Открыть с правами root', 'Open as root')}
              onPress={() => setAsRoot(true)}
            />
          )}
          <Button title={tr('Повторить', 'Retry')} variant="secondary" onPress={load} />
        </View>
      ) : !loaded ? (
        <SkeletonCard height={320} lines={9} />
      ) : (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          {wrap ? (
            editor
          ) : (
            <ScrollView style={styles.flex} keyboardShouldPersistTaps="handled">
              <ScrollView horizontal keyboardShouldPersistTaps="handled">
                {editor}
              </ScrollView>
            </ScrollView>
          )}
        </View>
      )}

      {/* Save bar: above the keyboard */}
      {loaded && !readOnly && (
        <View
          style={[
            styles.bar,
            {
              borderTopColor: theme.border,
              backgroundColor: theme.background,
              paddingBottom: keyboard ? Spacing.two : Math.max(insets.bottom, Spacing.two),
              marginBottom: keyboard,
            },
          ]}>
          <View style={styles.flex}>
            <ThemedText
              style={[styles.status, { color: dirty ? theme.warning : theme.textSecondary }]}
              numberOfLines={1}>
              {dirty ? tr('Есть изменения', 'Unsaved changes') : tr('Без изменений', 'No changes')}
            </ThemedText>
          </View>
          {kb.isVisible && (
            <Pressable onPress={() => Keyboard.dismiss()} hitSlop={10} style={styles.iconBtn}>
              <SymbolView
                name={{
                  ios: 'keyboard.chevron.compact.down',
                  android: 'keyboard_hide',
                  web: 'keyboard_hide',
                }}
                size={22}
                tintColor={theme.accent}
              />
            </Pressable>
          )}
          {dirty && !saving && (
            <Pressable
              onPress={() => setText(loaded.text)}
              hitSlop={8}
              style={[styles.revert, { backgroundColor: theme.backgroundElement }]}>
              <ThemedText style={[styles.badgeText, { color: theme.text }]}>
                {tr('Отменить', 'Revert')}
              </ThemedText>
            </Pressable>
          )}
          <Pressable
            onPress={() => void save()}
            disabled={!dirty || saving}
            style={[
              styles.saveBtn,
              { backgroundColor: dirty ? theme.accent : theme.backgroundSelected },
            ]}>
            {saving ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <ThemedText
                style={[styles.saveText, { color: dirty ? '#fff' : theme.textSecondary }]}>
                {tr('Сохранить', 'Save')}
              </ThemedText>
            )}
          </Pressable>
        </View>
      )}
    </View>
  );
}

function Badge({ text, color, bg }: { text: string; color: string; bg: string }) {
  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      <ThemedText style={[styles.badgeText, { color }]} numberOfLines={1}>
        {text}
      </ThemedText>
    </View>
  );
}

function Banner({ text, color, bg }: { text: string; color: string; bg: string }) {
  return (
    <View style={[styles.banner, { backgroundColor: bg }]}>
      <ThemedText style={[styles.bannerText, { color }]}>{text}</ThemedText>
    </View>
  );
}

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 40 },
  center: { padding: 24, gap: 16, alignItems: 'center' },
  body: { fontSize: 15, lineHeight: 20, textAlign: 'center' },
  head: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 10, gap: 8 },
  pathRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  path: { flex: 1, fontFamily: MONO, fontSize: 12, lineHeight: 16 },
  badges: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  badge: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  badgeText: { fontSize: 12, lineHeight: 16, fontWeight: '600' },
  wrapBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  banner: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  bannerText: { fontSize: 13, lineHeight: 18 },
  card: { flex: 1, marginHorizontal: 12, marginBottom: 8, borderRadius: 14, overflow: 'hidden' },
  editor: {
    paddingHorizontal: 12,
    paddingTop: 12,
    paddingBottom: 24,
    fontFamily: MONO,
    fontSize: 13,
    lineHeight: 19,
  },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  status: { fontSize: 13, lineHeight: 18, fontWeight: '500' },
  iconBtn: { padding: 4 },
  revert: { borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  saveBtn: {
    minWidth: 112,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 9,
  },
  saveText: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
});
