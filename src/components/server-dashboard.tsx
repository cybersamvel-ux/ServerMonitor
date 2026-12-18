import { tr, locale } from '@/lib/i18n';
import { router, Stack, type Href } from 'expo-router';
import { type SymbolViewProps } from 'expo-symbols';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';

import { AgentCard } from '@/components/agent-card';
import { supports, type Feature } from '@/lib/capabilities';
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

const BASIC_TOOLS: {
  path: string;
  title: string;
  hint: string;
  color: string;
  icon: SymbolViewProps['name'];
}[] = [
  {
    path: 'notes',
    title: tr('Группа, метки, заметки', 'Group, tags, notes'),
    hint: tr('Провайдер, тариф, день оплаты', 'Provider, plan, billing day'),
    color: '#FFCC00',
    icon: { ios: 'note.text', android: 'sticky_note_2', web: 'sticky_note_2' },
  },
  {
    path: 'syslog',
    title: tr('Логи сервера', 'Server logs'),
    hint: tr('Журнал системы, входы, ядро', 'System journal, logins, kernel'),
    color: '#34C759',
    icon: { ios: 'doc.text.magnifyingglass', android: 'article', web: 'article' },
  },
  {
    path: 'traffic',
    title: tr('Трафик', 'Traffic'),
    hint: tr('Скорость сети, соединения', 'Network speed, connections'),
    color: '#5AC8FA',
    icon: { ios: 'arrow.up.arrow.down', android: 'swap_vert', web: 'swap_vert' },
  },
  {
    path: 'sites',
    title: tr('Сайты', 'Sites'),
    hint: tr('Открываются ли, раз в минуту', 'Are they up, checked every minute'),
    color: '#34C759',
    icon: { ios: 'globe', android: 'public', web: 'public' },
  },
  {
    path: 'processes',
    title: tr('Процессы', 'Processes'),
    hint: tr('Кто грузит CPU и память', 'What uses CPU and memory'),
    color: '#FF2D55',
    icon: { ios: 'cpu.fill', android: 'memory', web: 'memory' },
  },
  {
    path: 'files',
    title: tr('Файлы и конфиги', 'Files & configs'),
    hint: tr(
      'Папки, скачать, загрузить, правка конфигов',
      'Folders, download, upload, edit configs',
    ),
    color: '#007AFF',
    icon: { ios: 'folder.fill', android: 'folder', web: 'folder' },
  },
  {
    path: 'snippets',
    title: tr('Команды', 'Commands'),
    hint: tr('Сохранённые команды, запуск на серверах', 'Saved commands, run on servers'),
    color: '#34C759',
    icon: { ios: 'terminal.fill', android: 'terminal', web: 'terminal' },
  },
  {
    path: 'terminal',
    title: tr('Терминал', 'Terminal'),
    hint: tr('Интерактивная консоль SSH', 'Interactive SSH console'),
    color: '#1C1C1E',
    icon: { ios: 'apple.terminal.fill', android: 'terminal', web: 'terminal' },
  },
  {
    path: 'schedule',
    title: tr('Расписание', 'Schedule'),
    hint: tr('Cron и таймеры systemd', 'Cron and systemd timers'),
    color: '#5856D6',
    icon: { ios: 'calendar.badge.clock', android: 'event_repeat', web: 'event_repeat' },
  },
  {
    path: 'disk',
    title: tr('Диск', 'Disk'),
    hint: tr('Что занимает место, очистка', 'Disk usage, cleanup'),
    color: '#FF9500',
    icon: { ios: 'internaldrive.fill', android: 'storage', web: 'storage' },
  },
  {
    path: 'updates',
    title: tr('Обновления', 'Updates'),
    hint: tr('Пакеты, обновления безопасности', 'Packages, security updates'),
    color: '#007AFF',
    icon: { ios: 'arrow.down.app.fill', android: 'system_update_alt', web: 'system_update_alt' },
  },
  {
    path: 'ssl',
    title: tr('SSL-сертификаты', 'SSL certificates'),
    hint: tr('Срок действия, автопродление', 'Expiry, auto-renewal'),
    color: '#30B0C7',
    icon: { ios: 'lock.fill', android: 'lock', web: 'lock' },
  },
  {
    path: 'webserver',
    title: tr('Веб-сервер', 'Web server'),
    hint: tr(
      'nginx, Apache, Caddy: сайты, конфиг, ошибки',
      'nginx, Apache, Caddy: sites, config, errors',
    ),
    color: '#34C759',
    icon: { ios: 'server.rack', android: 'dns', web: 'dns' },
  },
  {
    path: 'apps',
    title: tr('Проекты', 'Projects'),
    hint: tr(
      'Node, Python, Go из папки — на своих портах',
      'Node, Python, Go from a folder — on their own ports',
    ),
    color: '#AF52DE',
    icon: { ios: 'shippingbox.fill', android: 'deployed_code', web: 'deployed_code' },
  },
  {
    path: 'langs',
    title: tr('Языки и версии', 'Languages'),
    hint: tr(
      'Node, Python, Go, Rust, Java, .NET, PHP: версии и основная',
      'Node, Python, Go, Rust, Java, .NET, PHP: versions and the main one',
    ),
    color: '#FF2D55',
    icon: { ios: 'chevron.left.forwardslash.chevron.right', android: 'code', web: 'code' },
  },
  {
    path: 'ports',
    title: tr('Карта портов', 'Port map'),
    hint: tr('Кто слушает порты, домены, доступ снаружи', 'Who listens, domains, outside access'),
    color: '#0A84FF',
    icon: { ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' },
  },
  {
    path: 'domains',
    title: tr('Домены', 'Domains'),
    hint: tr('DNS и срок регистрации', 'DNS and registration expiry'),
    color: '#5856D6',
    icon: { ios: 'network', android: 'language', web: 'language' },
  },
  {
    path: 'databases',
    title: tr('Базы данных', 'Databases'),
    hint: 'PostgreSQL, MySQL, Redis',
    color: '#FF9500',
    icon: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
  },
  {
    path: 'git',
    title: 'GitHub / GitLab',
    hint: tr('Вход, репозитории, pull, CI', 'Login, repositories, pull, CI'),
    color: '#24292F',
    icon: { ios: 'arrow.triangle.branch', android: 'fork_right', web: 'fork_right' },
  },
  {
    path: 'wp',
    title: 'WordPress',
    hint: tr('Обновления, плагины, безопасность, бэкапы', 'Updates, plugins, security, backups'),
    color: '#21759B',
    icon: { ios: 'w.circle.fill', android: 'language', web: 'language' },
  },
  {
    path: 'k8s',
    title: 'Kubernetes',
    hint: tr('Поды, деплойменты, Helm, k3s', 'Pods, deployments, Helm, k3s'),
    color: '#326CE5',
    icon: { ios: 'helm', android: 'sailing', web: 'sailing' },
  },
  {
    path: 'panel',
    title: tr('Панель хостинга', 'Hosting panel'),
    hint: tr(
      'ISPmanager, Hestia, FASTPANEL, cPanel, Plesk…',
      'ISPmanager, Hestia, FASTPANEL, cPanel, Plesk…',
    ),
    color: '#FF6C2C',
    icon: { ios: 'square.grid.3x3.fill', android: 'dashboard', web: 'dashboard' },
  },
  {
    path: 'runtimes',
    title: tr('Среды запуска', 'Runtimes'),
    hint: tr(
      'PM2, Supervisor, Podman, LXD, Proxmox, Laravel, Django…',
      'PM2, Supervisor, Podman, LXD, Proxmox, Laravel, Django…',
    ),
    color: '#2B037A',
    icon: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
  },
  {
    path: 'tunnel',
    title: tr('Туннель', 'Tunnel'),
    hint: tr('Открыть веб-панель без публичного порта', 'Open a web panel without a public port'),
    color: '#5856D6',
    icon: { ios: 'arrow.left.arrow.right.circle.fill', android: 'swap_horiz', web: 'swap_horiz' },
  },
  {
    path: 'security',
    title: tr('Безопасность', 'Security'),
    hint: tr('Аудит SSH, обновлений, учётных записей', 'Audit of SSH, updates, accounts'),
    color: '#34C759',
    icon: { ios: 'checkmark.shield.fill', android: 'verified_user', web: 'verified_user' },
  },
  {
    path: 'users',
    title: tr('Пользователи', 'Users'),
    hint: tr('Учётные записи, sudo, ключи', 'Accounts, sudo, keys'),
    color: '#AF52DE',
    icon: { ios: 'person.2.fill', android: 'group', web: 'group' },
  },
  {
    path: 'logins',
    title: tr('Кто заходил', 'Logins'),
    hint: tr('Сессии, входы, попытки взлома', 'Sessions, logins, break-in attempts'),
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
    hint: tr('Контейнеры и логи', 'Containers and logs'),
    color: '#0A84FF',
    icon: { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' },
  },
  {
    path: 'network',
    title: tr('Порты и файрвол', 'Ports & firewall'),
    hint: tr('Открытые порты, правила ufw', 'Open ports, ufw rules'),
    color: '#FF9500',
    icon: { ios: 'network.badge.shield.half.filled', android: 'shield', web: 'shield' },
  },
  {
    path: 'services',
    title: tr('Сервисы', 'Services'),
    hint: 'systemd',
    color: '#8E8E93',
    icon: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
  },
  {
    path: 'swap',
    title: 'Swap',
    hint: tr('Файл подкачки, swappiness', 'Swap file, swappiness'),
    color: '#AF52DE',
    icon: { ios: 'memorychip.fill', android: 'memory', web: 'memory' },
  },
  {
    path: 'report',
    title: tr('История и отчёт', 'History & report'),
    hint: tr('Графики за месяц, аптайм, пики', 'Monthly charts, uptime, peaks'),
    color: '#30B0C7',
    icon: { ios: 'chart.xyaxis.line', android: 'monitoring', web: 'monitoring' },
  },
  {
    path: 'alerts',
    title: tr('Алерты', 'Alerts'),
    hint: tr('Правила и уведомления', 'Rules and notifications'),
    color: '#FF3B30',
    icon: { ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' },
  },
];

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
          <Pressable
            hitSlop={8}
            onPress={() => router.push({ pathname: '/add-server', params: { id: server.id } })}>
            <ThemedText style={[styles.headerAction, { color: theme.accent }]}>
              {tr('Изменить', 'Edit')}
            </ThemedText>
          </Pressable>
        </View>
      ) : (
        <Stack.Screen
          options={{
            title: server.name,
            headerRight: () => (
              <Pressable
                hitSlop={8}
                onPress={() => router.push({ pathname: '/add-server', params: { id: server.id } })}>
                <ThemedText style={[styles.headerAction, { color: theme.accent }]}>
                  {tr('Изменить', 'Edit')}
                </ThemedText>
              </Pressable>
            ),
          }}
        />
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
            label={tr('Диск', 'Disk')}
            value={disk}
            detail={m?.disk ? `${formatBytes(m.disk.used)} / ${formatBytes(m.disk.total)}` : ' '}
          />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        {m ? (
          <LoadBlock load={m.load} cores={m.cpu.cores} />
        ) : (
          // First metrics on their way: keep the block's place.
          <View style={styles.loadBlock}>
            <Skeleton width="45%" height={14} />
            <View style={styles.loadCols}>
              {[0, 1, 2].map((i) => (
                <View key={i} style={styles.loadCol}>
                  <Skeleton width={44} height={20} />
                  <Skeleton width={52} height={11} />
                </View>
              ))}
            </View>
            <Skeleton height={11} />
            <Skeleton width="70%" height={11} />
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
        title={tr('Память', 'Memory')}
        value={ram}
        values={memHistory}
        color={levelColor(ram ?? 0)}
        caption={
          m
            ? tr(
                `${formatBytes(m.memory.used)} из ${formatBytes(m.memory.total)}`,
                `${formatBytes(m.memory.used)} of ${formatBytes(m.memory.total)}`,
              )
            : undefined
        }
        fullScale
        minutes={historyMinutes}
      />

      {/* Management: shell tools always, agent tools once it's installed */}
      <ListSection header={tr('Управление', 'Management')}>
        {[...BASIC_TOOLS, ...(agent?.installed ? TOOLS : [])]
          .filter((t) => supports(platform, t.path as Feature))
          .map((t) => (
            <ListRow
              key={t.path}
              icon={t.icon}
              iconColor={t.color}
              title={t.title}
              subtitle={
                t.path === 'notes' &&
                (server?.group || server?.tags?.length || server?.notes?.provider)
                  ? [
                      server?.group,
                      server?.tags?.join(', '),
                      server?.notes?.provider,
                      server?.notes?.payDay
                        ? tr(
                            `оплата ${server.notes.payDay}-го`,
                            `billing on day ${server.notes.payDay}`,
                          )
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
      ? tr('перегрузка: процессы ждут в очереди', 'overloaded: processes are queued')
      : now >= 75
        ? tr('высокая нагрузка', 'high load')
        : now >= 30
          ? tr('умеренная нагрузка', 'moderate load')
          : tr('процессор почти свободен', 'CPU almost idle');
  return (
    <View style={styles.loadBlock}>
      <View style={styles.swapRow}>
        <ThemedText type="smallBold" style={styles.blockTitle}>
          {tr('Средняя нагрузка', 'Load average')}
        </ThemedText>
        <ThemedText type="small" style={[styles.swapText, { color: levelColor(now) }]}>
          {summary}
        </ThemedText>
      </View>
      <View style={styles.loadCols}>
        {[tr('за 1 мин', '1 min'), tr('за 5 мин', '5 min'), tr('за 15 мин', '15 min')].map(
          (label, i) => (
            <View key={label} style={styles.loadCol}>
              <ThemedText style={[styles.loadValue, { color: levelColor(perCore(load[i])) }]}>
                {formatNumber(load[i], 2)}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.loadLabel}>
                {label}
              </ThemedText>
            </View>
          ),
        )}
      </View>
      <ThemedText type="small" themeColor="textSecondary" style={styles.loadHint}>
        {tr(
          `Среднее число процессов, которые выполнялись или ждали процессор. У сервера ${formatCores(cores)}: значение до ${cores} — норма, выше — процессы встают в очередь.`,
          `Average number of processes running or waiting for the CPU. The server has ${formatCores(cores)}: up to ${cores} is normal, above that processes queue up.`,
        )}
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
  // No sample yet: placeholders instead of an empty chart and a dash.
  const waiting = value == null && values.length === 0;
  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.chartHead}>
        <View>
          <ThemedText type="smallBold" style={styles.chartTitle}>
            {title}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" style={styles.chartSub}>
            {tr(`последние ${minutes} мин`, `last ${minutes} min`)}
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
        <Skeleton height={72} radius={8} />
      ) : (
        <LineChart
          values={values}
          slots={HISTORY}
          height={72}
          color={color}
          fullScale={fullScale}
        />
      )}
      {waiting && caption === undefined ? (
        <Skeleton width="55%" height={12} />
      ) : caption ? (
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
