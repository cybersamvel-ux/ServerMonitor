import { router, Stack, useLocalSearchParams, type Href } from 'expo-router';
import { type SymbolViewProps } from 'expo-symbols';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';

import { AgentCard } from '@/components/agent-card';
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
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { confirmAction } from '@/components/ui';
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

const POLL_MS = 3000;

const BASIC_TOOLS: {
  path: string;
  title: string;
  hint: string;
  color: string;
  icon: SymbolViewProps['name'];
}[] = [
  {
    path: 'notes',
    title: 'Заметки и группы',
    hint: 'Провайдер, тариф, день оплаты',
    color: '#FFCC00',
    icon: { ios: 'note.text', android: 'sticky_note_2', web: 'sticky_note_2' },
  },
  {
    path: 'syslog',
    title: 'Логи сервера',
    hint: 'Журнал системы, входы, ядро',
    color: '#34C759',
    icon: { ios: 'doc.text.magnifyingglass', android: 'article', web: 'article' },
  },
  {
    path: 'traffic',
    title: 'Трафик',
    hint: 'Скорость сети, соединения',
    color: '#5AC8FA',
    icon: { ios: 'arrow.up.arrow.down', android: 'swap_vert', web: 'swap_vert' },
  },
  {
    path: 'sites',
    title: 'Сайты',
    hint: 'Открываются ли, раз в минуту',
    color: '#34C759',
    icon: { ios: 'globe', android: 'public', web: 'public' },
  },
  {
    path: 'processes',
    title: 'Процессы',
    hint: 'Кто грузит CPU и память',
    color: '#FF2D55',
    icon: { ios: 'cpu.fill', android: 'memory', web: 'memory' },
  },
  {
    path: 'files',
    title: 'Файлы и конфиги',
    hint: 'Папки, скачать, загрузить, правка конфигов',
    color: '#007AFF',
    icon: { ios: 'folder.fill', android: 'folder', web: 'folder' },
  },
  {
    path: 'snippets',
    title: 'Команды',
    hint: 'Сохранённые команды, запуск на серверах',
    color: '#34C759',
    icon: { ios: 'terminal.fill', android: 'terminal', web: 'terminal' },
  },
  {
    path: 'schedule',
    title: 'Расписание',
    hint: 'Cron и таймеры systemd',
    color: '#5856D6',
    icon: { ios: 'calendar.badge.clock', android: 'event_repeat', web: 'event_repeat' },
  },
  {
    path: 'disk',
    title: 'Диск',
    hint: 'Что занимает место, очистка',
    color: '#FF9500',
    icon: { ios: 'internaldrive.fill', android: 'storage', web: 'storage' },
  },
  {
    path: 'updates',
    title: 'Обновления',
    hint: 'Пакеты, обновления безопасности',
    color: '#007AFF',
    icon: { ios: 'arrow.down.app.fill', android: 'system_update_alt', web: 'system_update_alt' },
  },
  {
    path: 'ssl',
    title: 'SSL-сертификаты',
    hint: 'Срок действия, автопродление',
    color: '#30B0C7',
    icon: { ios: 'lock.fill', android: 'lock', web: 'lock' },
  },
  {
    path: 'webserver',
    title: 'Веб-сервер',
    hint: 'nginx, Apache, Caddy: сайты, конфиг, ошибки',
    color: '#34C759',
    icon: { ios: 'server.rack', android: 'dns', web: 'dns' },
  },
  {
    path: 'domains',
    title: 'Домены',
    hint: 'DNS и срок регистрации',
    color: '#5856D6',
    icon: { ios: 'network', android: 'language', web: 'language' },
  },
  {
    path: 'databases',
    title: 'Базы данных',
    hint: 'PostgreSQL, MySQL, Redis',
    color: '#FF9500',
    icon: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
  },
  {
    path: 'tunnel',
    title: 'Туннель',
    hint: 'Открыть веб-панель без публичного порта',
    color: '#5856D6',
    icon: { ios: 'arrow.left.arrow.right.circle.fill', android: 'swap_horiz', web: 'swap_horiz' },
  },
  {
    path: 'security',
    title: 'Безопасность',
    hint: 'Аудит SSH, обновлений, учётных записей',
    color: '#34C759',
    icon: { ios: 'checkmark.shield.fill', android: 'verified_user', web: 'verified_user' },
  },
  {
    path: 'users',
    title: 'Пользователи',
    hint: 'Учётные записи, sudo, ключи',
    color: '#AF52DE',
    icon: { ios: 'person.2.fill', android: 'group', web: 'group' },
  },
  {
    path: 'logins',
    title: 'Кто заходил',
    hint: 'Сессии, входы, попытки взлома',
    color: '#5856D6',
    icon: { ios: 'person.badge.key.fill', android: 'manage_accounts', web: 'manage_accounts' },
  },
];

