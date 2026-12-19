import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { ContainerCard, isUp, type Container } from '@/components/container-card';
import { DockerSetup } from '@/components/docker-setup';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { HeaderActions } from '@/components/header-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import { CONTAINER_METRICS, containerAlert, type AlertRule } from '@/lib/alerts';
import { describeContainer, type ContainerKind } from '@/lib/docker-format';
import { useDockerStats } from '@/lib/docker-stats';
import { formatBytes } from '@/lib/metrics';
import { useServerMonitor } from '@/lib/monitor';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { formatNumber } from '@/lib/format';
import { pl, tr } from '@/lib/i18n';

type Filter = 'all' | 'running' | 'stopped';

/** Shown filter, search etc. only for longer lists. */
const FILTER_FROM = 4;
const SEARCH_FROM = 8;
/** A couple of containers fit on the screen with everything open. */
const OPEN_UP_TO = 2;

const isProblem = (k: ContainerKind) => k === 'failed' || k === 'unhealthy' || k === 'restarting';
/** Problems first, then running, then the rest. */
const ORDER: ContainerKind[] = [
  'failed',
  'unhealthy',
  'restarting',
  'paused',
  'running',
  'stopped',
  'created',
];

export default function DockerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useAgentQuery<Container[]>(id, ['docker', 'ps'], {
    root: true,
    pollMs: 10_000,
  });
  const platform = useServerPlatform(id);
  const { run, busy } = useAgentAction(id);
  const alerts = useAgentQuery<{ rules: AlertRule[] }>(id, ['alerts', 'get'], { root: true });
  // Coming back from the alerts screen: show what was just saved.
  const focusedOnce = useRef(false);
  const refreshAlerts = alerts.refresh;
  useFocusEffect(
    useCallback(() => {
      if (focusedOnce.current) refreshAlerts();
      focusedOnce.current = true;
    }, [refreshAlerts]),
  );
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  // Opened or closed by hand; the rest follow the default.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [needsSetup, setNeedsSetup] = useState(false);
  const theme = useTheme();
  const monitor = useServerMonitor(id, 10_000);
  const cores = monitor.metrics?.cpu.cores ?? 1;
  const hostMem = monitor.metrics?.memory.total ?? 0;

  const act = (c: Container, action: string, confirm?: [string, string]) =>
    run(['docker', 'action', action, c.id], { confirm, onDone: q.refresh });

  const items = (q.data ?? [])
    .map((c) => ({ c, d: describeContainer(c.state, c.status, c.crashed) }))
    .sort(
      (a, b) =>
        ORDER.indexOf(a.d.kind) - ORDER.indexOf(b.d.kind) || a.c.name.localeCompare(b.c.name),
    );
  // One that keeps falling and starting isn't stopped.
  const on = (k: ContainerKind) => isUp(k) || k === 'restarting';
  const upCount = items.filter((x) => on(x.d.kind)).length;
  const downCount = items.length - upCount;
  const problems = items.filter((x) => isProblem(x.d.kind)).length;
  const { stats, error: statsError } = useDockerStats(id, upCount > 0);
  /** null = unknown (old agent or no access). */
  const alertsOn = (name: string) =>
    alerts.data
      ? CONTAINER_METRICS.some((m) => containerAlert(alerts.data!.rules, m, name).on)
      : null;
  const statOf = (c: Container) => stats.get(c.id) ?? stats.get(c.name);
  const running = items.map((x) => statOf(x.c)).filter((x) => x != null);
  const totalCpu = running.reduce((a, x) => a + x.cpu, 0) / cores;
  const totalMem = running.reduce((a, x) => a + x.memUsed, 0);
  const needle = search.trim().toLowerCase();
  const shown = items.filter(
    (x) =>
      (filter === 'all' || (filter === 'running') === on(x.d.kind)) &&
      (!needle ||
        x.c.name.toLowerCase().includes(needle) ||
        x.c.image.toLowerCase().includes(needle)),
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <HeaderActions
        actions={[
          {
            icon: { ios: 'bell', android: 'notifications' },
            label: tr('Алерты по контейнерам', 'Container alerts'),
            onPress: () => router.push({ pathname: '/server/[id]/alerts', params: { id } }),
          },
        ]}
      />
      {/* Always mounted: an install keeps its progress while the list below fails and recovers. */}
      <DockerSetup id={id} onReady={q.refresh} onNeedsSetup={setNeedsSetup} />
      {!needsSetup &&
        !/не установлен|не запущен|демон|not installed|not running|daemon/i.test(
          String(q.error ?? ''),
        ) && <ErrorText error={q.error} />}
      {q.loading && !q.data && !needsSetup && <ScreenSkeleton card={100} sections={[5]} />}

      {q.data && items.length > 0 && (
        <View style={[styles.summary, { backgroundColor: theme.backgroundElement }]}>
          <View style={[styles.summaryIcon, { backgroundColor: '#0A84FF' }]}>
            <SymbolView
              name={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
              size={20}
              tintColor="#fff"
            />
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.summaryTitle}>
              {items.length}{' '}
              {pl(
                items.length,
                'контейнер',
                'контейнера',
                'контейнеров',
                'container',
                'containers',
              )}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary" style={styles.summaryText}>
              {downCount === 0 && upCount > 1
                ? tr('все работают', 'all running')
                : `${upCount} ${pl(upCount, 'работает', 'работают', 'работают', 'running', 'running')}`}
              {downCount > 0
                ? ` · ${downCount} ${pl(downCount, 'остановлен', 'остановлено', 'остановлено', 'stopped', 'stopped')}`
                : ''}
            </ThemedText>
            {running.length > 0 && (
              <ThemedText type="small" themeColor="textSecondary" style={styles.summaryText}>
                {tr(
                  `Вместе: CPU ${formatNumber(totalCpu, totalCpu < 10 ? 1 : 0)}%, память ${formatBytes(totalMem)}`,
                  `Total: CPU ${formatNumber(totalCpu, totalCpu < 10 ? 1 : 0)}%, memory ${formatBytes(totalMem)}`,
                )}
              </ThemedText>
            )}
          </View>
          {problems > 0 && (
            <View style={[styles.problemPill, { backgroundColor: theme.danger }]}>
              <ThemedText style={styles.problemText}>
                {problems} {pl(problems, 'проблема', 'проблемы', 'проблем', 'problem', 'problems')}
              </ThemedText>
            </View>
          )}
        </View>
      )}

      {q.data && (
        <View style={styles.navRow}>
          {(
            [
              [
                'docker-apps',
                tr('Запустить', 'Run new'),
                { ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' },
              ],
              [
                'compose',
                'Compose',
                { ios: 'square.stack.3d.up.fill', android: 'stacks', web: 'stacks' },
              ],
              [
                'docker-images',
                tr('Обновления', 'Updates'),
                { ios: 'arrow.down.circle.fill', android: 'download', web: 'download' },
              ],
              ...(isWindows(platform)
                ? []
                : ([
                    [
                      'docker-volumes',
                      tr('Тома', 'Volumes'),
                      { ios: 'externaldrive.fill', android: 'storage', web: 'storage' },
                    ],
                  ] as const)),
              [
                'docker-network',
                tr('Сети', 'Networks'),
                { ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' },
              ],
            ] as const
          ).map(([route, label, icon]) => (
            <Pressable
              key={route}
              onPress={() => router.push(`/server/${id}/${route}`)}
              style={({ pressed }) => [
                styles.navChip,
                { backgroundColor: pressed ? theme.backgroundSelected : theme.backgroundElement },
              ]}>
              <SymbolView name={icon} size={18} tintColor={theme.accent} />
              <ThemedText
                style={styles.navText}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.75}>
                {label}
              </ThemedText>
            </Pressable>
          ))}
        </View>
      )}

      {items.length >= SEARCH_FROM && (
        <Input
          value={search}
          onChangeText={setSearch}
          placeholder={tr('Найти контейнер', 'Find a container')}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="while-editing"
        />
      )}
      {items.length >= FILTER_FROM && ((upCount > 0 && downCount > 0) || filter !== 'all') && (
        <SegmentedControl
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: `${tr('Все', 'All')} · ${items.length}` },
            { value: 'running', label: `${tr('Работают', 'Running')} · ${upCount}` },
            { value: 'stopped', label: `${tr('Остановлены', 'Stopped')} · ${downCount}` },
          ]}
        />
      )}

      {q.data?.length === 0 && (
        <View style={styles.empty}>
          <SymbolView
            name={{ ios: 'shippingbox', android: 'inventory_2', web: 'inventory_2' }}
            size={44}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={styles.emptyTitle}>
            {tr('Контейнеров нет', 'No containers')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" style={styles.center}>
            {tr(
              'На сервере нет ни одного контейнера Docker — ни запущенного, ни остановленного.',
              'There are no Docker containers on the server, running or stopped.',
            )}
          </ThemedText>
        </View>
      )}
      {statsError && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.center}>
          {tr('Нагрузка контейнеров недоступна:', 'Container usage unavailable:')} {statsError}
        </ThemedText>
      )}
      {items.length > 0 && shown.length === 0 && (
        <ThemedText type="small" themeColor="textSecondary" style={[styles.center, styles.loader]}>
          {needle
            ? tr('Ничего не найдено', 'Nothing found')
            : filter === 'running'
              ? tr('Нет работающих контейнеров', 'No running containers')
              : tr('Нет остановленных контейнеров', 'No stopped containers')}
        </ThemedText>
      )}

      <View style={styles.list}>
        {shown.map(({ c, d }) => {
          const open = toggled[c.id] ?? (isProblem(d.kind) || items.length <= OPEN_UP_TO);
          return (
            <ContainerCard
              key={c.id}
              open={open}
              onToggle={() => setToggled((x) => ({ ...x, [c.id]: !open }))}
              c={c}
              kind={d.kind}
              label={d.label}
              detail={d.detail}
              stats={isUp(d.kind) ? statOf(c) : undefined}
              statsPending={isUp(d.kind) && !statOf(c) && !statsError}
              cores={cores}
              hostMem={hostMem}
              working={!!busy?.includes(c.id)}
              disabled={!!busy}
              onAction={(action, confirm) => act(c, action, confirm)}
              alertsOn={alertsOn(c.name)}
              onLogs={() =>
                router.push({
                  pathname: '/server/[id]/logs',
                  params: { id, container: c.name, name: c.name },
                })
              }
              onDetails={() =>
                router.push({ pathname: '/server/[id]/container', params: { id, cid: c.name } })
              }
            />
          );
        })}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  list: { gap: 8 },
  navRow: { flexDirection: 'row', gap: 6 },
  navChip: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 4,
    alignItems: 'center',
    gap: 4,
  },
  navText: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
  flex: { flex: 1 },
  center: { textAlign: 'center' },
  loader: { marginTop: 24 },
  summary: { borderRadius: 16, padding: 14, flexDirection: 'row', alignItems: 'center', gap: 12 },
  summaryIcon: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  summaryText: { fontSize: 13, lineHeight: 18 },
  problemPill: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  problemText: { color: '#fff', fontSize: 13, lineHeight: 18, fontWeight: '600' },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 48, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
});
