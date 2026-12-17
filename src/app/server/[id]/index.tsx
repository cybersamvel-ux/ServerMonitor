import { router, Stack, useLocalSearchParams, type Href } from 'expo-router';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { AgentCard } from '@/components/agent-card';
import { Button } from '@/components/button';
import { MetricBar, useLevelColor } from '@/components/metric-bar';
import { Screen } from '@/components/screen';
import { Sparkline } from '@/components/sparkline';
import { StatusDot, statusLabel } from '@/components/status-dot';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Card, SectionTitle, confirmAction } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { AgentStatus } from '@/lib/agent';
import { formatBytes, formatUptime, percent } from '@/lib/metrics';
import { useServerMonitor } from '@/lib/monitor';
import { deleteSecret } from '@/lib/secrets';
import { removeServer, useServer } from '@/lib/servers';
import { usePrivacy } from '@/lib/privacy';

const TOOLS = [
  { path: 'docker', title: 'Docker', hint: 'Контейнеры, логи' },
  { path: 'network', title: 'Сеть', hint: 'Порты, файрвол' },
  { path: 'swap', title: 'Swap', hint: 'Файл подкачки' },
  { path: 'services', title: 'Сервисы', hint: 'systemd' },
  { path: 'alerts', title: 'Алерты', hint: 'Правила, push' },
] as const;

export default function ServerDashboard() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const state = useServerMonitor(server?.id, 3000);
  const theme = useTheme();
  const levelColor = useLevelColor();
  const [agent, setAgent] = useState<AgentStatus | null>(null);
  const privacy = usePrivacy();

  if (!server) {
    return (
      <ThemedView style={styles.missing}>
        <Stack.Screen options={{ title: 'Не найден' }} />
        <ThemedText>Сервер не найден</ThemedText>
      </ThemedView>
    );
  }

  const { status, metrics: m, error, latency, cpuHistory, memHistory } = state;

  const onDelete = async () => {
    if (!(await confirmAction('Удалить сервер?', server.name, 'Удалить'))) return;
    removeServer(server.id);
    deleteSecret(server.id).catch(() => {});
    router.back();
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: server.name }} />
      <Card>
        <View style={styles.statusRow}>
          <StatusDot status={status} size={12} />
          <ThemedText type="smallBold">{statusLabel(status)}</ThemedText>
          {latency != null && status === 'online' && (
            <ThemedText type="small" themeColor="textSecondary">
              · {latency} мс
            </ThemedText>
          )}
        </View>
        <ThemedText type="code" themeColor="textSecondary">
          {privacy.address(server)}
        </ThemedText>
        {status === 'offline' && (
          <ThemedText type="small" style={{ color: theme.danger }}>
            {error && privacy.text(error)}
            {m ? ' — показаны последние полученные данные' : ''}
          </ThemedText>
        )}
      </Card>

      {m && (
        <>
          <View style={styles.grid}>
            <Stat label="Хост" value={privacy.host(m.hostname)} />
            <Stat label="Аптайм" value={formatUptime(m.uptime)} />
            <Stat label="Ядер" value={String(m.cpu.cores)} />
            <Stat label="Load avg" value={m.load.map((l) => l.toFixed(2)).join(' ')} />
          </View>

          <Card>
            <View style={styles.chartHeader}>
              <ThemedText type="smallBold">CPU</ThemedText>
              <ThemedText type="subtitle" style={{ color: levelColor(m.cpu.usage) }}>
                {m.cpu.usage.toFixed(0)}%
              </ThemedText>
            </View>
            <Sparkline values={cpuHistory} color={levelColor(m.cpu.usage)} />
            <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
              {m.cpu.model}
            </ThemedText>
          </Card>

          <Card>
            <View style={styles.chartHeader}>
              <ThemedText type="smallBold">Память</ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {formatBytes(m.memory.used)} / {formatBytes(m.memory.total)}
              </ThemedText>
            </View>
            <Sparkline values={memHistory} color={theme.accent} />
            <MetricBar label="Использовано" value={percent(m.memory.used, m.memory.total)} />
          </Card>

          <Card>
            {m.disk && (
              <MetricBar
                label="Диск /"
                value={percent(m.disk.used, m.disk.total)}
                detail={`${formatBytes(m.disk.used)} / ${formatBytes(m.disk.total)}`}
              />
            )}
            {m.swap && m.swap.total > 0 && (
              <MetricBar
                label="Swap"
                value={percent(m.swap.used, m.swap.total)}
                detail={`${formatBytes(m.swap.used)} / ${formatBytes(m.swap.total)}`}
              />
            )}
          </Card>
        </>
      )}

      <AgentCard server={server} onChange={setAgent} />

      {agent?.installed && (
        <>
          <SectionTitle>Управление</SectionTitle>
          <View style={styles.grid}>
            {TOOLS.map((t) => (
              <Pressable
                key={t.path}
                style={({ pressed }) => [styles.tool, pressed && styles.pressed]}
                onPress={() => router.push(`/server/${server.id}/${t.path}` as Href)}>
                <ThemedView type="backgroundElement" style={styles.toolInner}>
                  <ThemedText type="smallBold">{t.title}</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    {t.hint}
                  </ThemedText>
                </ThemedView>
              </Pressable>
            ))}
          </View>
        </>
      )}

      {m && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.footnote}>
          {m.platform} · {m.viaAgent ? 'через агент' : 'через /proc'} · обновлено{' '}
          {new Date(m.timestamp).toLocaleTimeString()}
        </ThemedText>
      )}

      <View style={styles.actions}>
        <Button
          title="Изменить"
          variant="secondary"
          onPress={() => router.push({ pathname: '/add-server', params: { id: server.id } })}
        />
        <Button title="Удалить" variant="danger" onPress={onDelete} />
      </View>
    </Screen>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <ThemedView type="backgroundElement" style={styles.stat}>
      <ThemedText type="small" themeColor="textSecondary">
        {label}
      </ThemedText>
      <ThemedText type="smallBold" numberOfLines={1}>
        {value}
      </ThemedText>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  missing: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  stat: {
    flexGrow: 1,
    flexBasis: '45%',
    borderRadius: Spacing.three,
    padding: Spacing.three,
    gap: Spacing.half,
  },
  tool: { flexGrow: 1, flexBasis: '45%' },
  toolInner: { borderRadius: Spacing.three, padding: Spacing.three, gap: Spacing.half },
  pressed: { opacity: 0.7 },
  chartHeader: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  footnote: { textAlign: 'center' },
  actions: { flexDirection: 'row', gap: Spacing.two, justifyContent: 'center' },
});
