import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { DockerSetup } from '@/components/docker-setup';
import { FoldIcon } from '@/components/grouped-list';
import { LineChart } from '@/components/line-chart';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { HeaderActions } from '@/components/header-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ScreenSkeleton, Skeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import { CONTAINER_METRICS, containerAlert, type AlertRule } from '@/lib/alerts';
import { describeContainer, parsePorts, type ContainerKind } from '@/lib/docker-format';
import { useDockerStats, type ContainerStats } from '@/lib/docker-stats';
import { useLevelColor } from '@/lib/levels';
import { formatBytes, percent } from '@/lib/metrics';
import { useServerMonitor } from '@/lib/monitor';
import { formatNumber } from '@/lib/format';
import { pl, tr } from '@/lib/i18n';
import { usePrivacy } from '@/lib/privacy';

type Container = {
  /** From agent 0.4.1: stopped because of an error, not by hand or done. */
  crashed?: boolean;
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
};

type Filter = 'all' | 'running' | 'stopped';

/** Shown filter, search etc. only for longer lists. */
const FILTER_FROM = 4;
const SEARCH_FROM = 8;
/** A couple of containers fit on the screen with everything open. */
const OPEN_UP_TO = 2;

const isUp = (k: ContainerKind) => k === 'running' || k === 'unhealthy' || k === 'paused';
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
  const q = useAgentQuery<Container[]>(id, ['docker', 'ps'], { pollMs: 10_000 });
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
  const upCount = items.filter((x) => isUp(x.d.kind)).length;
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
      (filter === 'all' || (filter === 'running') === isUp(x.d.kind)) &&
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
              <ThemedText style={styles.navText} numberOfLines={1}>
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
                  params: { id, container: c.id, name: c.name },
                })
              }
              onDetails={() =>
                router.push({ pathname: '/server/[id]/container', params: { id, cid: c.id } })
              }
            />
          );
        })}
      </View>
    </Screen>
  );
}

