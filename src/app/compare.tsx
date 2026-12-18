import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { AgentError, runAgent } from '@/lib/agent';
import { HISTORY_MIN_AGENT, PERIODS, uptimeColor, type History } from '@/lib/history';
import { formatBytes } from '@/lib/metrics';
import { useServers, type Server } from '@/lib/servers';
import { isEn, tr } from '@/lib/i18n';

type PeriodKey = (typeof PERIODS)[number]['key'];
type Sort = 'cpu' | 'mem' | 'disk' | 'uptime';
type Row = { server: Server; h: History | null; error?: string };

/** All servers side by side: average and peak load, memory, disk, availability. */
export default function CompareScreen() {
  const theme = useTheme();
  const { servers } = useServers();
  const [period, setPeriod] = useState<PeriodKey>('168');
  const [sort, setSort] = useState<Sort>('cpu');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [nonce, setNonce] = useState(0);
  const hours = PERIODS.find((p) => p.key === period)?.hours ?? 168;
  const ids = servers
    .filter((s) => s.host !== 'demo')
    .map((s) => s.id)
    .join(',');

  useEffect(() => {
    let alive = true;
    const list = servers.filter((s) => s.host !== 'demo');
    const t = setTimeout(() => setRows(null), 0);
    Promise.all(
      list.map(async (server): Promise<Row> => {
        try {
          const h = await runAgent<History>(server, ['history', String(hours), '--summary']);
          return { server, h };
        } catch (e) {
          const old =
            e instanceof AgentError && (e.code === 'BAD_ARGS' || e.code === 'NOT_INSTALLED');
          return {
            server,
            h: null,
            error: old
              ? tr(`нужен агент ${HISTORY_MIN_AGENT}+`, `requires agent ${HISTORY_MIN_AGENT}+`)
              : tr('не ответил', 'no response'),
          };
        }
      }),
    ).then((r) => alive && setRows(r));
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // servers changes identity on every store update; the id list is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, hours, nonce]);

  const value = (r: Row) => {
    const s = r.h?.summary;
    if (!s?.from) return -1;
    return sort === 'cpu'
      ? s.cpuAvg
      : sort === 'mem'
        ? s.memAvg
        : sort === 'disk'
          ? s.diskTo
          : 100 - s.uptimePct;
  };
  const sorted = [...(rows ?? [])].sort((a, b) => value(b) - value(a));
  const top = Math.max(1, ...sorted.map((r) => (sort === 'uptime' ? 0 : value(r))));

  return (
    <Screen refreshing={!rows && nonce > 0} onRefresh={() => setNonce((n) => n + 1)}>
      <SegmentedControl
        value={period}
        onChange={setPeriod}
        options={PERIODS.map((x) => ({ value: x.key, label: x.label }))}
      />
      <SegmentedControl
        value={sort}
        onChange={setSort}
        options={[
          { value: 'cpu', label: 'CPU' },
          { value: 'mem', label: tr('Память', 'Memory') },
          { value: 'disk', label: tr('Диск', 'Disk') },
          { value: 'uptime', label: tr('Простои', 'Downtime') },
        ]}
      />
      {!rows && <ScreenSkeleton sections={[5]} />}
      {rows && (
        <ListSection
          footer={tr(
            'Средние значения за период из истории агента (точка раз в 5 минут). Нажмите на сервер, чтобы открыть его отчёт.',
            'Period averages from the agent history (one point every 5 minutes). Tap a server to open its report.',
          )}>
          {sorted.map((r) => {
            const s = r.h?.summary;
            const has = !!s?.from;
            const v = value(r);
            return (
              <Pressable
                key={r.server.id}
                onPress={() => router.push(`/server/${r.server.id}/report`)}
                style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
                <View style={styles.head}>
                  <ThemedText style={styles.name} numberOfLines={1}>
                    {r.server.name}
                  </ThemedText>
                  {has && s && (
                    <ThemedText style={[styles.small, { color: uptimeColor(s.uptimePct) }]}>
                      {`${s.uptimePct.toFixed(2).replace('.', isEn ? '.' : ',')}%`}
                    </ThemedText>
                  )}
                </View>
                {has && s ? (
                  <>
                    {sort !== 'uptime' && (
                      <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
                        <View
                          style={[
                            styles.bar,
                            {
                              width: `${Math.max(2, (v / (sort === 'cpu' ? top : 100)) * 100)}%`,
                              backgroundColor:
                                v >= 80 ? theme.danger : v >= 60 ? theme.warning : theme.accent,
                            },
                          ]}
                        />
                      </View>
                    )}
                    <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                      {tr(
                        `CPU ${s.cpuAvg}% (пик ${s.cpuPeak.v}%) · RAM ${s.memAvg}% · диск ${s.diskTo}% · нагрузка до ${s.loadPeak.v}`,
                        `CPU ${s.cpuAvg}% (peak ${s.cpuPeak.v}%) · RAM ${s.memAvg}% · disk ${s.diskTo}% · load up to ${s.loadPeak.v}`,
                      )}
                    </ThemedText>
                    <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                      {`${s.downtimes.length ? tr(`простоев ${s.downtimes.length}`, `${s.downtimes.length} downtime ${s.downtimes.length === 1 ? 'event' : 'events'}`) : tr('без простоев', 'no downtime')} · ${tr('трафик', 'traffic')} ↓${formatBytes(s.rxBytes)} ↑${formatBytes(s.txBytes)}`}
                    </ThemedText>
                  </>
                ) : (
                  <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                    {r.error ?? tr('истории пока нет', 'no history yet')}
                  </ThemedText>
                )}
              </Pressable>
            );
          })}
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  row: { paddingHorizontal: 14, paddingVertical: 10, gap: 6 },
  head: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  name: { fontSize: 16, fontWeight: '600', flexShrink: 1 },
  small: { fontSize: 12, lineHeight: 16 },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  bar: { height: 6, borderRadius: 3 },
});
