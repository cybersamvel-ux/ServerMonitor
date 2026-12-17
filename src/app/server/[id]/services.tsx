import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, Card, Chip, ErrorText, Input, Row } from '@/components/ui';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';

type Service = { name: string; active: string; sub: string; description: string };

export default function ServicesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useAgentQuery<Service[]>(id, ['services']);
  const { run, busy } = useAgentAction(id);
  const [filter, setFilter] = useState('');

  const list = (q.data ?? []).filter(
    (s) =>
      !filter ||
      s.name.toLowerCase().includes(filter.toLowerCase()) ||
      s.description.toLowerCase().includes(filter.toLowerCase()),
  );

  const act = (s: Service, action: string) =>
    run(['service', 'action', action, s.name], {
      confirm: action === 'start' ? undefined : [`${action} ${s.name}?`, s.description],
      onDone: q.refresh,
    });

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Input value={filter} onChangeText={setFilter} placeholder="Поиск сервиса" />
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator />}
      {list.map((s) => (
        <Card key={s.name}>
          <Row style={styles.between}>
            <View style={styles.flex}>
              <ThemedText type="smallBold" numberOfLines={1}>
                {s.name.replace(/\.service$/, '')}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                {s.description}
              </ThemedText>
            </View>
            <Badge
              label={s.sub}
              tone={s.active === 'active' ? 'success' : s.active === 'failed' ? 'danger' : 'muted'}
            />
          </Row>
          <Row>
            {s.active === 'active' ? (
              <>
                <Chip label="Рестарт" disabled={!!busy} onPress={() => act(s, 'restart')} />
                <Chip label="Стоп" disabled={!!busy} onPress={() => act(s, 'stop')} />
              </>
            ) : (
              <Chip label="Запустить" tone="accent" disabled={!!busy} onPress={() => act(s, 'start')} />
            )}
            {busy?.includes(s.name) && <ActivityIndicator />}
          </Row>
        </Card>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  between: { justifyContent: 'space-between' },
  flex: { flex: 1 },
});
