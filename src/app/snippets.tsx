import { tr } from '@/lib/i18n';
import * as Clipboard from 'expo-clipboard';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { ALL_ORIENTATIONS } from '@/constants/theme';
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
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { isRiskyCommand } from '@/lib/access-guard';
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
  snippetDescription,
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
    setRun({
      title: s.name || tr('Команда', 'Command'),
      command: s.command,
      results: { ...results },
    });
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
      Alert.alert(
        tr('Выберите серверы', 'Choose servers'),
        tr(
          'Отметьте вверху, на каких серверах выполнить команду.',
          'Select the servers to run the command on above.',
        ),
      );
      return;
    }
    const list = targets;
    const risky = isRiskyCommand(s.command);
    if (!s.confirm && !risky && list.length === 1) return start(s, list);
    Alert.alert(
      list.length === 1
        ? tr(`Выполнить на ${list[0].name}?`, `Run on ${list[0].name}?`)
        : tr(`Выполнить на ${list.length} серверах?`, `Run on ${list.length} servers?`),
      [
        s.command,
        s.root ? tr('С правами root (sudo).', 'As root (sudo).') : '',
        risky
          ? tr(
              'Команда может закрыть вам доступ. Если после неё войти не получится, сервер на Linux сам вернёт настройки SSH, файрвола, сети и пользователей примерно через 3 минуты (нужны права root).',
              'The command may cut off your access. If the app can’t log in afterwards, a Linux server puts the SSH, firewall, network and user settings back by itself in about 3 minutes (root rights are needed).',
            )
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Выполнить', 'Run'),
          style: s.confirm || risky ? 'destructive' : 'default',
          onPress: () => start(s, list),
        },
      ],
    );
  };

  const open = (s: Snippet, index: number) => {
    const total = snippets?.length ?? 0;
    Alert.alert(s.name, s.command, [
      {
        text: targets.length
          ? tr(`Выполнить (${targets.length})`, `Run (${targets.length})`)
          : tr('Выполнить', 'Run'),
        onPress: () => ask(s),
      },
      { text: tr('Изменить', 'Edit'), onPress: () => setDraft({ ...s, confirm: !!s.confirm }) },
      ...(index > 0 ? [{ text: tr('Выше', 'Move up'), onPress: () => moveSnippet(s.id, -1) }] : []),
      ...(index < total - 1
        ? [{ text: tr('Ниже', 'Move down'), onPress: () => moveSnippet(s.id, 1) }]
        : []),
      {
        text: tr('Удалить', 'Delete'),
        style: 'destructive' as const,
        onPress: () => deleteSnippet(s.id),
      },
      { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
    ]);
  };

  return (
    <Screen>
      <ListSection
        header={tr(
          `Где выполнить · ${targets.length} из ${servers.length}`,
          `Run on · ${targets.length} of ${servers.length}`,
        )}
        footer={
          servers.length > 1
            ? tr(
                'Команда запускается на всех отмеченных серверах одновременно.',
                'The command runs on all selected servers at once.',
              )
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
            title={
              targets.length === servers.length
                ? tr('Снять все', 'Deselect all')
                : tr('Выбрать все', 'Select all')
            }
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
        header={tr('Команды', 'Commands')}
        footer={tr(
          `Нажмите на команду, чтобы запустить или изменить её. Хранятся на телефоне, выполняются через SSH не дольше ${RUN_TIMEOUT_SEC / 60} мин, без интерактивного ввода.`,
          `Tap a command to run or edit it. Stored on the phone, run over SSH for up to ${RUN_TIMEOUT_SEC / 60} min, no interactive input.`,
        )}>
        {!snippets && <ScreenSkeleton sections={[5]} />}
        {snippets?.map((s, i) => (
          <ListRow
            key={s.id}
            icon={
              s.confirm
                ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                : s.root
                  ? {
                      ios: 'lock.fill',
                      android: 'admin_panel_settings',
                      web: 'admin_panel_settings',
                    }
                  : { ios: 'terminal.fill', android: 'terminal', web: 'terminal' }
            }
            iconColor={s.confirm ? '#FF3B30' : s.root ? '#FF9500' : '#34C759'}
            title={s.name}
            subtitle={snippetDescription(s)}
            extra={
              <View style={styles.cmdBox}>
                <ThemedText
                  style={[styles.cmdLine, { color: theme.textSecondary }]}
                  numberOfLines={1}
                  ellipsizeMode="tail">
                  {`$ ${s.command}`}
                </ThemedText>
                {(s.root || s.confirm) && (
                  <View style={styles.tags}>
                    {s.root && (
                      <View style={[styles.tag, { backgroundColor: '#FF950022' }]}>
                        <ThemedText style={[styles.tagText, { color: '#FF9500' }]}>sudo</ThemedText>
                      </View>
                    )}
                    {s.confirm && (
                      <View style={[styles.tag, { backgroundColor: '#FF3B3022' }]}>
                        <ThemedText style={[styles.tagText, { color: '#FF3B30' }]}>
                          {tr('спросит перед запуском', 'asks before running')}
                        </ThemedText>
                      </View>
                    )}
                  </View>
                )}
              </View>
            }
            onPress={() => open(s, i)}
          />
        ))}
        <ListRow
          icon={{ ios: 'plus', android: 'add', web: 'add' }}
          iconColor="#34C759"
          title={tr('Новая команда', 'New command')}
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
      supportedOrientations={ALL_ORIENTATIONS}
      visible={!!draft}
      animationType="slide"
      presentationStyle="pageSheet"
      onShow={() => setD(draft ?? EMPTY)}
      onRequestClose={onClose}>
      <KeyboardAwareScrollView
        bottomOffset={24}
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.sheet}
        keyboardShouldPersistTaps="handled">
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>
            {draft?.id ? tr('Команда', 'Command') : tr('Новая команда', 'New command')}
          </ThemedText>
          <Pressable onPress={onClose} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>
              {tr('Отмена', 'Cancel')}
            </ThemedText>
          </Pressable>
        </View>
        <ThemedText style={styles.label}>{tr('Название', 'Name')}</ThemedText>
        <TextInput
          value={d.name}
          onChangeText={(name) => setD((x) => ({ ...x, name }))}
          placeholder={tr('Например: Бэкап базы', 'E.g. Database backup')}
          placeholderTextColor={theme.textSecondary}
          style={input}
        />
        <ThemedText style={styles.label}>{tr('Команда', 'Command')}</ThemedText>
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
          {tr(
            'Можно несколько строк — выполнятся как скрипт sh.',
            'Multiple lines are fine — they run as an sh script.',
          )}
        </ThemedText>
        <View style={styles.switchRow}>
          <View style={styles.flex}>
            <ThemedText style={styles.body}>{tr('С правами root', 'Run as root')}</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr('через sudo, если вход не под root', 'via sudo if not logged in as root')}
            </ThemedText>
          </View>
          <Switch value={d.root} onValueChange={(root) => setD((x) => ({ ...x, root }))} />
        </View>
        <View style={styles.switchRow}>
          <View style={styles.flex}>
            <ThemedText style={styles.body}>
              {tr('Спрашивать перед запуском', 'Ask before running')}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                'для команд, которые что-то останавливают или удаляют',
                'for commands that stop or delete something',
              )}
            </ThemedText>
          </View>
          <Switch value={d.confirm} onValueChange={(confirm) => setD((x) => ({ ...x, confirm }))} />
        </View>
        <Button
          title={tr('Сохранить', 'Save')}
          disabled={!ok}
          onPress={async () => {
            await saveSnippet(d);
            onClose();
          }}
        />
        <Button
          title={
            canRun
              ? tr('Выполнить, не сохраняя', 'Run without saving')
              : tr('Выполнить (сначала выберите серверы)', 'Run (choose servers first)')
          }
          variant="secondary"
          disabled={!ok || !canRun}
          onPress={() => onRun({ ...d, command: d.command.trim() })}
        />
      </KeyboardAwareScrollView>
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
      supportedOrientations={ALL_ORIENTATIONS}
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
                ? tr(
                    `Выполняется… ${entries.length - running} из ${entries.length}`,
                    `Running… ${entries.length - running} of ${entries.length}`,
                  )
                : failed
                  ? tr(
                      `Готово · с ошибкой: ${failed} из ${entries.length}`,
                      `Done · failed: ${failed} of ${entries.length}`,
                    )
                  : entries.length === 1
                    ? tr('Готово · успешно на сервере', 'Done · succeeded on the server')
                    : tr(
                        `Готово · успешно на всех ${entries.length}`,
                        `Done · succeeded on all ${entries.length}`,
                      )}
            </ThemedText>
          </View>
          <Pressable onPress={onClose} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>
              {tr('Готово', 'Done')}
            </ThemedText>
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
                        ? tr('не выполнена', 'not run')
                        : `${r.code === 0 ? 'OK' : tr(`код ${r.code}`, `code ${r.code}`)} · ${((r.ms ?? 0) / 1000).toFixed(1)} ${tr('с', 's')}`}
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
                      {r.output || tr('(пустой вывод)', '(no output)')}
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

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

const styles = StyleSheet.create({
  cmdBox: { gap: 5, marginTop: 3 },
  cmdLine: { fontFamily: MONO, fontSize: 11.5, lineHeight: 16 },
  tags: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  tag: { borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 },
  tagText: { fontSize: 11, lineHeight: 15, fontWeight: '600' },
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
