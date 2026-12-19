import * as Clipboard from 'expo-clipboard';
import { File, Paths } from 'expo-file-system';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { SymbolView } from 'expo-symbols';
import { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import Animated, { ZoomIn } from 'react-native-reanimated';

import { LogList } from '@/components/log-list';
import { SegmentedControl } from '@/components/segmented-control';
import { HeaderActions } from '@/components/header-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useJournal } from '@/hooks/use-journal';
import { useTheme } from '@/hooks/use-theme';
import { locale, tr } from '@/lib/i18n';
import { logged } from '@/lib/action-log';
import type { LogEntry } from '@/lib/log-parse';
import { runShell } from '@/lib/agent';
import {
  SOURCES,
  JOURNAL_MAX,
  LOG_STATUS_COMMAND,
  enableLogsCommand,
  parseLogStatus,
  type JournalSource,
  type LogKeeping,
} from '@/lib/journal';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { maskText, usePrivacy } from '@/lib/privacy';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const RANGES: { key: string; label: string; since?: string; previousBoot?: boolean }[] = [
  { key: 'last', label: tr('Последние', 'Latest') },
  { key: '15m', label: tr('15 мин', '15 min'), since: '-15min' },
  { key: '1h', label: tr('1 час', '1 hour'), since: '-1h' },
  { key: '24h', label: tr('24 часа', '24 hours'), since: '-24h' },
  { key: 'boot', label: tr('До перезагрузки', 'Before the reboot'), previousBoot: true },
];
const SIZES = [11, 12.5, 14.5];

type LevelFilter = 'all' | 'error' | 'warn';

export default function SystemLogsScreen() {
  const { id, unit } = useLocalSearchParams<{ id: string; unit?: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const privacy = usePrivacy();

  // Opened for one unit (a timer's service, a cron run): that unit only.
  const [source, setSource] = useState<JournalSource>(unit ? 'unit' : 'all');
  const [rangeKey, setRangeKey] = useState('last');
  const [live, setLive] = useState(false);
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [size, setSize] = useState(1);
  /** Text looked for in the whole journal, not only in what is loaded. */
  const [deep, setDeep] = useState('');

  const platform = useServerPlatform(id);
  const win = isWindows(platform);
  // Files without systemd have no boots and no levels to ask for.
  const journald = !win && (!platform || platform.init === 'systemd');
  const ranges = journald ? RANGES : RANGES.filter((r) => !r.previousBoot && (win || !r.since));
  const range = ranges.find((r) => r.key === rangeKey) ?? ranges[0];
  const needle = query.trim().toLowerCase();
  const found = journald && deep === needle ? deep : '';
  const previousBoot = !!range.previousBoot;
  const q = useJournal(
    id,
    platform,
    {
      source,
      unit,
      since: range.since,
      previousBoot,
      level: journald && level !== 'all' ? level : undefined,
      search: found || undefined,
    },
    live && !previousBoot,
  );
  const entries = q.entries;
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
  const clock = (t: number | null) =>
    t ? new Date(t).toLocaleTimeString(locale, { hour12: false }) : '';

  // Steady functions: rows are redrawn only when their line changes.
  const hidden = privacy.hidden;
  const mask = useCallback((s: string) => (hidden ? maskText(s) : s), [hidden]);
  const copyOne = useCallback(
    (e: LogEntry) => {
      void Clipboard.setStringAsync(mask(e.raw));
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    },
    [mask],
  );

  const share = async () => {
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      const safe = (server?.name ?? 'server').replace(/[^\w.-]+/g, '_').slice(0, 40);
      const file = new File(Paths.cache, `${safe}_system_${stamp}.log`);
      if (file.exists) file.delete();
      file.create();
      const head = [
        `# ${tr('Сервер', 'Server')}: ${server?.name ?? ''}`,
        `# ${tr('Источник', 'Source')}: ${source === 'unit' ? unit : SOURCES.find((s) => s.key === source)?.label}`,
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
        }}
      />
      <HeaderActions
        actions={[
          {
            icon: { ios: 'square.and.arrow.up', android: 'ios_share' },
            label: tr('Выгрузить логи', 'Export logs'),
            disabled: !shown.length,
            onPress: share,
          },
        ]}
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
              returnKeyType="search"
              onSubmitEditing={() => setDeep(needle)}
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
          {ranges.map((r) => (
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
              { value: 'all', label: tr('Все', 'All') },
              { value: 'error', label: tr('Ошибки', 'Errors') },
              { value: 'warn', label: tr('Предупр.', 'Warnings') },
            ]}
          />
        </View>
      </View>

      <KeepingBanner
        serverId={id}
        // After the log itself: it must not slow it down.
        skip={!q.ready || win || server?.host === 'demo'}
        onEnabled={q.refresh}
      />
      <ErrorText error={q.error} />
      {!q.ready ? (
        !q.error && (
          <View style={styles.skeleton}>
            {!!found && (
              <ThemedText style={[styles.searching, { color: theme.textSecondary }]}>
                {tr(
                  'Ищу во всём журнале, это может занять до полуминуты…',
                  'Searching the whole journal, this can take up to half a minute…',
                )}
              </ThemedText>
            )}
            <ScreenSkeleton sections={[10]} icon={false} />
          </View>
        )
      ) : (
        <LogList
          // Another choice starts again at the newest line.
          key={`${source}|${range.key}|${level}|${needle}`}
          entries={shown}
          needle={needle}
          fontSize={SIZES[size]}
          mask={mask}
          onCopy={copyOne}
          // With a search the matches on the screen run out at once: it must not page on and on.
          onOlder={needle && !found ? undefined : q.loadOlder}
          loadingOlder={q.loadingOlder}
          top={
            needle && !found && journald ? (
              <Pressable
                onPress={() => setDeep(needle)}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.deep,
                  { backgroundColor: theme.backgroundElement, opacity: pressed ? 0.6 : 1 },
                ]}>
                <SymbolView
                  name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
                  size={14}
                  tintColor={theme.accent}
                />
                <ThemedText style={[styles.deepText, { color: theme.accent }]}>
                  {tr('Искать во всём журнале', 'Search the whole journal')}
                </ThemedText>
              </Pressable>
            ) : !journald && !q.end && shown.length < entries.length ? (
              <Pressable
                onPress={q.loadingOlder ? undefined : q.loadOlder}
                accessibilityRole="button"
                style={[styles.deep, { backgroundColor: theme.backgroundElement }]}>
                <ThemedText style={[styles.deepText, { color: theme.accent }]}>
                  {tr('Загрузить более старые', 'Load older entries')}
                </ThemedText>
              </Pressable>
            ) : q.end && shown.length > 0 ? (
              <ThemedText style={[styles.start, { color: theme.textSecondary }]}>
                {q.cut
                  ? tr(
                      'Журнал большой: более старую часть просмотреть не успел.',
                      'The journal is big: there was no time to look through the older part.',
                    )
                  : tr('Более старых записей нет', 'No older entries')}
              </ThemedText>
            ) : null
          }
          empty={
            needle
              ? found
                ? q.cut
                  ? tr(
                      'В свежей части журнала такого нет. Весь просмотреть не успел: он большой.',
                      'Nothing like that in the recent part. The journal is too big to look through all of it.',
                    )
                  : tr('Во всём журнале такого нет.', 'Nothing like that in the whole journal.')
                : tr(
                    'Среди загруженных записей такого нет.',
                    'Nothing like that in the loaded entries.',
                  )
              : previousBoot
                ? tr(
                    'Журнала прошлого запуска нет: он не сохранился или сервер ещё не перезагружался.',
                    'There is no log of the previous run: it wasn’t kept, or the server hasn’t been rebooted.',
                  )
                : level === 'error'
                  ? journald
                    ? tr('Ошибок нет.', 'No errors.')
                    : tr(
                        'Среди загруженных записей ошибок нет.',
                        'No errors in the loaded entries.',
                      )
                  : level === 'warn'
                    ? journald
                      ? tr('Предупреждений нет.', 'No warnings.')
                      : tr(
                          'Среди загруженных записей предупреждений нет.',
                          'No warnings in the loaded entries.',
                        )
                    : range.since
                      ? tr(
                          `За ${range.label} записей нет.`,
                          `No entries in the last ${range.label}.`,
                        )
                      : tr('Записей нет.', 'No entries.')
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
            disabled={previousBoot}
            style={({ pressed }) => [
              styles.liveBtn,
              {
                backgroundColor: live ? `${theme.success}22` : theme.backgroundSelected,
                opacity: previousBoot ? 0.4 : pressed ? 0.7 : 1,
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
              {tr('загружено', 'loaded')}: {entries.length}
              {shown.length !== entries.length
                ? ` · ${tr('подходит', 'matching')}: ${shown.length}`
                : ''}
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
  searching: { fontSize: 13, lineHeight: 18, marginBottom: 12 },
  deep: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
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
