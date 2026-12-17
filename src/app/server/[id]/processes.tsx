import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { formatBytes } from '@/lib/metrics';
import {
  PROC_COMMAND,
  ageText,
  endProcess,
  parseProcs,
  protectedReason,
  restartUnit,
  riskyReason,
  type Proc,
} from '@/lib/processes';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseProcs(r.stdout);
const SHOWN = 60;

type Sort = 'cpu' | 'mem';

export default function ProcessesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const [live, setLive] = useState(true);
  const q = useShellQuery(id, PROC_COMMAND, parse, { root: true, pollMs: live ? 4000 : 0 });
  const [sort, setSort] = useState<Sort>('cpu');
  const [query, setQuery] = useState('');
  const [showKernel, setShowKernel] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);

  const d = q.data;
  const needle = query.trim().toLowerCase();
  const list = (d?.procs ?? [])
    .filter((p) => showKernel || !p.kernel || p.cpu >= 1)
    .filter(
      (p) =>
        !needle ||
        p.name.toLowerCase().includes(needle) ||
        p.args.toLowerCase().includes(needle) ||
        p.user.toLowerCase().includes(needle) ||
        String(p.pid) === needle ||
        (p.unit ?? '').toLowerCase().includes(needle) ||
        (p.container ?? '').toLowerCase().includes(needle),
    )
    .sort((a, b) => (sort === 'cpu' ? b.cpu - a.cpu || b.rss - a.rss : b.rss - a.rss));
  const shown = list.slice(0, SHOWN);
  const memUsed = d ? d.procs.reduce((s, p) => s + p.rss, 0) : 0;

  const ok = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const kill = (p: Proc, force: boolean) => {
    const s = getServer(id);
    if (!s) return;
    const risky = riskyReason(p);
    Alert.alert(
      force ? `Убить «${p.name}» принудительно?` : `Завершить «${p.name}»?`,
      [
        force
          ? 'Процесс будет остановлен сразу (KILL), без возможности сохранить данные.'
          : 'Процессу отправится просьба завершиться (TERM) — обычно он успевает сохранить данные. Если через 5 секунд он ещё работает, можно будет убить принудительно.',
        p.unit
          ? `Он принадлежит сервису ${p.unit} — systemd может сразу запустить его заново. Чтобы остановить насовсем, используйте экран «Сервисы».`
          : '',
        p.container
          ? `Это процесс контейнера «${p.container}» — контейнер может остановиться.`
          : '',
        risky ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: force ? 'Убить' : 'Завершить',
          style: 'destructive',
          onPress: async () => {
            setBusy(p.pid);
            try {
              const res = await endProcess(s, p.pid, force);
              if (res === 'gone') ok();
              else if (!force)
                Alert.alert(
                  'Процесс ещё работает',
                  `«${p.name}» не завершился за 5 секунд. Убить принудительно?`,
                  [
                    { text: 'Не надо', style: 'cancel' },
                    { text: 'Убить', style: 'destructive', onPress: () => kill(p, true) },
                  ],
                );
              else
                Alert.alert(
                  'Не получилось',
                  'Процесс не завершается — возможно, он завис в ядре (состояние D).',
                );
            } catch (e) {
              Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
            } finally {
              setBusy(null);
              q.refresh();
            }
          },
        },
      ],
    );
  };

  const restart = (p: Proc) => {
    const s = getServer(id);
    if (!s || !p.unit) return;
    const unit = p.unit;
    Alert.alert(`Перезапустить ${unit}?`, 'Сервис остановится и запустится снова.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Перезапустить',
        onPress: async () => {
          setBusy(p.pid);
          try {
            await restartUnit(s, unit);
            ok();
          } catch (e) {
            Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(null);
            q.refresh();
          }
        },
      },
    ]);
  };

  const actions = (p: Proc) => {
    const items: { label: string; run: () => void; destructive?: boolean }[] = [];
    const blocked = protectedReason(p);
    if (p.unit) items.push({ label: `Перезапустить ${p.unit}`, run: () => restart(p) });
    if (p.container)
      items.push({ label: 'Открыть Docker', run: () => router.push(`/server/${id}/docker`) });
    if (!blocked) {
      items.push({ label: 'Завершить (TERM)', run: () => kill(p, false), destructive: true });
      items.push({
        label: 'Убить принудительно (KILL)',
        run: () => kill(p, true),
        destructive: true,
      });
    }
    items.push({
      label: 'Скопировать команду',
      run: () => {
        Clipboard.setStringAsync(p.args).then(ok);
      },
    });
    const message = [
      `PID ${p.pid} · родитель ${p.ppid} · ${p.user}`,
      `CPU ${p.cpu.toFixed(1)}% · память ${formatBytes(p.rss)} · работает ${ageText(p.age)}`,
      p.unit ? `Сервис: ${p.unit}` : p.container ? `Контейнер: ${p.container}` : '',
      p.args.length > 200 ? `${p.args.slice(0, 200)}…` : p.args,
      blocked ?? '',
    ]
      .filter(Boolean)
      .join('\n');
    if (Platform.OS === 'ios') {
      const destructive = items.findIndex((x) => x.destructive);
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: p.name,
          message,
          options: [...items.map((x) => x.label), 'Отмена'],
          cancelButtonIndex: items.length,
          destructiveButtonIndex: destructive >= 0 ? destructive : undefined,
        },
        (i) => items[i]?.run(),
      );
    } else {
      Alert.alert(p.name, message, [
        ...items.map((x) => ({ text: x.label, onPress: x.run })),
        { text: 'Отмена', style: 'cancel' as const },
      ]);
    }
  };

  const cpuColor = (v: number) =>
    v >= 80 ? theme.danger : v >= 30 ? theme.warning : theme.textSecondary;

  return (
    <Screen refreshing={false} onRefresh={q.refresh}>
      {/* Summary */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.stats}>
          <Stat label="CPU всего" value={d ? `${Math.round(d.cpuTotal)}%` : '—'} />
          <Stat
            label="память процессов"
            value={d ? formatBytes(memUsed) : '—'}
            sub={d?.memTotal ? `из ${formatBytes(d.memTotal)}` : undefined}
          />
          <Stat
            label="процессов"
            value={d ? String(d.procs.filter((p) => !p.kernel).length) : '—'}
          />
        </View>
        <View style={[styles.liveRow, { borderTopColor: theme.border }]}>
          {live && q.loading ? (
            <ActivityIndicator size="small" />
          ) : (
            <View
              style={[styles.dot, { backgroundColor: live ? theme.success : theme.textSecondary }]}
            />
          )}
          <ThemedText style={[styles.small, styles.flex, { color: theme.textSecondary }]}>
            {live ? 'Обновляется каждые 4 секунды' : 'Обновление на паузе — потяните вниз'}
          </ThemedText>
          <Switch value={live} onValueChange={setLive} />
        </View>
      </View>

      <View style={[styles.search, { backgroundColor: theme.backgroundElement }]}>
        <SymbolView
          name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
          size={15}
          tintColor={theme.textSecondary}
        />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Имя, команда, пользователь, PID"
          placeholderTextColor={theme.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          style={[styles.searchInput, { color: theme.text }]}
        />
      </View>
      <SegmentedControl<Sort>
        value={sort}
        options={[
          { value: 'cpu', label: 'По CPU' },
          { value: 'mem', label: 'По памяти' },
        ]}
        onChange={setSort}
      />

      {!d && q.loading && <ActivityIndicator style={styles.loader} />}
      <ErrorText error={q.error} />

      {d && (
        <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
          {shown.length === 0 ? (
            <ThemedText style={[styles.small, styles.empty, { color: theme.textSecondary }]}>
              Ничего не найдено
            </ThemedText>
          ) : (
            shown.map((p, n) => (
              <Pressable
                key={p.pid}
                onPress={() => actions(p)}
                disabled={busy === p.pid}
                style={({ pressed }) => [
                  styles.row,
                  n > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.border,
                  },
                  pressed && { backgroundColor: theme.backgroundSelected },
                ]}>
                <View style={styles.flex}>
                  <View style={styles.nameRow}>
                    <ThemedText style={styles.name} numberOfLines={1}>
                      {p.name}
                    </ThemedText>
                    {(p.unit || p.container) && (
                      <View style={[styles.badge, { backgroundColor: theme.backgroundSelected }]}>
                        <ThemedText
                          style={[styles.badgeText, { color: theme.textSecondary }]}
                          numberOfLines={1}>
                          {p.container ? `🐳 ${p.container}` : p.unit!.replace(/\.service$/, '')}
                        </ThemedText>
                      </View>
                    )}
                  </View>
                  <ThemedText
                    style={[styles.small, { color: theme.textSecondary }]}
                    numberOfLines={1}>
                    {`${p.user} · ${p.pid} · ${p.args}`}
                  </ThemedText>
                </View>
                {busy === p.pid ? (
                  <ActivityIndicator />
                ) : (
                  <View style={styles.nums}>
                    <ThemedText
                      style={[
                        styles.num,
                        { color: sort === 'cpu' ? cpuColor(p.cpu) : theme.textSecondary },
                        sort === 'cpu' && styles.numMain,
                      ]}>
                      {`${p.cpu < 10 ? p.cpu.toFixed(1) : Math.round(p.cpu)}%`}
                    </ThemedText>
                    <ThemedText
                      style={[
                        styles.num,
                        { color: sort === 'mem' ? theme.text : theme.textSecondary },
                        sort === 'mem' && styles.numMain,
                      ]}>
                      {formatBytes(p.rss)}
                    </ThemedText>
                  </View>
                )}
              </Pressable>
            ))
          )}
        </View>
      )}

      {d && (
        <View style={styles.footerRow}>
          <ThemedText style={[styles.small, styles.flex, { color: theme.textSecondary }]}>
            {list.length > SHOWN
              ? `Показаны ${SHOWN} из ${list.length}. CPU — % одного ядра за последнюю секунду, как в top.`
              : 'CPU — % одного ядра за последнюю секунду, как в top.'}
          </ThemedText>
        </View>
      )}
      {d && (
        <Pressable onPress={() => setShowKernel((v) => !v)} hitSlop={8}>
          <ThemedText style={[styles.link, { color: theme.accent }]}>
            {showKernel ? 'Скрыть потоки ядра' : 'Показать потоки ядра'}
          </ThemedText>
        </Pressable>
      )}
    </Screen>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  const theme = useTheme();
  return (
    <View style={styles.stat}>
      <ThemedText style={styles.statValue} numberOfLines={1}>
        {value}
      </ThemedText>
      <ThemedText style={[styles.statLabel, { color: theme.textSecondary }]}>
        {sub ? `${label}\n${sub}` : label}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  stats: { flexDirection: 'row', gap: 8 },
  stat: { flex: 1, alignItems: 'center', gap: 2 },
  statValue: { fontSize: 22, lineHeight: 28, fontWeight: '700', fontVariant: ['tabular-nums'] },
  statLabel: { fontSize: 12, lineHeight: 15, textAlign: 'center' },
  liveRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  small: { fontSize: 13, lineHeight: 18 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 40,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  list: { borderRadius: 16, overflow: 'hidden' },
  empty: { padding: 16 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 9,
    minHeight: 54,
  },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  name: { fontSize: 16, lineHeight: 21, fontWeight: '500', flexShrink: 1 },
  badge: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1, maxWidth: 140 },
  badgeText: { fontSize: 11, lineHeight: 15 },
  nums: { alignItems: 'flex-end', minWidth: 64 },
  num: { fontSize: 13, lineHeight: 17, fontVariant: ['tabular-nums'] },
  numMain: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  footerRow: { flexDirection: 'row', paddingHorizontal: 16 },
  link: { fontSize: 15, lineHeight: 20, textAlign: 'center', fontWeight: '600' },
});
