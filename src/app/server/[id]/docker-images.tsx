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
  riskyDatabase,
  updatesCommand,
  type ImageInfo,
} from '@/lib/docker-tools';
import { runShell } from '@/lib/agent';
import { recreateContainer, specFromContainer } from '@/lib/docker-run';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const parseU = (r: { stdout: string }) => parseUpdates(r.stdout);

const STATUS: Record<ImageInfo['status'], { text: string; color: string }> = {
  update: { text: tr('есть новая версия', 'update available'), color: '#FF9500' },
  stale: {
    text: tr('скачан, но контейнер на старой версии', 'pulled, but the container runs the old one'),
    color: '#FF9500',
  },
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
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [running, setRunning] = useBusyState<string | null>(null, 'running');
  const data = q.data === 'no-curl' ? null : q.data;
  const fresh = (i: ImageInfo) => i.status === 'update' || i.status === 'stale';
  const updates = (data ?? []).filter(fresh);
  const rest = (data ?? []).filter((i) => !fresh(i));
  // Databases without a version in the tag are left out of "update all".
  const safe = updates.filter((i) => !riskyDatabase(i.image));
  const risky = updates.filter((i) => riskyDatabase(i.image));

  /** Updates one image; returns what is left for the user to do. */
  const update = async (img: ImageInfo): Promise<string[]> => {
    const s = getServer(id);
    if (!s) return [];
    const notes: string[] = [];
    setRunning(img.image);
    setJob(null);
    // Compose services are pulled and recreated by compose.
    const byProject = new Map<string, Map<string, boolean>>();
    for (const c of img.containers)
      if (c.project && c.service) {
        const m = byProject.get(c.project) ?? new Map<string, boolean>();
        m.set(c.service, (m.get(c.service) ?? false) || !c.stopped);
        byProject.set(c.project, m);
      }
    if (byProject.size) {
      const projects = parseCompose(
        (await runShell(s, composeCommand(platform), { root: true })).stdout,
      );
      for (const [name, services] of byProject) {
        const p = projects.find((x) => x.name === name);
        if (!p)
          throw new Error(
            tr(`Не нашёл Compose-проект ${name}.`, `Could not find the Compose project ${name}.`),
          );
        for (const [svc, up] of services) {
          // A stopped service stays stopped: "up" would start it.
          await composeAction(s, p, up ? 'update' : 'pull', setJob, svc);
          if (!up)
            notes.push(
              tr(
                `${name}/${svc} остановлен: образ скачан, новая версия заработает после запуска через Compose.`,
                `${name}/${svc} is stopped: the image is pulled, the new version runs once it is started with Compose.`,
              ),
            );
        }
      }
    }
    const standalone = img.containers.filter((c) => !c.project || !c.service);
    if (!standalone.length && byProject.size) return notes;
    await pullImage(s, img.image, setJob);
    for (const c of standalone) {
      if (c.stopped || isWindows(platform)) {
        notes.push(
          tr(
            `${c.name}: образ скачан, контейнер не пересоздан${c.stopped ? ' (он остановлен)' : ''}.`,
            `${c.name}: the image is pulled, the container isn’t re-created${c.stopped ? ' (it is stopped)' : ''}.`,
          ),
        );
        continue;
      }
      const from = await specFromContainer(s, c.name);
      if (from.lost.length) {
        notes.push(
          tr(
            `${c.name}: образ скачан, но настройки ${from.lost.join(', ')} приложение перенести не может. Пересоздайте контейнер вручную.`,
            `${c.name}: the image is pulled, but the app can’t carry over ${from.lost.join(', ')}. Re-create the container by hand.`,
          ),
        );
        continue;
      }
      const r = await recreateContainer(s, from.current, from.spec, setJob, from.moreNetworks);
      if (!r.ok)
        throw new Error(
          tr(
            `${c.name}: новая версия не запустилась, вернул прежнюю.\n${r.log ?? ''}`,
            `${c.name}: the new version didn’t start, the previous one is back.\n${r.log ?? ''}`,
          ).trim(),
        );
    }
    return notes;
  };

  /** One after another; what failed doesn't stop the rest. */
  const updateMany = async (list: ImageInfo[]) => {
    const notes: string[] = [];
    const failed: string[] = [];
    for (const img of list)
      try {
        notes.push(...(await update(img)));
      } catch (e) {
        failed.push(`${img.image}: ${e instanceof Error ? e.message : String(e)}`);
      }
    q.refresh();
    setRunning(null);
    if (failed.length || notes.length)
      Alert.alert(
        failed.length
          ? list.length > 1
            ? tr(
                `Не обновлено: ${failed.length} из ${list.length}`,
                `Not updated: ${failed.length} of ${list.length}`,
              )
            : tr('Не обновлено', 'Update failed')
          : tr('Готово, но не всё', 'Done, with leftovers'),
        [...failed, ...notes].join('\n\n'),
      );
  };

  const whatHappens = tr(
    'Скачаю новые версии и пересоздам контейнеры с прежними настройками. Сервисы будут недоступны несколько секунд, данные в томах сохранятся. Остановленные контейнеры не запустятся.',
    'Pulls the new versions and re-creates the containers with the same settings. Services will be unavailable for a few seconds; data in volumes is kept. Stopped containers stay stopped.',
  );
  const ask = (title: string, text: string, list: ImageInfo[]) =>
    Alert.alert(title, text, [
      { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      { text: tr('Обновить', 'Update'), onPress: () => void updateMany(list) },
    ]);
  const updateAll = () =>
    ask(
      tr(`Обновить ${safe.length}?`, `Update ${safe.length}?`),
      whatHappens +
        (risky.length
          ? tr(
              ` Базы ${risky.map((i) => i.image).join(', ')} не трону: у них в теге нет версии, их обновляйте по одной и после бэкапа.`,
              ` Databases ${risky.map((i) => i.image).join(', ')} are left out: their tag has no version, update them one by one after a backup.`,
            )
          : ''),
      safe,
    );
  const updateOne = (img: ImageInfo) =>
    ask(
      tr(`Обновить ${img.image}?`, `Update ${img.image}?`),
      riskyDatabase(img.image)
        ? tr(
            'Это база данных, а в теге нет версии: может приехать следующая большая версия, которая не прочитает старые данные или изменит их без возврата. Сначала сделайте бэкап, а лучше укажите версию в теге.',
            'This is a database and its tag has no version: the next major one may come, which can’t read the old data or changes it for good. Make a backup first, or better put the version in the tag.',
          )
        : whatHappens,
      [img],
    );

  const row = (img: ImageInfo) => (
    <ListRow
      key={img.image}
      icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
      iconColor={STATUS[img.status].color}
      title={img.image}
      subtitle={`${STATUS[img.status].text} · ${img.containers.map((c) => c.name).join(', ') || tr('не используется', 'not used')}`}
      right={running === img.image ? <ActivityIndicator /> : undefined}
      onPress={fresh(img) && !running ? () => updateOne(img) : undefined}
      chevron={fresh(img) && !running}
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
          {safe.length > 1 && !running && (
            <View style={styles.pad}>
              <Button
                title={tr(`Обновить всё (${safe.length})`, `Update all (${safe.length})`)}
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
