import * as Haptics from 'expo-haptics';
import { router, useFocusEffect, useLocalSearchParams, type Href } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { LineChart } from '@/components/line-chart';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { Skeleton, SkeletonLines, skeletonRows } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import {
  CLEANUP_SCAN,
  deletedSince,
  FS_COMMAND,
  parseCleanup,
  parseFilesystems,
  runCleanup,
  type CleanupItem,
} from '@/lib/disk';
import { forecast, useDiskHistory, type DiskSample } from '@/lib/disk-history';
import { useAgentQuery } from '@/lib/agent';
import { supports, unsupportedText } from '@/lib/capabilities';
import { useServerPlatform } from '@/lib/platform';
import { pl, tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import type { JobProgress } from '@/lib/jobs';
import { refreshServer } from '@/lib/monitor';
import { usePrivacy } from '@/lib/privacy';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const parseFs = (r: { stdout: string }) => parseFilesystems(r.stdout);
const parseClean = (r: { stdout: string }) => parseCleanup(r.stdout);

/** Below this an item isn't worth a checkbox. */
const MIN_SIZE = 1024 * 1024;

function daysWord(d: number) {
  const n = Math.round(d);
  return `${n} ${pl(n, 'день', 'дня', 'дней', 'day', 'days')}`;
}

export default function DiskScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const platform = useServerPlatform(id);
  // Windows has no shell disk tools here (the dashboard hides the screen there).
  const unsupported = !!platform && !supports(platform, 'disk');
  const fs = useShellQuery(id, unsupported ? null : FS_COMMAND, parseFs);
  const clean = useShellQuery(id, unsupported ? null : CLEANUP_SCAN, parseClean, { root: true });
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
  const [cleaning, setCleaning] = useBusyState(false, 'cleaning');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  /** The item whose packages or volumes are listed. */
  const [unfolded, setUnfolded] = useState<string | null>(null);

  // Something was deleted from the folder sizes: the numbers here are old.
  const { refresh: refreshFs, updatedAt: fsAt } = fs;
  const { refresh: refreshClean } = clean;
  useFocusEffect(
    useCallback(() => {
      if (fsAt && deletedSince(id, fsAt)) {
        refreshFs();
        refreshClean();
      }
    }, [id, fsAt, refreshFs, refreshClean]),
  );

  const now = fs.updatedAt ?? 0;
  const root = fs.data?.find((f) => f.mount === '/') ?? fs.data?.[0];
  const fc = history && now ? forecast(history, now, root?.avail) : null;
  const items = (clean.data?.items ?? []).filter((i) => i.size >= MIN_SIZE);
  const picked = (i: CleanupItem) => (i.warn ? on.has(i.id) : !off.has(i.id));
  const chosen = items.filter(picked);
  const total = chosen.reduce((s, i) => s + i.size, 0);

  const pctColor = (p: number) => (p >= 90 ? theme.danger : p >= 80 ? theme.warning : theme.accent);

  const chart = history && history.length >= 12 ? thin(history, 90) : null;
  const held = clean.data?.held ?? [];
  const heldTotal = held.reduce((s, h) => s + h.size, 0);

  const toggle = async (i: CleanupItem) => {
    const set = i.warn ? setOn : setOff;
    if (
      i.warn &&
      !on.has(i.id) &&
      !(await confirmAction(`${i.title}?`, i.warn, tr('Отметить', 'Select')))
    )
      return;
    set((s) => {
      const n = new Set(s);
      if (!n.delete(i.id)) n.add(i.id);
      return n;
    });
  };

  const doClean = async () => {
    const s = getServer(id);
    if (!s || !chosen.length || !clean.data || cleaning) return;
    if (
      !(await confirmAction(
        tr('Очистить?', 'Clean up?'),
        `${chosen.map((i) => `• ${i.title}: ${formatBytes(i.size)}`).join('\n')}\n\n${tr(`Освободится примерно ${formatBytes(total)}. Вернуть удалённое нельзя.`, `About ${formatBytes(total)} will be freed. This can’t be undone.`)}`,
        tr('Очистить', 'Clean up'),
      ))
    )
      return;
    setCleaning(true);
    setJob(null);
    try {
      const r = await runCleanup(s, chosen, clean.data.pm, setJob);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(
          r.failed.length
            ? Haptics.NotificationFeedbackType.Warning
            : Haptics.NotificationFeedbackType.Success,
        ).catch(() => {});
      notify(
        r.failed.length ? tr('Очищено не всё', 'Not everything was cleaned') : tr('Готово', 'Done'),
        [
          tr(`Освобождено ${formatBytes(r.freed)}.`, `${formatBytes(r.freed)} freed.`),
          ...r.failed.map((f) => `\n${f.title}: ${privacy.text(f.error)}`),
        ].join('\n'),
      );
      setOff(new Set());
      setOn(new Set());
    } catch (e) {
      notify(
        tr('Не получилось', 'Didn’t work'),
        privacy.text(e instanceof Error ? e.message : String(e)),
      );
    } finally {
      setCleaning(false);
      setJob(null);
      fs.refresh();
      clean.refresh();
      refreshServer(id);
    }
  };

  const explore = (path: string) =>
    router.push({ pathname: '/server/[id]/disk-usage', params: { id, path } });

  const rootPct = root ? (root.used / root.total) * 100 : 0;

  if (unsupported)
    return (
      <Screen>
        <ThemedText style={[styles.small, styles.note, { color: theme.textSecondary }]}>
          {unsupportedText(platform)}
        </ThemedText>
      </Screen>
    );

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
              <ThemedText style={styles.big}>
                {tr(`Свободно ${formatBytes(root.avail)}`, `${formatBytes(root.avail)} free`)}
              </ThemedText>
              <ThemedText style={[styles.pct, { color: pctColor(rootPct) }]}>
                {`${Math.round(rootPct)}%`}
              </ThemedText>
            </View>
            <Bar pct={rootPct} color={pctColor(rootPct)} track={theme.backgroundSelected} />
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                `занято ${formatBytes(root.used)} из ${formatBytes(root.total)} · ${root.mount}`,
                `${formatBytes(root.used)} of ${formatBytes(root.total)} used · ${root.mount}`,
              )}
            </ThemedText>
            {chart && (
              <View style={styles.chart}>
                <LineChart
                  values={chart.map((s) => (s[1] / s[2]) * 100)}
                  slots={chart.length}
                  height={56}
                  color={pctColor(rootPct)}
                  fullScale
                />
                <View style={styles.between}>
                  <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                    {tr(
                      `${agoText(now - chart[0][0])} назад: ${Math.round((chart[0][1] / chart[0][2]) * 100)}%`,
                      `${agoText(now - chart[0][0])} ago: ${Math.round((chart[0][1] / chart[0][2]) * 100)}%`,
                    )}
                  </ThemedText>
                  <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                    {tr('сейчас', 'now')}
                  </ThemedText>
                </View>
              </View>
            )}
            {/* The agent's history decides the forecast: hold its line until it answered. */}
            {agentHist.loading && !agentHist.data && !agentHist.error ? (
              <View style={[styles.subRow, { borderTopColor: theme.border }]}>
                <Skeleton width={18} height={18} radius={5} />
                <Skeleton width="70%" height={13} />
              </View>
            ) : (
              fc && (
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
                        ? tr(
                            'Прогноз появится, когда агент понаблюдает за диском хотя бы сутки',
                            'A forecast will appear once the agent has watched the disk for at least a day',
                          )
                        : tr(
                            'Прогноз появится, когда приложение понаблюдает за диском хотя бы сутки',
                            'A forecast will appear once the app has watched the disk for at least a day',
                          )
                      : fc.kind === 'stable'
                        ? tr('Место почти не убывает', 'Free space is barely shrinking')
                        : tr(
                            `Закончится примерно через ${daysWord(fc.days)} · +${formatBytes(fc.perDay)} в день`,
                            `Full in about ${daysWord(fc.days)} · +${formatBytes(fc.perDay)} per day`,
                          )}
                  </ThemedText>
                </View>
              )
            )}
          </>
        ) : fs.loading ? (
          <SkeletonLines lines={3} />
        ) : null}
      </View>
      <ErrorText error={fs.error && privacy.text(fs.error.message)} />

      <ListSection>
        <ListRow
          icon={{ ios: 'folder.fill', android: 'folder', web: 'folder' }}
          iconColor="#FF9500"
          title={tr('Что занимает место', 'Disk usage')}
          subtitle={tr('Самые большие папки и файлы', 'The largest folders and files')}
          chevron
          onPress={() => explore(root?.mount ?? '/')}
        />
        <ListRow
          icon={{ ios: 'internaldrive', android: 'storage', web: 'storage' }}
          iconColor="#34C759"
          title={tr('Состояние дисков', 'Disk health')}
          subtitle={tr('Износ, сбойные сектора, RAID и ZFS', 'Wear, bad sectors, RAID and ZFS')}
          chevron
          onPress={() => router.push(`/server/${id}/disk-health`)}
        />
        <ListRow
          icon={{ ios: 'externaldrive.badge.timemachine', android: 'backup', web: 'backup' }}
          iconColor="#5856D6"
          title={tr('Бэкапы', 'Backups')}
          subtitle={tr(
            'Когда был последний и что в нём',
            'When the last one was and what is in it',
          )}
          chevron
          onPress={() => router.push(`/server/${id}/backups`)}
        />
      </ListSection>

      {/* Cleanup */}
      <ListSection
        plain
        header={tr('Очистка', 'Cleanup')}
        footer={
          clean.data && items.length === 0
            ? tr('Чистить нечего: мусора меньше мегабайта.', 'Nothing to clean: under a megabyte.')
            : tr(
                'Базы данных, тома Docker, контейнеры и бэкапы очистка не трогает.',
                'Databases, Docker volumes, containers and backups are never touched.',
              )
        }>
        {!clean.data && clean.loading
          ? skeletonRows(4, { icon: false })
          : items.map((i) => {
              const sel = picked(i);
              const color = i.warn ? theme.danger : theme.accent;
              return (
                <Pressable
                  key={i.id}
                  disabled={cleaning}
                  onPress={() => void toggle(i)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: sel, disabled: cleaning }}
                  style={({ pressed }) => [
                    styles.item,
                    pressed && { backgroundColor: theme.backgroundSelected },
                  ]}>
                  <SymbolView
                    name={{
                      ios: sel ? 'checkmark.circle.fill' : 'circle',
                      android: sel ? 'check_circle' : 'radio_button_unchecked',
                      web: sel ? 'check_circle' : 'radio_button_unchecked',
                    }}
                    size={22}
                    tintColor={sel ? color : theme.textSecondary}
                  />
                  <View style={styles.flex}>
                    <ThemedText style={styles.rowTitle}>{i.title}</ThemedText>
                    <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                      {i.hint}
                    </ThemedText>
                    {!!i.names?.length && (
                      <Pressable
                        onPress={() => setUnfolded((v) => (v === i.id ? null : i.id))}
                        hitSlop={8}>
                        <ThemedText style={[styles.small, { color: theme.accent }]}>
                          {unfolded === i.id
                            ? tr('Скрыть список', 'Hide the list')
                            : tr(
                                `Показать список: ${i.names.length}`,
                                `Show the list: ${i.names.length}`,
                              )}
                        </ThemedText>
                      </Pressable>
                    )}
                    {unfolded === i.id && (
                      <ThemedText type="code" selectable style={styles.names}>
                        {i.names?.join('\n')}
                      </ThemedText>
                    )}
                  </View>
                  <ThemedText style={[styles.size, { color: theme.textSecondary }]}>
                    {formatBytes(i.size)}
                  </ThemedText>
                </Pressable>
              );
            })}
      </ListSection>
      <ErrorText error={clean.error && privacy.text(clean.error.message)} />

      {cleaning ? (
        <JobLog title={tr('Чищу диск', 'Cleaning the disk')} job={job} running />
      ) : items.length > 0 ? (
        <Button
          title={
            chosen.length
              ? tr(`Освободить ≈ ${formatBytes(total)}`, `Free up ≈ ${formatBytes(total)}`)
              : tr('Ничего не выбрано', 'Nothing selected')
          }
          disabled={!chosen.length}
          onPress={() => void doClean()}
        />
      ) : null}

      {heldTotal > 100 * 1024 * 1024 && (
        <ListSection
          header={tr(
            `Удалены, но место не вернули: ${formatBytes(heldTotal)}`,
            `Deleted but still taking space: ${formatBytes(heldTotal)}`,
          )}
          footer={tr(
            'Файлы удалены, но программа держит их открытыми. Место вернётся, когда вы её перезапустите.',
            'The files are deleted, but a program keeps them open. The space comes back when you restart it.',
          )}>
          {held.slice(0, 8).map((h) => (
            <ListRow
              key={`${h.pid}${h.path}`}
              icon={{ ios: 'doc.badge.clock', android: 'pending', web: 'pending' }}
              iconColor="#FF9500"
              title={`${h.program} · ${formatBytes(h.size)}`}
              subtitle={privacy.text(h.path)}
              chevron={!!h.service}
              onPress={
                h.service
                  ? () =>
                      router.push({
                        pathname: '/server/[id]/services',
                        params: { id, find: h.service?.replace(/\.service$/, '') },
                      } as unknown as Href)
                  : undefined
              }
            />
          ))}
        </ListSection>
      )}

      {/* Filesystems */}
      {(fs.data?.length ?? 0) > 1 && (
        <>
          <ListSection plain header={tr('Разделы', 'Partitions')}>
            {fs.data!.map((f) => {
              const p = (f.used / f.total) * 100;
              return (
                <Pressable
                  key={f.mount}
                  onPress={() => explore(f.mount)}
                  style={({ pressed }) => [
                    styles.fsRow,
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
                      {tr(
                        `Заканчиваются inode: ${f.inodesPct}%: слишком много мелких файлов, новые не создать даже при свободном месте`,
                        `Running out of inodes: ${f.inodesPct}%: too many small files, new ones can’t be created even with free space`,
                      )}
                    </ThemedText>
                  )}
                </Pressable>
              );
            })}
          </ListSection>
        </>
      )}
      {fs.data?.length === 1 && root?.inodesPct != null && root.inodesPct >= 80 && (
        <ThemedText style={[styles.small, styles.note, { color: theme.danger }]}>
          {tr(
            `Заканчиваются inode: ${root.inodesPct}%: слишком много мелких файлов, новые не создать даже при свободном месте.`,
            `Running out of inodes: ${root.inodesPct}%: too many small files, new ones can’t be created even with free space.`,
          )}
        </ThemedText>
      )}
    </Screen>
  );
}

/** At most `max` samples, evenly spread; the newest one always stays. */
function thin(list: DiskSample[], max: number) {
  const step = Math.max(1, Math.ceil(list.length / max));
  return list.filter((_, i) => (list.length - 1 - i) % step === 0);
}

function agoText(ms: number) {
  const h = Math.max(1, Math.round(ms / 3_600_000));
  return h < 48 ? `${h} ${pl(h, 'час', 'часа', 'часов', 'hour', 'hours')}` : daysWord(h / 24);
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
  chart: { gap: 4 },
  item: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  rowTitle: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  names: { fontSize: 12, lineHeight: 17, paddingTop: 4 },
  size: { fontSize: 15, lineHeight: 21, fontVariant: ['tabular-nums'] },
  fsRow: { paddingHorizontal: 16, paddingVertical: 11, gap: 6 },
  note: { paddingHorizontal: 16 },
});
