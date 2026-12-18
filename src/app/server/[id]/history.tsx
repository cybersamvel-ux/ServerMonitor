import { router, Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { alertAbout, alertHref } from '@/lib/alert-links';
import { eventMessage, type AlertEvent } from '@/lib/alerts';
import { allServers, updateServer, useServer } from '@/lib/servers';
import { isEn, locale, pl, tr } from '@/lib/i18n';

type Filter = 'all' | 'firing' | 'resolved';

function dayLabel(ts: number) {
  const d = new Date(ts);
  const today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86_400_000);
  if (diff === 0) return tr('Сегодня', 'Today');
  if (diff === 1) return tr('Вчера', 'Yesterday');
  return d.toLocaleDateString(locale, {
    day: 'numeric',
    month: 'long',
    ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
}

const time = (ts: number) =>
  new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });

export default function AlertHistoryScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const server = useServer(id);
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const q = useAgentQuery<AlertEvent[]>(id, ['alerts', 'events'], { pollMs: 30_000 });
  const { run, busy } = useAgentAction(id);
  const [filter, setFilter] = useState<Filter>('all');

  const clearedAt = server?.eventsClearedAt ?? 0;
  const all = (q.data ?? []).filter((e) => e.ts > clearedAt).sort((a, b) => b.ts - a.ts);
  const shown = all.filter((e) => filter === 'all' || e.state === filter);
  const firingCount = all.filter((e) => e.state === 'firing').length;

  // Group by day, newest first.
  const days: { label: string; items: AlertEvent[] }[] = [];
  for (const e of shown) {
    const label = dayLabel(e.ts);
    const last = days[days.length - 1];
    if (last?.label === label) last.items.push(e);
    else days.push({ label, items: [e] });
  }

  const open = (e: AlertEvent) => {
    if (server) router.push(alertHref(server, alertAbout(e), allServers()));
  };

  const clear = () =>
    Alert.alert(
      tr('Очистить историю?', 'Clear history?'),
      tr(
        'Все записи о срабатываниях на этом сервере будут удалены.',
        'All alert records on this server will be deleted.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Очистить', 'Clear'),
          style: 'destructive',
          onPress: async () => {
            const now = Date.now();
            // New agents wipe the file; older ones keep it, so hide everything up to now.
            if (agentAtLeast(version.data?.version, '0.2.2')) {
              if (!(await run(['alerts', 'events', 'clear']))) return;
            }
            updateServer(id, { eventsClearedAt: now });
            q.refresh();
          },
        },
      ],
    );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen
        options={{
          headerRight: () =>
            all.length > 0 ? (
              <Pressable
                hitSlop={8}
                disabled={!!busy}
                accessibilityLabel={tr('Очистить историю', 'Clear history')}
                onPress={clear}
                style={styles.headerButton}>
                {busy ? (
                  <ActivityIndicator />
                ) : (
                  <SymbolView
                    name={{ ios: 'trash', android: 'delete', web: 'delete' }}
                    size={18}
                    weight="medium"
                    tintColor={theme.danger}
                  />
                )}
              </Pressable>
            ) : null,
        }}
      />
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[6]} />}

      {q.data && all.length === 0 && (
        <View style={styles.empty}>
          <SymbolView
            name={{ ios: 'checkmark.seal', android: 'verified', web: 'verified' }}
            size={44}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={styles.emptyTitle}>{tr('Срабатываний нет', 'No alerts')}</ThemedText>
          <ThemedText style={[styles.sub, styles.center, { color: theme.textSecondary }]}>
            {tr(
              'Когда сработает правило — или проблема пройдёт, — запись появится здесь.',
              'When a rule fires — or the problem clears — a record will appear here.',
            )}
          </ThemedText>
        </View>
      )}

      {all.length > 0 && (
        <>
          <SegmentedControl
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: `${tr('Все', 'All')} · ${all.length}` },
              { value: 'firing', label: `${tr('Сработало', 'Fired')} · ${firingCount}` },
              { value: 'resolved', label: tr('Прошло', 'Resolved') },
            ]}
          />
          {days.length === 0 && (
            <ThemedText style={[styles.sub, styles.center, { color: theme.textSecondary }]}>
              {tr('Нет записей', 'No records')}
            </ThemedText>
          )}
          {days.map((d) => (
            <View key={d.label} style={styles.group}>
              <ThemedText style={[styles.groupHeader, { color: theme.textSecondary }]}>
                {d.label.toUpperCase()} · {d.items.length}{' '}
                {pl(d.items.length, 'событие', 'события', 'событий', 'event', 'events')}
              </ThemedText>
              <View style={[styles.groupBody, { backgroundColor: theme.backgroundElement }]}>
                {d.items.map((e, i) => {
                  const firing = e.state === 'firing';
                  const info = e.state === 'info';
                  return (
                    <View key={e.id}>
                      {i > 0 && (
                        <View style={[styles.separator, { backgroundColor: theme.border }]} />
                      )}
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => open(e)}
                        style={({ pressed }) => [styles.row, { opacity: pressed ? 0.6 : 1 }]}>
                        <SymbolView
                          name={
                            info
                              ? { ios: 'person.badge.key.fill', android: 'key', web: 'key' }
                              : firing
                                ? {
                                    ios: 'exclamationmark.triangle.fill',
                                    android: 'warning',
                                    web: 'warning',
                                  }
                                : {
                                    ios: 'checkmark.circle.fill',
                                    android: 'check_circle',
                                    web: 'check_circle',
                                  }
                          }
                          size={18}
                          tintColor={info ? theme.accent : firing ? theme.danger : theme.success}
                        />
                        <View style={styles.flex}>
                          <ThemedText style={styles.title}>{eventMessage(e)}</ThemedText>
                          <ThemedText
                            style={[styles.sub, { color: theme.textSecondary }]}
                            numberOfLines={1}>
                            {info
                              ? tr('событие', 'event')
                              : firing
                                ? tr('сработало', 'fired')
                                : tr('прошло', 'resolved')}
                            {/* Default rules have Russian names; the English message says enough. */}
                            {e.title
                              ? ` · ${isEn && e.titleEn ? e.titleEn : e.title}`
                              : e.ruleName && !(isEn && e.ruleId.startsWith('default-'))
                                ? ` · ${e.ruleName}`
                                : ''}
                          </ThemedText>
                        </View>
                        <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
                          {time(e.ts)}
                        </ThemedText>
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            </View>
          ))}
          <ThemedText style={[styles.footer, { color: theme.textSecondary }]}>
            {tr(
              'Агент хранит последние записи на сервере. Список обновляется сам.',
              'The agent keeps the latest records on the server. The list updates automatically.',
            )}
          </ThemedText>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { textAlign: 'center' },
  loader: { marginTop: 24 },
  headerButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  empty: { alignItems: 'center', gap: 8, paddingTop: 60, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  group: { gap: 6 },
  groupHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  groupBody: { borderRadius: 12, overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 46 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  title: { fontSize: 15, lineHeight: 20 },
  sub: { fontSize: 13, lineHeight: 18 },
  time: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  footer: { fontSize: 12, lineHeight: 16, textAlign: 'center', marginTop: 4 },
});
