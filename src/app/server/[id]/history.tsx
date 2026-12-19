import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { HeaderActions } from '@/components/header-actions';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText } from '@/components/ui';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { alertAbout, alertHref } from '@/lib/alert-links';
import type { AlertEvent, AlertRule } from '@/lib/alerts';
import { tr } from '@/lib/i18n';
import { byDay, incidentsOf, incidentTexts, incidentTime, type Incident } from '@/lib/incidents';
import { useNow } from '@/lib/maintenance';
import { allServers, updateServer, useServer } from '@/lib/servers';

type Filter = 'all' | 'problems' | 'info';

/** Entries shown at first and added by each «show more». */
const PAGE = 40;

/** What went wrong on the server: now and before, a problem with its end in one row. */
export default function AlertHistoryScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const server = useServer(id);
  const now = useNow();
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const rules = useAgentQuery<{ rules: AlertRule[] }>(id, ['alerts', 'get'], { root: true });
  const q = useAgentQuery<AlertEvent[] | null>(id, ['alerts', 'events'], { pollMs: 30_000 });
  const { run, busy } = useAgentAction(id);
  const [filter, setFilter] = useState<Filter>('all');
  const [limit, setLimit] = useState(PAGE);

  const loaded = q.updatedAt != null;
  const events = q.data;
  const ruleList = rules.data?.rules;
  const clearedAt = server?.eventsClearedAt;
  const all = useMemo(() => {
    const on = ruleList ? new Set(ruleList.filter((r) => r.enabled).map((r) => r.id)) : null;
    return incidentsOf(events ?? [], on, clearedAt);
  }, [events, ruleList, clearedAt]);
  const active = all.filter((x) => x.kind === 'active');
  const past = all.filter((x) => x.kind !== 'active');
  const infos = past.filter((x) => x.kind === 'info').length;
  const mixed = infos > 0 && infos < all.length;
  const shown = past.filter(
    (x) => !mixed || filter === 'all' || (filter === 'info') === (x.kind === 'info'),
  );
  const days = byDay(shown.slice(0, limit), now);

  const open = (x: Incident) => {
    if (!server) return;
    const about = { ...alertAbout(x.event), state: x.kind === 'active' ? 'firing' : 'resolved' };
    router.push(alertHref(server, about, allServers()));
  };

  const clear = async () => {
    const ok = await confirmAction(
      tr('Очистить историю?', 'Clear history?'),
      active.length
        ? tr(
            'Удалятся все завершённые записи. То, что ещё не прошло, останется.',
            'All finished records are deleted. What is still going on stays.',
          )
        : tr(
            'Все записи на этом сервере будут удалены.',
            'All records on this server are deleted.',
          ),
      tr('Очистить', 'Clear'),
    );
    if (!ok) return;
    // The server's own time of the newest record: the phone's clock may be ahead, and then
    // alerts that come next would be hidden too.
    const newest = Math.max(0, ...(events ?? []).map((e) => e.ts));
    // Agents before 0.4.4 would drop running problems as well (before 0.2.2 drop nothing):
    // there the finished ones are only hidden in the app.
    const min = active.length ? '0.4.4' : '0.2.2';
    if (agentAtLeast(version.data?.version, min) && !(await run(['alerts', 'events', 'clear'])))
      return;
    updateServer(id, { eventsClearedAt: newest });
    q.refresh();
  };

  const row = (x: Incident) => {
    const { title, text } = incidentTexts(x);
    return (
      <ListRow
        key={x.key}
        {...lookOf(x, theme.danger)}
        title={title}
        subtitle={text}
        extra={
          <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
            {incidentTime(x, now)}
          </ThemedText>
        }
        onPress={() => open(x)}
        chevron
      />
    );
  };

  return (
    <Screen
      refreshing={q.loading && loaded}
      onRefresh={() => {
        q.refresh();
        rules.refresh();
      }}>
      <HeaderActions
        actions={
          past.length
            ? [
                {
                  icon: { ios: 'trash', android: 'delete' },
                  label: tr('Очистить историю', 'Clear history'),
                  disabled: !!busy || !version.data,
                  onPress: () => void clear(),
                },
              ]
            : []
        }
      />
      <ErrorText error={q.error} />
      {!loaded && !q.error && <ScreenSkeleton sections={[6]} />}

      {loaded && all.length === 0 && (
        <View style={styles.empty}>
          <SymbolView
            name={{ ios: 'checkmark.seal', android: 'verified', web: 'verified' }}
            size={44}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={styles.emptyTitle}>{tr('Алертов нет', 'No alerts')}</ThemedText>
          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
            {tr(
              'Когда что-то случится, запись появится здесь и останется после того, как всё наладится.',
              'When something happens, a record appears here and stays after it is over.',
            )}
          </ThemedText>
        </View>
      )}

      {active.length > 0 && (
        <ListSection header={tr(`Сейчас · ${active.length}`, `Now · ${active.length}`)}>
          {active.map(row)}
        </ListSection>
      )}

      {mixed && (
        <SegmentedControl
          value={filter}
          onChange={(f) => {
            setFilter(f);
            setLimit(PAGE);
          }}
          options={[
            { value: 'all', label: tr('Все', 'All') },
            { value: 'problems', label: tr('Проблемы', 'Problems') },
            { value: 'info', label: tr('События', 'Events') },
          ]}
        />
      )}
      {days.map((d) => (
        <ListSection key={d.label} header={d.label}>
          {d.items.map(row)}
        </ListSection>
      ))}
      {shown.length > limit && (
        <Button
          title={tr(
            `Показать ещё (${shown.length - limit})`,
            `Show more (${shown.length - limit})`,
          )}
          variant="secondary"
          onPress={() => setLimit((x) => x + PAGE)}
        />
      )}
      {all.length > 0 && (
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          {tr(
            'Нажмите на запись, чтобы открыть то, чего она касается. Агент хранит последние 200 событий.',
            'Tap a record to open what it is about. The agent keeps the last 200 events.',
          )}
        </ThemedText>
      )}
    </Screen>
  );
}

function lookOf(x: Incident, danger: string) {
  if (x.kind === 'active')
    return {
      icon: { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' },
      iconColor: danger,
    } as const;
  if (x.kind === 'over')
    return {
      icon: { ios: 'checkmark', android: 'check', web: 'check' },
      iconColor: '#34C759',
    } as const;
  if (x.kind === 'off')
    return {
      icon: { ios: 'bell.slash.fill', android: 'notifications_off', web: 'notifications_off' },
      iconColor: '#8E8E93',
    } as const;
  return alertAbout(x.event).metric === 'login_new'
    ? ({
        icon: { ios: 'key.fill', android: 'key', web: 'key' },
        iconColor: '#0A84FF',
      } as const)
    : ({
        icon: { ios: 'info', android: 'info', web: 'info' },
        iconColor: '#0A84FF',
      } as const);
}

const styles = StyleSheet.create({
  empty: { alignItems: 'center', gap: 8, paddingTop: 60, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18, textAlign: 'center' },
  time: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
});