function ContainerCard({
  c,
  kind,
  label,
  detail,
  stats,
  statsPending,
  cores,
  hostMem,
  working,
  disabled,
  onAction,
  alertsOn,
  onLogs,
  onDetails,
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
  onDetails: () => void;
  alertsOn: boolean | null;
  c: Container;
  kind: ContainerKind;
  label: string;
  detail: string;
  stats?: ContainerStats;
  /** Running, but its first usage sample hasn't arrived yet. */
  statsPending?: boolean;
  cores: number;
  hostMem: number;
  working: boolean;
  disabled: boolean;
  onAction: (action: string, confirm?: [string, string]) => void;
  onLogs: () => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const color =
    kind === 'running'
      ? theme.success
      : kind === 'unhealthy' || kind === 'paused' || kind === 'restarting'
        ? theme.warning
        : kind === 'failed'
          ? theme.danger
          : theme.textSecondary;
  const ports = parsePorts(c.ports);
  const [image, tag] = splitImage(c.image);
  const levelColor = useLevelColor();
  // docker counts 100% per core; the share of the whole server is shown everywhere.
  const cpu = stats ? stats.cpu / Math.max(1, cores) : 0;

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={[styles.accent, { backgroundColor: color }]} />
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={({ pressed }) => [styles.head, pressed && styles.dim]}>
        <View style={styles.flex}>
          <View style={styles.nameRow}>
            <ThemedText style={[styles.name, styles.shrink]} numberOfLines={1}>
              {c.name}
            </ThemedText>
            {alertsOn === false && (
              <SymbolView
                name={{ ios: 'bell.slash', android: 'notifications_off', web: 'notifications_off' }}
                size={13}
                tintColor={theme.textSecondary}
                accessibilityLabel={tr('Алерты выключены', 'Alerts off')}
              />
            )}
          </View>
          {detail ? (
            <ThemedText
              type="small"
              themeColor="textSecondary"
              style={styles.detail}
              numberOfLines={open ? undefined : 1}>
              {detail}
            </ThemedText>
          ) : null}
        </View>
        {working ? (
          <ActivityIndicator />
        ) : kind !== 'running' || open ? (
          <View style={[styles.pill, { backgroundColor: theme.backgroundSelected }]}>
            <View style={[styles.dot, { backgroundColor: color }]} />
            <ThemedText style={[styles.pillText, { color }]}>{label}</ThemedText>
          </View>
        ) : stats ? (
          <View style={styles.load}>
            <ThemedText style={[styles.loadText, { color: levelColor(cpu) }]}>
              CPU {formatNumber(cpu, cpu < 10 ? 1 : 0)}%
            </ThemedText>
            <ThemedText style={[styles.usageNote, { color: theme.textSecondary }]}>
              {formatBytes(stats.memUsed)}
            </ThemedText>
          </View>
        ) : statsPending ? (
          <Skeleton width={44} height={14} />
        ) : null}
        <FoldIcon open={open} />
      </Pressable>

      {open && (
        <>
          <ThemedText
            type="small"
            themeColor="textSecondary"
            style={styles.image}
            numberOfLines={2}>
            {image}
            {tag ? (
              <ThemedText
                type="small"
                style={[styles.image, { color: theme.text }]}>{`:${tag}`}</ThemedText>
            ) : null}
          </ThemedText>

          {ports.length > 0 && (
            <View style={styles.ports}>
              {ports.map((p, i) => (
                <View key={i} style={[styles.port, { backgroundColor: theme.backgroundSelected }]}>
                  <SymbolView
                    name={
                      p.public
                        ? { ios: 'globe', android: 'public', web: 'public' }
                        : p.hostPort
                          ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                          : {
                              ios: 'circle.dashed',
                              android: 'radio_button_unchecked',
                              web: 'radio_button_unchecked',
                            }
                    }
                    size={11}
                    tintColor={p.public ? theme.warning : theme.textSecondary}
                  />
                  <ThemedText style={styles.portText}>
                    {p.hostPort
                      ? `${p.host ? `${privacy.host(p.host)}:` : ''}${p.hostPort} → ${p.port}`
                      : `${p.port} ${tr('внутри', 'internal')}`}
                    <ThemedText
                      style={[
                        styles.portText,
                        { color: theme.textSecondary },
                      ]}>{` ${p.proto}`}</ThemedText>
                  </ThemedText>
                </View>
              ))}
            </View>
          )}

          {stats ? (
            <Usage stats={stats} cores={cores} hostMem={hostMem} />
          ) : statsPending ? (
            <UsageSkeleton />
          ) : null}

          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <View style={styles.actions}>
            {kind === 'paused' ? (
              <Action
                icon={{ ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' }}
                label={tr('Продолжить', 'Resume')}
                tint={theme.accent}
                disabled={disabled}
                onPress={() => onAction('unpause')}
              />
            ) : isUp(kind) || kind === 'restarting' ? (
              <>
                <Action
                  icon={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }}
                  label={tr('Рестарт', 'Restart')}
                  disabled={disabled}
                  onPress={() =>
                    onAction('restart', [
                      tr('Перезапустить контейнер?', 'Restart container?'),
                      tr(
                        `${c.name} будет недоступен несколько секунд.`,
                        `${c.name} will be unavailable for a few seconds.`,
                      ),
                    ])
                  }
                />
                <Action
                  icon={{ ios: 'stop.fill', android: 'stop', web: 'stop' }}
                  label={tr('Стоп', 'Stop')}
                  disabled={disabled}
                  onPress={() =>
                    onAction('stop', [
                      tr('Остановить контейнер?', 'Stop container?'),
                      tr(
                        `${c.name} перестанет работать, пока его не запустят.`,
                        `${c.name} will stay down until it is started again.`,
                      ),
                    ])
                  }
                />
                {kind !== 'restarting' && (
                  <Action
                    icon={{ ios: 'pause.fill', android: 'pause', web: 'pause' }}
                    label={tr('Пауза', 'Pause')}
                    disabled={disabled}
                    onPress={() => onAction('pause')}
                  />
                )}
              </>
            ) : (
              <>
                <Action
                  icon={{ ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' }}
                  label={tr('Запустить', 'Start')}
                  tint={theme.accent}
                  disabled={disabled}
                  onPress={() => onAction('start')}
                />
                <Action
                  icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                  label={tr('Удалить', 'Delete')}
                  tint={theme.danger}
                  disabled={disabled}
                  onPress={() =>
                    onAction('rm', [
                      tr('Удалить контейнер?', 'Delete container?'),
                      tr(
                        `${c.name} будет удалён безвозвратно. Образ и тома останутся.`,
                        `${c.name} will be permanently deleted. Its image and volumes stay.`,
                      ),
                    ])
                  }
                />
              </>
            )}
            <Action
              icon={{ ios: 'text.alignleft', android: 'subject', web: 'subject' }}
              label={tr('Логи', 'Logs')}
              onPress={onLogs}
            />
            <Action
              icon={{ ios: 'ellipsis.circle', android: 'more_horiz', web: 'more_horiz' }}
              label=""
              compact
              accessibilityLabel={tr(
                'Подробнее: переменные, тома, команда',
                'Details: variables, volumes, command',
              )}
              onPress={onDetails}
            />
          </View>
        </>
      )}
    </View>
  );
}

/** Live CPU / memory of a running container plus totals since its start. */
function Usage({
  stats,
  cores,
  hostMem,
}: {
  stats: ContainerStats;
  cores: number;
  hostMem: number;
}) {
  const theme = useTheme();
  const levelColor = useLevelColor();
  // docker counts 100% per core; show the share of the whole server like everywhere else.
  const cpu = stats.cpu / Math.max(1, cores);
  const history = stats.cpuHistory.map((v) => v / Math.max(1, cores));
  // Without a memory limit docker reports the host's RAM as the limit.
  const limited = hostMem > 0 && stats.memLimit > 0 && stats.memLimit < hostMem * 0.95;
  const memBase = limited ? stats.memLimit : hostMem || stats.memLimit;
  const mem = percent(stats.memUsed, memBase);

  return (
    <View style={[styles.usage, { backgroundColor: theme.backgroundSelected }]}>
      <View style={styles.usageRow}>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <ThemedText style={styles.usageLabel}>CPU</ThemedText>
            <ThemedText style={[styles.usageValue, { color: levelColor(cpu) }]}>
              {formatNumber(cpu, cpu < 10 ? 1 : 0)}%
            </ThemedText>
          </View>
          <LineChart values={history} slots={24} height={26} color={levelColor(cpu)} />
        </View>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <ThemedText style={styles.usageLabel}>{tr('Память', 'Memory')}</ThemedText>
            <ThemedText style={[styles.usageValue, { color: levelColor(mem) }]}>
              {formatBytes(stats.memUsed)}
            </ThemedText>
          </View>
          <View style={[styles.track, { backgroundColor: theme.backgroundElement }]}>
            <View
              style={[
                styles.fill,
                { width: `${Math.max(2, Math.min(100, mem))}%`, backgroundColor: levelColor(mem) },
              ]}
            />
          </View>
          <ThemedText style={[styles.usageNote, { color: theme.textSecondary }]} numberOfLines={1}>
            {Math.round(mem)}%{' '}
            {limited
              ? tr(`лимита ${formatBytes(memBase)}`, `of ${formatBytes(memBase)} limit`)
              : tr('памяти сервера', 'of server memory')}
          </ThemedText>
        </View>
      </View>
      <View style={styles.usageRow}>
        <MiniStat
          label={tr('Сеть с запуска', 'Network since start')}
          lines={[`↓ ${formatBytes(stats.netRx)}`, `↑ ${formatBytes(stats.netTx)}`]}
        />
        <MiniStat
          label={tr('Диск с запуска', 'Disk since start')}
          lines={[
            `${tr('чтение', 'read')} ${formatBytes(stats.blockRead)}`,
            `${tr('запись', 'write')} ${formatBytes(stats.blockWrite)}`,
          ]}
        />
        <MiniStat label={tr('Процессы', 'Processes')} lines={[String(stats.pids)]} narrow />
      </View>
    </View>
  );
}

/** Same box as Usage, while the first `docker stats` sample is on its way. */
function UsageSkeleton() {
  const theme = useTheme();
  return (
    <View style={[styles.usage, { backgroundColor: theme.backgroundSelected }]}>
      <View style={styles.usageRow}>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <Skeleton width={32} height={12} style={styles.sk3} />
            <Skeleton width={40} height={14} style={styles.sk3} />
          </View>
          <Skeleton height={26} radius={4} />
        </View>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <Skeleton width={52} height={12} style={styles.sk3} />
            <Skeleton width={56} height={14} style={styles.sk3} />
          </View>
          <Skeleton height={6} radius={3} style={styles.skTrack} />
          <Skeleton width="70%" height={10} style={styles.sk2} />
        </View>
      </View>
      <View style={styles.usageRow}>
        {[0, 1].map((i) => (
          <View key={i} style={styles.usageCol}>
            <Skeleton width="80%" height={10} style={styles.sk2} />
            <Skeleton width="55%" height={12} style={styles.sk2} />
            <Skeleton width="60%" height={12} style={styles.sk2} />
          </View>
        ))}
        <View style={styles.miniNarrow}>
          <Skeleton width="80%" height={10} style={styles.sk2} />
          <Skeleton width="40%" height={12} style={styles.sk2} />
        </View>
      </View>
    </View>
  );
}

function MiniStat({ label, lines, narrow }: { label: string; lines: string[]; narrow?: boolean }) {
  const theme = useTheme();
  return (
    <View style={narrow ? styles.miniNarrow : styles.usageCol}>
      <ThemedText style={[styles.usageNote, { color: theme.textSecondary }]} numberOfLines={1}>
        {label}
      </ThemedText>
      {lines.map((line) => (
        <ThemedText key={line} style={styles.miniValue} numberOfLines={1}>
          {line}
        </ThemedText>
      ))}
    </View>
  );
}

function Action({
  icon,
  label,
  tint,
  disabled,
  onPress,
  compact,
  accessibilityLabel,
}: {
  icon: SymbolViewProps['name'];
  label: string;
  compact?: boolean;
  accessibilityLabel?: string;
  tint?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const color = tint ?? theme.text;
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      accessibilityLabel={accessibilityLabel ?? label}
      style={({ pressed }) => [
        styles.action,
        compact && styles.actionCompact,
        { backgroundColor: theme.backgroundSelected },
        (pressed || disabled) && styles.dim,
      ]}>
      <SymbolView name={icon} size={compact ? 20 : 17} weight="semibold" tintColor={color} />
      {!compact && (
        <ThemedText
          style={[styles.actionText, { color }]}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.8}>
          {label}
        </ThemedText>
      )}
    </Pressable>
  );
}

/** "user/app:backend-latest" → ["user/app", "backend-latest"]; registry ports aren't tags. */
function splitImage(image: string): [string, string | null] {
  const at = image.split('@')[0];
  const i = at.lastIndexOf(':');
  return i > at.lastIndexOf('/') && i > 0 ? [at.slice(0, i), at.slice(i + 1)] : [at, null];
}

const styles = StyleSheet.create({
  list: { gap: 8 },
  load: { alignItems: 'flex-end' },
  loadText: { fontSize: 15, lineHeight: 20, fontWeight: '600', fontVariant: ['tabular-nums'] },
  navRow: { flexDirection: 'row', gap: 8 },
  navChip: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 10,
    alignItems: 'center',
    gap: 4,
  },
  navText: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
  flex: { flex: 1 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  shrink: { flexShrink: 1 },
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
  card: {
    borderRadius: 16,
    paddingVertical: 10,
    paddingRight: 14,
    paddingLeft: 18,
    gap: 8,
    overflow: 'hidden',
  },
  accent: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 4 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40 },
  name: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  image: { fontSize: 13, lineHeight: 18, fontFamily: 'Menlo' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  pillText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  detail: { fontSize: 13, lineHeight: 18 },
  ports: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  port: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  portText: { fontSize: 12, lineHeight: 16, fontFamily: 'Menlo' },
  usage: { borderRadius: 12, padding: 10, gap: 10 },
  skTrack: { marginTop: 4 },
  // Bars sized to the text lines they stand for (line height minus the bar).
  sk2: { marginVertical: 2 },
  sk3: { marginVertical: 3 },
  usageRow: { flexDirection: 'row', gap: 12 },
  usageCol: { flex: 1, gap: 4 },
  usageHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  usageLabel: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  usageValue: { fontSize: 15, lineHeight: 20, fontWeight: '700', fontVariant: ['tabular-nums'] },
  usageNote: { fontSize: 11, lineHeight: 14 },
  track: { height: 6, borderRadius: 3, overflow: 'hidden', marginTop: 4 },
  fill: { height: '100%', borderRadius: 3 },
  miniNarrow: { gap: 2, alignItems: 'flex-end' },
  miniValue: { fontSize: 12, lineHeight: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  divider: { height: StyleSheet.hairlineWidth, marginTop: 2 },
  actions: { flexDirection: 'row', gap: 6 },
  // Icon over the label: five buttons share the row, side by side "Рестарт" didn't fit.
  action: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    height: 50,
    borderRadius: 10,
    paddingHorizontal: 2,
  },
  actionText: { fontSize: 12, lineHeight: 15, fontWeight: '600' },
  actionCompact: { flex: 0, width: 44, paddingHorizontal: 0 },
  dim: { opacity: 0.5 },
});
