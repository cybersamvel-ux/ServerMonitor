import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton, SkeletonLines } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import {
  deletePod,
  eventsCommand,
  kubeAge,
  kubeSelection,
  parseEvents,
  parsePods,
  podColor,
  podLogsCommand,
  podsCommand,
  STATUS_COLOR,
} from '@/lib/k8s';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

/** One pod: containers, logs (also of the previous run), events, delete. */
export default function KubePodScreen() {
  const { id, ns, name } = useLocalSearchParams<{ id: string; ns: string; name: string }>();
  const theme = useTheme();
  const { context } = kubeSelection(id);
  const q = useShellQuery(id, podsCommand(context, ns), (r) => parsePods(r.stdout), { root: true });
  const pod = q.data?.find((p) => p.name === name);
  const [container, setContainer] = useState<string | null>(null);
  const [previous, setPrevious] = useState(false);
  const c = container ?? pod?.containers[0]?.name ?? '';
  const logs = useShellQuery(
    id,
    pod ? podLogsCommand(context, ns, name, c, previous) : null,
    (r) => r.stdout,
    { root: true },
  );
  const ev = useShellQuery(
    id,
    eventsCommand(context, ns, 'Pod', name),
    (r) => parseEvents(r.stdout),
    {
      root: true,
    },
  );
  const [deleting, setDeleting] = useBusyState(false, 'deleting');

  const refresh = () => {
    q.refresh();
    logs.refresh();
    ev.refresh();
  };

  const remove = async () => {
    const s = getServer(id);
    if (!s) return;
    const owned = !!pod?.owner;
    if (
      !(await confirmAction(
        tr('Удалить под?', 'Delete the pod?'),
        owned
          ? tr(
              `${name} создан ${pod?.owner} — вместо него сразу появится новый. Так перезапускают зависший под.`,
              `${name} belongs to ${pod?.owner}; a new one replaces it right away. This is how a stuck pod is restarted.`,
            )
          : tr(
              `${name} ни кем не управляется и не вернётся.`,
              `${name} has no owner and will not come back.`,
            ),
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    setDeleting(true);
    try {
      await deletePod(s, context, ns, name);
      router.back();
    } catch (e) {
      notify(tr('Не удалось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(false);
    }
  };

  const cs = pod?.containers.find((x) => x.name === c);
  const logText = (logs.data ?? '').trimEnd();

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={refresh}>
      <Stack.Screen options={{ title: name }} />
      {q.loading && !q.data && <ScreenSkeleton card={110} sections={[4]} />}
      <ErrorText error={q.error} />
      {q.data && !pod && (
        <ThemedText themeColor="textSecondary" style={styles.center}>
          {tr('Пода больше нет', 'The pod is gone')}
        </ThemedText>
      )}
      {pod && (
        <>
          <ListSection>
            <InfoRow label={tr('Статус', 'Status')} value={pod.status} />
            <InfoRow label={tr('Пространство', 'Namespace')} value={pod.ns} />
            <InfoRow label={tr('Готово', 'Ready')} value={pod.ready} />
            <InfoRow label={tr('Перезапуски', 'Restarts')} value={String(pod.restarts)} />
            <InfoRow label={tr('Нода', 'Node')} value={pod.node || '—'} />
            {pod.owner ? <InfoRow label={tr('Владелец', 'Owner')} value={pod.owner} /> : null}
            <InfoRow label={tr('Возраст', 'Age')} value={kubeAge(pod.created)} />
          </ListSection>

          <ListSection header={tr('Контейнеры', 'Containers')}>
            {pod.containers.map((x) => (
              <ListRow
                key={x.name}
                icon={{ ios: 'cube.fill', android: 'deployed_code', web: 'deployed_code' }}
                iconColor={x.ready ? STATUS_COLOR.ok : x.reason ? STATUS_COLOR.bad : podColor(pod)}
                title={x.name}
                subtitle={[
                  x.ready ? tr('готов', 'ready') : x.reason || tr('не готов', 'not ready'),
                  x.restarts ? tr(`перезапусков ${x.restarts}`, `${x.restarts} restarts`) : '',
                  x.lastReason
                    ? tr(`прошлый раз: ${x.lastReason}`, `last time: ${x.lastReason}`)
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                onPress={() => setContainer(x.name)}
                right={
                  x.name === c ? (
                    <ThemedText style={{ color: theme.accent }}>✓</ThemedText>
                  ) : undefined
                }
              />
            ))}
          </ListSection>

          <Button
            title={tr(`Терминал · ${c}`, `Terminal · ${c}`)}
            variant="secondary"
            disabled={!c}
            onPress={() =>
              router.push({
                pathname: '/server/[id]/terminal',
                params: { id, kind: 'k8s', ctx: context ?? '', ns: pod.ns, pod: pod.name, c },
              })
            }
          />

          <View style={styles.logHead}>
            <ThemedText type="smallBold">{tr(`Логи · ${c}`, `Logs · ${c}`)}</ThemedText>
            <View style={styles.chips}>
              <Chip
                label={tr('Сейчас', 'Current')}
                active={!previous}
                onPress={() => setPrevious(false)}
              />
              <Chip
                label={tr('Прошлый запуск', 'Previous run')}
                active={previous}
                disabled={!cs?.restarts}
                onPress={() => setPrevious(true)}
              />
            </View>
          </View>
          <View style={[styles.logBox, { backgroundColor: theme.backgroundElement }]}>
            {logs.loading && !logs.data ? (
              <SkeletonLines lines={6} />
            ) : (
              <ScrollView nestedScrollEnabled style={styles.logScroll}>
                <ScrollView horizontal nestedScrollEnabled>
                  <Text selectable style={[styles.log, { color: theme.text }]}>
                    {logText ? logText.split('\n').slice(-200).join('\n') : tr('Пусто', 'Empty')}
                  </Text>
                </ScrollView>
              </ScrollView>
            )}
          </View>
          <ErrorText error={logs.error} />

          <ListSection header={tr('События', 'Events')}>
            {(ev.data ?? []).slice(0, 20).map((e, i) => (
              <ListRow
                key={i}
                icon={
                  e.type === 'Warning'
                    ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                    : { ios: 'info.circle.fill', android: 'info', web: 'info' }
                }
                iconColor={e.type === 'Warning' ? STATUS_COLOR.warn : STATUS_COLOR.muted}
                title={`${e.reason}${e.count > 1 ? ` ×${e.count}` : ''}`}
                subtitle={`${kubeAge(e.time)} · ${e.message}`}
              />
            ))}
            {ev.data && ev.data.length === 0 && (
              <ListRow
                icon={{ ios: 'checkmark.circle', android: 'check_circle', web: 'check_circle' }}
                iconColor={STATUS_COLOR.muted}
                title={tr('Событий нет', 'No events')}
                subtitle={tr(
                  'Kubernetes хранит их около часа',
                  'Kubernetes keeps them for about an hour',
                )}
              />
            )}
          </ListSection>

          <Button
            title={
              pod.owner
                ? tr('Удалить (пересоздать)', 'Delete (recreate)')
                : tr('Удалить под', 'Delete pod')
            }
            variant="danger"
            loading={deleting}
            onPress={remove}
          />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: 'center', marginTop: Spacing.four },
  logHead: { marginTop: Spacing.three, gap: Spacing.two, paddingHorizontal: Spacing.one },
  chips: { flexDirection: 'row', gap: Spacing.two },
  logBox: { marginTop: Spacing.two, borderRadius: 12, padding: Spacing.two },
  logScroll: { maxHeight: 400 },
  log: { fontFamily: 'Menlo', fontSize: 11, lineHeight: 15 },
});
