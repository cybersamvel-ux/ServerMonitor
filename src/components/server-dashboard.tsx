import { tr, locale } from '@/lib/i18n';
import { router, Stack, type Href } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';

import { AgentCard } from '@/components/agent-card';
import { supports, type Feature } from '@/lib/capabilities';
import { showSheet } from '@/lib/action-sheet';
import { ALL_TOOLS } from '@/lib/tools';
import { ToolPanel } from '@/components/tool-panel';
import { redetectPlatform, useServerPlatform } from '@/lib/platform';
import { AgentUpdateBanner } from '@/components/agent-update-banner';
import { InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { KeyLoginSection } from '@/components/key-login-row';
import { useRebooting } from '@/lib/reboot-state';
import {
  ActivityLine,
  OutcomeLine,
  jobOutcome,
  useServerActivity,
} from '@/components/activity-line';
import { MaintenanceSection } from '@/components/maintenance';
import { RebootSection, useServerReboot } from '@/components/server-reboot';
import { LineChart } from '@/components/line-chart';
import { Ring } from '@/components/ring';
import { Screen } from '@/components/screen';
import { HeaderActions } from '@/components/header-actions';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { confirmAction } from '@/components/ui';
import { Skeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { AgentStatus } from '@/lib/agent';
import { agentChanged } from '@/lib/agent';
import {
  agentOutdated,
  latestAgentVersion,
  updateAgents,
  useLatestAgentVersion,
} from '@/lib/agent-update';
import { useLevelColor, useSeverityColor } from '@/lib/levels';
import { formatCores, formatNumber } from '@/lib/format';
import { formatBytes, formatUptime, percent } from '@/lib/metrics';
import { HISTORY, refreshServer, serverHealth, useServerMonitor } from '@/lib/monitor';
import { usePrivacy } from '@/lib/privacy';
import { deleteSecret } from '@/lib/secrets';
import { removeServer, useServer } from '@/lib/servers';
import { selectServer } from '@/lib/wide-layout';

const POLL_MS = 3000;

/**
 * A server's main screen. `embedded`: shown in the right column of the wide
 * (iPad / unfolded / Mac) home layout instead of as its own route.
 */
export function ServerDashboard({ id, embedded = false }: { id: string; embedded?: boolean }) {
  const server = useServer(id);
  const state = useServerMonitor(server?.id, POLL_MS);
  const theme = useTheme();
  const levelColor = useLevelColor();
  const severityColor = useSeverityColor();
  const privacy = usePrivacy();
  const [agent, setAgent] = useState<AgentStatus | null>(null);
  const latestAgent = useLatestAgentVersion();
  const [updatingAgent, setUpdatingAgent] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const rebooting = useRebooting(id);
  const activity = useServerActivity(
    id,
    state.status === 'online' ? state.metrics?.job : undefined,
  );
  const outcome = state.status === 'online' && !activity ? jobOutcome(state.metrics) : null;
  const { reboot } = useServerReboot(id);
  const platform = useServerPlatform(id);

  if (!server) {
    return (
      <ThemedView style={styles.missing}>
        {!embedded && <Stack.Screen options={{ title: tr('Не найден', 'Not found') }} />}
        <ThemedText>{tr('Сервер не найден', 'Server not found')}</ThemedText>
      </ThemedView>
    );
  }

  const { status, metrics: m, error, latency, cpuHistory, memHistory } = state;
  const health = serverHealth(state);
  const cpu = m ? m.cpu.usage : null;
  const ram = m ? percent(m.memory.used, m.memory.total) : null;
  const disk = m?.disk ? percent(m.disk.used, m.disk.total) : null;
  const swap = m?.swap && m.swap.total > 0 ? percent(m.swap.used, m.swap.total) : null;
  const historyMinutes = Math.round((HISTORY * POLL_MS) / 60_000);

  const statusText = rebooting
    ? tr('Перезагрузка…', 'Rebooting…')
    : status === 'online'
      ? tr('Онлайн', 'Online') + (latency != null ? ` · ${latency} ${tr('мс', 'ms')}` : '')
      : status === 'offline'
        ? tr('Нет связи', 'No connection')
        : tr('Подключение…', 'Connecting…');
  const statusColor = rebooting
    ? theme.warning
    : status === 'online'
      ? theme.success
      : status === 'offline'
        ? theme.danger
        : theme.textSecondary;

  const onDelete = async () => {
    if (
      !(await confirmAction(
        tr('Удалить сервер?', 'Delete server?'),
        tr(
          `«${server.name}» и его пароль или ключ будут удалены с телефона. Агент на сервере останется.`,
          `“${server.name}” and its password or key will be removed from the phone. The agent on the server stays.`,
        ),
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    removeServer(server.id);
    deleteSecret(server.id).catch(() => {});
    if (embedded) selectServer(null);
    else router.back();
  };

  const opener = (path: Feature) =>
    supports(platform, path)
      ? () => router.push(`/server/${server.id}/${path}` as Href)
      : undefined;

  const serverMenu = () =>
    showSheet(server.name, undefined, [
      {
        text: tr('Изменить сервер', 'Edit server'),
        run: () => router.push({ pathname: '/add-server', params: { id: server.id } }),
      },
      {
        text: tr('Группа, метки, заметки', 'Group, tags, notes'),
        run: () => router.push(`/server/${server.id}/notes` as Href),
      },
      {
        text: tr('Настроить экран', 'Customise this screen'),
        run: () => router.push('/dashboard-layout'),
      },
    ]);

  return (
    <Screen
      // Live metrics come first and have their own placeholders: the slower cards below
      // keep theirs instead of holding the whole dashboard back.
      skeleton={false}
      refreshing={refreshing}
      onRefresh={async () => {
        setRefreshing(true);
        // Also re-read the installed agent and the latest release.
        agentChanged(server.id);
        await Promise.all([
          refreshServer(server.id),
          latestAgentVersion(true),
          redetectPlatform(server.id),
        ]);
        setRefreshing(false);
      }}>
      {embedded ? (
        <View style={styles.embeddedHeader}>
          <ThemedText type="subtitle" numberOfLines={1} style={styles.embeddedTitle}>
            {server.name}
          </ThemedText>
          <MoreButton onPress={serverMenu} />
        </View>
      ) : (
        <>
          <Stack.Screen options={{ title: server.name }} />
          <HeaderActions
            actions={[
              {
                icon: { ios: 'ellipsis', android: 'more_vert' },
                label: tr('Действия с сервером', 'Server actions'),
                onPress: serverMenu,
              },
            ]}
          />
        </>
      )}

      {agentOutdated(
        agent?.installed ? agent.version : state.metrics?.agentVersion,
        latestAgent,
      ) && (
        <AgentUpdateBanner
          title={tr(`Доступен агент ${latestAgent}`, `Agent ${latestAgent} available`)}
          subtitle={tr(
            `На сервере ${agent?.installed ? agent.version : state.metrics?.agentVersion}. Обновление займёт несколько секунд.`,
            `The server has ${agent?.installed ? agent.version : state.metrics?.agentVersion}. The update takes a few seconds.`,
          )}
          busy={updatingAgent ? tr('Обновляю агент…', 'Updating agent…') : null}
          onPress={async () => {
            setUpdatingAgent(true);
            const [r] = await updateAgents([server]);
            setUpdatingAgent(false);
            if (r?.outcome.kind === 'error')
              Alert.alert(tr('Не удалось обновить', "Couldn't update"), r.outcome.message);
          }}
        />
      )}

      {/* Status */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={[styles.accent, { backgroundColor: severityColor(health) }]} />
        <View style={styles.statusRow}>
          <View style={[styles.pill, { backgroundColor: theme.backgroundSelected }]}>
            <View style={[styles.dot, { backgroundColor: statusColor }]} />
            <ThemedText type="small" style={[styles.pillText, { color: statusColor }]}>
              {statusText}
            </ThemedText>
          </View>
          {agent && (
            <ThemedText type="small" themeColor="textSecondary" style={styles.agentTag}>
              {agent.installed
                ? tr(`агент v${agent.version}`, `agent v${agent.version}`)
                : tr('без агента', 'no agent')}
            </ThemedText>
          )}
        </View>
        <ThemedText type="code" themeColor="textSecondary" numberOfLines={1}>
          {privacy.address(server)}
        </ThemedText>
        {m && (
          <ThemedText type="small" themeColor="textSecondary">
            {m.platform} · {tr('без перезагрузки', 'up')} {formatUptime(m.uptime)}
          </ThemedText>
        )}
        {!rebooting && activity && (
          <ActivityLine
            text={activity}
            onPress={m?.job ? () => router.push(`/server/${server.id}/updates`) : undefined}
          />
        )}
        {!rebooting && outcome && (
          <OutcomeLine
            outcome={outcome}
            action={outcome.kind === 'reboot' ? tr('Перезагрузить', 'Reboot') : undefined}
            onPress={
              outcome.kind === 'reboot'
                ? reboot
                : outcome.kind === 'failed'
                  ? () => router.push(`/server/${server.id}/updates`)
                  : undefined
            }
          />
        )}
        {rebooting ? (
          <View style={[styles.errorBox, { backgroundColor: theme.backgroundSelected }]}>
            <ThemedText type="small" style={{ color: theme.warning }}>
              {rebooting}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {tr(
                'Экран обновится сам, когда сервер вернётся.',
                'The screen will refresh when the server is back.',
              )}
            </ThemedText>
          </View>
        ) : server.hostKeyMismatch ? (
          <Pressable
            onPress={() => router.push(`/server/${server.id}/host-key`)}
            style={({ pressed }) => [
              styles.errorBox,
              { backgroundColor: theme.backgroundSelected },
              pressed && { opacity: 0.7 },
            ]}>
            <ThemedText type="smallBold" style={{ color: theme.danger }}>
              {tr('Ключ сервера изменился', 'Host key changed')}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {tr(
                'Приложение не подключается к серверу, пока вы не сверите ключ. Нажмите, чтобы разобраться.',
                "The app won't connect to the server until you verify the key. Tap to sort it out.",
              )}
            </ThemedText>
          </Pressable>
        ) : (
          status === 'offline' && (
            <View style={[styles.errorBox, { backgroundColor: theme.backgroundSelected }]}>
              <ThemedText type="small" style={{ color: theme.danger }}>
                {error ? privacy.text(error) : tr('Нет связи', 'No connection')}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {m
                  ? tr('Показаны последние полученные данные. ', 'Showing the last received data. ')
                  : ''}
                {tr('Переподключение идёт автоматически.', 'Reconnecting automatically.')}
              </ThemedText>
            </View>
          )
        )}

        <View style={[styles.rings, styles.ringsTop]}>
          <Gauge
            label="CPU"
            value={cpu}
            onPress={opener('processes')}
            detail={m ? formatCores(m.cpu.cores) : ' '}
          />
          <Gauge
            label="RAM"
            value={ram}
            onPress={
              supports(platform, 'processes')
                ? () => router.push(`/server/${server.id}/processes?sort=mem` as Href)
                : undefined
            }
            detail={m ? `${formatBytes(m.memory.used)} / ${formatBytes(m.memory.total)}` : ' '}
          />
          <Gauge
            label={tr('Диск', 'Disk')}
            value={disk}
            onPress={opener('disk')}
            detail={m?.disk ? `${formatBytes(m.disk.used)} / ${formatBytes(m.disk.total)}` : ' '}
          />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        {m ? (
          <LoadBlock load={m.load} cores={m.cpu.cores} />
        ) : (
          // First metrics on their way: keep the block's place.
          <View style={styles.loadBlock}>
            <Skeleton width="30%" height={14} />
            <Skeleton width="45%" height={28} />
          </View>
        )}
        {m?.swap && (
          <>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.swapRow}>
              <ThemedText type="smallBold" style={styles.blockTitle}>
                Swap
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.swapText}>
                {m.swap.total > 0
                  ? tr(
                      `занято ${formatBytes(m.swap.used)} из ${formatBytes(m.swap.total)}`,
                      `${formatBytes(m.swap.used)} of ${formatBytes(m.swap.total)} used`,
                    )
                  : tr('не настроен', 'not configured')}
              </ThemedText>
            </View>
            {m.swap.used > 0 && (
              <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
                <View
                  style={[
                    styles.fill,
                    {
                      width: `${Math.max(1, Math.min(100, swap ?? 0))}%`,
                      backgroundColor: levelColor(swap ?? 0),
                    },
                  ]}
                />
              </View>
            )}
          </>
        )}
      </View>

      {/* Favourite tools, the last minutes' charts, then every tool by section */}
      <ToolPanel
        middle={
          <View style={styles.charts}>
            <ChartCard
              title="CPU"
              value={cpu}
              values={cpuHistory}
              color={levelColor(cpu ?? 0)}
              minutes={historyMinutes}
            />
            <ChartCard
              title={tr('Память', 'Memory')}
              value={ram}
              values={memHistory}
              color={levelColor(ram ?? 0)}
              fullScale
              minutes={historyMinutes}
            />
          </View>
        }
        tools={ALL_TOOLS.filter(
          (t) => (!t.agent || agent?.installed) && supports(platform, t.path as Feature),
        )}
        subtitle={(t) =>
          t.path === 'notes' && (server?.group || server?.tags?.length || server?.notes?.provider)
            ? [
                server?.group,
                server?.tags?.join(', '),
                server?.notes?.provider,
                server?.notes?.payDay
                  ? tr(`оплата ${server.notes.payDay}-го`, `billing on day ${server.notes.payDay}`)
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : t.path === 'updates' && m?.rebootRequired
              ? tr('Нужна перезагрузка', 'Reboot required')
              : t.path === 'disk' && disk != null && disk >= 85
                ? tr(
                    `Занято ${Math.round(disk)}% — пора почистить`,
                    `${Math.round(disk)}% used — time to clean up`,
                  )
                : t.hint
        }
        onOpen={(t) =>
          t.path === 'snippets'
            ? router.push({ pathname: '/snippets', params: { servers: server.id } })
            : router.push(`/server/${server.id}/${t.path}` as Href)
        }
      />

      <AgentCard server={server} onChange={setAgent} />

      {supports(platform, 'key-login') && <KeyLoginSection server={server} />}

      <MaintenanceSection serverId={server.id} />
      <RebootSection server={server} />

      {m && (
        <ListSection header={tr('Система', 'System')} plain>
          <InfoRow label={tr('Хост', 'Host')} value={privacy.host(m.hostname)} />
          <InfoRow label={tr('ОС', 'OS')} value={platform?.pretty || m.platform} />
          {platform && platform.family !== 'windows' && (
            <InfoRow
              label={tr('Система', 'System')}
              value={[platform.arch, platform.init, platform.pm, platform.busybox ? 'BusyBox' : '']
                .filter(Boolean)
                .join(' · ')}
            />
          )}
          <InfoRow label={tr('Процессор', 'CPU')} value={m.cpu.model || '—'} />
          <InfoRow label={tr('Без перезагрузки', 'Uptime')} value={formatUptime(m.uptime)} />
          <InfoRow
            label={tr('Источник данных', 'Data source')}
            value={
              m.viaAgent ? tr('агент smagent', 'smagent agent') : tr('файлы /proc', '/proc files')
            }
          />
          <InfoRow
            label={tr('Обновлено', 'Updated')}
            value={new Date(m.timestamp).toLocaleTimeString(locale)}
          />
        </ListSection>
      )}

      <ListSection>
        <ListRow
          icon={{ ios: 'trash.fill', android: 'delete', web: 'delete' }}
          iconColor={theme.danger}
          title={tr('Удалить сервер', 'Delete server')}
          titleColor={theme.danger}
          onPress={onDelete}
        />
      </ListSection>
    </Screen>
  );
}

function Gauge({
  label,
  value,
  detail,
  onPress,
}: {
  label: string;
  value: number | null;
  detail: string;
  /** Opens what uses it: processes, the disk. */
  onPress?: () => void;
}) {
  const levelColor = useLevelColor();
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      style={({ pressed }) => [styles.gauge, pressed && { opacity: 0.6 }]}>
      <Ring label={label} value={value} color={levelColor(value ?? 0)} size={76} stroke={7} />
      <ThemedText
        type="small"
        themeColor="textSecondary"
        style={styles.gaugeDetail}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.8}>
        {detail}
      </ThemedText>
    </Pressable>
  );
}

/**
 * Load average: how many processes on average wanted the CPU over the last
 * 1, 5 and 15 minutes. Compared to the number of cores: load = cores means
 * the CPU is fully busy, above that processes wait in a queue.
 */
function LoadBlock({ load, cores }: { load: [number, number, number]; cores: number }) {
  const theme = useTheme();
  const levelColor = useLevelColor();
  const perCore = (l: number) => (cores > 0 ? (l / cores) * 100 : 0);
  const now = perCore(load[0]);
  const summary =
    now >= 100
      ? tr('перегрузка: очередь к CPU', 'overloaded')
      : now >= 75
        ? tr('высокая', 'high')
        : now >= 30
          ? tr('умеренная', 'moderate')
          : tr('CPU почти свободен', 'CPU almost idle');
  const explain = () =>
    Alert.alert(
      tr('Средняя нагрузка', 'Load average'),
      tr(
        `Среднее число процессов, которые выполнялись или ждали процессор. У сервера ${formatCores(cores)}: значение до ${cores} — норма, выше — процессы встают в очередь.`,
        `Average number of processes running or waiting for the CPU. The server has ${formatCores(cores)}: up to ${cores} is normal, above that processes queue up.`,
      ),
    );
  return (
    <Pressable
      onPress={explain}
      accessibilityRole="button"
      style={({ pressed }) => [styles.loadRow, pressed && { opacity: 0.6 }]}>
      <View style={styles.loadText}>
        <View style={styles.loadTitle}>
          <ThemedText type="smallBold" style={styles.blockTitle}>
            {tr('Нагрузка', 'Load')}
          </ThemedText>
          <SymbolView
            name={{ ios: 'info.circle', android: 'info', web: 'info' }}
            size={13}
            tintColor={theme.textSecondary}
          />
        </View>
        <ThemedText type="small" style={[styles.loadLabel, { color: levelColor(now) }]}>
          {summary}
        </ThemedText>
      </View>
      {[tr('1 мин', '1 min'), tr('5 мин', '5 min'), tr('15 мин', '15 min')].map((label, i) => (
        <View key={label} style={styles.loadCol}>
          <ThemedText style={[styles.loadValue, { color: levelColor(perCore(load[i])) }]}>
            {formatNumber(load[i], 2)}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" style={styles.loadLabel}>
            {label}
          </ThemedText>
        </View>
      ))}
    </Pressable>
  );
}

function ChartCard({
  title,
  value,
  values,
  color,
  minutes,
  fullScale,
}: {
  title: string;
  value: number | null;
  values: number[];
  color: string;
  minutes: number;
  fullScale?: boolean;
}) {
  const theme = useTheme();
  // No sample yet: placeholders instead of an empty chart and a dash.
  const waiting = value == null && values.length === 0;
  return (
    <View style={[styles.card, styles.chart, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.chartHead}>
        <View>
          <ThemedText type="smallBold" style={styles.chartTitle}>
            {title}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" style={styles.chartSub}>
            {tr(`за ${minutes} мин`, `last ${minutes} min`)}
          </ThemedText>
        </View>
        {waiting ? (
          <Skeleton width={46} height={22} />
        ) : (
          <ThemedText style={[styles.chartValue, { color }]}>
            {value == null ? '—' : `${Math.round(value)}%`}
          </ThemedText>
        )}
      </View>
      {waiting ? (
        <Skeleton height={48} radius={8} />
      ) : (
        <LineChart
          values={values}
          slots={HISTORY}
          height={48}
          color={color}
          fullScale={fullScale}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  embeddedHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  embeddedTitle: { flex: 1 },
  missing: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  headerAction: { fontSize: 15, lineHeight: 20, fontWeight: '500', paddingHorizontal: 4 },
  card: { borderRadius: 16, padding: 16, gap: 10, overflow: 'hidden' },
  accent: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 4 },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  pillText: { fontSize: 13, lineHeight: 18, fontWeight: '600', fontVariant: ['tabular-nums'] },
  agentTag: { fontSize: 12, lineHeight: 16 },
  errorBox: { borderRadius: 12, padding: Spacing.two + 4, gap: 2 },
  rings: { flexDirection: 'row', justifyContent: 'space-between' },
  ringsTop: { marginTop: 8 },
  charts: { flexDirection: 'row', gap: 12 },
  chart: { flex: 1 },
  gauge: { flex: 1, alignItems: 'center', gap: 2 },
  gaugeDetail: { fontSize: 11, lineHeight: 14, fontVariant: ['tabular-nums'] },
  divider: { height: StyleSheet.hairlineWidth },
  loadBlock: { gap: 8 },
  blockTitle: { fontSize: 15, lineHeight: 20 },
  loadRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  loadText: { flex: 1, gap: 1 },
  loadTitle: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  loadCol: { alignItems: 'center', gap: 1, minWidth: 40 },
  loadValue: { fontSize: 16, lineHeight: 20, fontWeight: '700', fontVariant: ['tabular-nums'] },
  loadLabel: { fontSize: 12, lineHeight: 16 },
  swapRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 8,
  },
  swapText: { fontSize: 13, lineHeight: 18, flexShrink: 1, textAlign: 'right' },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 3 },
  chartHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  chartTitle: { fontSize: 15, lineHeight: 20 },
  chartSub: { fontSize: 12, lineHeight: 16 },
  chartValue: { fontSize: 20, lineHeight: 24, fontWeight: '700', fontVariant: ['tabular-nums'] },
});

function MoreButton({ onPress }: { onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      hitSlop={8}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={tr('Действия с сервером', 'Server actions')}
      style={({ pressed }) => pressed && { opacity: 0.5 }}>
      <SymbolView
        name={{ ios: 'ellipsis', android: 'more_vert', web: 'more_vert' }}
        size={20}
        weight="semibold"
        tintColor={theme.text}
      />
    </Pressable>
  );
}
