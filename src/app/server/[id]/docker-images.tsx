import { useLocalSearchParams } from 'expo-router';

import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { JobLog } from '@/components/job-log';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { skeletonRows } from '@/components/skeleton';
import {
  composeAction,
  composeCommand,
  parseCompose,
  parseUpdates,
  pullImage,
  updatesCommand,
  type ImageInfo,
} from '@/lib/docker-tools';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const parseU = (r: { stdout: string }) => parseUpdates(r.stdout);
const parseC = (r: { stdout: string }) => parseCompose(r.stdout);

const STATUS: Record<ImageInfo['status'], { text: string; color: string }> = {
  update: { text: tr('есть новая версия', 'update available'), color: '#FF9500' },
  current: { text: tr('свежий', 'up to date'), color: '#34C759' },
  local: {
    text: tr('собран на сервере — не проверить', 'built on the server, can’t check'),
    color: '#8E8E93',
  },
  auth: {
    text: tr('приватный реестр — нужен вход', 'private registry, login required'),
    color: '#8E8E93',
  },
  pinned: { text: tr('закреплён по digest', 'pinned by digest'), color: '#8E8E93' },
  unknown: { text: tr('реестр не ответил', 'registry did not respond'), color: '#8E8E93' },
};

export default function DockerImagesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, updatesCommand(platform), parseU, { root: true });
  const compose = useShellQuery(id, composeCommand(platform), parseC, { root: true });
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [running, setRunning] = useBusyState<string | null>(null, 'running');
  const data = q.data === 'no-curl' ? null : q.data;
  const updates = (data ?? []).filter((i) => i.status === 'update');
  const rest = (data ?? []).filter((i) => i.status !== 'update');

  const update = async (img: ImageInfo) => {
    const s = getServer(id);
    if (!s) return;
    setRunning(img.image);
    setJob(null);
    try {
      // Compose services are pulled and recreated by compose; the rest only pulled.
      const byProject = new Map<string, string[]>();
      for (const c of img.containers)
        if (c.project && c.service)
          byProject.set(c.project, [...(byProject.get(c.project) ?? []), c.service]);
      const projects = compose.data ?? [];
      for (const [name, services] of byProject) {
        const p = projects.find((x) => x.name === name);
        if (!p) continue;
        for (const svc of new Set(services)) await composeAction(s, p, 'update', setJob, svc);
      }
      const standalone = img.containers.filter((c) => !c.project);
      if (standalone.length || !byProject.size) {
        await pullImage(s, img.image, setJob);
        if (standalone.length)
          Alert.alert(
            tr('Образ скачан', 'Image pulled'),
            tr(
              `${standalone.map((c) => c.name).join(', ')} — запущен без Compose, поэтому пересоздать его с прежними настройками приложение не может. Пересоздайте контейнер той же командой docker run, что и раньше.`,
              `${standalone.map((c) => c.name).join(', ')} was started without Compose, so the app can’t recreate it with its original settings. Recreate the container with the same docker run command as before.`,
            ),
          );
      }
      q.refresh();
    } catch (e) {
      Alert.alert(tr('Не обновлено', 'Update failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null);
    }
  };

  const updateAll = () =>
    Alert.alert(
      tr(`Обновить ${updates.length}?`, `Update ${updates.length}?`),
      tr(
        'Скачаю новые версии и пересоздам контейнеры Compose. Сервисы будут недоступны несколько секунд, данные в томах сохранятся.',
        'Pulls the new versions and recreates the Compose containers. Services will be unavailable for a few seconds; data in volumes is kept.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Обновить', 'Update'),
          onPress: async () => {
            for (const img of updates) await update(img);
          },
        },
      ],
    );

  const row = (img: ImageInfo) => (
    <ListRow
      key={img.image}
      icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
      iconColor={STATUS[img.status].color}
      title={img.image}
      subtitle={`${STATUS[img.status].text} · ${img.containers.map((c) => c.name).join(', ') || tr('не используется', 'not used')}`}
      right={running === img.image ? <ActivityIndicator /> : undefined}
      onPress={
        img.status === 'update' && !running
          ? () =>
              Alert.alert(
                tr(`Обновить ${img.image}?`, `Update ${img.image}?`),
                img.containers.some((c) => c.project)
                  ? tr(
                      'Скачаю новую версию и пересоздам контейнер через Compose.',
                      'Pulls the new version and recreates the container via Compose.',
                    )
                  : tr('Скачаю новую версию образа.', 'Pulls the new image version.'),
                [
                  { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                  { text: tr('Обновить', 'Update'), onPress: () => update(img) },
                ],
              )
          : undefined
      }
    />
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.data === 'no-curl' && (
        <ErrorText
          error={tr(
            'На сервере нет curl — поставьте его, чтобы проверять образы.',
            'curl is not installed on the server. Install it to check images.',
          )}
        />
      )}
      {q.loading && !q.data && (
        <ListSection
          footer={tr(
            'Спрашиваю реестры о текущих версиях тегов. Это не скачивание и не тратит лимит Docker Hub.',
            'Asking registries for the current tag versions. Nothing is downloaded and the Docker Hub limit is not used.',
          )}>
          {skeletonRows(3)}
        </ListSection>
      )}
      {running && (
        <JobLog title={tr(`Обновляю ${running}`, `Updating ${running}`)} job={job} running />
      )}
      {data && (
        <>
          <ListSection
            header={
              updates.length
                ? tr(`Есть обновления: ${updates.length}`, `Updates available: ${updates.length}`)
                : tr('Обновлений нет', 'No updates')
            }
            footer={tr(
              'Для тега (например, nginx:latest или postgres:16) проверяется, не выпустили ли под ним новую сборку. Переход на новый мажорный тег (16 → 17) — вручную в compose-файле.',
              'For each tag (e.g. nginx:latest or postgres:16) the app checks whether a new build was published under it. Moving to a new major tag (16 → 17) is done by hand in the compose file.',
            )}>
            {updates.length ? (
              updates.map(row)
            ) : (
              <ListRow
                icon={{
                  ios: 'checkmark.circle.fill',
                  android: 'check_circle',
                  web: 'check_circle',
                }}
                iconColor="#34C759"
                title={tr('Все образы свежие', 'All images are up to date')}
              />
            )}
          </ListSection>
          {updates.length > 1 && !running && (
            <View style={styles.pad}>
              <Button
                title={tr(`Обновить всё (${updates.length})`, `Update all (${updates.length})`)}
                onPress={updateAll}
              />
            </View>
          )}
          {rest.length > 0 && (
            <ListSection header={tr('Остальные', 'Others')}>{rest.map(row)}</ListSection>
          )}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  inner: { padding: 16 },
  pad: { paddingHorizontal: 4 },
});
