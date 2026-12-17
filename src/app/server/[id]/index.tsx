import { router, Stack, useLocalSearchParams, type Href } from 'expo-router';
import { type SymbolViewProps } from 'expo-symbols';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { AgentCard } from '@/components/agent-card';
import { InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { LineChart } from '@/components/line-chart';
import { Ring } from '@/components/ring';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { confirmAction } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { AgentStatus } from '@/lib/agent';
import { useLevelColor, useSeverityColor } from '@/lib/levels';
import { formatBytes, formatUptime, percent } from '@/lib/metrics';
import { HISTORY, refreshServer, serverHealth, useServerMonitor } from '@/lib/monitor';
import { usePrivacy } from '@/lib/privacy';
import { deleteSecret } from '@/lib/secrets';
import { removeServer, useServer } from '@/lib/servers';

const POLL_MS = 3000;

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
  const [refreshing, setRefreshing] = useState(false);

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

  const statusText =
    status === 'online'
      ? `Онлайн${latency != null ? ` · ${latency} мс` : ''}`
      : status === 'offline'
        ? 'Нет связи'
        : 'Подключение…';
  const statusColor =
    status === 'online' ? theme.success : status === 'offline' ? theme.danger : theme.textSecondary;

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
        await refreshServer(server.id);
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
            {m.platform} · работает {formatUptime(m.uptime)}
          </ThemedText>
        )}
        {status === 'offline' && (
          <View style={[styles.errorBox, { backgroundColor: theme.backgroundSelected }]}>
            <ThemedText type="small" style={{ color: theme.danger }}>
              {error ? privacy.text(error) : 'Нет связи'}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {m ? 'Показаны последние полученные данные. ' : ''}Переподключение идёт автоматически.
            </ThemedText>
          </View>
        )}
      </View>

      {/* Gauges */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.rings}>
          <Gauge
            label="CPU"
            value={cpu}
            detail={m ? `${m.cpu.cores} ${m.cpu.cores === 1 ? 'ядро' : 'ядер'}` : ' '}
          />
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
        <View style={styles.miniStats}>
          <MiniStat
            label="Load 1 / 5 / 15"
            value={m ? m.load.map((l) => l.toFixed(2)).join('  ') : '—'}
          />
          <MiniStat
            label="Swap"
            value={
              m?.swap
                ? m.swap.total > 0
                  ? `${Math.round(swap ?? 0)}% · ${formatBytes(m.swap.total)}`
                  : 'нет'
                : '—'
            }
            color={swap != null ? levelColor(swap) : undefined}
          />
        </View>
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

      {/* Management */}
      {agent?.installed ? (
        <ListSection header="Управление">
          {TOOLS.map((t) => (
            <ListRow
              key={t.path}
              icon={t.icon}
              iconColor={t.color}
              title={t.title}
              subtitle={t.hint}
              chevron
              onPress={() => router.push(`/server/${server.id}/${t.path}` as Href)}
            />
          ))}
        </ListSection>
      ) : null}

      <AgentCard server={server} onChange={setAgent} />

      {m && (
        <ListSection header="Система" plain>
          <InfoRow label="Хост" value={privacy.host(m.hostname)} />
          <InfoRow label="ОС" value={m.platform} />
          <InfoRow label="Процессор" value={m.cpu.model || '—'} />
          <InfoRow label="Аптайм" value={formatUptime(m.uptime)} />
          <InfoRow label="Данные" value={m.viaAgent ? 'от агента smagent' : 'из /proc'} />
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

function MiniStat({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <View style={styles.miniStat}>
      <ThemedText type="small" themeColor="textSecondary" style={styles.miniLabel}>
        {label}
      </ThemedText>
      <ThemedText style={[styles.miniValue, color ? { color } : null]} numberOfLines={1}>
        {value}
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
            за {minutes} мин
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
  headerAction: { fontSize: 17, lineHeight: 22 },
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
  miniStats: { flexDirection: 'row', gap: Spacing.three },
  miniStat: { flex: 1, gap: 2 },
  miniLabel: { fontSize: 12, lineHeight: 16 },
  miniValue: { fontSize: 16, lineHeight: 21, fontWeight: '600', fontVariant: ['tabular-nums'] },
  chartHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  chartTitle: { fontSize: 15, lineHeight: 20 },
  chartSub: { fontSize: 12, lineHeight: 16 },
  chartValue: { fontSize: 28, lineHeight: 32, fontWeight: '700', fontVariant: ['tabular-nums'] },
});
