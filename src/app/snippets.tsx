import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { getServer, useServers, type Server } from '@/lib/servers';
import {
  RUN_TIMEOUT_SEC,
  deleteSnippet,
  moveSnippet,
  runOn,
  saveSnippet,
  useSnippets,
  type RunResult,
  type Snippet,
} from '@/lib/snippets';

type Draft = { id?: string; name: string; command: string; root: boolean; confirm: boolean };
type Run = { title: string; command: string; results: Record<string, RunResult> };

const EMPTY: Draft = { name: '', command: '', root: false, confirm: false };

export default function SnippetsScreen() {
  const { servers: preset } = useLocalSearchParams<{ servers?: string }>();
  const theme = useTheme();
  const servers = useServers().servers.filter((s) => s.host !== 'demo');
  const snippets = useSnippets();
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set(preset ? preset.split(',') : servers.length === 1 ? [servers[0].id] : []),
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [run, setRun] = useState<Run | null>(null);

  const targets = servers.filter((s) => chosen.has(s.id));
  const toggle = (id: string) =>
    setChosen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const start = (s: Pick<Snippet, 'name' | 'command' | 'root'>, list: Server[]) => {
    const results: Record<string, RunResult> = {};
    for (const t of list) results[t.id] = { status: 'running', output: '' };
    setRun({ title: s.name || 'Команда', command: s.command, results: { ...results } });
    let left = list.length;
    for (const t of list) {
      runOn(getServer(t.id) ?? t, s).then((r) => {
        setRun((cur) => (cur ? { ...cur, results: { ...cur.results, [t.id]: r } } : cur));
        left--;
        if (!left && Platform.OS !== 'web')
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      });
    }
  };

  const ask = (s: Pick<Snippet, 'name' | 'command' | 'root' | 'confirm'>) => {
    if (!targets.length) {
      Alert.alert('Выберите серверы', 'Отметьте вверху, на каких серверах выполнить команду.');
      return;
    }
    const list = targets;
    if (!s.confirm && list.length === 1) return start(s, list);
    Alert.alert(
      `Выполнить на ${list.length === 1 ? list[0].name : `${list.length} серверах`}?`,
      `${s.command}${s.root ? '\n\nС правами root (sudo).' : ''}`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Выполнить',
          style: s.confirm ? 'destructive' : 'default',
          onPress: () => start(s, list),
        },
      ],
    );
  };

  const open = (s: Snippet, index: number) => {
    const total = snippets?.length ?? 0;
    Alert.alert(s.name, s.command, [
      {
        text: targets.length ? `Выполнить (${targets.length})` : 'Выполнить',
        onPress: () => ask(s),
      },
      { text: 'Изменить', onPress: () => setDraft({ ...s, confirm: !!s.confirm }) },
      ...(index > 0 ? [{ text: 'Выше', onPress: () => moveSnippet(s.id, -1) }] : []),
      ...(index < total - 1 ? [{ text: 'Ниже', onPress: () => moveSnippet(s.id, 1) }] : []),
      {
        text: 'Удалить',
        style: 'destructive' as const,
        onPress: () => deleteSnippet(s.id),
      },
      { text: 'Отмена', style: 'cancel' as const },
    ]);
  };

  return (
    <Screen>
      <ListSection
        header={`Где выполнить · ${targets.length} из ${servers.length}`}
        footer={
          servers.length > 1
            ? 'Команда запускается на всех отмеченных серверах одновременно.'
            : undefined
        }>
        {servers.map((s) => (
          <ListRow
            key={s.id}
            icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
            iconColor={chosen.has(s.id) ? '#007AFF' : '#C7C7CC'}
            title={s.name}
            subtitle={s.host}
            onPress={() => toggle(s.id)}
            right={
              <SymbolView
                name={
                  chosen.has(s.id)
                    ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                    : {
                        ios: 'circle',
                        android: 'radio_button_unchecked',
                        web: 'radio_button_unchecked',
                      }
                }
                size={22}
                tintColor={chosen.has(s.id) ? theme.accent : theme.textSecondary}
              />
            }
          />
        ))}
        {servers.length > 2 && (
          <ListRow
            icon={{ ios: 'checklist', android: 'checklist', web: 'checklist' }}
            iconColor="#8E8E93"
            title={targets.length === servers.length ? 'Снять все' : 'Выбрать все'}
            titleColor={theme.accent}
            onPress={() =>
              setChosen(
                targets.length === servers.length ? new Set() : new Set(servers.map((s) => s.id)),
              )
            }
          />
        )}
      </ListSection>

      <ListSection
        header="Команды"
        footer={`Хранятся на телефоне. Выполняются через SSH, не дольше ${RUN_TIMEOUT_SEC / 60} мин; без интерактивного ввода.`}>
        {!snippets && <ActivityIndicator style={styles.loader} />}
        {snippets?.map((s, i) => (
          <ListRow
            key={s.id}
            icon={{ ios: 'terminal.fill', android: 'terminal', web: 'terminal' }}
            iconColor={s.confirm ? '#FF3B30' : s.root ? '#FF9500' : '#34C759'}
            title={s.name}
            subtitle={`${s.root ? 'sudo · ' : ''}${s.command}`}
            onPress={() => open(s, i)}
          />
        ))}
        <ListRow
          icon={{ ios: 'plus', android: 'add', web: 'add' }}
          iconColor="#34C759"
          title="Новая команда"
          titleColor={theme.accent}
          onPress={() => setDraft(EMPTY)}
        />
      </ListSection>

      <EditModal
        draft={draft}
        canRun={targets.length > 0}
        onClose={() => setDraft(null)}
        onRun={(d) => {
          setDraft(null);
          ask(d);
        }}
      />

      <ResultsModal run={run} onClose={() => setRun(null)} />
    </Screen>
  );
}

