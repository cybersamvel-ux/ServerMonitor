import * as Clipboard from 'expo-clipboard';
import { File, Paths } from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { SymbolView } from 'expo-symbols';
import { memo, useRef, useState } from 'react';
import Animated, { ZoomIn } from 'react-native-reanimated';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { plural } from '@/lib/format';
import { parseLogs, type LogEntry, type LogLevel } from '@/lib/log-parse';
import { usePrivacy } from '@/lib/privacy';
import { useServer } from '@/lib/servers';

type Range = { key: string; label: string; tail: number; since?: string };

const RANGES: Range[] = [
  { key: '500', label: '500 строк', tail: 500 },
  { key: '2000', label: '2000 строк', tail: 2000 },
  { key: '15m', label: '15 мин', tail: 10000, since: '15m' },
  { key: '1h', label: '1 час', tail: 10000, since: '1h' },
  { key: '24h', label: '24 часа', tail: 10000, since: '24h' },
];

type LevelFilter = 'all' | 'error' | 'warn';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });
const LIVE_MS = 3000;

export default function LogsScreen() {
  const { id, container, name } = useLocalSearchParams<{
    id: string;
    container: string;
    name?: string;
  }>();
  const server = useServer(id);
  const theme = useTheme();
  const privacy = usePrivacy();
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  // --timestamps / --since appeared in agent 0.2.2.
  const modern = agentAtLeast(version.data?.version, '0.2.2');

  const [rangeKey, setRangeKey] = useState('500');
  const [live, setLive] = useState(false);
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  const ranges = modern ? RANGES : RANGES.filter((r) => !r.since);
  const range = ranges.find((r) => r.key === rangeKey) ?? ranges[0];
  const args = ['docker', 'logs', container, '--tail', String(range.tail)];
  if (modern) {
    args.push('--timestamps');
    if (range.since) args.push('--since', range.since);
  }
  const q = useAgentQuery<{ logs: string }>(version.data || version.error ? id : undefined, args, {
    pollMs: live ? LIVE_MS : 0,
  });

  const entries = q.data ? parseLogs(q.data.logs) : [];

  // How many lines the last refresh brought (compared with the previous one).
  const [seen, setSeen] = useState<{ at: number | null; last?: string; fresh: number }>({
    at: null,
    fresh: 0,
  });
  if (q.updatedAt !== seen.at) {
    const lastRaw = entries[entries.length - 1]?.raw;
    let fresh = 0;
    if (seen.at != null && seen.last != null) {
      const i = entries.map((e) => e.raw).lastIndexOf(seen.last);
      fresh = i < 0 ? 0 : entries.length - 1 - i;
    }
    setSeen({ at: q.updatedAt, last: lastRaw, fresh });
  }
  const clock = (t: number | null) =>
    t ? new Date(t).toLocaleTimeString('ru-RU', { hour12: false }) : '';
  const errors = entries.filter((e) => e.level === 'error').length;
  const warns = entries.filter((e) => e.level === 'warn').length;
  const needle = query.trim().toLowerCase();
  const shown = entries.filter(
    (e) =>
      (level === 'all' || e.level === level) && (!needle || e.raw.toLowerCase().includes(needle)),
  );
  // Newest at the bottom, like a terminal: the list follows new lines
  // while the user is at the bottom, and stays put if they scrolled up.
  const listRef = useRef<FlatList<LogEntry>>(null);
  const atBottom = useRef(true);

  const toggle = (entryId: number) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });

  const exportLogs = () => {
    if (!entries.length) return;
    const options: { text: string; list: LogEntry[] }[] = [
      { text: `Все загруженные (${entries.length})`, list: entries },
    ];
    if (shown.length !== entries.length) {
      options.push({ text: `Только показанные (${shown.length})`, list: shown });
    }
    Alert.alert('Выгрузить логи', 'Файл .log можно сохранить в «Файлы» или отправить.', [
      ...options.map((o) => ({ text: o.text, onPress: () => shareFile(o.list) })),
      { text: 'Скопировать показанные', onPress: () => copy(shown) },
      { text: 'Отмена', style: 'cancel' as const },
    ]);
  };

  const fileText = (list: LogEntry[]) => {
    const head = [
      `# Контейнер: ${name ?? container}`,
      `# Сервер: ${server?.name ?? ''}`,
      `# Выгружено: ${new Date().toISOString()}`,
      `# Строк: ${list.length}${level !== 'all' || needle ? ' (с фильтром)' : ''}`,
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
        dialogTitle: 'Логи контейнера',
      });
    } catch (e) {
      Alert.alert('Не получилось выгрузить', e instanceof Error ? e.message : String(e));
    }
  };

  const copy = async (list: LogEntry[]) => {
    await Clipboard.setStringAsync(privacy.text(list.map((e) => e.raw).join('\n')));
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  return (
    <View style={[styles.screen, { backgroundColor: theme.background }]}>
      <Stack.Screen
        options={{
          title: name ?? 'Логи',
          // The toolbar sits outside a scroll view: keep it below an opaque header.
          headerTransparent: false,
          headerStyle: { backgroundColor: theme.background },
          headerShadowVisible: false,
          headerRight: () => (
            <Pressable
              hitSlop={8}
              accessibilityLabel="Выгрузить логи"
              disabled={!entries.length}
              onPress={exportLogs}
              style={styles.headerButton}>
              <SymbolView
                name={{ ios: 'square.and.arrow.up', android: 'ios_share', web: 'ios_share' }}
                size={18}
                weight="medium"
                tintColor={entries.length ? theme.text : theme.textSecondary}
              />
            </Pressable>
          ),
        }}
      />

      {/* Toolbar */}
      <View style={styles.toolbar}>
        <View style={[styles.search, { backgroundColor: theme.backgroundElement }]}>
          <SymbolView
            name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
            size={15}
            tintColor={theme.textSecondary}
          />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Поиск по логам"
            placeholderTextColor={theme.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            style={[styles.searchInput, { color: theme.text }]}
          />
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chips}>
          <Pill
            label="Live"
            active={live}
            dot={live ? theme.success : theme.textSecondary}
            pulseKey={live ? q.updatedAt : null}
            onPress={() => setLive((v) => !v)}
          />
          <View style={[styles.vsep, { backgroundColor: theme.border }]} />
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
          <LevelTab
            label="Все"
            count={entries.length}
            active={level === 'all'}
            onPress={() => setLevel('all')}
          />
          <LevelTab
            label="Ошибки"
            count={errors}
            color={theme.danger}
            active={level === 'error'}
            onPress={() => setLevel('error')}
          />
          <LevelTab
            label="Предупр."
            count={warns}
            color={theme.warning}
            active={level === 'warn'}
            onPress={() => setLevel('warn')}
          />
        </View>
      </View>

      <ErrorText error={q.error} />
      {!q.data && !q.error ? (
        <ActivityIndicator style={styles.loader} />
      ) : (
        <FlatList
          ref={listRef}
          data={shown}
          onContentSizeChange={() => {
            if (atBottom.current) listRef.current?.scrollToEnd({ animated: false });
          }}
          onScroll={(e) => {
            const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
            atBottom.current =
              contentOffset.y + layoutMeasurement.height >= contentSize.height - 40;
          }}
          scrollEventThrottle={100}
          keyExtractor={(e) => String(e.id)}
          renderItem={({ item }) => (
            <LogRow
              entry={item}
              needle={needle}
              open={expanded.has(item.id)}
              onPress={() => toggle(item.id)}
              onCopy={() => copy([item])}
              mask={privacy.text}
            />
          )}
          initialNumToRender={30}
          maxToRenderPerBatch={30}
          windowSize={11}
          keyboardDismissMode="on-drag"
          contentContainerStyle={styles.list}
          ListEmptyComponent={
            <View style={styles.empty}>
              <ThemedText style={[styles.emptyText, { color: theme.textSecondary }]}>
                {entries.length
                  ? 'Ничего не найдено. Измените поиск или фильтр.'
                  : range.since
                    ? `За ${range.label} контейнер ничего не писал.`
                    : 'Логов нет.'}
              </ThemedText>
            </View>
          }
        />
      )}

      {q.data && (
        <View style={[styles.status, { borderTopColor: theme.border }]}>
          {live && <View style={[styles.dot, { backgroundColor: theme.success }]} />}
          <ThemedText style={[styles.statusText, { color: theme.textSecondary }]}>
            {live
              ? `Live · проверено в ${clock(q.updatedAt)}`
              : `Загружено в ${clock(q.updatedAt)}`}
            {' · '}
            {shown.length === entries.length
              ? `${entries.length} ${plural(entries.length, 'запись', 'записи', 'записей')}`
              : `${shown.length} из ${entries.length}`}
          </ThemedText>
          {live && seen.fresh > 0 && (
            <ThemedText style={[styles.statusText, styles.bold, { color: theme.success }]}>
              +{seen.fresh} {plural(seen.fresh, 'новая', 'новые', 'новых')}
            </ThemedText>
          )}
          {q.loading && <ActivityIndicator size="small" />}
        </View>
      )}
    </View>
  );
}

