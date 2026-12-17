import { Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { type AlertEvent } from '@/lib/alerts';
import { plural } from '@/lib/format';
import { updateServer, useServer } from '@/lib/servers';

type Filter = 'all' | 'firing' | 'resolved';

function dayLabel(ts: number) {
  const d = new Date(ts);
  const today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86_400_000);
  if (diff === 0) return 'Сегодня';
  if (diff === 1) return 'Вчера';
  return d.toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
}

const time = (ts: number) =>
  new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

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

  const clear = () =>
    Alert.alert('Очистить историю?', 'Все записи о срабатываниях на этом сервере будут удалены.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Очистить',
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
    ]);

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen
        options={{
          headerRight: () =>
            all.length > 0 ? (
              <Pressable
                hitSlop={8}
                disabled={!!busy}
                accessibilityLabel="Очистить историю"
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
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

      {q.data && all.length === 0 && (
        <View style={styles.empty}>
          <SymbolView
            name={{ ios: 'checkmark.seal', android: 'verified', web: 'verified' }}
            size={44}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={styles.emptyTitle}>Срабатываний нет</ThemedText>
          <ThemedText style={[styles.sub, styles.center, { color: theme.textSecondary }]}>
            Когда сработает правило — или проблема пройдёт, — запись появится здесь.
          </ThemedText>
        </View>
      )}

      {all.length > 0 && (
        <>
          <SegmentedControl
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: `Все · ${all.length}` },
              { value: 'firing', label: `Сработало · ${firingCount}` },
              { value: 'resolved', label: 'Прошло' },
            ]}
          />
          {days.length === 0 && (
            <ThemedText style={[styles.sub, styles.center, { color: theme.textSecondary }]}>
              Нет записей
            </ThemedText>
          )}
          {days.map((d) => (
            <View key={d.label} style={styles.group}>
              <ThemedText style={[styles.groupHeader, { color: theme.textSecondary }]}>
                {d.label.toUpperCase()} · {d.items.length}{' '}
                {plural(d.items.length, 'событие', 'события', 'событий')}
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
                      <View style={styles.row}>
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
                          <ThemedText style={styles.title}>{e.message}</ThemedText>
                          <ThemedText
                            style={[styles.sub, { color: theme.textSecondary }]}
                            numberOfLines={1}>
                            {info ? 'событие' : firing ? 'сработало' : 'прошло'}
                            {e.ruleName ? ` · ${e.ruleName}` : ''}
                          </ThemedText>
                        </View>
                        <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
                          {time(e.ts)}
                        </ThemedText>
                      </View>
                    </View>
                  );
                })}
              </View>
            </View>
          ))}
          <ThemedText style={[styles.footer, { color: theme.textSecondary }]}>
            Агент хранит последние записи на сервере. Список обновляется сам.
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