const TOOLS: {
  path: string;
  title: string;
  hint: string;
  color: string;
  icon: SymbolViewProps['name'];
}[] = [
  {
    path: 'docker',
    title: 'Docker',
    hint: 'Контейнеры и логи',
    color: '#0A84FF',
    icon: { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' },
  },
  {
    path: 'network',
    title: 'Порты и файрвол',
    hint: 'Открытые порты, правила ufw',
    color: '#FF9500',
    icon: { ios: 'network.badge.shield.half.filled', android: 'shield', web: 'shield' },
  },
  {
    path: 'services',
    title: 'Сервисы',
    hint: 'systemd',
    color: '#8E8E93',
    icon: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
  },
  {
    path: 'swap',
    title: 'Swap',
    hint: 'Файл подкачки, swappiness',
    color: '#AF52DE',
    icon: { ios: 'memorychip.fill', android: 'memory', web: 'memory' },
  },
  {
    path: 'report',
    title: 'История и отчёт',
    hint: 'Графики за месяц, аптайм, пики',
    color: '#30B0C7',
    icon: { ios: 'chart.xyaxis.line', android: 'monitoring', web: 'monitoring' },
  },
  {
    path: 'alerts',
    title: 'Алерты',
    hint: 'Правила и уведомления',
    color: '#FF3B30',
    icon: { ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' },
  },
];

export default function ServerDashboard() {
  const { id } = useLocalSearchParams<{ id: string }>();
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

  if (!server) {
    return (
      <ThemedView style={styles.missing}>
        <Stack.Screen options={{ title: 'Не найден' }} />
        <ThemedText>Сервер не найден</ThemedText>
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
    ? 'Перезагрузка…'
    : status === 'online'
      ? `Онлайн${latency != null ? ` · ${latency} мс` : ''}`
      : status === 'offline'
        ? 'Нет связи'
        : 'Подключение…';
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
        'Удалить сервер?',
        `«${server.name}» и его пароль или ключ будут удалены с телефона. Агент на сервере останется.`,
        'Удалить',
      ))
    )
      return;
    removeServer(server.id);
    deleteSecret(server.id).catch(() => {});
    router.back();
  };

  return (
    <Screen
      refreshing={refreshing}
      onRefresh={async () => {
        setRefreshing(true);
        // Also re-read the installed agent and the latest release.
        agentChanged(server.id);
        await Promise.all([refreshServer(server.id), latestAgentVersion(true)]);
        setRefreshing(false);
      }}>
      <Stack.Screen
        options={{
          title: server.name,
          headerRight: () => (
            <Pressable
              hitSlop={8}
              onPress={() => router.push({ pathname: '/add-server', params: { id: server.id } })}>
              <ThemedText style={[styles.headerAction, { color: theme.accent }]}>
                Изменить
              </ThemedText>
            </Pressable>
          ),
        }}
      />

      {agentOutdated(
        agent?.installed ? agent.version : state.metrics?.agentVersion,
        latestAgent,
      ) && (
        <AgentUpdateBanner
          title={`Доступен агент ${latestAgent}`}
          subtitle={`На сервере ${agent?.installed ? agent.version : state.metrics?.agentVersion}. Обновление займёт несколько секунд.`}
          busy={updatingAgent ? 'Обновляю агент…' : null}
          onPress={async () => {
            setUpdatingAgent(true);
            const [r] = await updateAgents([server]);
            setUpdatingAgent(false);
            if (r?.outcome.kind === 'error') Alert.alert('Не удалось обновить', r.outcome.message);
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
              {agent.installed ? `агент v${agent.version}` : 'без агента'}
            </ThemedText>
          )}
        </View>
        <ThemedText type="code" themeColor="textSecondary" numberOfLines={1}>
          {privacy.address(server)}
        </ThemedText>
        {m && (
          <ThemedText type="small" themeColor="textSecondary">
            {m.platform} · без перезагрузки {formatUptime(m.uptime)}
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
            action={outcome.kind === 'reboot' ? 'Перезагрузить' : undefined}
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
              Экран обновится сам, когда сервер вернётся.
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
              Ключ сервера изменился
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Приложение не подключается к серверу, пока вы не сверите ключ. Нажмите, чтобы
              разобраться.
            </ThemedText>
          </Pressable>
        ) : (
          status === 'offline' && (
            <View style={[styles.errorBox, { backgroundColor: theme.backgroundSelected }]}>
              <ThemedText type="small" style={{ color: theme.danger }}>
                {error ? privacy.text(error) : 'Нет связи'}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {m ? 'Показаны последние полученные данные. ' : ''}Переподключение идёт
                автоматически.
              </ThemedText>
            </View>
          )
        )}
      </View>

      {/* Gauges */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.rings}>
          <Gauge label="CPU" value={cpu} detail={m ? formatCores(m.cpu.cores) : ' '} />
          <Gauge
            label="RAM"
            value={ram}
            detail={m ? `${formatBytes(m.memory.used)} / ${formatBytes(m.memory.total)}` : ' '}
          />
          <Gauge
            label="Диск"
            value={disk}
            detail={m?.disk ? `${formatBytes(m.disk.used)} / ${formatBytes(m.disk.total)}` : ' '}
          />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        {m && <LoadBlock load={m.load} cores={m.cpu.cores} />}
        {m?.swap && (
          <>
            <View style={[styles.divider, { backgroundColor: theme.border }]} />
            <View style={styles.swapRow}>
              <ThemedText type="smallBold" style={styles.blockTitle}>
                Swap
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.swapText}>
                {m.swap.total > 0
                  ? `занято ${formatBytes(m.swap.used)} из ${formatBytes(m.swap.total)}`
                  : 'не настроен'}
              </ThemedText>
            </View>
            {m.swap.total > 0 && (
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

      {/* History */}
      <ChartCard
        title="CPU"
        value={cpu}
        values={cpuHistory}
        color={levelColor(cpu ?? 0)}
        caption={m?.cpu.model}
        minutes={historyMinutes}
      />
      <ChartCard
        title="Память"
        value={ram}
        values={memHistory}
        color={levelColor(ram ?? 0)}
        caption={m ? `${formatBytes(m.memory.used)} из ${formatBytes(m.memory.total)}` : undefined}
        fullScale
        minutes={historyMinutes}
      />

      {/* Management: shell tools always, agent tools once it's installed */}
      <ListSection header="Управление">
        {[...BASIC_TOOLS, ...(agent?.installed ? TOOLS : [])].map((t) => (
          <ListRow
            key={t.path}
            icon={t.icon}
            iconColor={t.color}
            title={t.title}
            subtitle={
              t.path === 'notes' && (server?.tags?.length || server?.notes?.provider)
                ? [
                    server?.tags?.join(', '),
                    server?.notes?.provider,
                    server?.notes?.payDay ? `оплата ${server.notes.payDay}-го` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : t.path === 'updates' && m?.rebootRequired
                  ? 'Нужна перезагрузка'
                  : t.path === 'disk' && disk != null && disk >= 85
                    ? `Занято ${Math.round(disk)}% — пора почистить`
                    : t.hint
            }
            chevron
            onPress={() =>
              t.path === 'snippets'
                ? router.push({ pathname: '/snippets', params: { servers: server.id } })
                : router.push(`/server/${server.id}/${t.path}` as Href)
            }
          />
        ))}
      </ListSection>

      <AgentCard server={server} onChange={setAgent} />

      <KeyLoginSection server={server} />

      <MaintenanceSection serverId={server.id} />
      <RebootSection server={server} />

      {m && (
        <ListSection header="Система" plain>
          <InfoRow label="Хост" value={privacy.host(m.hostname)} />
          <InfoRow label="ОС" value={m.platform} />
          <InfoRow label="Процессор" value={m.cpu.model || '—'} />
          <InfoRow label="Без перезагрузки" value={formatUptime(m.uptime)} />
          <InfoRow label="Источник данных" value={m.viaAgent ? 'агент smagent' : 'файлы /proc'} />
          <InfoRow label="Обновлено" value={new Date(m.timestamp).toLocaleTimeString('ru-RU')} />
        </ListSection>
      )}

      <ListSection>
        <ListRow
          icon={{ ios: 'trash.fill', android: 'delete', web: 'delete' }}
          iconColor={theme.danger}
          title="Удалить сервер"
          titleColor={theme.danger}
          onPress={onDelete}
        />
      </ListSection>
    </Screen>
  );
}

function Gauge({ label, value, detail }: { label: string; value: number | null; detail: string }) {
  const levelColor = useLevelColor();
  return (
    <View style={styles.gauge}>
      <Ring label={label} value={value} color={levelColor(value ?? 0)} size={84} stroke={8} />
      <ThemedText
        type="small"
        themeColor="textSecondary"
        style={styles.gaugeDetail}
        numberOfLines={1}>
        {detail}
      </ThemedText>
    </View>
  );
}

/**
 * Load average: how many processes on average wanted the CPU over the last
 * 1, 5 and 15 minutes. Compared to the number of cores: load = cores means
 * the CPU is fully busy, above that processes wait in a queue.
 */
function LoadBlock({ load, cores }: { load: [number, number, number]; cores: number }) {
  const levelColor = useLevelColor();
  const perCore = (l: number) => (cores > 0 ? (l / cores) * 100 : 0);
  const now = perCore(load[0]);
  const summary =
    now >= 100
      ? 'перегрузка: процессы ждут в очереди'
      : now >= 75
        ? 'высокая нагрузка'
        : now >= 30
          ? 'умеренная нагрузка'
          : 'процессор почти свободен';
  return (
    <View style={styles.loadBlock}>
      <View style={styles.swapRow}>
        <ThemedText type="smallBold" style={styles.blockTitle}>
          Средняя нагрузка
        </ThemedText>
        <ThemedText type="small" style={[styles.swapText, { color: levelColor(now) }]}>
          {summary}
        </ThemedText>
      </View>
      <View style={styles.loadCols}>
        {(['за 1 мин', 'за 5 мин', 'за 15 мин'] as const).map((label, i) => (
          <View key={label} style={styles.loadCol}>
            <ThemedText style={[styles.loadValue, { color: levelColor(perCore(load[i])) }]}>
              {formatNumber(load[i], 2)}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary" style={styles.loadLabel}>
              {label}
            </ThemedText>
          </View>
        ))}
      </View>
      <ThemedText type="small" themeColor="textSecondary" style={styles.loadHint}>
        Среднее число процессов, которые выполнялись или ждали процессор. У сервера{' '}
        {formatCores(cores)}: значение до {cores} — норма, выше — процессы встают в очередь.
      </ThemedText>
    </View>
  );
}

function ChartCard({
  title,
  value,
  values,
  color,
  caption,
  minutes,
  fullScale,
}: {
  title: string;
  value: number | null;
  values: number[];
  color: string;
  caption?: string;
  minutes: number;
  fullScale?: boolean;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.chartHead}>
        <View>
          <ThemedText type="smallBold" style={styles.chartTitle}>
            {title}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" style={styles.chartSub}>
            последние {minutes} мин
          </ThemedText>
        </View>
        <ThemedText style={[styles.chartValue, { color }]}>
          {value == null ? '—' : `${Math.round(value)}%`}
        </ThemedText>
      </View>
      <LineChart values={values} slots={HISTORY} height={72} color={color} fullScale={fullScale} />
      {caption ? (
        <ThemedText
          type="small"
          themeColor="textSecondary"
          style={styles.chartSub}
          numberOfLines={1}>
          {caption}
        </ThemedText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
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
  gauge: { flex: 1, alignItems: 'center', gap: 2 },
  gaugeDetail: { fontSize: 11, lineHeight: 14, fontVariant: ['tabular-nums'] },
  divider: { height: StyleSheet.hairlineWidth },
  loadBlock: { gap: 8 },
  blockTitle: { fontSize: 15, lineHeight: 20 },
  loadCols: { flexDirection: 'row' },
  loadCol: { flex: 1, alignItems: 'center', gap: 1 },
  loadValue: { fontSize: 22, lineHeight: 28, fontWeight: '700', fontVariant: ['tabular-nums'] },
  loadLabel: { fontSize: 12, lineHeight: 16 },
  loadHint: { fontSize: 12, lineHeight: 16 },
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
  chartValue: { fontSize: 28, lineHeight: 32, fontWeight: '700', fontVariant: ['tabular-nums'] },
});
