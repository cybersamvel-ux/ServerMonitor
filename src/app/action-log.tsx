import { Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { clearActionLog, useActionLog, type ActionEntry } from '@/lib/action-log';
import { usePrivacy } from '@/lib/privacy';
import { useServer } from '@/lib/servers';
import { locale, tr } from '@/lib/i18n';

type Filter = 'all' | 'errors';
const PAGE = 100;

function dayLabel(ts: number) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return tr('Сегодня', 'Today');
  if (d.toDateString() === yesterday.toDateString()) return tr('Вчера', 'Yesterday');
  return d.toLocaleDateString(locale, {
    day: 'numeric',
    month: 'long',
    ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
}

const time = (ts: number) =>
  new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });

export default function ActionLogScreen() {
  const { serverId } = useLocalSearchParams<{ serverId?: string }>();
  const server = useServer(serverId ?? '');
  const theme = useTheme();
  const privacy = usePrivacy();
  const all = useActionLog(serverId || undefined);
  const [filter, setFilter] = useState<Filter>('all');
  const [limit, setLimit] = useState(PAGE);

  const list = (all ?? []).filter((e) => filter === 'all' || !e.ok);
  const shown = list.slice(0, limit);
  const groups: { day: string; items: ActionEntry[] }[] = [];
  for (const e of shown) {
    const day = dayLabel(e.ts);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(e);
    else groups.push({ day, items: [e] });
  }
  const errors = (all ?? []).filter((e) => !e.ok).length;

  const clear = () =>
    Alert.alert(
      serverId
        ? tr('Очистить журнал этого сервера?', "Clear this server's log?")
        : tr('Очистить весь журнал?', 'Clear the entire log?'),
      tr(
        'Записи удалятся с телефона. На серверы это не влияет.',
        'Entries will be deleted from the phone. Servers are not affected.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Очистить', 'Clear'),
          style: 'destructive',
          onPress: () => clearActionLog(serverId),
        },
      ],
    );

  return (
    <Screen>
      <Stack.Screen
        options={{
          title: server
            ? `${tr('Журнал', 'Log')}: ${server.name}`
            : tr('Журнал действий', 'Activity log'),
        }}
      />
      <ThemedText style={[styles.small, styles.pad, { color: theme.textSecondary }]}>
        {tr(
          'Что делалось с этого телефона: обновления, перезагрузки, изменения SSH, файрвола, контейнеров и сервисов. Хранится только на телефоне, 90 дней.',
          'What was done from this phone: updates, reboots, changes to SSH, firewall, containers and services. Kept on the phone only, for 90 days.',
        )}
      </ThemedText>

      {!all ? (
        <ScreenSkeleton sections={[6]} />
      ) : all.length === 0 ? (
        <View style={[styles.card, styles.empty, { backgroundColor: theme.backgroundElement }]}>
          <SymbolView
            name={{ ios: 'list.bullet.rectangle', android: 'list_alt', web: 'list_alt' }}
            size={34}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
            {tr(
              'Пока пусто. Здесь появятся действия, которые вы выполните из приложения.',
              'Nothing yet. Actions you perform in the app will appear here.',
            )}
          </ThemedText>
        </View>
      ) : (
        <>
          {errors > 0 && (
            <SegmentedControl<Filter>
              value={filter}
              options={[
                { value: 'all', label: tr('Все', 'All') },
                { value: 'errors', label: `${tr('Ошибки', 'Errors')} (${errors})` },
              ]}
              onChange={(v) => {
                setFilter(v);
                setLimit(PAGE);
              }}
            />
          )}
          {groups.map((g) => (
            <View key={g.day} style={styles.group}>
              <ThemedText style={[styles.groupTitle, { color: theme.textSecondary }]}>
                {g.day.toUpperCase()}
              </ThemedText>
              <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
                {g.items.map((e, i) => (
                  <View
                    key={e.id}
                    style={[
                      styles.row,
                      i > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.border,
                      },
                    ]}>
                    <SymbolView
                      name={
                        e.ok
                          ? {
                              ios: 'checkmark.circle.fill',
                              android: 'check_circle',
                              web: 'check_circle',
                            }
                          : { ios: 'xmark.circle.fill', android: 'cancel', web: 'cancel' }
                      }
                      size={20}
                      tintColor={e.ok ? theme.success : theme.danger}
                      style={styles.icon}
                    />
                    <View style={styles.flex}>
                      <ThemedText style={styles.title}>{e.title}</ThemedText>
                      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                        {[time(e.ts), serverId ? '' : privacy.text(e.serverName)]
                          .filter(Boolean)
                          .join(' · ')}
                      </ThemedText>
                      {e.detail && (
                        <ThemedText
                          style={[styles.small, { color: theme.textSecondary }]}
                          numberOfLines={3}>
                          {privacy.text(e.detail)}
                        </ThemedText>
                      )}
                      {e.error && (
                        <ThemedText
                          style={[styles.small, { color: theme.danger }]}
                          numberOfLines={4}>
                          {privacy.text(e.error)}
                        </ThemedText>
                      )}
                    </View>
                  </View>
                ))}
              </View>
            </View>
          ))}
          {list.length > limit && (
            <Pressable onPress={() => setLimit((l) => l + PAGE)} hitSlop={8}>
              <ThemedText style={[styles.link, { color: theme.accent }]}>
                {tr(
                  `Показать ещё ${Math.min(PAGE, list.length - limit)}`,
                  `Show ${Math.min(PAGE, list.length - limit)} more`,
                )}
              </ThemedText>
            </Pressable>
          )}
          <Pressable onPress={clear} hitSlop={8}>
            <ThemedText style={[styles.link, { color: theme.danger }]}>
              {tr('Очистить журнал', 'Clear log')}
            </ThemedText>
          </Pressable>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { textAlign: 'center' },
  pad: { paddingHorizontal: 16 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  empty: { alignItems: 'center', paddingVertical: 28 },
  group: { gap: 6 },
  groupTitle: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  list: { borderRadius: 16, overflow: 'hidden' },
  row: { flexDirection: 'row', gap: 12, paddingHorizontal: 16, paddingVertical: 11 },
  icon: { width: 20, height: 20, marginTop: 1 },
  title: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  small: { fontSize: 13, lineHeight: 18 },
  link: { fontSize: 15, lineHeight: 20, textAlign: 'center', fontWeight: '600' },
});
