import * as Clipboard from 'expo-clipboard';
import { File, Paths } from 'expo-file-system';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { SymbolView } from 'expo-symbols';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import Animated, { ZoomIn } from 'react-native-reanimated';

import { LogRow } from '@/components/log-row';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { locale, pl, tr } from '@/lib/i18n';
import { logged } from '@/lib/action-log';
import { runShell } from '@/lib/agent';
import {
  SOURCES,
  JOURNAL_MAX,
  LOG_STATUS_COMMAND,
  enableLogsCommand,
  journalCommand,
  parseJournal,
  parseLogStatus,
  type JournalEntry,
  type JournalSource,
  type LogKeeping,
} from '@/lib/journal';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const RANGES = [
  { key: '300', label: tr('300 строк', '300 lines'), lines: 300 },
  { key: '1000', label: tr('1000 строк', '1000 lines'), lines: 1000 },
  { key: '15m', label: tr('15 мин', '15 min'), lines: 5000, since: '-15min' },
  { key: '1h', label: tr('1 час', '1 hour'), lines: 5000, since: '-1h' },
  { key: '24h', label: tr('24 часа', '24 hours'), lines: 5000, since: '-24h' },
];
const SIZES = [11, 12.5, 14.5];
const LIVE_MS = 5000;

type LevelFilter = 'all' | 'error' | 'warn';

