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
import { CheckError, applyFile, checkerFor, fileStamp, saveFile } from '@/lib/config-edit';
import { readText } from '@/lib/files';
import { pl, tr } from '@/lib/i18n';
import { getServer, useServer } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

type Loaded = { text: string; stamp: string };

export default function EditFileScreen() {
  const {
    id,
    path = '',
    root: rootParam,
  } = useLocalSearchParams<{
    id: string;
    path: string;
    root?: string;
  }>();
  const server = useServer(id);
  const root = rootParam === '1' || server?.username === 'root';
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  // The iOS header is transparent: start below it.
  const headerHeight = useHeaderHeight();
  const { width } = useWindowDimensions();
  const checker = checkerFor(path);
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
      const t = stamp === 'none' ? '' : await readText(s, root, path);
      setError(null);
      setLoaded({ text: t, stamp });
      setText(t);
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
      Alert.alert(tr('Не применилось', 'Not applied'), e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    const s = getServer(id);
    if (!s || !loaded) return;
    setSaving(true);
    try {
      const r = await saveFile(s, root, path, text, loaded.stamp, checker);
      const stamp = await fileStamp(s, root, path).catch(() => loaded.stamp);
      setLoaded({ text, stamp });
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      const where = r.backup
        ? tr(`\n\nКопия прежней версии: ${r.backup}`, `\n\nPrevious version saved as: ${r.backup}`)
        : '';
      const check = checker?.check
        ? tr(`\nПроверка ${checker.label} пройдена.`, `\n${checker.label} check passed.`)
        : '';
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
      onChangeText={setText}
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
      {loaded && (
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
            onPress={save}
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
