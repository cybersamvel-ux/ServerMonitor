import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef } from 'react';
import { StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { tr } from '@/lib/i18n';
import {
  kubeAge,
  kubeSelection,
  parseWorkloads,
  STATUS_COLOR,
  workloadsCommand,
  type Workload,
  type WorkloadKind,
} from '@/lib/k8s';
import { useShellQuery } from '@/lib/shell-query';

const KIND_TITLE: Record<WorkloadKind, string> = {
  Deployment: 'Deployments',
  StatefulSet: 'StatefulSets',
  DaemonSet: 'DaemonSets',
};

/** Deployments, StatefulSets and DaemonSets; ones short of replicas first. */
export default function KubeWorkloadsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { context, ns } = kubeSelection(id);
  const q = useShellQuery(id, workloadsCommand(context, ns), (r) => parseWorkloads(r.stdout), {
    root: true,
    pollMs: 15000,
  });
  const seen = useRef(false);
  const { refresh } = q;
  useFocusEffect(
    useCallback(() => {
      if (seen.current) refresh();
      seen.current = true;
    }, [refresh]),
  );

  const list = q.data ?? [];
  const row = (w: Workload) => (
    <ListRow
      key={`${w.kind}/${w.ns}/${w.name}`}
      icon={{ ios: 'square.stack.3d.up.fill', android: 'layers', web: 'layers' }}
      iconColor={
        w.problem
          ? w.ready === 0 && w.desired > 0
            ? STATUS_COLOR.bad
            : STATUS_COLOR.warn
          : w.desired === 0
            ? STATUS_COLOR.muted
            : STATUS_COLOR.ok
      }
      title={w.name}
      subtitle={[
        ns ? '' : w.ns,
        `${w.ready}/${w.desired}`,
        w.images[0]?.split('/').pop() ?? '',
        kubeAge(w.created),
      ]
        .filter(Boolean)
        .join(' · ')}
      chevron
      onPress={() =>
        router.push({
          pathname: '/server/[id]/k8s-workload',
          params: { id, kind: w.kind, ns: w.ns, name: w.name },
        })
      }
    />
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Рабочие нагрузки', 'Workloads') }} />
      {q.loading && !q.data && <ScreenSkeleton sections={[6]} />}
      <ErrorText error={q.error} />
      {list.some((w) => w.problem) && (
        <ListSection header={tr('Не хватает реплик', 'Replicas missing')}>
          {list.filter((w) => w.problem).map(row)}
        </ListSection>
      )}
      {(['Deployment', 'StatefulSet', 'DaemonSet'] as const).map((k) => {
        const items = list.filter((w) => w.kind === k && !w.problem);
        return items.length ? (
          <ListSection key={k} header={`${KIND_TITLE[k]} · ${items.length}`}>
            {items.map(row)}
          </ListSection>
        ) : null;
      })}
      {q.data && list.length === 0 && (
        <ThemedText themeColor="textSecondary" style={styles.empty}>
          {tr('Ничего нет', 'Nothing here')}
        </ThemedText>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  empty: { textAlign: 'center', marginTop: Spacing.four },
});
