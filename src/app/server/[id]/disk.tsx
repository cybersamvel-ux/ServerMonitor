import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import {
  CLEANUP_SCAN,
  FS_COMMAND,
  parseCleanup,
  parseFilesystems,
  runCleanup,
  type CleanupItem,
} from '@/lib/disk';
import { forecast, useDiskHistory, type DiskSample } from '@/lib/disk-history';
import { useAgentQuery } from '@/lib/agent';
import { plural } from '@/lib/format';
import { formatBytes } from '@/lib/metrics';
import { refreshServer } from '@/lib/monitor';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parseFs = (r: { stdout: string }) => parseFilesystems(r.stdout);
const parseClean = (r: { stdout: string }) => parseCleanup(r.stdout);

/** Below this an item isn't worth a checkbox. */
const MIN_SIZE = 1024 * 1024;

function daysWord(d: number) {
  const n = Math.round(d);
  return `${n} ${plural(n, 'день', 'дня', 'дней')}`;
}

export default function DiskScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const fs = useShellQuery(id, FS_COMMAND, parseFs);
  const clean = useShellQuery(id, CLEANUP_SCAN, parseClean, { root: true });
  const phoneHistory = useDiskHistory(id);
  // The agent (0.2.9+) records the disk every hour even with the app closed: use it when there.
  const agentHist = useAgentQuery<{ points: { ts: number; used: number; total: number }[] }>(id, [
    'disk',
    'history',
  ]);
  const agentPoints: DiskSample[] | null =
    agentHist.data?.points && agentHist.data.points.length > 1
      ? agentHist.data.points.map((p) => [p.ts * 1000, p.used, p.total] as DiskSample)
      : null;
  const history = agentPoints ?? phoneHistory;
  const fromAgent = !!agentPoints;
  // Unticked by the user (default: everything safe is ticked)…
  const [off, setOff] = useState<Set<string>>(new Set());
  // …and risky items the user ticked.
  const [on, setOn] = useState<Set<string>>(new Set());
  const [cleaning, setCleaning] = useState(false);

  const now = fs.updatedAt ?? 0;
  const root = fs.data?.find((f) => f.mount === '/') ?? fs.data?.[0];
  const fc = history && now ? forecast(history, now) : null;
  const items = (clean.data?.items ?? []).filter((i) => i.size >= MIN_SIZE);
  const picked = (i: CleanupItem) => (i.risky ? on.has(i.id) : !off.has(i.id));
  const chosen = items.filter(picked);
  const total = chosen.reduce((s, i) => s + i.size, 0);

  const pctColor = (p: number) => (p >= 90 ? theme.danger : p >= 80 ? theme.warning : theme.accent);

  const toggle = (i: CleanupItem) => {
    if (i.risky) {
      if (on.has(i.id)) return setOn((s) => new Set([...s].filter((x) => x !== i.id)));
      Alert.alert(
        'Удалить тома Docker?',
        `Тома не подключены ни к одному контейнеру, но в них могут лежать данные — например, база от удалённого контейнера. Восстановить их будет нельзя.\n\n${(i.names ?? []).slice(0, 15).join('\n')}${(i.names?.length ?? 0) > 15 ? `\nи ещё ${(i.names?.length ?? 0) - 15}` : ''}`,
        [
          { text: 'Отмена', style: 'cancel' },
          {
            text: 'Отметить',
            style: 'destructive',
            onPress: () => setOn((s) => new Set([...s, i.id])),
          },
        ],
      );
      return;
    }
    setOff((s) => {
      const n = new Set(s);
      if (n.has(i.id)) n.delete(i.id);
      else n.add(i.id);
      return n;
    });
  };

  const showPackages = (i: CleanupItem) =>
    Alert.alert(i.title, (i.names ?? []).join('\n') || 'Список пуст');

  const doClean = () => {
    const s = getServer(id);
    if (!s || !chosen.length || !clean.data) return;
    Alert.alert(
      'Очистить?',
      `${chosen.map((i) => `• ${i.title} — ${formatBytes(i.size)}`).join('\n')}\n\nОсвободится примерно ${formatBytes(total)}.`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Очистить',
          style: chosen.some((i) => i.risky) ? 'destructive' : 'default',
          onPress: async () => {
            setCleaning(true);
            try {
              const r = await runCleanup(s, chosen, clean.data!.pm);
              if (Platform.OS !== 'web')
                Haptics.notificationAsync(
                  r.failed.length
                    ? Haptics.NotificationFeedbackType.Warning
                    : Haptics.NotificationFeedbackType.Success,
                ).catch(() => {});
              Alert.alert(
                r.failed.length ? 'Очищено не всё' : 'Готово',
                [
                  `Освобождено ${formatBytes(r.freed)}.`,
                  ...r.failed.map((f) => `\n${f.title}: ${f.error}`),
                ].join('\n'),
              );
            } catch (e) {
              Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
            } finally {
              setCleaning(false);
              setOff(new Set());
              setOn(new Set());
              fs.refresh();
              clean.refresh();
              refreshServer(id);
            }
          },
        },
      ],
    );
  };

  const explore = (path: string) =>
    router.push({ pathname: '/server/[id]/disk-usage', params: { id, path } });

  const rootPct = root ? (root.used / root.total) * 100 : 0;

  return (
    <Screen
      refreshing={(fs.loading && !!fs.data) || (clean.loading && !!clean.data)}
      onRefresh={() => {
        fs.refresh();
        clean.refresh();
      }}>
      {/* Root disk */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        {root ? (
          <>
            <View style={styles.between}>
              <ThemedText style={styles.big}>{`Свободно ${formatBytes(root.avail)}`}</ThemedText>
              <ThemedText style={[styles.pct, { color: pctColor(rootPct) }]}>
                {`${Math.round(rootPct)}%`}
              </ThemedText>
            </View>
            <Bar pct={rootPct} color={pctColor(rootPct)} track={theme.backgroundSelected} />
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {`занято ${formatBytes(root.used)} из ${formatBytes(root.total)} · ${root.mount}`}
            </ThemedText>
            {fc && (
              <View style={[styles.subRow, { borderTopColor: theme.border }]}>
                <SymbolView
                  name={{
                    ios: 'chart.line.uptrend.xyaxis',
                    android: 'trending_up',
                    web: 'trending_up',
                  }}
                  size={18}
                  tintColor={
                    fc.kind === 'filling' && fc.days < 14
                      ? theme.danger
                      : fc.kind === 'filling' && fc.days < 60
                        ? theme.warning
                        : theme.textSecondary
                  }
                />
                <ThemedText style={[styles.flex, styles.small]}>
                  {fc.kind === 'collecting'
                    ? fromAgent
                      ? 'Прогноз появится, когда агент понаблюдает за диском хотя бы сутки'
                      : 'Прогноз появится, когда приложение понаблюдает за диском хотя бы сутки'
                    : fc.kind === 'stable'
                      ? 'Место почти не убывает — заполнение не грозит'
                      : `Закончится примерно через ${daysWord(fc.days)} · +${formatBytes(fc.perDay)} в день`}
                </ThemedText>
              </View>
            )}
          </>
        ) : fs.loading ? (
          <ActivityIndicator />
        ) : null}
      </View>
      <ErrorText error={fs.error} />

      <Pressable
        onPress={() => explore(root?.mount ?? '/')}
        style={({ pressed }) => [
          styles.card,
          styles.row,
          { backgroundColor: pressed ? theme.backgroundSelected : theme.backgroundElement },
        ]}>
        <View style={[styles.icon, { backgroundColor: '#FF9500' }]}>
          <SymbolView
            name={{ ios: 'folder.fill', android: 'folder', web: 'folder' }}
            size={17}
            tintColor="#fff"
          />
        </View>
        <View style={styles.flex}>
          <ThemedText style={styles.rowTitle}>Что занимает место</ThemedText>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            Самые большие папки и файлы с переходом внутрь
          </ThemedText>
        </View>
        <SymbolView
          name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
          size={14}
          tintColor={theme.textSecondary}
        />
      </Pressable>

      {(
        [
          {
            route: 'disk-health',
            color: '#34C759',
            icon: { ios: 'internaldrive', android: 'storage', web: 'storage' },
            title: 'Состояние дисков',
            sub: 'SMART, RAID и ZFS: износ, сбойные сектора, выпавшие диски',
          },
          {
            route: 'backups',
            color: '#5856D6',
            icon: { ios: 'externaldrive.badge.timemachine', android: 'backup', web: 'backup' },
            title: 'Бэкапы',
            sub: 'Когда был последний и уведомление, если давно не было',
          },
        ] as const
      ).map((n) => (
        <Pressable
          key={n.route}
          onPress={() => router.push(`/server/${id}/${n.route}`)}
          style={({ pressed }) => [
            styles.card,
            styles.row,
            { backgroundColor: pressed ? theme.backgroundSelected : theme.backgroundElement },
          ]}>
          <View style={[styles.icon, { backgroundColor: n.color }]}>
            <SymbolView name={n.icon} size={17} tintColor="#fff" />
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.rowTitle}>{n.title}</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{n.sub}</ThemedText>
          </View>
          <SymbolView
            name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
            size={14}
            tintColor={theme.textSecondary}
          />
        </Pressable>
      ))}

      {/* Cleanup */}
      <ThemedText style={[styles.header, { color: theme.textSecondary }]}>ОЧИСТКА</ThemedText>
      <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
        {!clean.data && clean.loading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator />
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              Считаю, что можно удалить…
            </ThemedText>
          </View>
        ) : items.length === 0 ? (
          <View style={styles.loadingRow}>
            <SymbolView
              name={{ ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }}
              size={20}
              tintColor={theme.success}
            />
            <ThemedText style={styles.small}>
              {clean.data ? 'Чистить нечего — мусора меньше мегабайта' : ' '}
            </ThemedText>
          </View>
        ) : (
          items.map((i, n) => {
            const sel = picked(i);
            return (
              <Pressable
                key={i.id}
                disabled={cleaning}
                onPress={() => toggle(i)}
                style={({ pressed }) => [
                  styles.row,
                  styles.itemRow,
                  n > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.border,
                  },
                  pressed && { backgroundColor: theme.backgroundSelected },
                ]}>
                <SymbolView
                  name={{
                    ios: sel ? 'checkmark.circle.fill' : 'circle',
                    android: sel ? 'check_circle' : 'radio_button_unchecked',
                    web: sel ? 'check_circle' : 'radio_button_unchecked',
                  }}
                  size={22}
                  tintColor={sel ? (i.risky ? theme.danger : theme.accent) : theme.textSecondary}
                />
                <View style={styles.flex}>
                  <ThemedText style={styles.rowTitle}>{i.title}</ThemedText>
                  <ThemedText
                    style={[
                      styles.small,
                      { color: i.risky ? theme.warning : theme.textSecondary },
                    ]}>
                    {i.hint}
                  </ThemedText>
                  {!!i.names?.length && i.id === 'autoremove' && (
                    <Pressable onPress={() => showPackages(i)} hitSlop={6}>
                      <ThemedText style={[styles.small, { color: theme.accent }]}>
                        {`${i.names.length} ${plural(i.names.length, 'пакет', 'пакета', 'пакетов')} — показать`}
                      </ThemedText>
                    </Pressable>
                  )}
                </View>
                <ThemedText style={[styles.size, { color: theme.textSecondary }]}>
                  {formatBytes(i.size)}
                </ThemedText>
              </Pressable>
            );
          })
        )}
      </View>
      <ErrorText error={clean.error} />

      {items.length > 0 && (
        <Pressable
          disabled={cleaning || !chosen.length}
          onPress={doClean}
          style={({ pressed }) => [
            styles.button,
            {
              backgroundColor: theme.accent,
              opacity: cleaning || !chosen.length ? 0.4 : pressed ? 0.8 : 1,
            },
          ]}>
          {cleaning ? (
            <View style={styles.row}>
              <ActivityIndicator color="#fff" />
              <ThemedText style={styles.buttonText}>Чищу…</ThemedText>
            </View>
          ) : (
            <ThemedText style={styles.buttonText}>
              {chosen.length ? `Освободить ≈ ${formatBytes(total)}` : 'Ничего не выбрано'}
            </ThemedText>
          )}
        </Pressable>
      )}

      {/* Filesystems */}
      {(fs.data?.length ?? 0) > 1 && (
        <>
          <ThemedText style={[styles.header, { color: theme.textSecondary }]}>РАЗДЕЛЫ</ThemedText>
          <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
            {fs.data!.map((f, n) => {
              const p = (f.used / f.total) * 100;
              return (
                <Pressable
                  key={f.mount}
                  onPress={() => explore(f.mount)}
                  style={({ pressed }) => [
                    styles.fsRow,
                    n > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: theme.border,
                    },
                    pressed && { backgroundColor: theme.backgroundSelected },
                  ]}>
                  <View style={styles.between}>
                    <ThemedText style={styles.rowTitle} numberOfLines={1}>
                      {f.mount}
                    </ThemedText>
                    <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                      {`${formatBytes(f.used)} / ${formatBytes(f.total)}`}
                    </ThemedText>
                  </View>
                  <Bar pct={p} color={pctColor(p)} track={theme.backgroundSelected} />
                  <ThemedText
                    style={[styles.small, { color: theme.textSecondary }]}
                    numberOfLines={1}>
                    {`${f.device} · ${f.type}`}
                  </ThemedText>
                  {f.inodesPct != null && f.inodesPct >= 80 && (
                    <ThemedText style={[styles.small, { color: theme.danger }]}>
                      {`Заканчиваются inode: ${f.inodesPct}% — слишком много мелких файлов, новые не создать даже при свободном месте`}
                    </ThemedText>
                  )}
                </Pressable>
              );
            })}
          </View>
        </>
      )}
      {fs.data?.length === 1 && root?.inodesPct != null && root.inodesPct >= 80 && (
        <ThemedText style={[styles.small, styles.note, { color: theme.danger }]}>
          {`Заканчиваются inode: ${root.inodesPct}% — слишком много мелких файлов, новые не создать даже при свободном месте.`}
        </ThemedText>
      )}
    </Screen>
  );
}

