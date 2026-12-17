import { Stack, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator } from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Card, Chip, ErrorText, Row } from '@/components/ui';
import { useAgentQuery } from '@/lib/agent';
import { useState } from 'react';
import { usePrivacy } from '@/lib/privacy';

export default function LogsScreen() {
  const privacy = usePrivacy();
  const { id, container, name } = useLocalSearchParams<{ id: string; container: string; name?: string }>();
  const [tail, setTail] = useState(200);
  const q = useAgentQuery<{ logs: string }>(id, ['docker', 'logs', container, '--tail', String(tail)]);

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: name ? `Логи: ${name}` : 'Логи' }} />
      <Row>
        {[100, 200, 1000].map((n) => (
          <Chip key={n} label={`${n} строк`} active={tail === n} onPress={() => setTail(n)} />
        ))}
        <Chip label="Обновить" onPress={q.refresh} />
      </Row>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator />}
      {q.data && (
        <Card>
          <ThemedText type="code" selectable>
            {q.data.logs ? privacy.text(q.data.logs) : '(пусто)'}
          </ThemedText>
        </Card>
      )}
    </Screen>
  );
}
