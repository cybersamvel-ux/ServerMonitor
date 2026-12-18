import { router, Stack, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import {
  deleteResource,
  eventsCommand,
  kubeAge,
  kubeSelection,
  parseEvents,
  parseRolloutHistory,
  parseWorkloads,
  rollout,
  rolloutHistoryCommand,
  scaleWorkload,
  STATUS_COLOR,
  workloadsCommand,
  type WorkloadKind,
} from '@/lib/k8s';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

/** A Deployment / StatefulSet / DaemonSet: replicas, restart, history, roll back. */
export default function KubeWorkloadScreen() {
  const { id, kind, ns, name } = useLocalSearchParams<{
    id: string;
    kind: WorkloadKind;
    ns: string;
    name: string;
  }>();
  const { context } = kubeSelection(id);
  const q = useShellQuery(id, workloadsCommand(context, ns), (r) => parseWorkloads(r.stdout), {
    root: true,
    pollMs: 10000,
  });
  const w = q.data?.find((x) => x.kind === kind && x.name === name);
  const ref = { kind, ns, name };
  const hist = useShellQuery(
    id,
    kind === 'DaemonSet' || kind === 'StatefulSet' || kind === 'Deployment'
      ? rolloutHistoryCommand(context, ref)
      : null,
    (r) => parseRolloutHistory(r.stdout),
    { root: true },
  );
  const ev = useShellQuery(
    id,
    eventsCommand(context, ns, kind, name),
    (r) => parseEvents(r.stdout),
    {
      root: true,
    },
  );
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');

  const refresh = () => {
    q.refresh();
    hist.refresh();
    ev.refresh();
  };

  const act = async (key: string, title: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      refresh();
    } catch (e) {
      notify(title, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const scale = async (n: number) => {
    const s = getServer(id);
    if (!s || !w) return;
    if (
      n === 0 &&
      !(await confirmAction(
        tr('Остановить все реплики?', 'Stop all replicas?'),
        tr(
          `${name} будет масштабирован до 0 — сервис перестанет работать.`,
          `${name} is scaled to 0; the service stops.`,
        ),
        tr('Остановить', 'Stop'),
      ))
    )
      return;
    await act('scale', tr('Масштабирование', 'Scaling'), () => scaleWorkload(s, context, ref, n));
  };

  const restart = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Перезапустить?', 'Restart?'),
        tr(
          'Поды будут пересозданы по очереди (rollout restart), без простоя, если реплик больше одной.',
          'Pods are recreated one by one (rollout restart), without downtime if there is more than one replica.',
        ),
        tr('Перезапустить', 'Restart'),
        false,
      ))
    )
      return;
    await act('restart', tr('Перезапуск', 'Restart'), () => rollout(s, context, ref, 'restart'));
  };

  const undo = () => {
    const s = getServer(id);
    const h = hist.data?.history ?? [];
    if (!s || h.length < 2) return;
    showSheet(
      tr('Откатить к ревизии', 'Roll back to revision'),
      undefined,
      h.slice(1, 10).map((r) => ({
        text: `#${r.revision}${r.cause ? ` · ${r.cause.slice(0, 40)}` : ''}`,
        run: async () => {
          if (
            !(await confirmAction(
              tr(`Откатить к #${r.revision}?`, `Roll back to #${r.revision}?`),
              tr(
                'Поды пересоздадутся с прежним шаблоном.',
                'Pods are recreated from the earlier template.',
              ),
              tr('Откатить', 'Roll back'),
            ))
          )
            return;
          await act('undo', tr('Откат', 'Roll back'), () =>
            rollout(s, context, ref, 'undo', r.revision),
          );
        },
      })),
    );
  };

  const remove = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr(`Удалить ${kind}?`, `Delete the ${kind}?`),
        tr(
          `${ns}/${name} и все его поды будут удалены.`,
          `${ns}/${name} and all its pods will be deleted.`,
        ),
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    setBusy('delete');
    try {
      await deleteResource(s, context, kind, ns, name);
      router.back();
    } catch (e) {
      notify(tr('Не удалось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={refresh}>
      <Stack.Screen options={{ title: name }} />
      {q.loading && !q.data && <ScreenSkeleton card={110} sections={[4]} />}
      <ErrorText error={q.error} />
      {q.data && !w && (
        <ThemedText themeColor="textSecondary" style={styles.center}>
          {tr('Ресурс не найден', 'Not found')}
        </ThemedText>
      )}
      {w && (
        <>
          <ListSection>
            <InfoRow label={tr('Тип', 'Kind')} value={kind} />
            <InfoRow label={tr('Пространство', 'Namespace')} value={ns} />
            <InfoRow label={tr('Готово', 'Ready')} value={`${w.ready} / ${w.desired}`} />
            <InfoRow label={tr('Обновлено', 'Up to date')} value={String(w.updated)} />
            <InfoRow label={tr('Возраст', 'Age')} value={kubeAge(w.created)} />
            {w.images.map((img, i) => (
              <InfoRow key={i} label={i ? '' : tr('Образ', 'Image')} value={img} mono />
            ))}
          </ListSection>

          {kind !== 'DaemonSet' && (
            <ListSection
              header={tr('Реплики', 'Replicas')}
              footer={tr(
                'Число копий пода. 0 — остановить, не удаляя.',
                'How many pod copies. 0 stops it without deleting.',
              )}>
              <View style={styles.scale}>
                <Chip
                  label="−"
                  disabled={!!busy || w.desired === 0}
                  onPress={() => scale(w.desired - 1)}
                />
                <ThemedText type="subtitle" style={styles.count}>
                  {busy === 'scale' ? '…' : w.desired}
                </ThemedText>
                <Chip
                  label="+"
                  disabled={!!busy || w.desired >= 50}
                  onPress={() => scale(w.desired + 1)}
                />
                {w.desired > 0 && (
                  <Chip
                    label={tr('Стоп', 'Stop')}
                    tone="danger"
                    disabled={!!busy}
                    onPress={() => scale(0)}
                  />
                )}
              </View>
            </ListSection>
          )}

          <ListSection header={tr('Действия', 'Actions')}>
            <ListRow
              icon={{
                ios: 'arrow.clockwise.circle.fill',
                android: 'restart_alt',
                web: 'restart_alt',
              }}
              iconColor="#0A84FF"
              title={tr('Перезапустить', 'Restart')}
              subtitle="rollout restart"
              onPress={busy ? undefined : restart}
              right={busy === 'restart' ? <ActivityIndicator /> : undefined}
            />
            <ListRow
              icon={{ ios: 'arrow.uturn.backward.circle.fill', android: 'undo', web: 'undo' }}
              iconColor="#FF9500"
              title={tr('Откатить', 'Roll back')}
              subtitle={
                (hist.data?.history.length ?? 0) > 1
                  ? tr(
                      `ревизий: ${hist.data!.history.length}`,
                      `revisions: ${hist.data!.history.length}`,
                    )
                  : tr('нет прошлых ревизий', 'no earlier revisions')
              }
              onPress={busy || (hist.data?.history.length ?? 0) < 2 ? undefined : undo}
              right={busy === 'undo' ? <ActivityIndicator /> : undefined}
            />
            <ListRow
              icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
              iconColor="#326CE5"
              title={tr('Поды', 'Pods')}
              chevron
              onPress={() =>
                router.push({ pathname: '/server/[id]/k8s-pods', params: { id, filter: name } })
              }
            />
            <ListRow
              icon={{ ios: 'pencil.circle.fill', android: 'edit', web: 'edit' }}
              iconColor="#8E8E93"
              title={tr('Изменить манифест', 'Edit the manifest')}
              chevron
              onPress={() =>
                router.push({ pathname: '/server/[id]/k8s-apply', params: { id, kind, ns, name } })
              }
            />
          </ListSection>

          {hist.data && (
            <ListSection
              header={tr('Состояние выкатки', 'Rollout status')}
              footer={hist.data.status || undefined}>
              {hist.data.history.slice(0, 8).map((r, i) => (
                <ListRow
                  key={r.revision}
                  icon={{
                    ios: i === 0 ? 'checkmark.circle.fill' : 'clock',
                    android: i === 0 ? 'check_circle' : 'history',
                    web: i === 0 ? 'check_circle' : 'history',
                  }}
                  iconColor={i === 0 ? STATUS_COLOR.ok : STATUS_COLOR.muted}
                  title={`#${r.revision}${i === 0 ? tr(' (текущая)', ' (current)') : ''}`}
                  subtitle={r.cause || undefined}
                />
              ))}
            </ListSection>
          )}

          {(ev.data?.length ?? 0) > 0 && (
            <ListSection header={tr('События', 'Events')}>
              {ev.data!.slice(0, 15).map((e, i) => (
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
            </ListSection>
          )}

          <Button
            title={tr('Удалить', 'Delete')}
            variant="danger"
            loading={busy === 'delete'}
            onPress={remove}
          />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: 'center', marginTop: Spacing.four },
  scale: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, padding: Spacing.three },
  count: { minWidth: 36, textAlign: 'center' },
});