function Pill({
  label,
  active,
  dot,
  pulseKey,
  onPress,
}: {
  label: string;
  active: boolean;
  dot?: string;
  /** Changing value replays the dot's pop-in: shows each Live refresh. */
  pulseKey?: number | null;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[styles.pill, { backgroundColor: active ? theme.text : theme.backgroundElement }]}>
      {dot && (
        <Animated.View
          key={pulseKey ?? 'static'}
          entering={pulseKey ? ZoomIn.duration(350) : undefined}
          style={[styles.dot, { backgroundColor: dot }]}
        />
      )}
      <ThemedText style={[styles.pillText, { color: active ? theme.background : theme.text }]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function LevelTab({
  label,
  count,
  color,
  active,
  onPress,
}: {
  label: string;
  count: number;
  color?: string;
  active: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[
        styles.levelTab,
        { backgroundColor: active ? theme.backgroundElement : 'transparent' },
      ]}>
      <ThemedText style={[styles.levelText, active && styles.bold]}>{label}</ThemedText>
      <ThemedText
        style={[styles.levelCount, { color: count > 0 && color ? color : theme.textSecondary }]}>
        {count}
      </ThemedText>
    </Pressable>
  );
}

const LEVEL_TAG: Record<LogLevel, string> = {
  error: 'ERR',
  warn: 'WRN',
  info: 'INF',
  debug: 'DBG',
};

function formatTime(ts: number) {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? time
    : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${time}`;
}

const LogRow = memo(function LogRow({
  entry,
  needle,
  open,
  onPress,
  onCopy,
  mask,
}: {
  entry: LogEntry;
  needle: string;
  open: boolean;
  onPress: () => void;
  onCopy: () => void;
  mask: (s: string) => string;
}) {
  const theme = useTheme();
  const color =
    entry.level === 'error'
      ? theme.danger
      : entry.level === 'warn'
        ? theme.warning
        : entry.level === 'debug'
          ? theme.textSecondary
          : undefined;
  const tint =
    entry.level === 'error'
      ? `${theme.danger}14`
      : entry.level === 'warn'
        ? `${theme.warning}14`
        : 'transparent';

  return (
    <Pressable
      onPress={onPress}
      onLongPress={onCopy}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? theme.backgroundSelected : tint },
      ]}>
      <View style={[styles.bar, { backgroundColor: color ?? 'transparent' }]} />
      <View style={styles.rowBody}>
        <View style={styles.meta}>
          {entry.ts != null && (
            <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
              {formatTime(entry.ts)}
            </ThemedText>
          )}
          {entry.level && entry.level !== 'info' && (
            <ThemedText style={[styles.tag, { color }]}>{LEVEL_TAG[entry.level]}</ThemedText>
          )}
          {entry.more && (
            <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
              +{entry.more.length} {plural(entry.more.length, 'строка', 'строки', 'строк')}
            </ThemedText>
          )}
        </View>
        <Highlighted
          text={mask(entry.message)}
          needle={needle}
          style={[
            styles.message,
            { color: entry.level === 'debug' ? theme.textSecondary : theme.text },
          ]}
          lines={open ? undefined : 6}
        />
        {entry.fields && (
          <ThemedText
            style={[styles.fields, { color: theme.textSecondary }]}
            numberOfLines={open ? undefined : 2}>
            {entry.fields.map(([k, v]) => `${k}=${mask(v)}`).join('  ')}
          </ThemedText>
        )}
        {open && entry.more && (
          <ThemedText style={[styles.fields, { color: theme.textSecondary }]} selectable>
            {mask(entry.more.join('\n'))}
          </ThemedText>
        )}
        {open && (
          <View style={styles.rowActions}>
            <Pressable onPress={onCopy} hitSlop={6}>
              <ThemedText style={[styles.link, { color: theme.accent }]}>Скопировать</ThemedText>
            </Pressable>
            {entry.ts != null && (
              <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
                {new Date(entry.ts).toLocaleString('ru-RU')}
              </ThemedText>
            )}
          </View>
        )}
      </View>
    </Pressable>
  );
});

function Highlighted({
  text,
  needle,
  style,
  lines,
}: {
  text: string;
  needle: string;
  style: object;
  lines?: number;
}) {
  const theme = useTheme();
  if (!needle) {
    return (
      <ThemedText style={style} numberOfLines={lines}>
        {text}
      </ThemedText>
    );
  }
  const parts: { s: string; hit: boolean }[] = [];
  const low = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    const j = low.indexOf(needle, i);
    if (j < 0) {
      parts.push({ s: text.slice(i), hit: false });
      break;
    }
    if (j > i) parts.push({ s: text.slice(i, j), hit: false });
    parts.push({ s: text.slice(j, j + needle.length), hit: true });
    i = j + needle.length;
  }
  return (
    <ThemedText style={style} numberOfLines={lines}>
      {parts.map((p, k) =>
        p.hit ? (
          <ThemedText key={k} style={[style, { backgroundColor: `${theme.warning}55` }]}>
            {p.s}
          </ThemedText>
        ) : (
          p.s
        ),
      )}
    </ThemedText>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  headerButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  toolbar: { paddingTop: 8, gap: 8 },
  search: {
    marginHorizontal: 16,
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
  levels: { flexDirection: 'row', marginHorizontal: 16, gap: 4 },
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
  list: { paddingVertical: 8 },
  row: { flexDirection: 'row' },
  bar: { width: 3 },
  rowBody: { flex: 1, paddingHorizontal: 12, paddingVertical: 6, gap: 2 },
  meta: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  time: { fontSize: 11, lineHeight: 14, fontFamily: MONO, fontVariant: ['tabular-nums'] },
  tag: { fontSize: 11, lineHeight: 14, fontFamily: MONO, fontWeight: '700' },
  message: { fontSize: 12.5, lineHeight: 17, fontFamily: MONO },
  fields: { fontSize: 11.5, lineHeight: 16, fontFamily: MONO },
  rowActions: { flexDirection: 'row', gap: 12, alignItems: 'center', marginTop: 4 },
  link: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  empty: { padding: 32 },
  emptyText: { textAlign: 'center', fontSize: 14, lineHeight: 20 },
  status: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 8,
    paddingBottom: 28,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  statusText: { fontSize: 12, lineHeight: 16 },
});