function EditModal({
  draft,
  canRun,
  onClose,
  onRun,
}: {
  draft: Draft | null;
  canRun: boolean;
  onClose: () => void;
  onRun: (d: Draft) => void;
}) {
  const theme = useTheme();
  const [d, setD] = useState<Draft>(EMPTY);
  const input = [styles.input, { color: theme.text, backgroundColor: theme.backgroundElement }];
  const ok = d.command.trim().length > 0;
  return (
    <Modal
      visible={!!draft}
      animationType="slide"
      presentationStyle="pageSheet"
      onShow={() => setD(draft ?? EMPTY)}
      onRequestClose={onClose}>
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.sheet}
        keyboardShouldPersistTaps="handled">
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>
            {draft?.id ? 'Команда' : 'Новая команда'}
          </ThemedText>
          <Pressable onPress={onClose} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>Отмена</ThemedText>
          </Pressable>
        </View>
        <ThemedText style={styles.label}>Название</ThemedText>
        <TextInput
          value={d.name}
          onChangeText={(name) => setD((x) => ({ ...x, name }))}
          placeholder="Например: Бэкап базы"
          placeholderTextColor={theme.textSecondary}
          style={input}
        />
        <ThemedText style={styles.label}>Команда</ThemedText>
        <TextInput
          value={d.command}
          onChangeText={(command) => setD((x) => ({ ...x, command }))}
          placeholder="df -h"
          placeholderTextColor={theme.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          multiline
          style={[...input, styles.mono, styles.cmd]}
        />
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          Можно несколько строк — выполнятся как скрипт sh.
        </ThemedText>
        <View style={styles.switchRow}>
          <View style={styles.flex}>
            <ThemedText style={styles.body}>С правами root</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              через sudo, если вход не под root
            </ThemedText>
          </View>
          <Switch value={d.root} onValueChange={(root) => setD((x) => ({ ...x, root }))} />
        </View>
        <View style={styles.switchRow}>
          <View style={styles.flex}>
            <ThemedText style={styles.body}>Спрашивать перед запуском</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              для команд, которые что-то останавливают или удаляют
            </ThemedText>
          </View>
          <Switch value={d.confirm} onValueChange={(confirm) => setD((x) => ({ ...x, confirm }))} />
        </View>
        <Button
          title="Сохранить"
          disabled={!ok}
          onPress={async () => {
            await saveSnippet(d);
            onClose();
          }}
        />
        <Button
          title={canRun ? 'Выполнить, не сохраняя' : 'Выполнить (сначала выберите серверы)'}
          variant="secondary"
          disabled={!ok || !canRun}
          onPress={() => onRun({ ...d, command: d.command.trim() })}
        />
      </ScrollView>
    </Modal>
  );
}

