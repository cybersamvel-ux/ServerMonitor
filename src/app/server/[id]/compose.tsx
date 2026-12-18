import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Alert } from 'react-native';

import { JobLog } from '@/components/job-log';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { showSheet } from '@/lib/action-sheet';
import {
  composeAction,
  composeCommand,
  composeProjectDir,
  parseCompose,
  type ComposeAction,
  type ComposeProject,
} from '@/lib/docker-tools';
import { tr } from '@/lib/i18n';
import { useTaskState } from '@/lib/refresh-tracker';
import type { JobProgress } from '@/lib/jobs';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseCompose(r.stdout);

const RUNNING_TEXT: Record<ComposeAction, string> = {
  up: tr('Запускаю', 'Starting'),
  down: tr('Останавливаю и удаляю контейнеры', 'Stopping and removing containers'),
  purge: tr(
    'Удаляю проект: контейнеры, тома, образы',
    'Removing the project: containers, volumes, images',
  ),
  stop: tr('Останавливаю', 'Stopping'),
  restart: tr('Перезапускаю', 'Restarting'),
  pull: tr('Скачиваю образы', 'Pulling images'),
  update: tr(
    'Обновляю: скачиваю образы и пересоздаю контейнеры',
    'Updating: pulling images and recreating containers',
  ),
};

export default function ComposeScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, composeCommand(platform), parse, { root: true, pollMs: 15_000 });
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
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
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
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
      { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      { text: label, style: destructive ? 'destructive' : 'default', onPress: go },
    ]);

  const menu = (p: ComposeProject) => {
    const up = p.running > 0;
    showSheet(p.name, p.files[0] ?? undefined, [
      {
        text: tr('Обновить (pull + пересоздать)', 'Update (pull + recreate)'),
        run: () =>
          confirm(
            tr(`Обновить ${p.name}?`, `Update ${p.name}?`),
            tr(
              'Скачаю свежие образы и пересоздам контейнеры, у которых образ изменился. Данные в томах сохранятся. Сервисы будут недоступны несколько секунд.',
              'Pulls fresh images and recreates containers whose image changed. Data in volumes is kept. Services will be unavailable for a few seconds.',
            ),
            tr('Обновить', 'Update'),
            () => run(p, 'update'),
          ),
      },
      ...(up
        ? [
            {
              text: tr('Перезапустить', 'Restart'),
              run: () =>
                confirm(
                  tr(`Перезапустить ${p.name}?`, `Restart ${p.name}?`),
                  tr(
                    'Все сервисы проекта перезапустятся.',
                    'All services of the project will restart.',
                  ),
                  tr('Перезапустить', 'Restart'),
                  () => run(p, 'restart'),
                ),
            },
          ]
        : []),
      {
        text: up
          ? tr('Применить изменения (up -d)', 'Apply changes (up -d)')
          : tr('Запустить (up -d)', 'Start (up -d)'),
        run: () => run(p, 'up'),
      },
      {
        text: tr('Только скачать образы (pull)', 'Pull images only (pull)'),
        run: () => run(p, 'pull'),
      },
      ...(p.files[0]
        ? [
            {
              text: tr('Открыть compose-файл', 'Open compose file'),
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
              text: tr('Остановить (stop)', 'Stop (stop)'),
              run: () =>
                confirm(
                  tr(`Остановить ${p.name}?`, `Stop ${p.name}?`),
                  tr(
                    'Контейнеры остановятся, но останутся — запустить можно в любой момент.',
                    'Containers will stop but stay in place. You can start them again any time.',
                  ),
                  tr('Остановить', 'Stop'),
                  () => run(p, 'stop'),
                ),
            },
          ]
        : []),
      {
        text: tr('Удалить контейнеры (down)', 'Remove containers (down)'),
        destructive: true,
        run: () =>
          confirm(
            tr(`docker compose down для ${p.name}?`, `docker compose down for ${p.name}?`),
            tr(
              'Контейнеры и сеть проекта будут удалены. Тома с данными и образы останутся, «up» создаст всё заново.',
              'The project’s containers and network will be removed. Data volumes and images stay; “up” recreates everything.',
            ),
            tr('Удалить контейнеры', 'Remove containers'),
            () => run(p, 'down'),
            true,
          ),
      },
      {
        text: tr('Удалить проект полностью', 'Remove the project entirely'),
        destructive: true,
        run: () => {
          const dir = composeProjectDir(p);
          confirm(
            tr(`Удалить ${p.name} полностью?`, `Remove ${p.name} entirely?`),
            tr(
              `Контейнеры, сеть, тома с данными и образы проекта удалятся безвозвратно.${dir ? ` Папка ${dir} тоже.` : ''}`,
              `The project's containers, network, data volumes and images are deleted for good.${dir ? ` So is the folder ${dir}.` : ''}`,
            ),
            tr('Удалить всё', 'Remove everything'),
            () => run(p, 'purge'),
            true,
          );
        },
      },
    ]);
  };

  const serviceMenu = (p: ComposeProject, svc: ComposeProject['services'][number]) =>
    showSheet(`${p.name} / ${svc.name}`, svc.image, [
      {
        text: tr('Обновить этот сервис', 'Update this service'),
        run: () => run(p, 'update', svc.name),
      },
      { text: tr('Перезапустить', 'Restart'), run: () => run(p, 'restart', svc.name) },
      {
        text: tr('Подробнее', 'Details'),
        run: () =>
          router.push({ pathname: '/server/[id]/container', params: { id, cid: svc.container } }),
      },
      {
        text: tr('Логи', 'Logs'),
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
      {q.loading && !q.data && <ScreenSkeleton sections={[3, 4]} />}
      {running && <JobLog title={`${RUNNING_TEXT[running.a]} · ${running.p}`} job={job} running />}
      {q.data && !projects.length && (
        <ListSection
          footer={tr(
            'Проекты появляются здесь, когда их запускают через docker compose up.',
            'Projects appear here once they are started with docker compose up.',
          )}>
          <ListRow
            icon={{ ios: 'square.stack.3d.up', android: 'stacks', web: 'stacks' }}
            iconColor="#8E8E93"
            title={tr('Проектов Compose нет', 'No Compose projects')}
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
            title={
              p.total
                ? tr(`Работает ${p.running} из ${p.total}`, `${p.running} of ${p.total} running`)
                : p.status || tr('нет контейнеров', 'no containers')
            }
            subtitle={tr(
              'Нажмите: обновить, перезапустить, остановить…',
              'Tap to update, restart, stop…',
            )}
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
              subtitle={`${svc.image} · ${svc.state === 'running' ? tr('работает', 'running') : svc.state === 'exited' ? tr('остановлен', 'stopped') : svc.state}`}
              onPress={running ? undefined : () => serviceMenu(p, svc)}
            />
          ))}
        </ListSection>
      ))}
    </Screen>
  );
}
