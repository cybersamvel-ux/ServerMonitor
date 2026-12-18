import { Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { Pressable, Share, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { LineChart } from '@/components/line-chart';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import type { AlertEvent } from '@/lib/alerts';
import {
  HISTORY_MIN_AGENT,
  PERIODS,
  coverage,
  duration,
  eventCounts,
  eventsTruncated,
  reportText,
  uptimeColor,
  when,
  type History,
} from '@/lib/history';
import { formatBytes } from '@/lib/metrics';
import { useServer } from '@/lib/servers';
import { isEn, pl, tr } from '@/lib/i18n';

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
  const fromMs = h ? (h.now - p.hours * 3600) * 1000 : 0;
  const events = h ? eventCounts(ev.data ?? [], fromMs) : [];
  const eventsPartial = !!h && eventsTruncated(ev.data ?? [], fromMs);
  const cover = h && s ? coverage(s, h.now, p.hours) : 0;

  const share = () => {
    if (!s || !server) return;
    Share.share({ message: reportText(server.name, p.title, s, events, eventsPartial) });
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
              <Pressable
                hitSlop={8}
                onPress={share}
                accessibilityLabel={tr('Поделиться отчётом', 'Share report')}>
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
          error={tr(
            `История хранится в агенте ${HISTORY_MIN_AGENT} и новее — обновите агент, и он начнёт её собирать.`,
            `History requires agent ${HISTORY_MIN_AGENT} or later — update the agent and it will start collecting it.`,
          )}
        />
      )}
      <ErrorText error={q.error} />
      {ok && q.loading && !h && <ScreenSkeleton card={160} sections={[4]} />}

      {h && s && !s.from && (
        <ListSection
          footer={tr(
            'Агент записывает точку раз в 5 минут и хранит 31 день. Первые данные появятся через несколько минут.',
            'The agent records a point every 5 minutes and keeps 31 days. The first data will appear in a few minutes.',
          )}>
          <ListRow
            icon={{ ios: 'clock', android: 'schedule', web: 'schedule' }}
            iconColor="#8E8E93"
            title={tr('Истории пока нет', 'No history yet')}
          />
        </ListSection>
      )}

      {h && s && !!s.from && (
        <>
          {cover < 0.95 && (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                `Данные с ${when(s.from)} — агент начал собирать историю позже начала периода.`,
                `Data since ${when(s.from)} — the agent started collecting history after the period began.`,
              )}
            </ThemedText>
          )}

          <ListSection header={tr('Доступность', 'Availability')}>
            <ListRow
              icon={{ ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }}
              iconColor={uptimeColor(s.uptimePct)}
              title={`${s.uptimePct.toFixed(2).replace('.', isEn ? '.' : ',')}%`}
              subtitle={
                s.downtimes.length
                  ? tr(
                      `простоев: ${s.downtimes.length}, всего ${duration(
                        s.downtimes.reduce((a, d) => a + d.to - d.from, 0),
                      )}`,
                      `downtime events: ${s.downtimes.length}, total ${duration(
                        s.downtimes.reduce((a, d) => a + d.to - d.from, 0),
                      )}`,
                    )
                  : tr('без простоев', 'no downtime')
              }
            />
            {s.downtimes.slice(-5).map((d) => (
              <ListRow
                key={d.from}
                icon={{ ios: 'bolt.slash.fill', android: 'power_off', web: 'power_off' }}
                iconColor="#FF3B30"
                title={when(d.from)}
                subtitle={tr(
                  `нет данных ${duration(d.to - d.from)} — сервер или агент были выключены`,
                  `no data for ${duration(d.to - d.from)} — the server or agent was off`,
                )}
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
                title={tr('Перезагрузка', 'Reboot')}
                subtitle={when(b)}
              />
            ))}
          </ListSection>

          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            {chart(
              'CPU',
              pts.map((x) => x[1]),
              '#0A84FF',
              tr(
                `ср. ${s.cpuAvg}% · пик ${s.cpuPeak.v}%`,
                `avg ${s.cpuAvg}% · peak ${s.cpuPeak.v}%`,
              ),
            )}
            {chart(
              tr('Память', 'Memory'),
              pts.map((x) => x[3]),
              '#AF52DE',
              tr(
                `ср. ${s.memAvg}% · пик ${s.memPeak.v}%`,
                `avg ${s.memAvg}% · peak ${s.memPeak.v}%`,
              ),
            )}
            {chart(
              tr('Нагрузка', 'Load'),
              pts.map((x) => x[5]),
              '#FF9500',
              tr(`пик ${s.loadPeak.v}`, `peak ${s.loadPeak.v}`),
              false,
            )}
            {chart(
              tr('Диск /', 'Disk /'),
              pts.map((x) => x[4]),
              '#34C759',
              `${s.diskFrom}% → ${s.diskTo}%`,
            )}
            {chart(
              tr('Трафик ↓', 'Traffic ↓'),
              pts.map((x) => x[6]),
              '#30B0C7',
              `${formatBytes(s.rxBytes)} · ↑ ${formatBytes(s.txBytes)}`,
              false,
            )}
          </View>

          <ListSection header={tr('Пики', 'Peaks')}>
            <ListRow
              icon={{ ios: 'cpu', android: 'memory', web: 'memory' }}
              iconColor="#0A84FF"
              title={`CPU ${s.cpuPeak.v}%`}
              subtitle={when(s.cpuPeak.ts)}
            />
            <ListRow
              icon={{ ios: 'memorychip.fill', android: 'memory', web: 'memory' }}
              iconColor="#AF52DE"
              title={`${tr('Память', 'Memory')} ${s.memPeak.v}%`}
              subtitle={when(s.memPeak.ts)}
            />
            <ListRow
              icon={{ ios: 'gauge.with.dots.needle.67percent', android: 'speed', web: 'speed' }}
              iconColor="#FF9500"
              title={`${tr('Нагрузка', 'Load')} ${s.loadPeak.v}`}
              subtitle={when(s.loadPeak.ts)}
            />
          </ListSection>

          <ListSection
            header={tr('События', 'Events')}
            footer={
              eventsPartial
                ? tr(
                    'Агент хранит последние 200 событий — за этот период их было больше, показаны не все.',
                    'The agent keeps the last 200 events — there were more in this period, not all are shown.',
                  )
                : undefined
            }>
            {events.length ? (
              events
                .slice(0, 8)
                .map(([name, n]) => (
                  <ListRow
                    key={name}
                    icon={{ ios: 'bell.fill', android: 'notifications', web: 'notifications' }}
                    iconColor="#FF3B30"
                    title={name}
                    subtitle={`${n} ${pl(n, 'раз', 'раз', 'раз', 'time', 'times')}`}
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
                title={tr('Алертов не было', 'No alerts')}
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