function ResultsModal({ run, onClose }: { run: Run | null; onClose: () => void }) {
  const theme = useTheme();
  const entries = run ? Object.entries(run.results) : [];
  const running = entries.filter(([, r]) => r.status === 'running').length;
  const failed = entries.filter(([, r]) => r.status === 'failed' || r.status === 'error').length;
  return (
    <Modal
      visible={!!run}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}>
      <View style={[styles.flex, { backgroundColor: theme.background }]}>
        <View style={[styles.sheetHead, styles.pad]}>
          <View style={styles.flex}>
            <ThemedText style={styles.title} numberOfLines={1}>
              {run?.title}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {running
                ? `Выполняется… ${entries.length - running} из ${entries.length}`
                : failed
                  ? `Готово · с ошибкой: ${failed} из ${entries.length}`
                  : `Готово · успешно на ${entries.length === 1 ? 'сервере' : `всех ${entries.length}`}`}
            </ThemedText>
          </View>
          <Pressable onPress={onClose} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>Готово</ThemedText>
          </Pressable>
        </View>
        <ScrollView contentContainerStyle={[styles.pad, styles.results]}>
          {entries.map(([id, r]) => {
            const s = getServer(id);
            const color =
              r.status === 'ok'
                ? theme.success
                : r.status === 'running'
                  ? theme.textSecondary
                  : theme.danger;
            return (
              <View key={id} style={[styles.result, { backgroundColor: theme.backgroundElement }]}>
                <View style={styles.resultHead}>
                  {r.status === 'running' ? (
                    <ActivityIndicator />
                  ) : (
                    <SymbolView
                      name={
                        r.status === 'ok'
                          ? {
                              ios: 'checkmark.circle.fill',
                              android: 'check_circle',
                              web: 'check_circle',
                            }
                          : { ios: 'xmark.octagon.fill', android: 'error', web: 'error' }
                      }
                      size={20}
                      tintColor={color}
                    />
                  )}
                  <ThemedText style={[styles.body, styles.flex, styles.bold]} numberOfLines={1}>
                    {s?.name ?? id}
                  </ThemedText>
                  <ThemedText style={[styles.small, { color }]}>
                    {r.status === 'running'
                      ? ''
                      : r.status === 'error'
                        ? 'не выполнена'
                        : `${r.code === 0 ? 'OK' : `код ${r.code}`} · ${((r.ms ?? 0) / 1000).toFixed(1)} с`}
                  </ThemedText>
                  {r.status !== 'running' && !!r.output && (
                    <Pressable
                      hitSlop={8}
                      onPress={() => {
                        Clipboard.setStringAsync(r.output).catch(() => {});
                        if (Platform.OS !== 'web') Haptics.selectionAsync().catch(() => {});
                      }}>
                      <SymbolView
                        name={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
                        size={16}
                        tintColor={theme.accent}
                      />
                    </Pressable>
                  )}
                </View>
                {r.status !== 'running' && (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                    <ThemedText
                      style={[styles.mono, r.status === 'error' && { color: theme.danger }]}
                      selectable>
                      {r.output || '(пустой вывод)'}
                    </ThemedText>
                  </ScrollView>
                )}
              </View>
            );
          })}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { margin: 16 },
  pad: { padding: 20 },
  sheet: { flexGrow: 1, padding: 20, gap: 10 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 18, lineHeight: 23, fontWeight: '700' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 16, lineHeight: 21 },
  bold: { fontWeight: '600' },
  small: { fontSize: 13, lineHeight: 18 },
  link: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  input: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, fontSize: 16 },
  cmd: { minHeight: 110, textAlignVertical: 'top' },
  mono: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 12,
    lineHeight: 17,
  },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  results: { gap: 12, paddingTop: 0 },
  result: { borderRadius: 14, padding: 12, gap: 8 },
  resultHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
});
