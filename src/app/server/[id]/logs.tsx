import * as Clipboard from 'expo-clipboard';
import { File, Paths } from 'expo-file-system';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { SymbolView } from 'expo-symbols';
import { useCallback, useMemo, useState } from 'react';
import Animated, { ZoomIn } from 'react-native-reanimated';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { SegmentedControl } from '@/components/segmented-control';
import { LogList } from '@/components/log-list';
import { HeaderActions } from '@/components/header-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useContainerLogs } from '@/hooks/use-container-logs';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { describeContainer } from '@/lib/docker-format';
import { locale, pl, tr } from '@/lib/i18n';
import { parseLogs, type LogEntry } from '@/lib/log-parse';
import { maskText, usePrivacy } from '@/lib/privacy';
import { useServer } from '@/lib/servers';

type Range = { key: string; label: string; since?: string };

const RANGES: Range[] = [
  { key: 'last', label: tr('Последние', 'Latest') },
  { key: '15m', label: tr('15 мин', '15 min'), since: '15m' },
  { key: '1h', label: tr('1 час', '1 hour'), since: '1h' },
  { key: '24h', label: tr('24 часа', '24 hours'), since: '24h' },
];

type LevelFilter = 'all' | 'error' | 'warn';

const SIZES = [11, 12.5, 14.5];

