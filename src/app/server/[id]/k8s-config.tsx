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
import { configListCommand, kubeSelection, parseConfigList, type ConfigItem } from '@/lib/k8s';
import { useShellQuery } from '@/lib/shell-query';

/** ConfigMaps and Secrets (without Helm's own release secrets). */
export default function KubeConfigScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { context, ns } = kubeSelection(id);
  const q = useShellQuery(id, configListCommand(context, ns), (r) => parseConfigList(r.stdout), {
    root: true,
  });
  const [search, setSearch] = useState('');
  const seen = useRef(false);
  const { refresh } = q;
  useFocusEffect(
    useCallback(() => {
      if (seen.current) refresh();
      seen.current = true;
    }, [refresh]),
  );

  const items = useMemo(() => {
    const s = search.trim().toLowerCase();
    // Service-account tokens and kube-root-ca are noise for most people.
    return (q.data ?? []).filter(
      (c) =>
        (!s || `${c.ns}/${c.name}`.toLowerCase().includes(s)) &&
        c.type !== 'kubernetes.io/service-account-token' &&
        c.name !== 'kube-root-ca.crt',
    );
  }, [q.data, search]);

  const row = (c: ConfigItem) => (
    <ListRow
      key={`${c.kind}/${c.ns}/${c.name}`}
      icon={
        c.kind === 'Secret'
          ? { ios: 'key.fill', android: 'key', web: 'key' }
          : { ios: 'doc.text.fill', android: 'description', web: 'description' }
      }
      iconColor={c.kind === 'Secret' ? '#FF9500' : '#0A84FF'}
      title={c.name}
      subtitle={[
        ns ? '' : c.ns,
        tr(`ключей: ${c.keys}`, `keys: ${c.keys}`),
        c.type && c.type !== 'Opaque' ? c.type : '',
      ]
        .filter(Boolean)
        .join(' · ')}
      chevron
      onPress={() =>
        router.push({
          pathname: '/server/[id]/k8s-config-item',
          params: { id, kind: c.kind, ns: c.ns, name: c.name },
        })
      }
    />
  );

  const maps = items.filter((c) => c.kind === 'ConfigMap');
  const secrets = items.filter((c) => c.kind === 'Secret');

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: 'ConfigMap / Secret' }} />
      <Input
        value={search}
        onChangeText={setSearch}
        placeholder={tr('Поиск', 'Search')}
        clearButtonMode="while-editing"
        style={styles.search}
      />
      {q.loading && !q.data && <ScreenSkeleton sections={[6]} />}
      <ErrorText error={q.error} />
      {secrets.length > 0 && (
        <ListSection header={`Secrets · ${secrets.length}`}>{secrets.map(row)}</ListSection>
      )}
      {maps.length > 0 && (
        <ListSection header={`ConfigMaps · ${maps.length}`}>{maps.map(row)}</ListSection>
      )}
      {q.data && items.length === 0 && (
        <ThemedText themeColor="textSecondary" style={styles.empty}>
          {tr('Ничего нет', 'Nothing here')}
        </ThemedText>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  search: { marginBottom: Spacing.two },
  empty: { textAlign: 'center', marginTop: Spacing.four },
});
