import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet } from 'react-native';

import { JobLog } from '@/components/job-log';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { showSheet } from '@/lib/action-sheet';
import {
  COMPOSE_COMMAND,
  composeAction,
  parseCompose,
  type ComposeAction,
  type ComposeProject,
} from '@/lib/docker-tools';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseCompose(r.stdout);

const RUNNING_TEXT: Record<ComposeAction, string> = {
  up: 'Запускаю',
  down: 'Останавливаю и удаляю контейнеры',
  stop: 'Останавливаю',
  restart: 'Перезапускаю',
  pull: 'Скачиваю образы',
  update: 'Обновляю: скачиваю образы и пересоздаю контейнеры',
};

export default function ComposeScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, COMPOSE_COMMAND, parse, { root: true, pollMs: 15_000 });
  const [job, setJob] = useState<JobProgress | null>(null);
  const [running, setRunning] = useState<{ p: string; a: ComposeAction } | null>(null);
  const projects = q.data ?? [];

  const run = async (p: ComposeProject, a: ComposeAction, service?: string) => {
    const s = getServer(id);
    if (!s) return;
    setRunning({ p: service ? `${p.name}/${service}` : p.name, a });
    setJob(null);
    try {
      await composeAction(s, p, a, setJob, service);
    } catch (e) {
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null);
      q.refresh();
    }
  };

  const confirm = (
    title: string,
    text: string,
    label: string,
    go: () => void,
    destructive = false,
  ) =>
    Alert.alert(title, text, [
      { text: 'Отмена', style: 'cancel' },
      { text: label, style: destructive ? 'destructive' : 'default', onPress: go },
    ]);

  const menu = (p: ComposeProject) => {
    const up = p.running > 0;
    showSheet(p.name, p.files[0] ?? undefined, [
      {
        text: 'Обновить (pull + пересоздать)',
        run: () =>
          confirm(
            `Обновить ${p.name}?`,
            'Скачаю свежие образы и пересоздам контейнеры, у которых образ изменился. Данные в томах сохранятся. Сервисы будут недоступны несколько секунд.',
            'Обновить',
            () => run(p, 'update'),
          ),
      },
      ...(up
        ? [
            {
              text: 'Перезапустить',
              run: () =>
                confirm(
                  `Перезапустить ${p.name}?`,
                  'Все сервисы проекта перезапустятся.',
                  'Перезапустить',
                  () => run(p, 'restart'),
                ),
            },
          ]
        : []),
      { text: up ? 'Применить изменения (up -d)' : 'Запустить (up -d)', run: () => run(p, 'up') },
      { text: 'Только скачать образы (pull)', run: () => run(p, 'pull') },
      ...(p.files[0]
        ? [
            {
              text: 'Открыть compose-файл',
              run: () =>
                router.push({
                  pathname: '/server/[id]/edit-file',
                  params: { id, path: p.files[0], root: '1' },
                }),
            },
          ]
        : []),
      ...(up
        ? [
            {
              text: 'Остановить (stop)',
              run: () =>
                confirm(
                  `Остановить ${p.name}?`,
                  'Контейнеры остановятся, но останутся — запустить можно в любой момент.',
                  'Остановить',
                  () => run(p, 'stop'),
                ),
            },
          ]
        : []),
      {
        text: 'Удалить контейнеры (down)',
        destructive: true,
        run: () =>
          confirm(
            `docker compose down для ${p.name}?`,
            'Контейнеры и сеть проекта будут удалены. Тома с данными и образы останутся, «up» создаст всё заново.',
            'Удалить контейнеры',
            () => run(p, 'down'),
            true,
          ),
      },
    ]);
  };

  const serviceMenu = (p: ComposeProject, svc: ComposeProject['services'][number]) =>
    showSheet(`${p.name} / ${svc.name}`, svc.image, [
      { text: 'Обновить этот сервис', run: () => run(p, 'update', svc.name) },
      { text: 'Перезапустить', run: () => run(p, 'restart', svc.name) },
      {
        text: 'Подробнее',
        run: () =>
          router.push({ pathname: '/server/[id]/container', params: { id, cid: svc.container } }),
      },
      {
        text: 'Логи',
        run: () =>
          router.push({
            pathname: '/server/[id]/logs',
            params: { id, container: svc.container, name: svc.container },
          }),
      },
    ]);

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}
      {running && <JobLog title={`${RUNNING_TEXT[running.a]} · ${running.p}`} job={job} running />}
      {q.data && !projects.length && (
        <ListSection footer="Проекты появляются здесь, когда их запускают через docker compose up.">
          <ListRow
            icon={{ ios: 'square.stack.3d.up', android: 'stacks', web: 'stacks' }}
            iconColor="#8E8E93"
            title="Проектов Compose нет"
          />
        </ListSection>
      )}
      {projects.map((p) => (
        <ListSection key={p.name} header={p.name} footer={p.files.join(', ') || undefined}>
          <ListRow
            icon={{ ios: 'square.stack.3d.up.fill', android: 'stacks', web: 'stacks' }}
            iconColor={
              p.running === p.total && p.total ? '#34C759' : p.running ? '#FF9500' : '#8E8E93'
            }
            title={p.total ? `Работает ${p.running} из ${p.total}` : p.status || 'нет контейнеров'}
            subtitle="Нажмите: обновить, перезапустить, остановить…"
            onPress={running ? undefined : () => menu(p)}
            chevron
          />
          {p.services.map((svc) => (
            <ListRow
              key={svc.container}
              icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
              iconColor={
                svc.state === 'running'
                  ? '#34C759'
                  : svc.state === 'restarting'
                    ? '#FF9500'
                    : '#8E8E93'
              }
              title={svc.name}
              subtitle={`${svc.image} · ${svc.state === 'running' ? 'работает' : svc.state === 'exited' ? 'остановлен' : svc.state}`}
              onPress={running ? undefined : () => serviceMenu(p, svc)}
            />
          ))}
        </ListSection>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
});
