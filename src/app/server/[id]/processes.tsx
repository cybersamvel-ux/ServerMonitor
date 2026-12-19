import * as Haptics from 'expo-haptics';
import { router, useIsFocused, useLocalSearchParams, type Href } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { FoldIcon, ListSection } from '@/components/grouped-list';
import { ProcessSheet, type ProcActions } from '@/components/process-sheet';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { pl, tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { isWindows } from '@/lib/platform';
import { usePlatformReady } from '@/lib/platform-ready';
import { usePrivacy } from '@/lib/privacy';
import {
  endProcess,
  groupProcs,
  parseProcs,
  procCommand,
  procTitle,
  restartUnit,
  riskyReason,
  safeArgs,
  stateText,
  type Proc,
  type ProcGroup,
} from '@/lib/processes';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseProcs(r.stdout);
const PAGE = 40;

type Sort = 'cpu' | 'mem';
type Mode = 'procs' | 'groups';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function ProcessesScreen() {
  // `sort`: opened from the memory gauge or an alert about memory.
  const params = useLocalSearchParams<{ id: string; sort?: string }>();
  const { id } = params;
  const theme = useTheme();
  const privacy = usePrivacy();
  const focused = useIsFocused();
  const [live, setLive] = useState(true);
  const { platform, ready } = usePlatformReady(id);
  const win = isWindows(platform);
  const q = useShellQuery(id, ready ? procCommand(platform) : null, parse, {
    root: true,
    pollMs: live && focused ? 4000 : 0,
  });
  const [sort, setSort] = useState<Sort>(params.sort === 'mem' ? 'mem' : 'cpu');
  const [mode, setMode] = useState<Mode>('procs');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [showKernel, setShowKernel] = useState(false);
  const [unfolded, setUnfolded] = useState<string | null>(null);
  const [open, setOpen] = useState<Proc | null>(null);
  const [busy, setBusy] = useBusyState<number | null>(null, 'busy');

  const d = q.data;
  const cores = d?.cores ?? 1;
  const needle = query.trim().toLowerCase();
  const list = (d?.procs ?? [])
    .filter((p) => showKernel || !p.kernel || p.cpu >= 1)
    .filter(
      (p) =>
        !needle ||
        String(p.pid) === needle ||
        [p.name, p.args, p.user, p.unit, p.container].some((x) =>
          x?.toLowerCase().includes(needle),
        ),
    )
    .sort((a, b) => (sort === 'cpu' ? b.cpu - a.cpu || b.rss - a.rss : b.rss - a.rss));
  const groups = mode === 'groups' ? groupProcs(list, sort) : [];
  const total = mode === 'groups' ? groups.length : list.length;
  const zombies = (d?.procs ?? []).filter((p) => /^Z/.test(p.state)).length;
  const memUsed = d ? (d.memUsed ?? d.procs.reduce((s, p) => s + p.rss, 0)) : 0;
  const memShare = d?.memTotal ? (memUsed / d.memTotal) * 100 : 0;

  const ok = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const end = async (p: Proc, force: boolean): Promise<void> => {
    const s = getServer(id);
    if (!s) return;
    const hard = force || win;
    const sure = await confirmAction(
      hard
        ? tr(`Остановить «${procTitle(p)}» принудительно?`, `Force stop “${procTitle(p)}”?`)
        : tr(`Завершить «${procTitle(p)}»?`, `End “${procTitle(p)}”?`),
      [
        hard
          ? tr(
              'Процесс остановится сразу и не успеет сохранить данные.',
              'The process stops at once and has no time to save data.',
            )
          : tr(
              'Процесс получит просьбу завершиться и обычно успевает сохранить данные.',
              'The process is asked to exit and usually has time to save data.',
            ),
        p.unit
          ? tr(
              `Это часть сервиса ${p.unit}, система может сразу запустить его снова. Чтобы остановить насовсем, откройте экран «Сервисы».`,
              `It is a part of the service ${p.unit}, the system may start it again right away. To stop it for good, open the Services screen.`,
            )
          : '',
        p.container
          ? tr(
              `Это процесс контейнера «${p.container}», контейнер может остановиться.`,
              `This is a process of container “${p.container}”, the container may stop.`,
            )
          : '',
        riskyReason(p) ?? '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      hard ? tr('Остановить', 'Stop') : tr('Завершить', 'End'),
    );
    if (!sure) return;
    setBusy(p.pid);
    let alive = false;
    try {
      alive = (await endProcess(s, p, force)) !== 'gone';
      if (!alive) {
        ok();
        setOpen(null);
      }
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), privacy.text(errorText(e)));
    } finally {
      setBusy(null);
      q.refresh();
    }
    if (!alive) return;
    if (hard)
      notify(
        tr('Процесс не останавливается', 'The process won’t stop'),
        win
          ? tr('Возможно, у вас нет на него прав.', 'You may lack rights to it.')
          : tr(
              'Похоже, он ждёт ответа диска или сети. Если не отпустит, поможет перезагрузка сервера.',
              'It seems to wait for the disk or the network. If it stays, rebooting the server helps.',
            ),
      );
    else
      notify(
        tr('Процесс ещё работает', 'The process is still running'),
        tr(
          `«${procTitle(p)}» не завершился за 5 секунд. Подождите ещё или остановите его принудительно.`,
          `“${procTitle(p)}” did not exit within 5 seconds. Wait a little more or force stop it.`,
        ),
      );
  };

  const restart = async (p: Proc) => {
    const s = getServer(id);
    if (!s || !p.unit) return;
    const unit = p.unit;
    const sure = await confirmAction(
      tr(`Перезапустить ${unit}?`, `Restart ${unit}?`),
      tr('Сервис остановится и запустится снова.', 'The service will stop and start again.'),
      tr('Перезапустить', 'Restart'),
      false,
    );
    if (!sure) return;
    setBusy(p.pid);
    try {
      await restartUnit(s, unit);
      ok();
      setOpen(null);
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), privacy.text(errorText(e)));
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const actions: ProcActions = {
    end: (p, force) => void end(p, force),
    restart: (p) => void restart(p),
    go: (path, extra) => {
      setOpen(null);
      router.push({
        pathname: `/server/[id]/${path}`,
        params: { id, ...extra },
      } as unknown as Href);
    },
  };

  /** One core fully taken is worth a look even when the server has many. */
  const cpuColor = (cpu: number) =>
    cpu / cores >= 60 ? theme.danger : cpu >= 80 ? theme.warning : theme.text;

  const numbers = (x: { cpu: number; rss: number }) => {
    const share = x.cpu / cores;
    const cpu = `${share < 10 ? share.toFixed(1) : Math.round(share)}%`;
    const mem = formatBytes(x.rss);
    return (
      <View style={styles.nums}>
        <ThemedText
          style={[styles.numMain, { color: sort === 'cpu' ? cpuColor(x.cpu) : theme.text }]}>
          {sort === 'cpu' ? cpu : mem}
        </ThemedText>
        <ThemedText style={[styles.num, { color: theme.textSecondary }]}>
          {sort === 'cpu' ? mem : cpu}
        </ThemedText>
      </View>
    );
  };

  const procRow = (p: Proc, inGroup = false) => {
    const state = stateText(p.state);
    const owner = inGroup ? '' : (p.container ?? p.unit?.replace(/\.service$/, '') ?? '');
    const title = procTitle(p);
    return (
      <Pressable
        key={inGroup ? `in-${p.pid}` : p.pid}
        accessibilityRole="button"
        onPress={() => setOpen(p)}
        style={({ pressed }) => [
          styles.row,
          inGroup && styles.inner,
          pressed && { backgroundColor: theme.backgroundSelected },
        ]}>
        <View style={styles.flex}>
          <ThemedText style={inGroup ? styles.innerName : styles.name} numberOfLines={1}>
            {title}
          </ThemedText>
          <ThemedText
            style={[styles.small, { color: state ? theme.warning : theme.textSecondary }]}
            numberOfLines={1}>
            {state ??
              [
                p.mine ? tr('ваше подключение', 'your connection') : '',
                owner && owner !== title ? owner : '',
                p.user,
                inGroup || !owner || owner === title ? privacy.text(safeArgs(p.args)) : '',
              ]
                .filter(Boolean)
                .join(' · ')}
          </ThemedText>
        </View>
        {busy === p.pid ? <ActivityIndicator /> : numbers(p)}
      </Pressable>
    );
  };

  const groupRows = (g: ProcGroup) => {
    const shown = unfolded === g.key;
    const single = g.procs.length === 1;
    const rows = [
      <Pressable
        key={g.key}
        accessibilityRole="button"
        accessibilityState={single ? undefined : { expanded: shown }}
        onPress={() => (single ? setOpen(g.procs[0]) : setUnfolded(shown ? null : g.key))}
        style={({ pressed }) => [
          styles.row,
          pressed && { backgroundColor: theme.backgroundSelected },
        ]}>
        <View style={styles.flex}>
          <ThemedText style={styles.name} numberOfLines={1}>
            {g.title}
          </ThemedText>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]} numberOfLines={1}>
            {[
              g.kind === 'container'
                ? tr('контейнер', 'container')
                : g.kind === 'unit'
                  ? tr('сервис', 'service')
                  : '',
              single
                ? procTitle(g.procs[0]) !== g.title
                  ? procTitle(g.procs[0])
                  : g.procs[0].user
                : `${g.procs.length} ${pl(g.procs.length, 'процесс', 'процесса', 'процессов', 'process', 'processes')}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </ThemedText>
        </View>
        {numbers(g)}
        {!single && <FoldIcon open={shown} />}
      </Pressable>,
    ];
    if (shown && !single) rows.push(...g.procs.slice(0, 20).map((p) => procRow(p, true)));
    return rows;
  };

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={q.refresh}>
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.stats}>
          <Stat
            label="CPU"
            value={d ? `${Math.round(d.cpuTotal)}%` : '—'}
            sub={d ? `${cores} ${pl(cores, 'ядро', 'ядра', 'ядер', 'core', 'cores')}` : undefined}
            color={d && d.cpuTotal >= 90 ? theme.danger : undefined}
          />
          <Stat
            label={tr('память', 'memory')}
            value={d ? formatBytes(memUsed) : '—'}
            sub={
              d?.memTotal
                ? tr(`из ${formatBytes(d.memTotal)}`, `of ${formatBytes(d.memTotal)}`)
                : undefined
            }
            color={memShare >= 90 ? theme.danger : undefined}
          />
          <Stat
            label={
              d
                ? pl(
                    d.procs.filter((p) => !p.kernel).length,
                    'процесс',
                    'процесса',
                    'процессов',
                    'process',
                    'processes',
                  )
                : tr('процессов', 'processes')
            }
            value={d ? String(d.procs.filter((p) => !p.kernel).length) : '—'}
          />
        </View>
        <View style={[styles.liveRow, { borderTopColor: theme.border }]}>
          <View
            style={[styles.dot, { backgroundColor: live ? theme.success : theme.textSecondary }]}
          />
          <ThemedText style={[styles.small, styles.flex, { color: theme.textSecondary }]}>
            {live
              ? tr('Обновляется само', 'Updates by itself')
              : tr('На паузе, список не двигается', 'Paused, the list stays still')}
          </ThemedText>
          <Switch
            style={styles.switch}
            value={live}
            onValueChange={setLive}
            accessibilityLabel={tr('Обновлять список', 'Keep the list updated')}
          />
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
          onChangeText={(s) => {
            setQuery(s);
            setLimit(PAGE);
          }}
          placeholder={tr('Имя, сервис, пользователь, PID', 'Name, service, user, PID')}
          placeholderTextColor={theme.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          style={[styles.searchInput, { color: theme.text }]}
        />
      </View>
      <SegmentedControl<Mode>
        value={mode}
        options={[
          { value: 'procs', label: tr('Процессы', 'Processes') },
          { value: 'groups', label: tr('Сервисы', 'Services') },
        ]}
        onChange={(m) => {
          setMode(m);
          setLimit(PAGE);
        }}
      />
      <SegmentedControl<Sort>
        value={sort}
        options={[
          { value: 'cpu', label: tr('По CPU', 'By CPU') },
          { value: 'mem', label: tr('По памяти', 'By memory') },
        ]}
        onChange={setSort}
      />

      {!d && q.loading && <ScreenSkeleton sections={[8]} />}
      <ErrorText error={q.error && privacy.text(q.error.message)} />

      {d && (
        <ListSection
          plain
          footer={[
            mode === 'groups'
              ? tr(
                  'Сложены процессы одного сервиса или контейнера. Память может быть завышена: общие страницы считаются у каждого процесса.',
                  'Processes of one service or container are added up. Memory may read high: shared pages count for every process.',
                )
              : tr(
                  'Нажмите на процесс, чтобы увидеть подробности или завершить его.',
                  'Tap a process to see its details or end it.',
                ),
            cores > 1 ? tr('CPU: доля всего сервера.', 'CPU: share of the whole server.') : '',
            zombies
              ? tr(
                  `Завершились, но не убраны: ${zombies}. Они не занимают ни CPU, ни память.`,
                  `Finished but not cleaned up: ${zombies}. They use neither CPU nor memory.`,
                )
              : '',
            win && d.procs.every((p) => !p.user)
              ? tr(
                  'Владельцы видны, если вход выполнен с правами администратора.',
                  'Owners show when you log in with administrator rights.',
                )
              : '',
          ]
            .filter(Boolean)
            .join(' ')}>
          {total === 0 ? (
            <ThemedText style={[styles.small, styles.empty, { color: theme.textSecondary }]}>
              {tr('Ничего не найдено', 'Nothing found')}
            </ThemedText>
          ) : mode === 'groups' ? (
            groups.slice(0, limit).flatMap(groupRows)
          ) : (
            list.slice(0, limit).map((p) => procRow(p))
          )}
        </ListSection>
      )}

      {d && total > limit && (
        <Link
          title={tr(
            `Показать ещё (осталось ${total - limit})`,
            `Show more (${total - limit} left)`,
          )}
          onPress={() => setLimit((n) => n + PAGE * 2)}
        />
      )}
      {d && d.procs.some((p) => p.kernel) && (
        <Link
          title={
            showKernel
              ? tr('Скрыть потоки ядра', 'Hide kernel threads')
              : tr('Показать потоки ядра', 'Show kernel threads')
          }
          onPress={() => setShowKernel((v) => !v)}
        />
      )}

      {open && d && (
        <ProcessSheet
          key={open.pid}
          serverId={id}
          first={open}
          data={d}
          platform={platform}
          busy={busy != null}
          actions={actions}
          onShow={setOpen}
          onClose={() => setOpen(null)}
        />
      )}
    </Screen>
  );
}

function Link({ title, onPress }: { title: string; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      accessibilityRole="button"
      style={({ pressed }) => pressed && { opacity: 0.6 }}>
      <ThemedText style={[styles.link, { color: theme.accent }]}>{title}</ThemedText>
    </Pressable>
  );
}

function Stat({
  label,
  value,
  sub,
  color,
}: {
  label: string;
  value: string;
  sub?: string;
  color?: string;
}) {
  const theme = useTheme();
  return (
    <View style={styles.stat}>
      <ThemedText style={[styles.statValue, color ? { color } : null]} numberOfLines={1}>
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
  switch: { alignSelf: 'center' },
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
  empty: { padding: 16 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 9,
    minHeight: 54,
  },
  inner: { paddingLeft: 32, minHeight: 48, paddingVertical: 6 },
  name: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  innerName: { fontSize: 15, lineHeight: 20 },
  nums: { alignItems: 'flex-end', minWidth: 64 },
  num: { fontSize: 13, lineHeight: 17, fontVariant: ['tabular-nums'] },
  numMain: { fontSize: 15, lineHeight: 20, fontWeight: '600', fontVariant: ['tabular-nums'] },
  link: { fontSize: 15, lineHeight: 20, textAlign: 'center', fontWeight: '600' },
});