export default function SystemLogsScreen() {
  const { id, unit } = useLocalSearchParams<{ id: string; unit?: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const privacy = usePrivacy();

  // Opened for one unit (a timer's service, a cron run): that unit only.
  const [source, setSource] = useState<JournalSource>(unit ? 'unit' : 'all');
  const [rangeKey, setRangeKey] = useState('300');
  const [live, setLive] = useState(false);
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [size, setSize] = useState(1);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [scrolledUp, setScrolledUp] = useState(false);

  const platform = useServerPlatform(id);
  const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[0];
  const command = journalCommand(
    { lines: range.lines, since: range.since, source, unit },
    platform,
  );
  const q = useShellQuery(id, command, (r) => parseJournal(r.stdout), {
    root: true,
    pollMs: live ? LIVE_MS : 0,
  });
  const entries: JournalEntry[] = q.data ?? [];
  const errors = entries.filter((e) => e.level === 'error').length;
  const warns = entries.filter((e) => e.level === 'warn').length;
  const needle = query.trim().toLowerCase();
  const shown = entries.filter(
    (e) =>
      (level === 'all' || e.level === level) && (!needle || e.raw.toLowerCase().includes(needle)),
  );

  const listRef = useRef<FlatList<JournalEntry>>(null);
  const atBottom = useRef(true);
  // A new load or filter starts at the newest line; Live keeps it there unless scrolled up.
  const filterKey = `${source}|${rangeKey}|${level}|${needle}`;
  const lastFilter = useRef(filterKey);
  useEffect(() => {
    if (lastFilter.current !== filterKey) {
      lastFilter.current = filterKey;
      atBottom.current = true;
      setScrolledUp(false);
    }
    if (!atBottom.current) return;
    const t = setTimeout(() => listRef.current?.scrollToEnd({ animated: false }), 60);
    return () => clearTimeout(t);
  }, [filterKey, q.updatedAt]);
  const clock = (t: number | null) =>
    t ? new Date(t).toLocaleTimeString(locale, { hour12: false }) : '';

  const toggle = (entryId: number) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });

  const copy = async (list: JournalEntry[]) => {
    await Clipboard.setStringAsync(privacy.text(list.map((e) => e.raw).join('\n')));
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const share = async () => {
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      const safe = (server?.name ?? 'server').replace(/[^\w.-]+/g, '_').slice(0, 40);
      const file = new File(Paths.cache, `${safe}_system_${stamp}.log`);
      if (file.exists) file.delete();
      file.create();
      const head = [
        `# ${tr('Сервер', 'Server')}: ${server?.name ?? ''}`,
        `# ${tr('Источник', 'Source')}: ${SOURCES.find((s) => s.key === source)?.label}`,
        `# ${tr('Выгружено', 'Exported')}: ${new Date().toISOString()}`,
        '',
      ];
      await file.write(privacy.text([...head, ...shown.map((e) => e.raw)].join('\n') + '\n'));
      await Sharing.shareAsync(file.uri, {
        mimeType: 'text/plain',
        UTI: 'public.plain-text',
        dialogTitle: tr('Логи сервера', 'System logs'),
      });
    } catch (e) {
      Alert.alert(
        tr('Не получилось выгрузить', 'Could not export'),
        e instanceof Error ? e.message : String(e),
      );
    }
  };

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
          headerTransparent: false,
          headerStyle: { backgroundColor: theme.background },
          headerShadowVisible: false,
          headerRight: () => (
            <Pressable
              hitSlop={8}
              accessibilityLabel={tr('Выгрузить логи', 'Export logs')}
              disabled={!shown.length}
              onPress={share}
              style={styles.headerButton}>
              <SymbolView
                name={{ ios: 'square.and.arrow.up', android: 'ios_share', web: 'ios_share' }}
                size={18}
                weight="medium"
                tintColor={shown.length ? theme.text : theme.textSecondary}
              />
            </Pressable>
          ),
        }}
      />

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
          {[
            ...(unit ? [{ key: 'unit' as const, label: unit.replace(/\.service$/, '') }] : []),
            ...SOURCES,
          ].map((s) => (
            <Pill
              key={s.key}
              label={s.label}
              active={source === s.key}
              onPress={() => setSource(s.key)}
            />
          ))}
        </ScrollView>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chips}>
          {RANGES.map((r) => (
            <Pill
              key={r.key}
              small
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

      <KeepingBanner
        serverId={id}
        skip={isWindows(platform) || server?.host === 'demo'}
        onEnabled={q.refresh}
      />
      <ErrorText error={q.error} />
      {!q.data && !q.error ? (
        <View style={styles.skeleton}>
          <ScreenSkeleton sections={[10]} icon={false} />
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={shown}
          onContentSizeChange={() => {
            if (atBottom.current) listRef.current?.scrollToEnd({ animated: false });
          }}
          onScroll={(e) => {
            const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
            const bottom = contentOffset.y + layoutMeasurement.height >= contentSize.height - 40;
            atBottom.current = bottom;
            if (bottom === scrolledUp) setScrolledUp(!bottom);
          }}
          scrollEventThrottle={100}
          keyExtractor={(e) => String(e.id)}
          renderItem={({ item }) => (
            <LogRow
              entry={item}
              source={item.source}
              needle={needle}
              open={expanded.has(item.id)}
              onPress={() => toggle(item.id)}
              onCopy={() => copy([item])}
              mask={privacy.text}
              fontSize={SIZES[size]}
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
                  ? tr(
                      'Ничего не найдено. Измените поиск или фильтр.',
                      'Nothing found. Change the search or filter.',
                    )
                  : range.since
                    ? tr(`За ${range.label} записей нет.`, `No entries in the last ${range.label}.`)
                    : tr('Записей нет.', 'No entries.')}
              </ThemedText>
            </View>
          }
        />
      )}

      {scrolledUp && shown.length > 0 && (
        <Pressable
          onPress={() => {
            atBottom.current = true;
            setScrolledUp(false);
            listRef.current?.scrollToEnd({ animated: true });
          }}
          style={[
            styles.jump,
            { backgroundColor: theme.text, bottom: Math.max(insets.bottom, 12) + 70 },
          ]}>
          <SymbolView
            name={{ ios: 'arrow.down', android: 'arrow_downward', web: 'arrow_downward' }}
            size={13}
            weight="bold"
            tintColor={theme.background}
          />
          <ThemedText style={[styles.jumpText, { color: theme.background }]}>
            {tr('В конец', 'To bottom')}
          </ThemedText>
        </Pressable>
      )}

      {q.data && (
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
            <ThemedText style={[styles.statusText, { color: theme.textSecondary }]}>
              {live
                ? tr(`проверено в ${clock(q.updatedAt)}`, `checked at ${clock(q.updatedAt)}`)
                : tr(`загружено в ${clock(q.updatedAt)}`, `loaded at ${clock(q.updatedAt)}`)}
            </ThemedText>
            <ThemedText style={[styles.statusText, { color: theme.textSecondary }]}>
              {shown.length === entries.length
                ? `${entries.length} ${pl(entries.length, 'запись', 'записи', 'записей', 'entry', 'entries')}`
                : tr(
                    `показано ${shown.length} из ${entries.length}`,
                    `showing ${shown.length} of ${entries.length}`,
                  )}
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

function Pill({
  label,
  active,
  small,
  onPress,
}: {
  label: string;
  active: boolean;
  small?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[
        styles.pill,
        small && styles.pillSmall,
        {
          backgroundColor: active
            ? small
              ? theme.backgroundSelected
              : theme.text
            : theme.backgroundElement,
        },
      ]}>
      <ThemedText
        style={[
          styles.pillText,
          small && styles.pillTextSmall,
          { color: active && !small ? theme.background : theme.text },
          active && small && { color: theme.accent },
        ]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

/**
 * Logs that vanish on reboot (journald in RAM) or aren't written at all (no syslog
 * daemon): say so and offer to turn keeping on.
 */
function KeepingBanner({
  serverId,
  skip,
  onEnabled,
}: {
  serverId: string;
  skip: boolean;
  onEnabled: () => void;
}) {
  const theme = useTheme();
  const st = useShellQuery(
    serverId,
    skip ? null : LOG_STATUS_COMMAND,
    (r) => parseLogStatus(r.stdout),
    { root: true },
  );
  const [busy, setBusy] = useBusyState(false, 'KeepingBanner.busy');
  const k: LogKeeping | null = st.data;
  if (!k || (k.kind !== 'volatile' && k.kind !== 'none')) return null;
  const sinceText =
    k.kind === 'volatile' && k.since
      ? new Date(k.since).toLocaleString(locale, {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '';
  const title =
    k.kind === 'volatile'
      ? tr('Логи стираются при перезагрузке', 'Logs are wiped on reboot')
      : tr('Система не ведёт журнал', 'The system keeps no log');
  const text =
    k.kind === 'volatile'
      ? tr(
          `journald хранит их только в памяти${sinceText ? ` (сейчас есть с ${sinceText})` : ''}. Если сервер упадёт или перезагрузится, причину будет уже не найти.`,
          `journald keeps them in memory only${sinceText ? ` (available since ${sinceText})` : ''}. If the server crashes or reboots, the cause is gone.`,
        )
      : tr(
          'Не запущен ни journald, ни syslog — ошибки сервисов, входы и сообщения ядра никуда не записываются.',
          'Neither journald nor syslog runs — service errors, logins and kernel messages aren’t written anywhere.',
        );
  const action =
    k.kind === 'volatile'
      ? tr(`Сохранять на диске (до ${JOURNAL_MAX}Б)`, `Keep on disk (up to ${JOURNAL_MAX}B)`)
      : tr('Включить журнал', 'Turn the log on');
  const enable = () =>
    Alert.alert(
      action,
      k.kind === 'volatile'
        ? tr(
            `journald начнёт писать логи в /var/log/journal и хранить их между перезагрузками. Размер ограничится ${JOURNAL_MAX}Б — старые записи будут удаляться сами.`,
            `journald will write logs to /var/log/journal and keep them across reboots. Size is capped at ${JOURNAL_MAX}B — old entries are removed on their own.`,
          )
        : tr(
            'Запустится системный syslog (на Alpine — встроенный BusyBox syslogd, иначе rsyslog) и будет включён при загрузке. Логи появятся в /var/log/messages.',
            'The system syslog starts (BusyBox syslogd on Alpine, rsyslog elsewhere) and is enabled at boot. Logs will appear in /var/log/messages.',
          ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Включить', 'Turn on'),
          onPress: async () => {
            const s = getServer(serverId);
            const cmd = enableLogsCommand(k);
            if (!s || !cmd) return;
            setBusy(true);
            try {
              await logged(s, action, async () => {
                const r = await runShell(s, cmd, { root: true });
                if (!r.stdout.includes('__OK__'))
                  throw new Error(
                    (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n') ||
                      tr('Не получилось включить', 'Couldn’t turn it on'),
                  );
              });
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
              st.refresh();
              onEnabled();
            } catch (e) {
              Alert.alert(
                tr('Не получилось', 'That didn’t work'),
                e instanceof Error ? e.message : String(e),
              );
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  return (
    <View style={[styles.banner, { backgroundColor: theme.backgroundElement }]}>
      <SymbolView
        name={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
        size={20}
        tintColor={theme.warning}
      />
      <View style={styles.bannerBody}>
        <ThemedText style={styles.bannerTitle}>{title}</ThemedText>
        <ThemedText style={[styles.bannerText, { color: theme.textSecondary }]}>{text}</ThemedText>
        <Pressable onPress={busy ? undefined : enable} hitSlop={6}>
          {busy ? (
            <ActivityIndicator style={styles.bannerBusy} />
          ) : (
            <ThemedText style={[styles.bannerAction, { color: theme.accent }]}>{action}</ThemedText>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    gap: 10,
    marginHorizontal: 12,
    marginBottom: 8,
    padding: 12,
    borderRadius: 12,
  },
  bannerBody: { flex: 1, gap: 4 },
  bannerTitle: { fontSize: 15, fontWeight: '600' },
  bannerText: { fontSize: 13, lineHeight: 18 },
  bannerAction: { fontSize: 15, fontWeight: '600', marginTop: 4 },
  bannerBusy: { alignSelf: 'flex-start', marginTop: 4 },
  screen: { flex: 1 },
  flex: { flex: 1 },
  headerButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  toolbar: { paddingTop: 8, gap: 8 },
  searchRow: { flexDirection: 'row', gap: 8, marginHorizontal: 16 },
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
  sizeBtn: {
    width: 44,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sizeA: { fontWeight: '600' },
  chips: { paddingHorizontal: 16, gap: 6, alignItems: 'center' },
  pill: { height: 30, paddingHorizontal: 12, borderRadius: 15, justifyContent: 'center' },
  pillSmall: { height: 26, paddingHorizontal: 10, borderRadius: 13 },
  pillText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  pillTextSmall: { fontSize: 12, lineHeight: 16 },
  levels: { marginHorizontal: 16 },
  loader: { marginTop: 32 },
  skeleton: { padding: 16 },
  list: { paddingVertical: 8 },
  empty: { padding: 32 },
  emptyText: { textAlign: 'center', fontSize: 14, lineHeight: 20 },
  jump: {
    position: 'absolute',
    alignSelf: 'center',
    bottom: 96,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    height: 34,
    borderRadius: 17,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  jumpText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  status: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 30,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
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
  statusText: { fontSize: 12, lineHeight: 16 },
});
