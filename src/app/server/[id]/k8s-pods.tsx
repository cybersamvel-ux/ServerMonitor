import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { tr } from '@/lib/i18n';
import { kubeAge, kubeSelection, parsePods, podColor, podsCommand, type Pod } from '@/lib/k8s';
import { useShellQuery } from '@/lib/shell-query';

const POD_ICON = { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' } as const;

/** Pods of the chosen namespace (or all), the ones in trouble first. */
export default function KubePodsScreen() {
  const { id, filter } = useLocalSearchParams<{ id: string; filter?: string }>();
  const { context, ns } = kubeSelection(id);
  const q = useShellQuery(id, podsCommand(context, ns), (r) => parsePods(r.stdout), {
    root: true,
    pollMs: 15000,
  });
  const [search, setSearch] = useState(filter ?? '');

  const seen = useRef(false);
  const { refresh } = q;
  useFocusEffect(
    useCallback(() => {
      if (seen.current) refresh();
      seen.current = true;
    }, [refresh]),
  );

  const pods = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (q.data ?? []).filter(
      (p) => !s || `${p.ns}/${p.name} ${p.node} ${p.owner}`.toLowerCase().includes(s),
    );
  }, [q.data, search]);
  const problems = pods.filter((p) => p.problem);
  const rest = pods.filter((p) => !p.problem);

  const row = (p: Pod) => (
    <ListRow
      key={`${p.ns}/${p.name}`}
      icon={POD_ICON}
      iconColor={podColor(p)}
      title={p.name}
      subtitle={[
        ns ? '' : p.ns,
        p.status,
        p.ready,
        p.restarts ? tr(`перезапусков ${p.restarts}`, `${p.restarts} restarts`) : '',
        kubeAge(p.created),
      ]
        .filter(Boolean)
        .join(' · ')}
      chevron
      onPress={() =>
        router.push({ pathname: '/server/[id]/k8s-pod', params: { id, ns: p.ns, name: p.name } })
      }
    />
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen
        options={{ title: ns ? tr(`Поды · ${ns}`, `Pods · ${ns}`) : tr('Поды', 'Pods') }}
      />
      <Input
        value={search}
        onChangeText={setSearch}
        placeholder={tr('Поиск по имени, ноде, владельцу', 'Search by name, node, owner')}
        clearButtonMode="while-editing"
        style={styles.search}
      />
      {q.loading && !q.data && <ScreenSkeleton sections={[6]} />}
      <ErrorText error={q.error} />
      {problems.length > 0 && (
        <ListSection
          header={tr(
            `Требуют внимания · ${problems.length}`,
            `Need attention · ${problems.length}`,
          )}>
          {problems.map(row)}
        </ListSection>
      )}
      {rest.length > 0 && (
        <ListSection header={tr(`Остальные · ${rest.length}`, `Others · ${rest.length}`)}>
          {rest.map(row)}
        </ListSection>
      )}
      {q.data && pods.length === 0 && (
        <ThemedText themeColor="textSecondary" style={styles.empty}>
          {search ? tr('Ничего не найдено', 'Nothing found') : tr('Подов нет', 'No pods')}
        </ThemedText>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  search: { marginBottom: Spacing.two },
  empty: { textAlign: 'center', marginTop: Spacing.four },
});
