import { router, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, Card, Chip, ErrorText, Row } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';

type Container = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
};

const tone = (state: string) =>
  state === 'running' ? 'success' : state === 'paused' || state === 'restarting' ? 'warning' : 'danger';

export default function DockerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useAgentQuery<Container[]>(id, ['docker', 'ps']);
  const { run, busy } = useAgentAction(id);

  const act = (c: Container, action: string, confirm?: [string, string]) =>
    run(['docker', 'action', action, c.id], { confirm, onDone: q.refresh });

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator />}
      {q.data?.length === 0 && (
        <ThemedText themeColor="textSecondary">Контейнеров нет</ThemedText>
      )}
      {q.data?.map((c) => {
        const running = c.state === 'running';
        const working = busy?.includes(c.id);
        return (
          <Card key={c.id}>
            <Row style={styles.between}>
              <View style={styles.flex}>
                <ThemedText type="smallBold" numberOfLines={1}>
                  {c.name}
                </ThemedText>
                <ThemedText type="code" themeColor="textSecondary" numberOfLines={1}>
                  {c.image}
                </ThemedText>
              </View>
              {working ? <ActivityIndicator /> : <Badge label={c.state} tone={tone(c.state)} />}
            </Row>
            <ThemedText type="small" themeColor="textSecondary">
              {c.status}
              {c.ports ? ` · ${c.ports}` : ''}
            </ThemedText>
            <Row style={styles.wrap}>
              {running ? (
                <>
                  <Chip label="Рестарт" onPress={() => act(c, 'restart')} disabled={!!busy} />
                  <Chip
                    label="Стоп"
                    onPress={() => act(c, 'stop', ['Остановить контейнер?', c.name])}
                    disabled={!!busy}
                  />
                  <Chip label="Пауза" onPress={() => act(c, 'pause')} disabled={!!busy} />
                </>
              ) : c.state === 'paused' ? (
                <Chip label="Продолжить" tone="accent" onPress={() => act(c, 'unpause')} disabled={!!busy} />
              ) : (
                <>
                  <Chip label="Запустить" tone="accent" onPress={() => act(c, 'start')} disabled={!!busy} />
                  <Chip
                    label="Удалить"
                    tone="danger"
                    onPress={() => act(c, 'rm', ['Удалить контейнер?', `${c.name} будет удалён безвозвратно`])}
                    disabled={!!busy}
                  />
                </>
              )}
              <Chip
                label="Логи"
                onPress={() =>
                  router.push({ pathname: '/server/[id]/logs', params: { id, container: c.id, name: c.name } })
                }
              />
            </Row>
          </Card>
        );
      })}
    </Screen>
  );
}

const styles = StyleSheet.create({
  between: { justifyContent: 'space-between' },
  flex: { flex: 1, gap: Spacing.half },
  wrap: { flexWrap: 'wrap' },
});