function Bar({ pct, color, track }: { pct: number; color: string; track: string }) {
  return (
    <View style={[styles.bar, { backgroundColor: track }]}>
      <View
        style={[
          styles.barFill,
          { backgroundColor: color, width: `${Math.min(100, Math.max(1, pct))}%` },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  between: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  big: { fontSize: 22, lineHeight: 28, fontWeight: '700' },
  pct: { fontSize: 17, lineHeight: 22, fontWeight: '700', fontVariant: ['tabular-nums'] },
  small: { fontSize: 13, lineHeight: 18 },
  bar: { height: 8, borderRadius: 4, overflow: 'hidden' },
  barFill: { height: 8, borderRadius: 4 },
  subRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 30, height: 30, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  header: { fontSize: 13, lineHeight: 18, paddingHorizontal: 16, marginBottom: -6 },
  list: { borderRadius: 16, overflow: 'hidden' },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 16 },
  itemRow: { paddingHorizontal: 16, paddingVertical: 11, alignItems: 'flex-start' },
  size: { fontSize: 15, lineHeight: 21, fontVariant: ['tabular-nums'] },
  button: { height: 50, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  buttonText: { color: '#fff', fontSize: 17, lineHeight: 22, fontWeight: '600' },
  fsRow: { paddingHorizontal: 16, paddingVertical: 11, gap: 6 },
  note: { paddingHorizontal: 16 },
});
