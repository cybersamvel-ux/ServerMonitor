import { Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Pressable, Share, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { LineChart } from '@/components/line-chart';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import type { AlertEvent } from '@/lib/alerts';
import {
  HISTORY_MIN_AGENT,
  PERIODS,
  coverage,
  duration,
  eventCounts,
  reportText,
  uptimeColor,
  when,
  type History,
} from '@/lib/history';
import { formatBytes } from '@/lib/metrics';
import { useServer } from '@/lib/servers';

type PeriodKey = (typeof PERIODS)[number]['key'];

/** Long history: charts for a day / week / month and a report of the period. */
export default function ReportScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const server = useServer(id);
  const [period, setPeriod] = useState<PeriodKey>('168');
  const p = PERIODS.find((x) => x.key === period) ?? PERIODS[1];
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = agentAtLeast(version.data?.version, HISTORY_MIN_AGENT);
  const q = useAgentQuery<History>(ok ? id : undefined, ['history', String(p.hours)]);
  const ev = useAgentQuery<AlertEvent[]>(ok ? id : undefined, ['alerts', 'events']);
  const h = q.data;
  const s = h?.summary;
  const pts = h?.points ?? [];
  const events = h ? eventCounts(ev.data ?? [], (h.now - p.hours * 3600) * 1000) : [];
  const cover = h && s ? coverage(s, h.now, p.hours) : 0;

  const share = () => {
    if (!s || !server) return;
    Share.share({ message: reportText(server.name, p.label, s, events) });
  };

  const chart = (title: string, values: number[], color: string, right: string, full = true) => (
    <View style={styles.chart}>
      <View style={styles.chartHead}>
        <ThemedText style={styles.chartTitle}>{title}</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{right}</ThemedText>
      </View>
      <LineChart
        values={values}
        slots={Math.max(2, values.length)}
        height={60}
        color={color}
        fullScale={full}
      />
    </View>
  );

  return (
    <Screen refreshing={q.loading && !!h} onRefresh={q.refresh}>
      <Stack.Screen
        options={{
          headerRight: () =>
            s?.from ? (
              <Pressable hitSlop={8} onPress={share} accessibilityLabel="Поделиться отчётом">
                <SymbolView
                  name={{ ios: 'square.and.arrow.up', android: 'share', web: 'share' }}
                  size={20}
                  tintColor={theme.accent}
                />
              </Pressable>
            ) : null,
        }}
      />
      <SegmentedControl
        value={period}
        onChange={setPeriod}
        options={PERIODS.map((x) => ({ value: x.key, label: x.label }))}
      />
      {version.data && !ok && (
        <ErrorText
          error={`История хранится в агенте ${HISTORY_MIN_AGENT} и новее — обновите агент, и он начнёт её собирать.`}
        />
      )}
      <ErrorText error={q.error} />
      {ok && q.loading && !h && <ActivityIndicator style={styles.loader} />}

      {h && s && !s.from && (
        <ListSection footer="Агент записывает точку раз в 5 минут и хранит 31 день. Первые данные появятся через несколько минут.">
          <ListRow
            icon={{ ios: 'clock', android: 'schedule', web: 'schedule' }}
            iconColor="#8E8E93"
            title="Истории пока нет"
          />
        </ListSection>
      )}

      {h && s && !!s.from && (
        <>
          {cover < 0.95 && (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {`Данные с ${when(s.from)} — агент начал собирать историю позже начала периода.`}
            </ThemedText>
          )}

          <ListSection header="Доступность">
            <ListRow
              icon={{ ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }}
              iconColor={uptimeColor(s.uptimePct)}
              title={`${s.uptimePct.toFixed(2).replace('.', ',')}%`}
              subtitle={
                s.downtimes.length
                  ? `простоев: ${s.downtimes.length}, всего ${duration(
                      s.downtimes.reduce((a, d) => a + d.to - d.from, 0),
                    )}`
                  : 'без простоев'
              }
            />
            {s.downtimes.slice(-5).map((d) => (
              <ListRow
                key={d.from}
                icon={{ ios: 'bolt.slash.fill', android: 'power_off', web: 'power_off' }}
                iconColor="#FF3B30"
                title={when(d.from)}
                subtitle={`нет данных ${duration(d.to - d.from)} — сервер или агент были выключены`}
              />
            ))}
            {(s.boots ?? []).map((b) => (
              <ListRow
                key={`b${b}`}
                icon={{
                  ios: 'arrow.clockwise.circle.fill',
                  android: 'restart_alt',
                  web: 'restart_alt',
                }}
                iconColor="#FF9500"
                title="Перезагрузка"
                subtitle={when(b)}
              />
            ))}
          </ListSection>

          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            {chart(
              'CPU',
              pts.map((x) => x[1]),
              '#0A84FF',
              `ср. ${s.cpuAvg}% · пик ${s.cpuPeak.v}%`,
            )}
            {chart(
              'Память',
              pts.map((x) => x[3]),
              '#AF52DE',
              `ср. ${s.memAvg}% · пик ${s.memPeak.v}%`,
            )}
            {chart(
              'Нагрузка',
              pts.map((x) => x[5]),
              '#FF9500',
              `пик ${s.loadPeak.v}`,
              false,
            )}
            {chart(
              'Диск /',
              pts.map((x) => x[4]),
              '#34C759',
              `${s.diskFrom}% → ${s.diskTo}%`,
            )}
            {chart(
              'Трафик ↓',
              pts.map((x) => x[6]),
              '#30B0C7',
              `${formatBytes(s.rxBytes)} · ↑ ${formatBytes(s.txBytes)}`,
              false,
            )}
          </View>

          <ListSection header="Пики">
            <ListRow
              icon={{ ios: 'cpu', android: 'memory', web: 'memory' }}
              iconColor="#0A84FF"
              title={`CPU ${s.cpuPeak.v}%`}
              subtitle={when(s.cpuPeak.ts)}
            />
            <ListRow
              icon={{ ios: 'memorychip.fill', android: 'memory', web: 'memory' }}
              iconColor="#AF52DE"
              title={`Память ${s.memPeak.v}%`}
              subtitle={when(s.memPeak.ts)}
            />
            <ListRow
              icon={{ ios: 'gauge.with.dots.needle.67percent', android: 'speed', web: 'speed' }}
              iconColor="#FF9500"
              title={`Нагрузка ${s.loadPeak.v}`}
              subtitle={when(s.loadPeak.ts)}
            />
          </ListSection>

          <ListSection header="События">
            {events.length ? (
              events
                .slice(0, 8)
                .map(([name, n]) => (
                  <ListRow
                    key={name}
                    icon={{ ios: 'bell.fill', android: 'notifications', web: 'notifications' }}
                    iconColor="#FF3B30"
                    title={name}
                    subtitle={`${n} раз`}
                  />
                ))
            ) : (
              <ListRow
                icon={{
                  ios: 'checkmark.circle.fill',
                  android: 'check_circle',
                  web: 'check_circle',
                }}
                iconColor="#34C759"
                title="Алертов не было"
              />
            )}
          </ListSection>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  small: { fontSize: 12, lineHeight: 16 },
  card: { borderRadius: 16, padding: 14, gap: 16 },
  chart: { gap: 6 },
  chartHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 8,
  },
  chartTitle: { fontSize: 15, fontWeight: '600' },
});