export default function LogsScreen() {
  const { id, container, name } = useLocalSearchParams<{
    id: string;
    container: string;
    name?: string;
  }>();
  const server = useServer(id);
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const privacy = usePrivacy();
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  // --timestamps / --since appeared in agent 0.2.2.
  // Taken for granted until the answer comes, so the logs don't wait for it.
  const modern = !version.data || agentAtLeast(version.data.version, '0.2.2');

  const [rangeKey, setRangeKey] = useState('last');
  const [live, setLive] = useState(false);
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [size, setSize] = useState(1);
  const ps = useAgentQuery<{ name: string; state: string; status: string; crashed?: boolean }[]>(
    id,
    ['docker', 'ps'],
    { root: true, pollMs: 15_000 },
  );
  const info = ps.data?.find((c) => c.name === (name ?? container) || c.name === container);
  const cstate = info ? describeContainer(info.state, info.status, info.crashed) : null;
  const stateColor = !cstate
    ? theme.textSecondary
    : cstate.kind === 'running'
      ? theme.success
      : cstate.kind === 'failed'
        ? theme.danger
        : cstate.kind === 'stopped' || cstate.kind === 'created'
          ? theme.textSecondary
          : theme.warning;

  const ranges = modern ? RANGES : RANGES.filter((r) => !r.since);
  const range = ranges.find((r) => r.key === rangeKey) ?? ranges[0];
  const q = useContainerLogs(id, container, modern, range.since, live);
  const raw = q.text;
  const entries = useMemo(() => parseLogs(raw), [raw]);
  const clock = (t: number | null) =>
    t ? new Date(t).toLocaleTimeString(locale, { hour12: false }) : '';
  const errors = entries.filter((e) => e.level === 'error').length;
  const warns = entries.filter((e) => e.level === 'warn').length;
  const needle = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      level === 'all' && !needle
        ? entries
        : entries.filter(
            (e) =>
              (level === 'all' || e.level === level) &&
              (!needle || e.raw.toLowerCase().includes(needle)),
          ),
    [entries, level, needle],
  );

  const exportLogs = () => {
    if (!entries.length) return;
    const options: { text: string; list: LogEntry[] }[] = [
      {
        text: tr(`Все загруженные (${entries.length})`, `All loaded (${entries.length})`),
        list: entries,
      },
    ];
    if (shown.length !== entries.length) {
      options.push({
        text: tr(`Только показанные (${shown.length})`, `Shown only (${shown.length})`),
        list: shown,
      });
    }
    showSheet(
      tr('Выгрузить логи', 'Export logs'),
      tr(
        'Файл .log можно сохранить в «Файлы» или отправить.',
        'You can save the .log file to Files or share it.',
      ),
      [
        ...options.map((o) => ({ text: o.text, run: () => void shareFile(o.list) })),
        { text: tr('Скопировать показанные', 'Copy shown'), run: () => void copy(shown) },
      ],
    );
  };

  const fileText = (list: LogEntry[]) => {
    const head = [
      `# ${tr('Контейнер', 'Container')}: ${name ?? container}`,
      `# ${tr('Сервер', 'Server')}: ${server?.name ?? ''}`,
      `# ${tr('Выгружено', 'Exported')}: ${new Date().toISOString()}`,
      `# ${tr('Строк', 'Lines')}: ${list.length}${level !== 'all' || needle ? tr(' (с фильтром)', ' (filtered)') : ''}`,
      '',
    ];
    return privacy.text([...head, ...list.map((e) => e.raw)].join('\n') + '\n');
  };

  const shareFile = async (list: LogEntry[]) => {
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      const safe = (s: string) => s.replace(/[^\w.-]+/g, '_').slice(0, 60);
      const file = new File(Paths.cache, `${safe(name ?? container)}_${stamp}.log`);
      if (file.exists) file.delete();
      file.create();
      await file.write(fileText(list));
      await Sharing.shareAsync(file.uri, {
        mimeType: 'text/plain',
        UTI: 'public.plain-text',
        dialogTitle: tr('Логи контейнера', 'Container logs'),
      });
    } catch (e) {
      Alert.alert(
        tr('Не получилось выгрузить', 'Could not export'),
        e instanceof Error ? e.message : String(e),
      );
    }
  };

  // Steady functions: rows are redrawn only when their line changes.
  const hidden = privacy.hidden;
  const mask = useCallback((s: string) => (hidden ? maskText(s) : s), [hidden]);
  const copy = useCallback(
    async (list: LogEntry[]) => {
      await Clipboard.setStringAsync(mask(list.map((e) => e.raw).join('\n')));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    },
    [mask],
  );
  const copyOne = useCallback((e: LogEntry) => void copy([e]), [copy]);

  return (
    <View
      style={[
        styles.screen,
        {
          backgroundColor: theme.background,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        },
      ]}>
      <Stack.Screen
        options={{
          title: name ?? tr('Логи', 'Logs'),
          headerTitle: () => (
            <View style={styles.headerTitle}>
              <ThemedText style={styles.headerName} numberOfLines={1}>
                {name ?? container}
              </ThemedText>
              {cstate && (
                <View style={styles.headerState}>
                  <View style={[styles.dot, { backgroundColor: stateColor }]} />
                  <ThemedText style={[styles.headerSub, { color: theme.textSecondary }]}>
                    {cstate.label}
                    {cstate.detail ? ` · ${cstate.detail}` : ''}
                  </ThemedText>
                </View>
              )}
            </View>
          ),
          // The toolbar sits outside a scroll view: keep it below an opaque header.
          headerTransparent: false,
          headerStyle: { backgroundColor: theme.background },
          headerShadowVisible: false,
        }}
      />
      <HeaderActions
        actions={[
          {
            icon: { ios: 'square.and.arrow.up', android: 'ios_share' },
            label: tr('Выгрузить логи', 'Export logs'),
            disabled: !entries.length,
            onPress: exportLogs,
          },
        ]}
      />

      {/* Toolbar */}
      <View style={styles.toolbar}>
        <View style={styles.searchRow}>
          <View style={[styles.search, { backgroundColor: theme.backgroundElement }]}>
            <SymbolView
              name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
              size={15}
              tintColor={theme.textSecondary}
            />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={tr('Поиск по логам', 'Search logs')}
              placeholderTextColor={theme.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              style={[styles.searchInput, { color: theme.text }]}
            />
          </View>
          <Pressable
            onPress={() => setSize((v) => (v + 1) % SIZES.length)}
            accessibilityLabel={tr('Размер шрифта', 'Font size')}
            style={({ pressed }) => [
              styles.sizeBtn,
              { backgroundColor: theme.backgroundElement, opacity: pressed ? 0.6 : 1 },
            ]}>
            <ThemedText style={[styles.sizeA, { fontSize: 11 + size * 3 }]}>Aa</ThemedText>
          </Pressable>
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chips}>
          {ranges.map((r) => (
            <Pill
              key={r.key}
              label={r.label}
              active={r.key === range.key}
              onPress={() => setRangeKey(r.key)}
            />
          ))}
        </ScrollView>

        <View style={styles.levels}>
          <SegmentedControl
            value={level}
            onChange={setLevel}
            options={[
              { value: 'all', label: `${tr('Все', 'All')} · ${entries.length}` },
              {
                value: 'error',
                label: `${tr('Ошибки', 'Errors')} · ${errors}`,
                color: errors ? theme.danger : undefined,
              },
              {
                value: 'warn',
                label: `${tr('Предупр.', 'Warnings')} · ${warns}`,
                color: warns ? theme.warning : undefined,
              },
            ]}
          />
        </View>
      </View>

      <ErrorText error={q.error} />
      {!q.ready ? (
        !q.error && (
          <View style={styles.skeleton}>
            <ScreenSkeleton sections={[10]} icon={false} />
          </View>
        )
      ) : (
        <LogList
          // Another choice starts again at the newest line.
          key={`${range.key}|${level}|${needle}`}
          entries={shown}
          needle={needle}
          fontSize={SIZES[size]}
          mask={mask}
          onCopy={copyOne}
          // With a filter the list is short at once: it must not page on and on by itself.
          onOlder={needle || level !== 'all' ? undefined : q.loadOlder}
          loadingOlder={q.loadingOlder}
          top={
            (needle || level !== 'all') && !q.end && !q.loadingOlder ? (
              <Pressable
                onPress={q.loadOlder}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.deep,
                  { backgroundColor: theme.backgroundElement, opacity: pressed ? 0.6 : 1 },
                ]}>
                <ThemedText style={[styles.deepText, { color: theme.accent }]}>
                  {tr('Искать в более старых', 'Look in older lines')}
                </ThemedText>
              </Pressable>
            ) : q.end && shown.length > 0 ? (
              <ThemedText style={[styles.start, { color: theme.textSecondary }]}>
                {tr('Больше строк не загрузить', 'No more lines to load')}
              </ThemedText>
            ) : null
          }
          jumpLabel={
            live && q.fresh > 0
              ? `${q.fresh} ${pl(q.fresh, 'новая', 'новые', 'новых', 'new', 'new')}`
              : undefined
          }
          empty={
            entries.length
              ? tr('Среди загруженных строк такого нет.', 'Nothing like that in the loaded lines.')
              : range.since
                ? tr(
                    `За ${range.label} контейнер ничего не писал.`,
                    `The container logged nothing in the last ${range.label}.`,
                  )
                : tr('Логов нет.', 'No logs.')
          }
        />
      )}

      {q.ready && (
        <View
          style={[
            styles.status,
            {
              borderTopColor: theme.border,
              backgroundColor: theme.backgroundElement,
              paddingBottom: Math.max(insets.bottom, 12) + 4,
            },
          ]}>
          <Pressable
            onPress={() => setLive((v) => !v)}
            style={({ pressed }) => [
              styles.liveBtn,
              {
                backgroundColor: live ? `${theme.success}22` : theme.backgroundSelected,
                opacity: pressed ? 0.7 : 1,
              },
            ]}>
            {live ? (
              <Animated.View
                key={q.updatedAt ?? 'live'}
                entering={ZoomIn.duration(350)}
                style={[styles.liveDot, { backgroundColor: theme.success }]}
              />
            ) : (
              <SymbolView
                name={{ ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' }}
                size={11}
                tintColor={theme.text}
              />
            )}
            <ThemedText style={[styles.liveText, live && { color: theme.success }]}>
              {live ? 'Live' : tr('Включить Live', 'Turn on Live')}
            </ThemedText>
          </Pressable>
          <View style={styles.flex}>
            <ThemedText
              style={[styles.statusText, { color: theme.textSecondary }]}
              numberOfLines={1}>
              {live
                ? tr(`проверено в ${clock(q.updatedAt)}`, `checked at ${clock(q.updatedAt)}`)
                : tr(`загружено в ${clock(q.updatedAt)}`, `loaded at ${clock(q.updatedAt)}`)}
            </ThemedText>
            <ThemedText
              style={[styles.statusText, { color: theme.textSecondary }]}
              numberOfLines={1}>
              {shown.length === entries.length
                ? `${entries.length} ${pl(entries.length, 'запись', 'записи', 'записей', 'entry', 'entries')}`
                : tr(
                    `показано ${shown.length} из ${entries.length}`,
                    `showing ${shown.length} of ${entries.length}`,
                  )}
              {live && q.fresh > 0 ? (
                <ThemedText style={[styles.statusText, styles.bold, { color: theme.success }]}>
                  {`  +${q.fresh}`}
                </ThemedText>
              ) : null}
            </ThemedText>
          </View>
          {q.loading ? (
            <ActivityIndicator size="small" />
          ) : (
            <Pressable
              onPress={q.refresh}
              hitSlop={8}
              accessibilityLabel={tr('Обновить', 'Refresh')}>
              <SymbolView
                name={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }}
                size={17}
                tintColor={theme.accent}
              />
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
}

function Pill({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[styles.pill, { backgroundColor: active ? theme.text : theme.backgroundElement }]}>
      <ThemedText style={[styles.pillText, { color: active ? theme.background : theme.text }]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  headerTitle: { alignItems: 'center', maxWidth: 230 },
  headerName: { fontSize: 16, lineHeight: 20, fontWeight: '600' },
  headerState: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  headerSub: { fontSize: 11, lineHeight: 14 },
  searchRow: { flexDirection: 'row', gap: 8, marginHorizontal: 16 },
  sizeBtn: {
    width: 44,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sizeA: { fontWeight: '600' },
  liveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 12,
    borderRadius: 17,
  },
  liveDot: { width: 8, height: 8, borderRadius: 4 },
  liveText: { fontSize: 14, lineHeight: 18, fontWeight: '600' },
  toolbar: { paddingTop: 8, gap: 8 },
  search: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 36,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  chips: { paddingHorizontal: 16, gap: 6, alignItems: 'center' },
  vsep: { width: StyleSheet.hairlineWidth, height: 20, marginHorizontal: 2 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 30,
    paddingHorizontal: 12,
    borderRadius: 15,
  },
  pillText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  dot: { width: 7, height: 7, borderRadius: 4 },
  levels: { marginHorizontal: 16 },
  levelTab: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'baseline',
    gap: 5,
    paddingVertical: 6,
    borderRadius: 8,
  },
  levelText: { fontSize: 13, lineHeight: 18 },
  levelCount: { fontSize: 12, lineHeight: 16, fontVariant: ['tabular-nums'] },
  bold: { fontWeight: '600' },
  loader: { marginTop: 32 },
  skeleton: { padding: 16 },
  deep: {
    alignItems: 'center',
    justifyContent: 'center',
    marginHorizontal: 16,
    marginVertical: 10,
    minHeight: 44,
    borderRadius: 12,
  },
  deepText: { fontSize: 14, lineHeight: 19, fontWeight: '600' },
  start: { fontSize: 12, lineHeight: 16, textAlign: 'center', paddingVertical: 14 },
  status: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 30,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  statusText: { fontSize: 12, lineHeight: 16 },
});
