import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { FoldIcon, ListRow, ListSection } from '@/components/grouped-list';
import { HeaderActions } from '@/components/header-actions';
import { ReportChart } from '@/components/report-chart';
import { ReportShare } from '@/components/report-share';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import type { AlertEvent } from '@/lib/alerts';
import { HISTORY_MIN_AGENT, PERIODS, uptimeColor, when, type History } from '@/lib/history';
import { tr } from '@/lib/i18n';
import {
  buildReport,
  downtimeText,
  outageText,
  reportCharts,
  reportRange,
  times,
  uptimeText,
} from '@/lib/report';
import { useServer } from '@/lib/servers';

type PeriodKey = (typeof PERIODS)[number]['key'];

/** Downtime rows before «show all». */
const FEW = 4;

/** Long history: charts for a day / week / month and a report of the period to send. */
export default function ReportScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const server = useServer(id);
  const [period, setPeriod] = useState<PeriodKey>('168');
  const [sharing, setSharing] = useState(false);
  const [allOutages, setAllOutages] = useState(false);
  const p = PERIODS.find((x) => x.key === period) ?? PERIODS[1];
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = agentAtLeast(version.data?.version, HISTORY_MIN_AGENT);
  const q = useAgentQuery<History>(ok ? id : undefined, ['history', String(p.hours)]);
  const ev = useAgentQuery<AlertEvent[]>(ok ? id : undefined, ['alerts', 'events']);
  // Another period was chosen: the old one's numbers must not pass for it.
  const h = q.stale ? null : q.data;
  const events = ev.data;
  const name = server?.name ?? '';
  const clearedAt = server?.eventsClearedAt;
  const report = useMemo(
    () =>
      h?.summary.from
        ? buildReport({ name, hours: p.hours, title: p.title, history: h, events, clearedAt })
        : null,
    [h, name, p, events, clearedAt],
  );
  // Sent only once the alerts are known too, or the server has failed to give them.
  const ready = !!report && (!!events || !!ev.error);
  const error = version.error ?? q.error;

  return (
    <Screen
      refreshing={q.loading && !!h}
      onRefresh={() => {
        if (!ok) return version.refresh();
        q.refresh();
        ev.refresh();
      }}>
      <HeaderActions
        actions={
          report
            ? [
                {
                  icon: { ios: 'square.and.arrow.up', android: 'share' },
                  label: tr('Поделиться отчётом', 'Share report'),
                  disabled: !ready,
                  onPress: () => setSharing(true),
                },
              ]
            : []
        }
      />
      <SegmentedControl
        value={period}
        onChange={(x) => {
          setPeriod(x);
          setAllOutages(false);
        }}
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
      <ErrorText error={error} />
      {!h && !error && (!version.data || ok) && <ScreenSkeleton card={90} sections={[4]} />}

      {h && !report && (
        <ListSection
          footer={tr(
            'Агент записывает точку раз в 5 минут и хранит 31 день. Первые данные появятся через несколько минут.',
            'The agent records a point every 5 minutes and keeps 31 days. The first data will appear in a few minutes.',
          )}>
          <ListRow
            icon={{ ios: 'clock', android: 'schedule', web: 'schedule' }}
            iconColor="#8E8E93"
            title={tr('Истории за этот период нет', 'No history for this period')}
          />
        </ListSection>
      )}

      {report && (
        <>
          <View style={[styles.card, styles.top, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.topRow}>
              <ThemedText
                style={[styles.big, { color: uptimeColor(report.summary.uptimePct) }]}
                numberOfLines={1}>
                {uptimeText(report.summary)}
              </ThemedText>
              <View style={styles.flex}>
                <ThemedText style={styles.topTitle}>{tr('Доступность', 'Availability')}</ThemedText>
                <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                  {downtimeText(report.summary)}
                </ThemedText>
              </View>
            </View>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {reportRange(report)}
              {report.partial
                ? tr(
                    '. Более ранних данных нет: агент начал собирать историю позже.',
                    '. There is no earlier data: the agent started collecting later.',
                  )
                : ''}
            </ThemedText>
          </View>

          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            {reportCharts(report).map((c) => (
              <ReportChart key={c.key} report={report} chart={c} />
            ))}
          </View>
          <ThemedText style={[styles.small, styles.hint, { color: theme.textSecondary }]}>
            {tr(
              'Бледная линия у CPU показывает короткие пики.',
              'The pale CPU line shows short spikes.',
            )}
            {report.summary.downtimes.length > 0
              ? tr(' Красным отмечено время без данных.', ' Red marks the time without data.')
              : ''}
          </ThemedText>

          {report.outages.length > 0 && (
            <ListSection
              header={tr('Простои и перезагрузки', 'Downtime and reboots')}
              footer={
                report.summary.downtimes.length
                  ? tr(
                      'Данных нет, когда выключен сервер или агент.',
                      'There is no data while the server or the agent is off.',
                    )
                  : undefined
              }>
              {report.outages.slice(0, allOutages ? undefined : FEW).map((o) => (
                <ListRow
                  key={`${o.from}-${o.to ?? ''}`}
                  icon={
                    o.boot
                      ? {
                          ios: 'arrow.clockwise.circle.fill',
                          android: 'restart_alt',
                          web: 'restart_alt',
                        }
                      : { ios: 'bolt.slash.fill', android: 'power_off', web: 'power_off' }
                  }
                  iconColor={o.boot ? '#FF9500' : '#FF3B30'}
                  title={outageText(o)}
                  subtitle={when(o.from)}
                />
              ))}
              {report.outages.length > FEW && (
                <ListRow
                  key="all"
                  icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                  iconColor="#8E8E93"
                  title={
                    allOutages
                      ? tr('Свернуть', 'Show fewer')
                      : tr(
                          `Показать все: ${report.outages.length}`,
                          `Show all: ${report.outages.length}`,
                        )
                  }
                  right={<FoldIcon open={allOutages} />}
                  onPress={() => setAllOutages((x) => !x)}
                />
              )}
            </ListSection>
          )}

          <ListSection
            header={
              report.alerts.total
                ? `${tr('Алерты', 'Alerts')} · ${report.alerts.total}`
                : tr('Алерты', 'Alerts')
            }
            footer={report.alerts.counts ? report.alerts.note : undefined}>
            {!report.alerts.counts ? (
              <ListRow
                key="none"
                icon={{ ios: 'bell.fill', android: 'notifications', web: 'notifications' }}
                iconColor="#8E8E93"
                title={
                  ev.error
                    ? tr('Не загрузились, нажмите для повтора', 'Not loaded, tap to retry')
                    : tr('Загружаю…', 'Loading…')
                }
                subtitle={ev.error?.message}
                onPress={ev.error ? ev.refresh : undefined}
              />
            ) : report.alerts.counts.length ? (
              report.alerts.counts
                .slice(0, 8)
                .map(([title, n]) => (
                  <ListRow
                    key={title}
                    icon={{ ios: 'bell.fill', android: 'notifications', web: 'notifications' }}
                    iconColor="#FF3B30"
                    title={title}
                    subtitle={times(n)}
                  />
                ))
            ) : (
              <ListRow
                key="none"
                icon={{
                  ios: 'checkmark.circle.fill',
                  android: 'check_circle',
                  web: 'check_circle',
                }}
                iconColor="#34C759"
                title={tr('Алертов не было', 'No alerts')}
              />
            )}
            <ListRow
              key="history"
              icon={{ ios: 'list.bullet', android: 'list', web: 'list' }}
              iconColor="#8E8E93"
              title={tr('Вся история алертов', 'Full alert history')}
              onPress={() => router.push(`/server/${id}/history`)}
              chevron
            />
          </ListSection>

          <Button
            title={tr('Отправить отчёт', 'Send the report')}
            disabled={!ready}
            onPress={() => setSharing(true)}
          />
          <ReportShare report={report} visible={sharing} onClose={() => setSharing(false)} />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  small: { fontSize: 13, lineHeight: 18 },
  hint: { paddingHorizontal: 16 },
  card: { borderRadius: 16, padding: 14, gap: 20 },
  top: { gap: 8 },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  big: { fontSize: 32, lineHeight: 40, fontWeight: '700', fontVariant: ['tabular-nums'] },
  topTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
});
