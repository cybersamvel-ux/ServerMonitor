import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams, usePreventRemove } from 'expo-router';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { CheckError, applyFile, checkerFor, fileStamp, saveFile } from '@/lib/config-edit';
import { readText } from '@/lib/files';
import { tr } from '@/lib/i18n';
import { getServer, useServer } from '@/lib/servers';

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
  const checker = checkerFor(path);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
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

  const lines = text ? text.split('\n').length : 0;

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: theme.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 100 : 0}>
      <Stack.Screen
        options={{
          title: path.split('/').pop() || tr('Файл', 'File'),
          headerRight: () =>
            saving ? (
              <ActivityIndicator />
            ) : (
              <Pressable onPress={save} disabled={!dirty} hitSlop={10}>
                <ThemedText
                  style={[styles.save, { color: dirty ? theme.accent : theme.textSecondary }]}>
                  {tr('Сохранить', 'Save')}
                </ThemedText>
              </Pressable>
            ),
        }}
      />

      <View style={[styles.info, { borderColor: theme.backgroundSelected }]}>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]} numberOfLines={1}>
          {path}
        </ThemedText>
        <View style={styles.infoRow}>
          <ThemedText style={[styles.small, styles.flex, { color: theme.textSecondary }]}>
            {loaded
              ? `${lines} ${lines === 1 ? tr('строка', 'line') : tr('строк', 'lines')}${checker?.check || checker?.precheck ? tr(` · проверка: ${checker.label}`, ` · check: ${checker.label}`) : ''}${root ? ' · root' : ''}`
              : ' '}
          </ThemedText>
          <Pressable onPress={() => setWrap((w) => !w)} hitSlop={8}>
            <ThemedText style={[styles.small, { color: theme.accent }]}>
              {wrap ? tr('Без переноса', 'No wrap') : tr('С переносом', 'Wrap')}
            </ThemedText>
          </Pressable>
        </View>
        {checker?.warning && (
          <ThemedText style={[styles.small, { color: theme.warning }]}>
            {checker.warning}
          </ThemedText>
        )}
        {loaded?.stamp === 'none' && (
          <ThemedText style={[styles.small, { color: theme.warning }]}>
            {tr(
              'Файла ещё нет — он будет создан при сохранении.',
              'The file doesn’t exist yet — it will be created when you save.',
            )}
          </ThemedText>
        )}
      </View>

      {error ? (
        <View style={styles.center}>
          <ThemedText style={[styles.body, { color: theme.danger }]}>{error}</ThemedText>
          <Pressable onPress={load} hitSlop={8}>
            <ThemedText style={[styles.body, { color: theme.accent }]}>
              {tr('Повторить', 'Retry')}
            </ThemedText>
          </Pressable>
        </View>
      ) : !loaded ? (
        <ActivityIndicator style={styles.loader} />
      ) : (
        <ScrollView
          horizontal={!wrap}
          style={styles.flex}
          contentContainerStyle={!wrap ? styles.noWrap : styles.flexGrow}
          keyboardShouldPersistTaps="handled">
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
            style={[styles.editor, { color: theme.text }, !wrap && styles.editorNoWrap]}
          />
        </ScrollView>
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  flexGrow: { flexGrow: 1 },
  loader: { marginTop: 40 },
  center: { padding: 24, gap: 12, alignItems: 'center' },
  save: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  info: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  infoRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  small: { fontSize: 12, lineHeight: 16 },
  body: { fontSize: 15, lineHeight: 20, textAlign: 'center' },
  editor: {
    flex: 1,
    padding: 12,
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 12.5,
    lineHeight: 18,
  },
  editorNoWrap: { minWidth: 2000 },
  noWrap: { flexGrow: 1 },
});
